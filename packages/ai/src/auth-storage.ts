/**
 * Credential storage for API keys and OAuth tokens.
 * Handles loading, saving, refreshing credentials, and usage tracking.
 *
 * This module defines:
 * - `AuthCredentialStore` interface: persistence abstraction (SQLite, remote vault, …)
 * - `AuthStorage` class: credential management with round-robin, usage limits, OAuth refresh
 * - `SqliteAuthCredentialStore`: concrete SQLite-backed implementation
 */
import { Database, type Statement } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDbPath, isEnoent, logger } from "@gajae-code/utils";
import { isBrokerRestrictedLocalInferenceCredential } from "./auth-broker/local-inference-credentials";
import { credentialSecrets, exposesCredential } from "./credential-exposure";
import { checkOpenCodexStatus } from "./providers/openai-opencodex-responses";
import { getEnvApiKey } from "./stream";
import type { Provider } from "./types";
import {
	type CredentialRankingStrategy,
	type UsageCredential as ProviderUsageCredential,
	UsageAccessDeniedError,
	UsageAuthenticationError,
	type UsageFetchContext,
	type UsageFetchParams,
	type UsageLimit,
	type UsageLogger,
	type UsageProvider,
	type UsageReport,
} from "./usage";
import { isHeaderCompatibleStoredApiKey } from "./utils/api-key-compat";
import {
	getOAuthApiKey,
	getOAuthProvider,
	refreshOAuthToken,
	resolveOAuthStorageProvider,
	UnknownOAuthProviderError,
} from "./utils/oauth";
import { loginDeepInfra } from "./utils/oauth/deepinfra";
import { loginDeepSeek } from "./utils/oauth/deepseek";
import { loginOpenAICodexDevice } from "./utils/oauth/openai-codex";
import type {
	OAuthController,
	OAuthCredentials,
	OAuthLoginOptions,
	OAuthPrompt,
	OAuthProvider,
	OAuthProviderId,
} from "./utils/oauth/types";
import { isLoopbackHostname } from "./utils/parse-bind";
import { isSqliteError } from "./utils/sqlite-errors";
import { parseStructuredApiKeyToken } from "./utils/structured-api-key";

// ─────────────────────────────────────────────────────────────────────────────
// Credential Types
// ─────────────────────────────────────────────────────────────────────────────

export type ApiKeyCredential = {
	type: "api_key";
	key: string;
	origin?: string;
};

/**
 * Extracts the bearer token from the structured API-key form used by OAuth
 * providers that need to carry token metadata alongside the access token.
 */
export function extractStructuredApiKeyToken(apiKey: string): string | undefined {
	if (!apiKey.startsWith("{")) return undefined;
	return parseStructuredApiKeyToken(apiKey);
}

export interface MCPOAuthBinding {
	/** Exact HTTP(S) origin of the MCP resource endpoint. */
	resourceOrigin: string;
	/**
	 * Canonical token endpoint used to create and refresh the credential.
	 * Cleartext http is accepted only for a loopback host. Every other host is https.
	 */
	tokenEndpoint: string;
}

function resolveCanonicalHttpUrl(value: string): URL | undefined {
	try {
		const parsed = new URL(value);
		if (
			(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
			parsed.username !== "" ||
			parsed.password !== "" ||
			parsed.hash !== ""
		) {
			return undefined;
		}
		return parsed;
	} catch {
		return undefined;
	}
}

export function resolveMCPOAuthResourceOrigin(value: string): string | undefined {
	return resolveCanonicalHttpUrl(value)?.origin;
}

/**
 * Cleartext token traffic has no remote observer only on loopback. Special-purpose
 * and every other non-loopback address are not a cleartext exception.
 *
 * `URL` serializes every IPv4-mapped IPv6 literal as `[::ffff:<hi>:<lo>]`, so that
 * single shape is the only mapped form that can reach this predicate; an
 * unnormalized mapped literal fails closed instead of being read as dotted IPv4.
 */
function cleartextTokenEndpointAllowed(hostname: string): boolean {
	const normalized = hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "");
	if (isLoopbackHostname(normalized)) return true;
	const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
	if (!mapped) return false;
	const high = Number.parseInt(mapped[1] ?? "", 16);
	const low = Number.parseInt(mapped[2] ?? "", 16);
	return isLoopbackHostname(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
}

/**
 * Canonical token endpoint with the cleartext policy applied. Configuration and
 * every token-use boundary admit only this shape; see
 * {@link isMCPOAuthBindingTransportAdmitted} for the binding form.
 */
export function resolveMCPOAuthTokenEndpoint(value: string): string | undefined {
	const url = resolveCanonicalHttpUrl(value);
	if (!url) return undefined;
	if (url.protocol === "http:" && !cleartextTokenEndpointAllowed(url.hostname)) return undefined;
	return url.href;
}

/**
 * Persisted wire shape only: canonical http(s) URLs, no credentials, no fragment.
 *
 * A row written before the cleartext policy existed may carry a non-loopback HTTP
 * token endpoint. Decoding must still accept its shape so one such row cannot
 * invalidate the whole persisted or broker snapshot; the cleartext policy is
 * applied separately at every token-use boundary.
 */
export function isCanonicalMCPOAuthBinding(binding: MCPOAuthBinding): boolean {
	return (
		resolveMCPOAuthResourceOrigin(binding.resourceOrigin) === binding.resourceOrigin &&
		resolveCanonicalHttpUrl(binding.tokenEndpoint)?.href === binding.tokenEndpoint
	);
}

/**
 * Transport admission: the persisted wire shape plus the cleartext policy. A
 * binding that fails here must never receive a refresh token, client secret, or
 * authorization code, and must never be dispatched to an MCP server.
 */
export function isMCPOAuthBindingTransportAdmitted(binding: MCPOAuthBinding): boolean {
	return (
		isCanonicalMCPOAuthBinding(binding) &&
		resolveMCPOAuthTokenEndpoint(binding.tokenEndpoint) === binding.tokenEndpoint
	);
}

export function assertMCPOAuthBindingTransportAdmitted(
	binding: MCPOAuthBinding | undefined,
): asserts binding is MCPOAuthBinding {
	if (!binding || !isCanonicalMCPOAuthBinding(binding)) {
		throw new Error("Invalid MCP OAuth credential binding");
	}
	if (!isMCPOAuthBindingTransportAdmitted(binding)) {
		throw new Error("MCP OAuth token endpoint refused: cleartext HTTP is loopback-only");
	}
}

export type OAuthCredential = {
	type: "oauth";
	origin?: string;
	/** Present only for credentials created by runtime MCP OAuth. */
	mcpBinding?: MCPOAuthBinding;
} & OAuthCredentials;

export type AuthCredential = ApiKeyCredential | OAuthCredential;

function requireCredentialOrigin(baseUrl: string): string {
	const origin = resolveCanonicalHttpUrl(baseUrl)?.origin;
	if (!origin) throw new Error("Credential binding requires a valid HTTP(S) base URL");
	return origin;
}

/** Bind only on an explicit save, never on first use of an existing row. */
export function bindCredentialToOrigin<T extends AuthCredential>(
	credential: T,
	baseUrl: string,
): T & { origin: string } {
	return { ...credential, origin: requireCredentialOrigin(baseUrl) };
}

/** Only absent bindings retain legacy behavior. Never normalize malformed stored metadata into a match. */
export function credentialMatchesOrigin(credential: AuthCredential, baseUrl?: string): boolean {
	if (credential.origin === undefined) return true;
	return typeof baseUrl === "string" && credential.origin === resolveCanonicalHttpUrl(baseUrl)?.origin;
}

function officialKiroOrigin(origin: string | undefined): { kind: "api" | "oauth"; region: string } | undefined {
	if (!origin) return undefined;
	try {
		const url = new URL(origin);
		if (
			url.protocol !== "https:" ||
			url.username !== "" ||
			url.password !== "" ||
			url.port !== "" ||
			(url.pathname !== "" && url.pathname !== "/") ||
			url.search !== "" ||
			url.hash !== ""
		)
			return undefined;
		const match = /^(q|codewhisperer)\.([a-z0-9-]+)\.amazonaws\.com$/.exec(url.hostname);
		if (!match) return undefined;
		return { kind: match[1] === "q" ? "api" : "oauth", region: match[2] };
	} catch {
		return undefined;
	}
}

export type UsageLimitMarkResult =
	| {
			state: "marked";
			failedRowId: number;
			credentialKind: "oauth" | "api_key";
			remainingCredentialIds: readonly number[];
	  }
	| {
			state: "not-marked";
			failedRowId?: number;
			credentialKind?: "oauth" | "api_key";
			remainingCredentialIds: readonly number[];
	  };

export interface MCPOAuthRefreshClient {
	clientId?: string;
	clientSecret?: string;
}

async function refreshBoundMCPOAuthCredential(
	credential: OAuthCredential,
	client: MCPOAuthRefreshClient = {},
	signal?: AbortSignal,
): Promise<OAuthCredentials> {
	const binding = credential.mcpBinding;
	assertMCPOAuthBindingTransportAdmitted(binding);
	const params = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: credential.refresh,
	});
	if (client.clientId) params.set("client_id", client.clientId);
	if (client.clientSecret) params.set("client_secret", client.clientSecret);

	const response = await fetch(binding.tokenEndpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: params.toString(),
		redirect: "manual",
		signal,
	});
	if (response.status >= 300 && response.status < 400) {
		throw new Error(`MCP OAuth refresh rejected redirect response (${response.status})`);
	}
	if (!response.ok) throw new Error(`MCP OAuth refresh failed (${response.status})`);
	const payload: unknown = await response.json();
	if (!payload || typeof payload !== "object") throw new Error("MCP OAuth refresh returned an invalid payload");
	const data = payload as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
	if (typeof data.access_token !== "string" || data.access_token.length === 0) {
		throw new Error("MCP OAuth refresh returned an invalid access token");
	}
	if (data.refresh_token !== undefined && typeof data.refresh_token !== "string") {
		throw new Error("MCP OAuth refresh returned an invalid refresh token");
	}
	if (
		data.expires_in !== undefined &&
		(typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in < 0)
	) {
		throw new Error("MCP OAuth refresh returned an invalid expiry");
	}
	return {
		access: data.access_token,
		refresh: data.refresh_token || credential.refresh,
		expires: Date.now() + (data.expires_in ?? 3600) * 1000,
	};
}

export type AuthCredentialEntry = AuthCredential | AuthCredential[];

export type AuthStorageData = Record<string, AuthCredentialEntry>;

/**
 * Serialized representation of AuthStorage for passing to subagent workers.
 * Contains only the essential credential data, not runtime state.
 */
export interface SerializedAuthStorage {
	credentials: Record<
		string,
		Array<{
			id: number;
			type: "api_key" | "oauth";
			data: Record<string, unknown>;
		}>
	>;
	runtimeOverrides?: Record<string, string>;
	dbPath?: string;
}

/**
 * Auth credential with database row ID for updates/deletes.
 * Wraps AuthCredential with storage metadata.
 */
export interface StoredAuthCredential {
	id: number;
	provider: string;
	credential: AuthCredential;
	disabledCause: string | null;
	/** Monotonic local row revision used by optimistic hard-removal actions. */
	revision?: number;
}

/**
 * Payload-free inventory projection used by account-management and presentation
 * surfaces. This deliberately has no credential/token fields; `listAuthCredentials`
 * remains the active full-fidelity selection contract.
 */
export interface CredentialInventoryRecord {
	id: number;
	provider: string;
	credentialKind: "oauth" | "api_key";
	identityLabel: string | null;
	accountId?: string;
	email?: string;
	projectId?: string;
	organizationId?: string;
	organizationName?: string;
	disabled: boolean;
	disabledCause: string | null;
	/** The current OAuth token needs refresh, but replaying it is unsafe. */
	requiresReauth?: boolean;
	/** Revision-bound cleanup target for a disabled row after successful login. */
	disabledTarget?: CredentialRemovalTarget;
}

export interface CredentialInventoryOptions {
	/** Include local refresh and replacement state for the interactive login selector. */
	includeLoginState?: boolean;
}

/** Safe usage observation supplied by a remote store's presentation cache. */
export interface CachedUsagePresentation {
	credentialId: number;
	provider: string;
	inventoryGeneration: number;
	identityDigest: string;
	usage: SafeUsageReport;
	fetchedAt: number;
	freshUntil: number;
	retainUntil: number;
}

/** Opaque local action target for an all-or-nothing OAuth hard removal. */
export interface CredentialRemovalTarget {
	id: number;
	provider: string;
	expectedRevision: number;
}

export type AuthCredentialHardRemovalResult =
	| { kind: "removed"; ids: readonly number[] }
	| { kind: "conflict"; currentIds: readonly number[] };

/** Usage report projection safe to cross a presentation boundary. */
export type SafeUsageReport = Omit<UsageReport, "raw">;

export type CachedUsageFreshness = "fresh" | "stale-last-good";

export interface CachedUsageReport {
	report: SafeUsageReport;
	fetchedAt: number;
	freshUntil: number;
	retainUntil: number;
	freshness: CachedUsageFreshness;
}

export type CachedCredentialHealthStatus = "ok" | "failed" | "unverifiable" | "unknown";

export interface CachedCredentialHealth {
	status: CachedCredentialHealthStatus;
	reason: string | null;
	checkedAt?: number;
	retainUntil?: number;
}

/** Safe result from an explicit API-key probe whose key bytes are invocation-only. */
export interface ApiKeyCredentialCheckResult {
	provider: string;
	type: "api_key";
	ok: boolean | null;
	reason?: string;
	report?: SafeUsageReport;
}

/** Typed failure raised when an OAuth-only selector cannot be applied. */
export type OAuthCredentialSelectorFailureReason =
	| "api-key-row"
	| "api-key-provider"
	| "override-active"
	| "not-found"
	| "disabled"
	| "ambiguous"
	| "gateway-managed";

/**
 * The credential store cannot insert only-if-the-provider-is-empty atomically (an auth
 * broker that predates `POST /v1/credential/if-provider-empty`). Import is refused rather
 * than falling back to an insert that may update a same-account row.
 */
export class CredentialImportUnsupportedError extends Error {
	readonly code = "import_unsupported";
	constructor() {
		super("This credential store cannot import without possibly updating an existing credential");
		this.name = "CredentialImportUnsupportedError";
	}
}

export class OAuthCredentialSelectorError extends Error {
	readonly reason: OAuthCredentialSelectorFailureReason;
	readonly provider: string;
	readonly selector: AuthCredentialSelector;
	readonly candidateIds: readonly number[];

	constructor(
		reason: OAuthCredentialSelectorFailureReason,
		provider: string,
		selector: AuthCredentialSelector,
		message: string,
		candidateIds: readonly number[] = [],
	) {
		super(message);
		this.name = "OAuthCredentialSelectorError";
		this.reason = reason;
		this.provider = provider;
		this.selector = selector;
		this.candidateIds = candidateIds;
	}
}

export interface OAuthPinTarget {
	credentialId: number;
	canonicalSelector: AuthCredentialSelector;
}

/**
 * Per-credential health record returned by {@link AuthStorage.checkCredentials}.
 *
 * Use this to identify which credential in a multi-account pool is causing
 * auth errors. `ok` is tri-state:
 *
 * - `true` — credential authenticated against the provider's auth-verifying
 *   probe (today: the usage endpoint). For OAuth this also exercises refresh
 *   when the access token was expired.
 * - `false` — the probe rejected the credential (401/403/refresh failure/etc).
 *   `reason` carries the upstream error string.
 * - `null` — no probe is configured for this provider (or the configured
 *   probe doesn't support this credential type). The credential's auth
 *   status is unverifiable from here.
 */
export interface CredentialHealthResult {
	/** Database row id (matches {@link StoredAuthCredential.id}). */
	id: number;
	provider: string;
	type: AuthCredential["type"];
	/** OAuth email if known on the stored credential or surfaced by the probe. */
	email?: string;
	/** OAuth account id / org id if known. */
	accountId?: string;
	/** `true` when the refresh token lives on a remote broker (sentinel was present). */
	remoteRefresh?: true;
	ok: boolean | null;
	/** Failure / unverifiable reason; absent when `ok === true`. */
	reason?: string;
	report?: SafeUsageReport;
}

export interface CheckCredentialsOptions {
	signal?: AbortSignal;
	provider?: string;
	/** Per-credential probe timeout (ms). Defaults to the configured usage request timeout. */
	timeoutMs?: number;
	/** Provider → base URL override, same shape as {@link AuthStorage.fetchUsageReports}. */
	baseUrlResolver?: (provider: Provider) => string | undefined;
}

/** Options for the explicit, invocation-only API-key probe. */
export interface ApiKeyCredentialCheckOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	baseUrl?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth Broker Snapshot Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sentinel value placed in OAuth `refresh` fields when a credential is shared
 * via {@link AuthStorage.exportSnapshot}. Refresh tokens never leave the broker;
 * clients must call back to refresh.
 */
export const REMOTE_REFRESH_SENTINEL = "__remote__" as const;
export type RemoteRefreshSentinel = typeof REMOTE_REFRESH_SENTINEL;

/** OAuth credential with refresh token replaced by the broker sentinel. */
export type RemoteOAuthCredential = Omit<OAuthCredential, "refresh"> & {
	refresh: RemoteRefreshSentinel;
};

/**
 * Wire projection of a stored credential for broker clients. The broker keeps the secrets it
 * refreshes with: the refresh token becomes {@link REMOTE_REFRESH_SENTINEL}, and a DPoP-bound
 * login's private key and nonce are not sent.
 */
function toSnapshotCredential(credential: AuthCredential): SnapshotCredential {
	if (credential.type === "api_key") return credential;
	const { dpopKey: _dpopKey, dpopNonce: _dpopNonce, ...rest } = credential;
	return { ...rest, refresh: REMOTE_REFRESH_SENTINEL };
}

/** Discriminated credential payload as published by the broker. */
export type SnapshotCredential = ApiKeyCredential | RemoteOAuthCredential;

export interface AuthCredentialSnapshotEntry {
	id: number;
	provider: string;
	credential: SnapshotCredential;
	identityKey: string | null;
	revision?: number;
}

export type AuthCredentialIfAbsentReason =
	| "inserted"
	| "updated-existing"
	| "skipped-existing"
	| "skipped-existing-runtime"
	| "skipped-existing-config"
	| "skipped-existing-env"
	| "skipped-existing-fallback"
	| "skipped-invalid";

export interface AuthCredentialIfAbsentResult {
	inserted: boolean;
	reason: AuthCredentialIfAbsentReason;
	provider: string;
	entries: StoredAuthCredential[];
}

/** Outcome of a store's conditional API-key replacement: refused while a sign-in is present. */
export type ConditionalApiKeyReplaceResult = { replaced: true; entries: StoredAuthCredential[] } | { replaced: false };

export interface AuthCredentialIfAbsentSnapshotResult {
	inserted: boolean;
	reason: AuthCredentialIfAbsentReason;
	provider: string;
	entries: AuthCredentialSnapshotEntry[];
}

/**
 * Wire-shaped snapshot exported by {@link AuthStorage.exportSnapshot} and
 * served by the auth-broker server on `GET /v1/snapshot`.
 */
export interface AuthCredentialSnapshot {
	generation: number;
	generatedAt: number;
	credentials: AuthCredentialSnapshotEntry[];
}

// ─────────────────────────────────────────────────────────────────────────────
// AuthCredentialStore interface
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Persistence abstraction consumed by {@link AuthStorage}.
 *
 * Concrete implementations:
 * - {@link SqliteAuthCredentialStore} — local SQLite-backed store (default).
 * - `RemoteAuthCredentialStore` from `./auth-broker` — client-side snapshot of
 *   a remote broker; mutating methods (`replace*`, `upsert*`, `delete*ForProvider`)
 *   throw because login flows route through the broker, not the client.
 */
export type OAuthRefreshLease = {
	credentialId: number;
	owner: string;
	tokenFingerprint: string;
};

export type OAuthRefreshLeaseClaim =
	| { kind: "claimed"; credential: OAuthCredential; lease: OAuthRefreshLease }
	| { kind: "adopted"; credential: OAuthCredential }
	| { kind: "busy"; expiresAt: number }
	| { kind: "missing" };

/**
 * Store-owned ticket that orders a provider admission against remote
 * credential snapshot application. The ticket is intentionally released at
 * provider admission, not response completion.
 */
export interface CredentialDispatchTicket {
	release(): void;
}

export interface BindUnboundCredentialsToOriginOptions {
	/** Skip rows the auth broker must never export (loopback or unbound local-inference keys). */
	excludeBrokerRestrictedLocalInference?: boolean;
	/** Leave OAuth sign-ins unbound. */
	apiKeysOnly?: boolean;
}

/** Handed to a caller that is committing a provider endpoint origin change. */
export interface CredentialOriginTransition {
	/** Rows bound when the transition began. */
	readonly bound: number;
	/** Re-run the origin pin and verify no originless row remains under the held guard. */
	verify(): Promise<void>;
	/** Release any broker-side credential-write guard held for this transition. */
	release(): Promise<void>;
}

export interface AuthCredentialStore {
	close(): void;
	refreshSnapshot?(signal?: AbortSignal): Promise<unknown>;
	onSnapshotChanged?(listener: () => void): () => void;
	/** Translate a broker row id to a portable local selector when fallback proved the same account. */
	resolveFallbackCredentialPin?(
		provider: string,
		brokerCredentialId: number,
		expectedBrokerIncarnation?: string,
	): AuthCredentialSelector | undefined;
	/** Order provider admission with remote snapshot authority application. */
	acquireCredentialDispatchTicket?(provider: Provider, signal?: AbortSignal): Promise<CredentialDispatchTicket>;
	listAuthCredentials(provider?: string): StoredAuthCredential[];
	/** Payload-free account inventory; active and soft-disabled rows are included. */
	listCredentialInventory?(provider?: string, options?: CredentialInventoryOptions): CredentialInventoryRecord[];
	/** Local opaque removal targets; remote stores may omit this capability. */
	listCredentialRemovalTargets?(provider?: string): CredentialRemovalTarget[];
	/** Transactional local hard removal; remote stores must reject this capability. */
	removeAuthCredentialsHard?(
		provider: string,
		targets: readonly CredentialRemovalTarget[],
	): AuthCredentialHardRemovalResult;
	updateAuthCredential(id: number, credential: AuthCredential): void;
	/**
	 * Atomically adds a display name to the active OAuth row `id` when it belongs to `organizationId` and has no name.
	 * Every other stored field, tokens included, is left as the row currently holds it.
	 * Returns the credential as stored after the write, or `undefined` when the condition does not hold.
	 * A store with refresh lease hooks but without this writer does not carry a duplicate's name on refresh: the
	 * refreshed row stays authoritative and the duplicate is pruned.
	 */
	setOAuthOrganizationNameIfUnset?(
		id: number,
		organizationId: string,
		organizationName: string,
	): AuthCredential | undefined;
	/**
	 * Soft-deletes row `id`; a no-op for an already-disabled row. Throws when the write fails. A remote store always
	 * throws: it is read-only on the client.
	 */
	deleteAuthCredential(id: number, disabledCause: string): void;
	/**
	 * Local stores return `false` only when no active row matched and throw when the write fails. A remote store
	 * cannot disable synchronously and always returns `false`; callers reach the broker via `disableAuthCredentialRemote`.
	 */
	tryDisableAuthCredentialIfMatches(id: number, expectedData: string, disabledCause: string): boolean;
	/** Returns `false` only when no active row matched; throws when the write fails. Absent on remote stores. */
	tryDisableAuthCredentialIfRevision?(id: number, expectedRevision: number, disabledCause: string): boolean;
	replaceAuthCredentialsForProvider(provider: string, credentials: AuthCredential[]): StoredAuthCredential[];
	upsertAuthCredentialForProvider(provider: string, credential: AuthCredential): StoredAuthCredential[];
	upsertAuthCredentialForProviderIfAbsent(provider: string, credential: AuthCredential): AuthCredentialIfAbsentResult;
	/**
	 * Insert only when the provider has no row at all (disabled included), checked and written
	 * atomically; never updates a row. Absent on remote stores and stores that cannot do this.
	 */
	insertAuthCredentialIfProviderEmpty?(provider: string, credential: AuthCredential): AuthCredentialIfAbsentResult;
	/**
	 * Replace the provider's credentials with one API key unless an active non-API-key credential
	 * (a sign-in) exists, checked and written atomically. Absent on remote stores.
	 */
	replaceApiKeysIfNoSignIn?(provider: string, credential: ApiKeyCredential): ConditionalApiKeyReplaceResult;
	/**
	 * Atomically bind every active stored credential row of `provider` that has no recorded origin
	 * to `baseUrl`'s canonical origin. Existing bindings, concurrent additions, removals, and
	 * updates are left untouched. Returns the number of rows bound. Absent on remote stores, which
	 * use {@link bindUnboundCredentialsToOriginRemote}.
	 */
	bindUnboundCredentialsToOrigin?(
		provider: string,
		baseUrl: string,
		options?: BindUnboundCredentialsToOriginOptions,
	): number;
	/**
	 * Run `fn` synchronously holding the store's write lock (an immediate transaction that writes
	 * nothing), so no credential write from any process commits while it runs; an exception from
	 * `fn` propagates. Absent on remote stores.
	 */
	withWriteLock?<T>(fn: () => T): T;
	/** Soft-deletes every active row of `provider`. Throws when the write fails; a remote store always throws. */
	deleteAuthCredentialsForProvider(provider: string, disabledCause: string): void;
	getCache(key: string, options?: { includeExpired?: boolean }): string | null;
	setCache(key: string, value: string, expiresAtSec: number): void;
	/** Atomically claim a cross-process usage poll lease for a bounded interval. */
	tryAcquireUsageFetchLease?(key: string, owner: string, nowMs: number, leaseMs: number): boolean | undefined;
	/** Release a usage poll lease owned by this process. */
	releaseUsageFetchLease?(key: string, owner: string): void;
	/** Atomically allocate a durable sequence for broker restart epochs. */
	allocateMonotonicSequence(key: string, expiresAtSec: number): number;
	/**
	 * Durable identity of the broker database; stable across restarts, replaced with a new database.
	 * Stores serving a broker should implement it; a sequence-only store falls back to the persistent
	 * cache slot documented on `AuthStorage.getOrCreateBrokerIncarnation`.
	 */
	getOrCreateBrokerIncarnation?(): string;
	/** Whether `provider` names a broker-local fallback scope hidden from broker enumeration. */
	isBrokerLocalOnlyProvider?(provider: string): boolean;
	deleteCachePrefix?(prefix: string): void;
	cleanExpiredCache(): void;
	/**
	 * Optional ownership predicate for OAuth refresh. When present, `AuthStorage`
	 * checks this before using the `refreshOAuthCredential` hook. If a credential
	 * is NOT owned by this store (returns false), the local per-provider refresh
	 * path is used instead. Hybrid stores use this to claim broker rows (true)
	 * and decline local rows (false); local stores omit this (implicitly false).
	 */
	ownsOAuthRefresh?(credentialId: number): boolean;
	/**
	 * Optional store-supplied OAuth refresh. When present, `AuthStorage` uses
	 * it before the per-provider local refresh path. `RemoteAuthCredentialStore`
	 * implements this against the broker; SQLite stores leave it undefined.
	 *
	 * Precedence: `AuthStorageOptions.refreshOAuthCredential` > this hook > local.
	 *
	 * `signal` propagates the agent's cancel (ESC, request abort, …) all the
	 * way to the broker fetch so a hung connection can't strand the caller
	 * for `timeoutMs * (maxRetries + 1)`. `expectedRevision` lets broker-backed
	 * stores adopt a fresh row changed since the caller's snapshot.
	 */
	refreshOAuthCredential?(
		provider: Provider,
		credentialId: number,
		credential: OAuthCredential,
		signal?: AbortSignal,
		expectedRevision?: number,
		rejectedAccessToken?: string,
	): Promise<OAuthCredentials>;
	/** Broker-backed MCP refresh using the broker's stored token endpoint and refresh secret. */
	refreshMCPOAuthCredential?(
		credentialId: number,
		credential: OAuthCredential,
		client: MCPOAuthRefreshClient,
		signal?: AbortSignal,
	): Promise<OAuthCredential>;
	/**
	 * Atomically adopts a fresh row or claims the current refresh token for one
	 * local provider dial. SQLite-backed stores use this to prevent another
	 * process from replaying a rotating refresh token between a pre-read and
	 * the provider request. A supplied `expectedRevision` also lets a forced
	 * broker refresh adopt a fresh row changed since the client's snapshot. For
	 * rejected-token refreshes, adoption requires the current access token to
	 * differ from `rejectedAccessToken`; a waiting rejected-token refresh also
	 * persists its intent for the current token before yielding to a peer lease.
	 * The supplied clock is advanced by any time spent waiting for the immediate
	 * write reservation.
	 */
	claimOAuthRefreshLease?(
		credentialId: number,
		expectedRefresh: string,
		force: boolean,
		owner: string,
		nowMs: number,
		leaseMs: number,
		expectedRevision?: number,
		rejectedAccessToken?: string,
	): OAuthRefreshLeaseClaim;
	/** Atomically persists a successful claimed refresh and releases its lease. */
	completeOAuthRefreshLease?(lease: OAuthRefreshLease, credential: OAuthCredential): boolean;
	/** Persist rejected-token refresh intent before dialing; survives uncertain completion and restart. */
	markRejectedOAuthRefreshAttempt?(lease: OAuthRefreshLease): void;
	/** Releases an uncompleted refresh lease owned by this process. */
	releaseOAuthRefreshLease?(lease: OAuthRefreshLease): void;

	/**
	 * Optional async pre-read hook invoked after AuthStorage selects a stored
	 * credential but before it returns that credential for an outbound request.
	 * Remote broker stores use this to wait out imminent rotations and refresh
	 * their local snapshot before the caller sees a stale access token.
	 */
	prepareForRequest?(credentialId: number, opts?: { signal?: AbortSignal }): Promise<boolean | undefined>;
	/**
	 * Optional store-supplied aggregate usage fetch. When present, `AuthStorage`
	 * routes `fetchUsageReports()` here instead of fanning out per-credential.
	 * `RemoteAuthCredentialStore` proxies to the broker (whose datacenter IP
	 * isn't rate-limited like a heavy residential client).
	 *
	 * Precedence: `AuthStorageOptions.fetchUsageReports` > this hook > local fan-out.
	 *
	 * `signal` propagates the agent's cancel down to the broker fetch.
	 */
	fetchUsageReports?(signal?: AbortSignal): Promise<UsageReport[] | null>;
	fetchUsageReportsForProvider?(provider: Provider, signal?: AbortSignal): Promise<UsageReport[] | null>;
	/** Synchronous, zero-network usage presentation peek. */
	peekCachedUsagePresentation?(provider: Provider, credentialId: number): CachedUsagePresentation | undefined;
	/** Zero-network read of the last usage refusal the store keeps for this account, including one that has ended. */
	peekCachedUsageRefusal?(provider: Provider, credentialId: number): UsageRefusal | undefined;
	/** Keep a refusal this process received itself, and drop usage the store saved before it. */
	recordCredentialUsageRefusal?(provider: Provider, credentialId: number, refusal: UsageRefusal): void;
	/** Record a safe usage observation after an explicit fetch/check. */
	recordUsagePresentation?(observation: CachedUsagePresentation): void;
	/** Read a safe, durable health observation for one credential row. */
	peekCachedCredentialHealth?(provider: Provider, credentialId: number): CachedCredentialHealth | undefined;
	/** Persist a safe health observation for one credential row. */
	recordCredentialHealth?(provider: Provider, credentialId: number, health: CachedCredentialHealth): void;
	/** Persist a safe usage observation without exposing credential payloads. */
	recordCredentialUsage?(provider: Provider, credentialId: number, report: SafeUsageReport): void;
	/**
	 * Optional readiness hook for stores that must hydrate payload-free metadata
	 * before one-shot inventory consumers read their first snapshot.
	 */
	waitForReady?(): Promise<void>;
	/**
	 * Optional store-supplied per-credential usage report lookup. When present,
	 * `AuthStorage` consults this before its own per-credential upstream fetch
	 * (`#getUsageReport`). `RemoteAuthCredentialStore` implements this against
	 * the broker's aggregate `/v1/usage` (one coalesced round-trip shared across
	 * all callers) so multi-credential ranking on the client never hits the
	 * upstream provider's rate-limited usage endpoint from the laptop IP.
	 *
	 * Returning `null` is authoritative — `AuthStorage` does NOT fall back to
	 * the local fetch path. The store hook owns the decision, since falling
	 * back would re-introduce the per-IP rate-limit problem the broker exists
	 * to avoid.
	 *
	 * `signal` propagates the agent's cancel down to the broker fetch.
	 */
	getUsageReport?(provider: Provider, credential: OAuthCredential, signal?: AbortSignal): Promise<UsageReport | null>;
	/**
	 * Optional store hook to invalidate a specific credential after the upstream
	 * provider returned 401 on a supposedly-fresh key. Remote stores force the
	 * broker to re-issue the row; local stores can leave it undefined and let
	 * {@link AuthStorage.invalidateCredentialMatching} fall back to `reload()`.
	 */
	markCredentialSuspect?(credentialId: number, opts?: { signal?: AbortSignal }): Promise<void>;
	/**
	 * Optional async write hook to disable one credential through an authoritative
	 * remote store. Remote clients MUST use this hook instead of the synchronous
	 * local delete methods when an OAuth refresh fails definitively.
	 *
	 * Returns `false` when the row is already absent (for example, a peer
	 * disabled it first). Implementations MUST NOT treat a failed remote write as
	 * a successful local deletion.
	 */
	disableAuthCredentialRemote?(
		credentialId: number,
		disabledCause: string,
		signal?: AbortSignal,
		expectedRevision?: number,
	): Promise<boolean>;
	/**
	 * Optional async write hook for upserting a single credential. When present,
	 * `AuthStorage.#upsertOAuthCredential` routes through this instead of the
	 * sync `upsertAuthCredentialForProvider`. `RemoteAuthCredentialStore` uses
	 * it to send the upsert to the broker via `POST /v1/credential`.
	 *
	 * Implementations MUST update the in-memory snapshot before returning so the
	 * post-write read path is consistent.
	 */
	upsertAuthCredentialRemote?(provider: string, credential: AuthCredential): Promise<StoredAuthCredential[]>;
	upsertAuthCredentialRemoteIfAbsent?(
		provider: string,
		credential: AuthCredential,
	): Promise<AuthCredentialIfAbsentResult>;
	/**
	 * Remote form of {@link insertAuthCredentialIfProviderEmpty}: the broker checks and
	 * inserts in its own transaction. Throws {@link CredentialImportUnsupportedError} when
	 * the broker predates the operation.
	 */
	insertAuthCredentialRemoteIfProviderEmpty?(
		provider: string,
		credential: AuthCredential,
	): Promise<AuthCredentialIfAbsentResult>;
	/**
	 * Optional async write hook for replace-all semantics (e.g. API-key login
	 * overwriting any previous keys for the same provider). When present,
	 * `AuthStorage.set` routes through this instead of the sync
	 * `replaceAuthCredentialsForProvider`.
	 */
	replaceAuthCredentialsRemote?(provider: string, credentials: AuthCredential[]): Promise<StoredAuthCredential[]>;
	/**
	 * Optional async write hook to bind legacy unbound rows for `provider` to `baseUrl`'s
	 * canonical origin on the authoritative remote store. Continuing from the local snapshot
	 * would replace the provider's full row list and could discard or overwrite concurrent writes.
	 * Returns the number of rows bound and refreshes the snapshot.
	 */
	bindUnboundCredentialsToOriginRemote?(provider: string, baseUrl: string): Promise<number>;
	/**
	 * Optional async hook that pins legacy unbound rows to `baseUrl`'s origin on a remote
	 * store and holds a provider credential-write guard until the endpoint commit finishes.
	 */
	beginCredentialOriginTransitionRemote?(provider: string, baseUrl: string): Promise<CredentialOriginTransition>;
	/**
	 * Optional async write hook for clearing every credential for a provider
	 * (logout or a provider-wide invalidation). Remote stores must perform this
	 * through their authoritative broker rather than mutating the client cache.
	 */
	deleteAuthCredentialsRemote?(provider: string, disabledCause: string): Promise<void>;
}

// ─────────────────────────────────────────────────────────────────────────────
// AuthStorage Options
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Event payload describing a credential that was just soft-disabled.
 *
 * Today the only call site is OAuth refresh failures with a definitive cause
 * (`invalid_grant`, `401/403` not from a network blip, etc.) — the
 * disabled_cause string is the verbatim error captured for forensics.
 *
 * Subscribers can use this to surface a notification, banner, or auto-launch
 * a re-login flow instead of letting the credential silently disappear.
 */
export interface CredentialDisabledEvent {
	provider: string;
	disabledCause: string;
}

/**
 * Event payload describing an OAuth authorization warning.
 *
 * This is used to surface OAuth-related warnings (e.g., account suspension risk)
 * via a persistent event subscription rather than optional callbacks, ensuring
 * SDK consumers always receive important warnings even without callback handlers.
 */
export interface OAuthWarningEvent {
	provider: string;
	message: string;
}

/**
 * How {@link AuthStorage} orders multiple healthy OAuth credentials of the same
 * provider:type pool when selecting one for a (new) session.
 *
 * - `balanced` (default): prefer the least-used / lowest-drain-rate account.
 *   Spreads load across accounts and keeps burst headroom on every account.
 * - `earliest-reset`: prefer the non-blocked account whose usage window resets
 *   soonest (earliest-expiry-first). Tumbling-window quota is perishable —
 *   unused quota is lost at reset — so draining the soonest-to-reset account
 *   first minimizes wasted quota. Drain/used metrics remain tiebreakers.
 *
 * Only affects ranking, which the `shouldRank` guard already limits to session
 * start (or when the session's preferred credential is blocked), so this never
 * thrashes accounts mid-session / cold-starts the server-side prompt cache.
 */
export type CredentialRankingMode = "balanced" | "earliest-reset";

/**
 * One entry of a provider's ordered, persisted soft preference list.
 *
 * Entries are consulted in list order when a credential is selected. Usable
 * entries under their cap are tried first, in list order; the remaining
 * credentials follow in the normal ranking order. An entry whose most-used
 * known usage window has reached `maxUsedFraction` is demoted behind every
 * other credential, so it is used only when nothing else is available. A
 * blocked or missing entry is skipped. Unknown usage never counts as over the
 * cap.
 *
 * Runtime selectors (`--credential`, `--prefer-credential`) and session
 * stickiness take precedence over configured preferences.
 */
export interface ConfiguredCredentialPreference {
	selector: AuthCredentialSelector;
	/** Used fraction in (0, 1] at which this entry stops being preferred. Absent means only blocking moves past it. */
	maxUsedFraction?: number;
}

/**
 * Whether credential selection may probe provider usage endpoints.
 *
 * - `network` (default): ranking and quota checks fetch usage when the shared
 *   cache has no fresh report.
 * - `cache-only`: ranking and quota checks read only fresh reports another
 *   process already cached in agent.db and never call the provider. Used by
 *   short-lived non-interactive runs (`gjc -p`) that never display usage.
 *   Explicit `fetchUsageReports()` calls are unaffected.
 */
export type UsageProbeMode = "network" | "cache-only";

export type AuthStorageOptions = {
	usageProviderResolver?: (provider: Provider) => UsageProvider | undefined;
	rankingStrategyResolver?: (provider: Provider) => CredentialRankingStrategy | undefined;
	credentialRankingMode?: CredentialRankingMode;
	/** Persisted ordered soft preferences keyed by provider id. */
	credentialPreferences?: Readonly<Record<string, readonly ConfiguredCredentialPreference[]>>;
	usageFetch?: typeof fetch;
	usageRequestTimeoutMs?: number;
	usageLogger?: UsageLogger;
	/**
	 * Resolve a config value (API key, header value, etc.) to an actual value.
	 * - coding-agent injects its resolveConfigValue (supports "!command" syntax via pi-natives)
	 * - Default: checks environment variable first, then treats as literal
	 * `cacheScope` changes whenever the provider credential configuration changes.
	 * `provider` is the storage provider whose stored API key is being resolved.
	 */
	configValueResolver?: (config: string, cacheScope?: string, provider?: string) => Promise<string | undefined>;
	/**
	 * Optional callback fired when AuthStorage automatically disables a
	 * credential because something detected it as no longer usable — today
	 * that's the OAuth refresh-failure path in `getApiKey`. NOT fired for
	 * user-initiated `remove()` (the user already knows) or dedup of
	 * duplicate credentials (uninteresting hygiene).
	 */
	onCredentialDisabled?: (event: CredentialDisabledEvent) => void | Promise<void>;
	/**
	 * Override OAuth refresh. When set, `AuthStorage` calls this instead of the
	 * per-provider local refresh function. Receives the credential id so the
	 * implementation can address remote credentials.
	 *
	 * Must return updated {@link OAuthCredentials} with at least `access` and
	 * `expires`. `refresh` may be an opaque sentinel (e.g. `"__remote__"`) when
	 * the actual refresh token never leaves the broker.
	 */
	refreshOAuthCredential?: (
		provider: Provider,
		credentialId: number,
		credential: OAuthCredential,
		signal?: AbortSignal,
		expectedRevision?: number,
		rejectedAccessToken?: string,
	) => Promise<OAuthCredentials>;
	/** Opaque identity of the active credential store authority, including durable broker incarnation when known. */
	credentialStoreIdentity?: string;
	/**
	 * Human-readable description of the credential store backing this
	 * AuthStorage instance. Surfaced through {@link AuthStorage.describeCredentialSource}
	 * so the TUI can show where a token came from (broker URL or local SQLite path).
	 *
	 * Examples:
	 * - `"local ~/.gjc/agent/agent.db"`
	 * - `"broker http://can.internal:8765"`
	 */
	sourceLabel?: string;
	/**
	 * Override `fetchUsageReports`. When set, `AuthStorage.fetchUsageReports`
	 * calls this instead of fanning out per-credential. The primary use case is
	 * routing through a broker that egresses from a less-throttled IP — e.g. a
	 * residential laptop trips Anthropic's per-IP rate limit on the usage
	 * endpoint and drops 2-of-5 credentials, while the VPS broker gets all 5.
	 *
	 * Implementations may return null when no usage data is available; the
	 * AuthStorage caller surfaces that to its own consumer unchanged.
	 */
	fetchUsageReports?: (signal?: AbortSignal) => Promise<UsageReport[] | null>;
	fetchUsageReportsForProvider?: (provider: Provider, signal?: AbortSignal) => Promise<UsageReport[] | null>;
};

// ─────────────────────────────────────────────────────────────────────────────
// Default Config Value Resolver
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Default config value resolver that checks env vars and treats as literal.
 * Does NOT support "!command" syntax (that requires pi-natives).
 */
async function defaultConfigValueResolver(config: string): Promise<string | undefined> {
	const envValue = process.env[config];
	return envValue || config;
}

/**
 * Stored API keys resolve command, explicit, and bare environment-name references.
 * Persisted-only hosts must reject every reference shape, including a bare variable
 * name such as `TERM`, rather than letting the child resolve it from its environment.
 */
function isStoredApiKeyReference(key: string): boolean {
	return key.startsWith("!") || key.startsWith("$") || Object.hasOwn(process.env, key);
}

// ─────────────────────────────────────────────────────────────────────────────
// Usage Providers (defaults)
// ─────────────────────────────────────────────────────────────────────────────

/** A lazy built-in usage-provider descriptor. */
interface UsageProviderDescriptor {
	id: Provider;
	supports?: UsageProvider["supports"];
	load: () => UsageProvider;
}

function memoizeUsageProvider(loader: () => UsageProvider): () => UsageProvider {
	let provider: UsageProvider | undefined;
	return () => (provider ??= loader());
}

function supportsOAuthUsage(params: UsageFetchParams): boolean {
	return params.credential.type === "oauth";
}

function supportsGithubCopilotUsage(params: UsageFetchParams): boolean {
	if (params.provider !== "github-copilot") return false;
	if (params.credential.type === "oauth") {
		return Boolean(params.credential.refreshToken || params.credential.accessToken);
	}
	return Boolean(params.credential.apiKey);
}

function supportsProvider(provider: Provider): (params: UsageFetchParams) => boolean {
	return params => params.provider === provider;
}

/**
 * Built-in usage providers stay as descriptors so importing AuthStorage does not
 * parse provider-specific usage implementations. A descriptor's `supports`
 * predicate is deliberately small and synchronous; the implementation is loaded
 * only after a request has passed that predicate.
 */
const DEFAULT_USAGE_PROVIDER_DESCRIPTORS: readonly UsageProviderDescriptor[] = [
	{
		id: "openai-codex",
		supports: (params: UsageFetchParams) => params.provider === "openai-codex" && supportsOAuthUsage(params),
		load: memoizeUsageProvider(() => {
			const module = require("./usage/openai-codex") as { openaiCodexUsageProvider: UsageProvider };
			return module.openaiCodexUsageProvider;
		}),
	},
	{
		id: "kimi-code",
		supports: (params: UsageFetchParams) => params.provider === "kimi-code" && supportsOAuthUsage(params),
		load: memoizeUsageProvider(() => {
			const module = require("./usage/kimi") as { kimiUsageProvider: UsageProvider };
			return module.kimiUsageProvider;
		}),
	},

	{
		id: "anthropic",
		supports: (params: UsageFetchParams) => params.provider === "anthropic" && supportsOAuthUsage(params),
		load: memoizeUsageProvider(() => {
			const module = require("./usage/claude") as { claudeUsageProvider: UsageProvider };
			return module.claudeUsageProvider;
		}),
	},
	{
		id: "zai",
		supports: (params: UsageFetchParams) => params.provider === "zai" && params.credential.type === "api_key",
		load: memoizeUsageProvider(() => {
			const module = require("./usage/zai") as { zaiUsageProvider: UsageProvider };
			return module.zaiUsageProvider;
		}),
	},
	{
		id: "github-copilot",
		supports: supportsGithubCopilotUsage,
		load: memoizeUsageProvider(() => {
			const module = require("./usage/github-copilot") as { githubCopilotUsageProvider: UsageProvider };
			return module.githubCopilotUsageProvider;
		}),
	},
	{
		id: "grok-build",
		supports: supportsProvider("grok-build"),
		load: memoizeUsageProvider(() => {
			const module = require("./usage/grok-cli") as { grokCliUsageProvider: UsageProvider };
			return module.grokCliUsageProvider;
		}),
	},
	{
		id: "agy",
		supports: supportsProvider("agy"),
		load: memoizeUsageProvider(() => {
			const module = require("./usage/agy") as { agyUsageProvider: UsageProvider };
			return module.agyUsageProvider;
		}),
	},
];

const DEFAULT_USAGE_PROVIDER_DESCRIPTOR_BY_ID = new Map<Provider, UsageProviderDescriptor>(
	DEFAULT_USAGE_PROVIDER_DESCRIPTORS.map(descriptor => [descriptor.id, descriptor]),
);
const DEFAULT_USAGE_PROVIDER_CACHE = new Map<Provider, UsageProvider>();

function resolveDefaultUsageProvider(provider: Provider): UsageProvider | undefined {
	const descriptor = DEFAULT_USAGE_PROVIDER_DESCRIPTOR_BY_ID.get(provider);
	if (!descriptor) return undefined;
	const cached = DEFAULT_USAGE_PROVIDER_CACHE.get(provider);
	if (cached) return cached;
	const lazyProvider: UsageProvider = {
		id: descriptor.id,
		supports: descriptor.supports,
		resolveUsageBaseUrl: params => descriptor.load().resolveUsageBaseUrl?.(params),
		fetchUsage: async (params, ctx) => descriptor.load().fetchUsage(params, ctx),
	};
	DEFAULT_USAGE_PROVIDER_CACHE.set(provider, lazyProvider);
	return lazyProvider;
}

const DEFAULT_RANKING_STRATEGIES = new Map<Provider, CredentialRankingStrategy>([
	[
		"openai-codex",
		{
			findWindowLimits(report) {
				const findLimit = (key: "primary" | "secondary"): UsageLimit | undefined => {
					const direct = report.limits.find(limit => limit.id === `openai-codex:${key}`);
					if (direct) return direct;
					const byId = report.limits.find(limit => limit.id.toLowerCase().includes(key));
					if (byId) return byId;
					const windowId = key === "secondary" ? "7d" : "1h";
					return report.limits.find(limit => limit.scope.windowId?.toLowerCase() === windowId);
				};
				return { primary: findLimit("primary"), secondary: findLimit("secondary") };
			},
			windowDefaults: { primaryMs: 60 * 60 * 1000, secondaryMs: 7 * 24 * 60 * 60 * 1000 },
			hasPriorityBoost(primary) {
				if (!primary) return false;
				const windowId = primary.scope.windowId?.toLowerCase();
				const durationMs = primary.window?.durationMs;
				const isFiveHourWindow =
					windowId === "5h" ||
					(typeof durationMs === "number" &&
						Number.isFinite(durationMs) &&
						Math.abs(durationMs - 5 * 60 * 60 * 1000) <= 60_000);
				if (!isFiveHourWindow) return false;
				const usedFraction = primary.amount.usedFraction;
				return typeof usedFraction === "number" && Number.isFinite(usedFraction) && usedFraction === 0;
			},
		} satisfies CredentialRankingStrategy,
	],
	[
		"anthropic",
		{
			findWindowLimits(report) {
				return {
					primary: report.limits.find(limit => limit.id === "anthropic:5h"),
					secondary: report.limits.find(limit => limit.id === "anthropic:7d"),
				};
			},
			windowDefaults: { primaryMs: 5 * 60 * 60 * 1000, secondaryMs: 7 * 24 * 60 * 60 * 1000 },
		} satisfies CredentialRankingStrategy,
	],
	[
		"grok-build",
		{
			findWindowLimits(report) {
				const weekly = report.limits.find(limit => limit.id === "grok-build:weekly");
				return {
					secondary: weekly ?? report.limits.find(limit => limit.id === "grok-build:7d"),
				};
			},
			windowDefaults: { primaryMs: 5 * 60 * 60 * 1000, secondaryMs: 30 * 24 * 60 * 60 * 1000 },
		} satisfies CredentialRankingStrategy,
	],
]);

const USAGE_CACHE_PREFIX = "usage_cache:";
/** Durable marker for providers whose originless legacy rows remain quarantined after an endpoint removal. */
export const ORIGIN_QUARANTINE_CACHE_PREFIX = "credential-origin-quarantine:";
const ORIGIN_QUARANTINE_TTL_SECONDS = 315_360_000;
/**
 * Set once stored keys from versions without endpoint origins have been handled. New databases are
 * created with it, so only an upgraded database is ever migrated, and only on its first load.
 */
export const LEGACY_ORIGIN_MIGRATION_CACHE_KEY = "credential-origin-migration:v1";

/** A provider whose stored keys are declared to belong to its configured endpoint. */
export interface LegacyCredentialOriginTarget {
	provider: string;
	/** Endpoint configured now. */
	baseUrl: string;
	/** Endpoints that served the provider's last saved model catalog; empty when unknown. */
	catalogBaseUrls: readonly string[];
	/** The catalog was saved by a version without the quarantine, so by one that sent the stored key. */
	catalogPredatesQuarantine: boolean;
}

/**
 * Report-shape version per provider. Bump when a provider's limits change
 * meaning under an unchanged credential identity so rows written by an older
 * binary are never read back as if they had the current shape. Antigravity
 * schema 2 separates the 5-hour and weekly horizons and the Gemini / Gemini
 * Argon / Claude-GPT quota pools; schema 1 rows carry window `default` with
 * per-model labels and pool nothing.
 */
// openai-codex 2: reports carry the ChatGPT workspace id as `orgId`, so cached reports without it are not reused.
const USAGE_REPORT_SCHEMA_VERSIONS: Readonly<Record<string, number>> = { "openai-codex": 2 };

function usageReportSchemaTag(provider: string): string {
	const version = USAGE_REPORT_SCHEMA_VERSIONS[provider];
	return version === undefined ? "" : `|schema:${version}`;
}

function hashUsageDiagnosticValue(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	return Bun.hash(value).toString(16);
}

function redactUsageDiagnosticUrl(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const parsed = new URL(value);
		return `${parsed.protocol}//${parsed.host}`;
	} catch {
		return "[invalid-url]";
	}
}

// 5 min stale tolerance. Anthropic / OpenAI rate-limit /usage hard at the IP
// level so we can't fetch all N credentials every cycle; with a long cache
// each credential's last-known value sticks visible while peers retry. UI
// data (5h / 7d / monthly limits) is fine being a few minutes stale.
const USAGE_REPORT_TTL_MS = 5 * 60_000;
const USAGE_LAST_GOOD_RETENTION_MS = 24 * 60 * 60_000;
/**
 * Per-credential cool-down after a usage fetch fails. While this window is
 * active we serve the last successful value to avoid dropping the credential
 * from the report; without a previous value we just return null and retry
 * on the next poll.
 */
const USAGE_FAILURE_BACKOFF_MS = 10_000;
/**
 * Cool-down after a usage fetch fails for a credential with no last-good
 * value. The failure is persisted in the shared agent.db cache so sibling
 * processes (short-lived `gjc -p` runs, SDK hosts) and repeated credential
 * selection in one process do not re-probe a rate-limited endpoint (#5939).
 */
const USAGE_FAILURE_NEGATIVE_TTL_MS = 60_000;
// Bumped from 3s — Anthropic model usage retries up to 3 times with exponential backoff
// (~3.5s total worst case); a tight per-request budget aborts retries mid-cycle.
const DEFAULT_USAGE_REQUEST_TIMEOUT_MS = 10_000;
/** Grace period after the configured provider timeout before peers retry a poll. */
const USAGE_FETCH_LEASE_GRACE_MS = 5_000;
const USAGE_FETCH_WAIT_POLL_MS = 25;
const DEFAULT_OAUTH_REFRESH_TIMEOUT_MS = 10_000;
/** Maximum provider ownership window; expiry recovers a crashed process without indefinite blocking. */
const OAUTH_REFRESH_LEASE_MS = DEFAULT_OAUTH_REFRESH_TIMEOUT_MS + 5_000;

/**
 * Refresh OAuth access tokens this many ms before their stated expiry. The
 * skew exists so callers downstream of {@link AuthStorage} (stream providers,
 * usage probes, web_search) never observe a credential that is expired or
 * about to expire mid-request — there's a single rotation point and everyone
 * downstream trusts the token they receive.
 *
 * Set to 60s: comfortably absorbs request RTT + a clock-skew window without
 * triggering a refresh on every request. Provider token endpoints typically
 * mint access tokens with 30-60min lifetimes, so refreshing 60s early changes
 * the rotation cadence by <4%.
 */
const OAUTH_REFRESH_SKEW_MS = 60_000;
/**
 * Cap on the buffered credential_disabled backlog held while no handler is attached.
 * In practice the backlog is 0–N where N ≈ active providers (≤ ~20). The cap exists so
 * pathological detach-without-reattach loops can't grow memory unboundedly.
 */
const MAX_PENDING_DISABLED_EVENTS = 32;
/**
 * Cap on resolved stored API-key values (raw and unwrapped structured token) retained
 * as redaction inputs. Resolution can run commands and change its answer, so the cache
 * keeps only recent answers instead of every value ever returned.
 */
const MAX_RESOLVED_STORED_API_KEY_SECRETS = 64;
/**
 * Cap on how many times an OAuth resolution may reload the credential store and
 * re-resolve after a failed refresh. Each retry exists to recover from a peer
 * process rotating (or replacing) the row under us, which is a bounded event:
 * the peer either published a usable credential we pick up on the next pass, or
 * it did not. Without a cap, a credential whose disable can never be applied
 * (row replaced by an account switcher, CAS predicate that can never match)
 * makes the recovery path re-issue the same failing token refresh forever.
 */
const MAX_OAUTH_RESOLUTION_RELOADS = 3;

/**
 * How long a locally failed refresh attempt pins its exact (credential id,
 * refresh token) pair as non-replayable. Within this window the memoized
 * failure is rethrown instead of dialing the token endpoint again: after an
 * ambiguous failure (timeout, lost response) the provider may have already
 * consumed the rotating refresh token, and replaying it trips refresh-token
 * reuse detection, which can revoke the whole grant family. A successful
 * rotation changes the token and therefore the key, so recovery after a
 * peer's successful refresh is never blocked by this memo.
 */
const OAUTH_REFRESH_FAILURE_REPLAY_GUARD_MS = 30_000;

/**
 * A refresh result that carries the full authority of the credential that was
 * actually refreshed: rotated tokens plus the identity metadata and MCP
 * binding of the effective (possibly guard-adopted) credential. Callers
 * persist from this shape so an adopted binding or identity is never
 * reconstructed from a stale snapshot.
 */
type RefreshedOAuthCredentials = OAuthCredentials & {
	origin?: string;
	mcpBinding?: MCPOAuthBinding;
	persistedByLease?: boolean;
};

/**
 * Side-table mapping a refresh failure to the refresh token that was actually
 * sent upstream, so failure recovery can distinguish "a peer rotated the row"
 * from "the guard adopted the persisted token and that token failed". Without
 * it, recovery compares the row against the caller's stale snapshot and
 * misreads its own adoption as a peer rotation. A WeakMap is used instead of
 * mutating the thrown object: providers may throw frozen/sealed errors, and
 * writing a property to those would replace the real failure with a TypeError.
 */
const attemptedRefreshTokens = new WeakMap<object, string>();

function tagRefreshAttempt(error: unknown, refreshToken: string): unknown {
	if (error !== null && typeof error === "object") {
		attemptedRefreshTokens.set(error, refreshToken);
	}
	return error;
}

function getAttemptedRefreshToken(error: unknown): string | undefined {
	if (error !== null && typeof error === "object") {
		return attemptedRefreshTokens.get(error);
	}
	return undefined;
}

type UsageCacheEntry<T> = {
	value: T;
	expiresAt: number;
};

/** A provider's refusal to serve usage data for one stored account. */
export interface UsageAccessDenial {
	deniedAt: number;
}

/**
 * The record behind a denial. The account counts as denied only while `token` is its current token and the
 * refusal has not ended. `deniedAt` outlives both: usage fetched before it is never shown again.
 */
export interface UsageRefusal extends UsageAccessDenial {
	/** {@link usageRefusalToken} of the access token the provider refused. */
	token: string;
	/** A later usage response succeeded. */
	ended?: boolean;
}

export interface UsageAccessDenialEntry extends UsageAccessDenial {
	credentialId: number;
	token: string;
}

/** One-way digest that ties a refusal to an access token without storing or sending the token. */
export function usageRefusalToken(accessToken: string | undefined): string {
	return crypto
		.createHash("sha256")
		.update(accessToken ?? "")
		.digest("hex")
		.slice(0, 16);
}

interface UsageCache {
	get<T>(key: string): UsageCacheEntry<T> | undefined;
	getStale<T>(key: string): UsageCacheEntry<T> | undefined;
	set<T>(key: string, entry: UsageCacheEntry<T>): void;
	deletePrefix?(prefix: string): void;
	cleanup?(): void;
}

type UsageCredential = ProviderUsageCredential & { origin?: string };

type UsageRequestDescriptor = {
	provider: Provider;
	credential: UsageCredential;
	baseUrl?: string;
	/** Exact stored row this request was built for, when any. */
	credentialId?: number;
};

// Broker polls and gateway checks may have no model URL. Pin the adapter's destination before refresh or fetch.
function pinUsageDestination(
	provider: UsageProvider,
	credential: AuthCredential,
	request: UsageRequestDescriptor,
	originBoundProvider: boolean,
): boolean {
	if (credential.origin === undefined) return !originBoundProvider;
	const destination = provider.resolveUsageBaseUrl ? provider.resolveUsageBaseUrl(request) : request.baseUrl;
	// Public Copilot OAuth uses GitHub's API for usage, never as an inference authority.
	if (
		request.provider === "github-copilot" &&
		provider.id === "github-copilot" &&
		credential.type === "oauth" &&
		credential.origin === "https://api.githubcopilot.com" &&
		!credential.enterpriseUrl
	) {
		if (request.baseUrl !== undefined && !credentialMatchesOrigin(credential, request.baseUrl)) return false;
		if (destination !== "https://api.github.com") return false;
	} else if (!credentialMatchesOrigin(credential, destination)) return false;
	request.baseUrl = destination;
	return true;
}

export type AuthApiKeyOptions = {
	baseUrl?: string;
	modelId?: string;
	/** Select config registrations owned by one caller (for example a ModelRegistry). */
	owner?: object;
	/**
	 * Caller's cancel signal. Threaded into any broker-bound OAuth refresh so
	 * `ESC` / request abort actually kills a hung broker fetch instead of
	 * stranding the caller for `timeoutMs * (maxRetries + 1)`.
	 */
	signal?: AbortSignal;
	/** Pin selection to one stored credential instead of using round-robin/ranking. */
	credentialSelector?: AuthCredentialSelector;
	/** Prefer one stored OAuth credential while preserving quota-triggered fallback. */
	preferredCredentialSelector?: AuthCredentialSelector;
};
export type AuthCredentialSelectorKind = "id" | "email" | "account" | "project" | "org";

export interface AuthCredentialSelector {
	kind: AuthCredentialSelectorKind;
	value: string;
}

export type RuntimeCredentialHandoff =
	| { kind: "api_key"; provider: string; apiKey: string }
	| { kind: "credential_selector"; provider: string; selector: AuthCredentialSelector }
	| { kind: "preferred_credential_selector"; provider: string; selector: AuthCredentialSelector };

/**
 * Whether an OAuth credential belongs to the organization named by an `org:`
 * selector value: the organization id, or its display name (case-insensitive).
 */
export function oauthCredentialMatchesOrganization(
	credential: Pick<OAuthCredentials, "organizationId" | "organizationName">,
	value: string,
): boolean {
	const wanted = value.trim().toLowerCase();
	if (wanted.length === 0) return false;
	return (
		credential.organizationId?.trim().toLowerCase() === wanted ||
		credential.organizationName?.trim().toLowerCase() === wanted
	);
}

/**
 * The items an `org:` selector designates. An exact organization-id match wins
 * over display-name matches, because names are not unique: two organizations
 * can share a name, and a name can equal another organization's id. Callers
 * must treat more than one result as ambiguous rather than picking one.
 */
export function selectOrganizationMatches<T>(
	items: readonly T[],
	value: string,
	organizationOf: (item: T) => Pick<OAuthCredentials, "organizationId" | "organizationName"> | undefined,
): T[] {
	const wanted = value.trim().toLowerCase();
	const matches = items.filter(item => {
		const organization = organizationOf(item);
		return organization !== undefined && oauthCredentialMatchesOrganization(organization, wanted);
	});
	const exact = matches.filter(item => organizationOf(item)?.organizationId?.trim().toLowerCase() === wanted);
	return exact.length > 0 ? exact : matches;
}

/**
 * Human-facing identity of a stored OAuth credential. The organization name is
 * appended because one account (same email) can hold one credential per
 * organization.
 */
export function formatOAuthIdentityLabel(
	credential: Pick<OAuthCredentials, "email" | "accountId" | "projectId" | "organizationName">,
): string | null {
	const base = credential.email ?? credential.accountId ?? credential.projectId ?? null;
	const organization = credential.organizationName?.trim();
	if (!organization) return base;
	return base ? `${base} (${organization})` : organization;
}

type OAuthResolutionResult = { apiKey: string; credential: OAuthCredential; credentialRowId: number };

/** Identity captured alongside the provider-adapted key, never re-read from a mutable row. */
export interface ResolvedOAuthCredential {
	provider: string;
	apiKey: string;
	id: number;
	access: string;
}

/**
 * Refreshed OAuth access plus identity metadata returned by
 * {@link AuthStorage.getOAuthAccess}. Callers that authenticate via a bearer
 * AND need the credential's identity (OpenAI code backend `chatgpt-account-id`, Google
 * `projectId`, GitHub `enterpriseUrl`, Kiro `profileArn`) consume this shape directly; the
 * refresh slot is deliberately omitted because rotating refresh tokens never
 * leave {@link AuthStorage}.
 */
export interface OAuthAccess {
	accessToken: string;
	accountId?: string;
	email?: string;
	projectId?: string;
	enterpriseUrl?: string;
	profileArn?: string;
}
export interface InvalidateCredentialMatchingOptions {
	signal?: AbortSignal;
	sessionId?: string;
	owner?: object;
}

export type RefreshRejectedOAuthCredentialOptions = AuthApiKeyOptions & {
	sessionId?: string;
	/** Optional row identity and snapshot of the rejected token to avoid apiKey mismatch.
	 * When provided, refresh is attempted only if the stored row still holds the same access token.
	 */
	rejectedCredentialId?: { id: number; access: string };
};

function isAbortSignalOption(
	value: InvalidateCredentialMatchingOptions | AbortSignal | undefined,
): value is AbortSignal {
	return typeof value === "object" && value !== null && "aborted" in value && "addEventListener" in value;
}

const HEALTH_CACHE_PREFIX = "account_health:v1:local:row:";
const SOURCE_HEALTH_CACHE_PREFIX = "account_health:v1:source:";
const SOURCE_USAGE_CACHE_PREFIX = "account_usage:v1:source:";
const PRESENTATION_RETENTION_MS = 24 * 60 * 60_000;
/** Outlasts every report from before a refusal: those stay displayable for a day after their own TTL. */
export const USAGE_REFUSAL_RETENTION_MS = PRESENTATION_RETENTION_MS + 2 * USAGE_REPORT_TTL_MS;

function safeUsageReport(report: UsageReport): SafeUsageReport {
	const { raw: _raw, ...safe } = report;
	return safe;
}

function isUsageReportValue(value: unknown): value is UsageReport {
	if (typeof value !== "object" || value === null) return false;
	const report = value as Partial<UsageReport>;
	return typeof report.provider === "string" && typeof report.fetchedAt === "number" && Array.isArray(report.limits);
}

/** Persist the same projection `safeUsageReport` already returns to readers. */
function persistedUsageCacheValue<T>(value: T): T {
	if (Array.isArray(value)) return value.map(item => persistedUsageCacheValue(item)) as T;
	if (isUsageReportValue(value)) return safeUsageReport(value) as T;
	return value;
}

function scrubHealthReason(reason: unknown, secrets: readonly string[] = []): string {
	let value = (reason instanceof Error ? reason.message : String(reason)).replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "");
	for (const secret of secrets) {
		if (secret.length > 0) {
			value = value.split(secret).join("[redacted]");
			const escaped = [...secret].map(char => char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
			value = value.replace(new RegExp(escaped.join("\\s*"), "gu"), "[redacted]");
		}
	}
	value = value.replace(/bearer\s+[^\s,;]+/gi, "Bearer [redacted]");
	value = value.replace(/(api[_-]?key|token|secret|authorization)[=:]\s*[^\s,;]+/gi, "$1=[redacted]");
	value = value
		.replace(/[\x00-\x1f\x7f-\x9f]+/gu, " ")
		.replace(/[\r\n\t ]+/g, " ")
		.trim();
	if (value.length > 256) value = `${value.slice(0, 253)}...`;
	return value || "credential check failed";
}

/** Read optional broker error detail without allowing hostile objects to escape classification. */
/** @internal Tested directly because hostile accessors must preserve the original error identity. */
export function readBrokerErrorBody(error: unknown): string | undefined {
	if (error === null || (typeof error !== "object" && typeof error !== "function")) return undefined;
	try {
		if (!("body" in error)) return undefined;
		const body = (error as { body?: unknown }).body;
		return typeof body === "string" ? body : undefined;
	} catch {
		// Preserve the original provider error and its terminal behavior. A proxy or
		// throwing accessor is untrusted provider data, not a reason to replace the
		// refresh failure with an inspection error.
		throw error;
	}
}

function resolveDefaultRankingStrategy(provider: Provider): CredentialRankingStrategy | undefined {
	return DEFAULT_RANKING_STRATEGIES.get(provider);
}

function parseUsageCacheEntry<T>(raw: string): UsageCacheEntry<T> | undefined {
	try {
		const parsed = JSON.parse(raw) as { value?: T; expiresAt?: unknown };
		const expiresAt = typeof parsed.expiresAt === "number" ? parsed.expiresAt : undefined;
		if (!expiresAt || !Number.isFinite(expiresAt)) return undefined;
		return { value: parsed.value as T, expiresAt };
	} catch {
		return undefined;
	}
}

/**
 * Race `promise` against `signal`, rejecting only this caller when the signal
 * fires. The underlying promise keeps running so other awaiters on the same
 * single-flight fetch aren't punished by a peer's cancel.
 */
function raceUsageWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("usage fetch aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			signal.removeEventListener("abort", onAbort);
			reject(new Error("usage fetch aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			value => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			err => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

/**
 * Distinguish an internal deadline from a caller-owned cancellation.
 *
 * `AbortSignal.timeout(...)` (and `AbortSignal.any([...])` when the timeout leg
 * fires) aborts with a `TimeoutError` reason, whereas a caller's
 * `AbortController.abort()` surfaces an `AbortError` (or a custom reason). The
 * probe callers (`#checkCredentialHealth`, `#fetchUsageUncached`) pass a
 * timeout-derived signal: a refresh cut short by that internal deadline is a
 * genuine failure — the rotating refresh token may already have been consumed
 * upstream — and MUST update the replay guard. Only a true caller cancellation
 * may skip the guard update.
 */
function isTimeoutAbort(signal: AbortSignal): boolean {
	const reason: unknown = signal.reason;
	return (
		typeof reason === "object" &&
		reason !== null &&
		"name" in reason &&
		(reason as { name?: unknown }).name === "TimeoutError"
	);
}

function raceCredentialRefreshWithSignal<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
	message = "credential refresh aborted",
): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error(message));
	const abort = Promise.withResolvers<never>();
	const onAbort = (): void => abort.reject(new Error(message));
	signal.addEventListener("abort", onAbort, { once: true });
	return Promise.race([promise, abort.promise]).finally(() => {
		signal.removeEventListener("abort", onAbort);
	});
}

function oauthNonTokenFieldsEqual(left: OAuthCredential, right: OAuthCredential): boolean {
	return (
		left.accountId === right.accountId &&
		left.email === right.email &&
		left.projectId === right.projectId &&
		left.enterpriseUrl === right.enterpriseUrl &&
		left.profileArn === right.profileArn &&
		left.organizationId === right.organizationId &&
		left.organizationName === right.organizationName &&
		left.origin === right.origin &&
		left.mcpBinding?.resourceOrigin === right.mcpBinding?.resourceOrigin &&
		left.mcpBinding?.tokenEndpoint === right.mcpBinding?.tokenEndpoint
	);
}

function authCredentialEquals(left: AuthCredential, right: AuthCredential): boolean {
	if (left.type !== right.type) return false;
	if (left.type === "api_key") {
		return right.type === "api_key" && left.key === right.key && left.origin === right.origin;
	}
	if (right.type !== "oauth") return false;
	return (
		left.access === right.access &&
		left.refresh === right.refresh &&
		left.expires === right.expires &&
		oauthNonTokenFieldsEqual(left, right)
	);
}

function parseStructuredOAuthKey(
	apiKey: string,
): { token: string; projectId?: string; profileArn?: string } | undefined {
	if (!apiKey.startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(apiKey) as { token?: unknown; projectId?: unknown; profileArn?: unknown };
		if (typeof parsed.token !== "string") return undefined;
		return {
			token: parsed.token,
			projectId: typeof parsed.projectId === "string" ? parsed.projectId : undefined,
			profileArn: typeof parsed.profileArn === "string" ? parsed.profileArn : undefined,
		};
	} catch {
		return undefined;
	}
}

// Identity keys decode token claims and evidence is computed on hot catalog paths. Key the memo by every
// field that can feed the identity so an in-place credential mutation can never reuse a stale result.
const OAUTH_IDENTITY_MEMO_LIMIT = 256;
const oauthIdentityMemo = new Map<string, string | null>();

function resolveMemoizedOAuthIdentityKey(provider: string, credential: OAuthCredential): string | null {
	const memoKey = [
		provider,
		credential.accountId ?? "",
		credential.email ?? "",
		credential.projectId ?? "",
		credential.enterpriseUrl ?? "",
		credential.profileArn ?? "",
		credential.organizationId ?? "",
		credential.access,
		credential.refresh,
	].join("\u0000");
	const cached = oauthIdentityMemo.get(memoKey);
	if (cached !== undefined) return cached;
	const identityKey = resolveCredentialIdentityKey(provider, credential);
	if (oauthIdentityMemo.size >= OAUTH_IDENTITY_MEMO_LIMIT) oauthIdentityMemo.clear();
	oauthIdentityMemo.set(memoKey, identityKey);
	return identityKey;
}

function isOAuthTokenRotationOnly(provider: string, left: StoredCredential[], right: StoredCredential[]): boolean {
	if (left.length !== right.length || left.length === 0) return false;
	for (let index = 0; index < left.length; index += 1) {
		const leftEntry = left[index];
		const rightEntry = right[index];
		if (!leftEntry || !rightEntry || leftEntry.id !== rightEntry.id) return false;
		if (authCredentialEquals(leftEntry.credential, rightEntry.credential)) continue;
		const previous = leftEntry.credential;
		const next = rightEntry.credential;
		if (previous.type !== "oauth" || next.type !== "oauth" || !oauthNonTokenFieldsEqual(previous, next)) return false;
		const identityKey = resolveMemoizedOAuthIdentityKey(provider, previous);
		if (!identityKey || identityKey !== resolveMemoizedOAuthIdentityKey(provider, next)) return false;
	}
	return true;
}

function storedCredentialArraysEqual(left: StoredCredential[], right: StoredCredential[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index += 1) {
		const leftEntry = left[index];
		const rightEntry = right[index];
		if (!leftEntry || !rightEntry) return false;
		if (leftEntry.id !== rightEntry.id) return false;
		if (!authCredentialEquals(leftEntry.credential, rightEntry.credential)) return false;
	}
	return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Usage Cache (backed by AuthCredentialStore)
// ─────────────────────────────────────────────────────────────────────────────

class AuthStorageUsageCache implements UsageCache {
	constructor(private store: AuthCredentialStore) {}

	get<T>(key: string): UsageCacheEntry<T> | undefined {
		const raw = this.store.getCache(`${USAGE_CACHE_PREFIX}${key}`);
		if (!raw) return undefined;
		return parseUsageCacheEntry<T>(raw);
	}

	getStale<T>(key: string): UsageCacheEntry<T> | undefined {
		const raw = this.store.getCache(`${USAGE_CACHE_PREFIX}${key}`, { includeExpired: true });
		if (!raw) return undefined;
		return parseUsageCacheEntry<T>(raw);
	}

	set<T>(key: string, entry: UsageCacheEntry<T>): void {
		const value = persistedUsageCacheValue(entry.value);
		const payload = JSON.stringify({ value, expiresAt: entry.expiresAt });
		const durableExpiresAt =
			entry.value === null ? entry.expiresAt : Math.max(entry.expiresAt, Date.now() + USAGE_LAST_GOOD_RETENTION_MS);
		// The payload holds the exact expiry; the row must not vanish before it.
		this.store.setCache(`${USAGE_CACHE_PREFIX}${key}`, payload, Math.ceil(durableExpiresAt / 1000));
	}

	deletePrefix(prefix: string): void {
		this.store.deleteCachePrefix?.(`${USAGE_CACHE_PREFIX}${prefix}`);
	}

	cleanup(): void {
		this.store.cleanExpiredCache();
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// In-memory representation
// ─────────────────────────────────────────────────────────────────────────────

type StoredCredential = { id: number; credential: AuthCredential; revision?: number };
type IndexedStoredCredential<T extends AuthCredential = AuthCredential> = {
	id: number;
	credential: T;
	index: number;
	revision?: number;
};
type OAuthCredentialSelection = IndexedStoredCredential<OAuthCredential>;
type ConfigApiKeyRegistration = { apiKey: string; envSourced: boolean; order: number };
type ConfigApiKeyOwnerFork = {
	registrations: Map<string, ConfigApiKeyRegistration>;
	providerGenerations: Map<string, number>;
	fallbackGeneration: number;
	nextRegistrationOrder: number;
};

// ─────────────────────────────────────────────────────────────────────────────
// AuthStorage Class
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Credential storage backed by an AuthCredentialStore.
 * Reads from storage on reload(), manages round-robin credential selection,
 * usage limit tracking, and OAuth token refresh.
 */
/** Tier names that denote a model family rather than a plan or quota tier. */
const MODEL_FAMILY_TIERS: ReadonlySet<string> = new Set(["opus", "sonnet", "haiku"]);

/** Why a stored credential was temporarily paused. */
export type CredentialBackoffCause = "usage_limit" | "credential_rejection" | "auth_failure" | "refresh_failure";

/** A recorded temporary backoff; `modelId` scopes it to one model or model family. */
interface CredentialBackoffEntry {
	untilMs: number;
	modelId?: string;
	cause: CredentialBackoffCause;
}

/** Public view of one row's live backoff for a requested model. */
export interface CredentialBackoffStatus {
	untilMs: number;
	/** True only when every live block that applies is a recorded usage limit. */
	usageLimit: boolean;
}

export class AuthStorage {
	static readonly #defaultBackoffMs = 60_000; // Default backoff when no reset time available

	/** Provider -> credentials cache, populated from store on reload(). */
	#data: Map<string, StoredCredential[]> = new Map();
	/**
	 * Providers whose persisted models.yml configuration combined with an existing originless
	 * credential at startup makes that credential's historical origin ambiguous (#8202). Their
	 * originless rows fail closed until explicitly rebound to an origin.
	 */
	#originBoundProviders = new Set<string>();
	/** Configured endpoint-owned providers whose originless credentials are quarantined. */
	#endpointOwnedProviders = new Set<string>();
	#runtimeOverrides: Map<string, string> = new Map();
	#persistedCredentialsRequired = false;
	#persistedCredentialProvider: string | undefined;
	#persistedCredentialRowId: number | undefined;
	#inheritedRuntimeAuthProviders = new Set<string>();
	#inheritedRuntimeApiKeyProviders = new Set<string>();
	#configOverrides: Map<string, string> = new Map();
	/** Effective config override registrations, including owner-scoped model registries. */
	#configOverrideRegistrations: Map<string, Map<object, ConfigApiKeyRegistration>> = new Map();
	#configOwnerForks: Map<object, ConfigApiKeyOwnerFork> = new Map();
	#disposedConfigOwnerForks = new WeakSet<object>();
	#unownedConfigOverrides: Map<string, ConfigApiKeyRegistration> = new Map();
	#configOverrideOrder = 0;
	/**
	 * Providers whose config override was resolved from a models.yml `apiKeyEnv`
	 * indirection rather than a literal `apiKey` pin. An env pointer is not a
	 * pinned secret: the pointed-to value (shell env, trusted env files) can go
	 * stale silently, and the 401 rotation machinery cannot repair it. A stored
	 * api_key credential from `auth login` therefore outranks it.
	 */
	#configOverrideEnvSourced: Set<string> = new Set();
	#runtimeCredentialSelectors: Map<string, AuthCredentialSelector> = new Map();
	/** Soft runtime credential preference per provider; quota failures may rotate away from it. */
	#runtimePreferredCredentialSelectors: Map<string, AuthCredentialSelector> = new Map();
	/** Persisted ordered soft credential preferences per provider; usage caps and quota failures move past entries. */
	#configuredCredentialPreferences: Map<string, readonly ConfiguredCredentialPreference[]> = new Map();
	/** Providers already warned that their preference list names one stored row twice. */
	#warnedDuplicateCredentialPreferences = new Set<string>();
	/** Credential selectors explicitly attached to a credential session scope. */
	#sessionCredentialSelectors: Map<string, Map<string, AuthCredentialSelector>> = new Map();
	/** Explicit AUTO masks suppress both scoped and process-global selectors for a scope/provider. */
	#sessionCredentialAutoMasks: Map<string, Set<string>> = new Map();
	/** Hard-pin failures that must remain unavailable until an explicit user choice. */
	#sessionCredentialUnavailable: Map<string, Map<string, AuthCredentialSelector>> = new Map();
	/** Reference counts for sessions sharing one credential scope (top-level + subagents). */
	#credentialScopeLeases: Map<string, number> = new Map();
	/** Tracks next credential index per provider:type key for round-robin distribution (non-session use). */
	#providerRoundRobinIndex: Map<string, number> = new Map();
	/** Tracks the last used credential per provider for a session (used for rate-limit switching). */
	#sessionLastCredential: Map<string, Map<string, { type: AuthCredential["type"]; index: number }>> = new Map();
	/** Tracks the last successful API-key resolution, including non-persisted fallback evidence. */
	#sessionApiKeyResolutions: Map<
		string,
		Map<string, { rowId: number | undefined; baseUrl?: string; modelId?: string; switchGeneration: number }>
	> = new Map();
	/** Explicit soft switches, independent of automatic routing and token rotation. */
	#sessionCredentialSwitchGenerations = new Map<string, Map<string, number>>();
	/** Maps provider:type -> credentialIndex -> blockedUntilMs for temporary backoff. */
	#credentialBackoff: Map<string, Map<number, CredentialBackoffEntry[]>> = new Map();
	#usageProviderResolver?: (provider: Provider) => UsageProvider | undefined;
	#rankingStrategyResolver?: (provider: Provider) => CredentialRankingStrategy | undefined;
	#usageCache: UsageCache;
	#usageRequestInFlight: Map<string, Promise<UsageReport | null>> = new Map();
	#usageReportsInFlight: Map<string, Promise<UsageReport[] | null>> = new Map();
	#usageFetch: typeof fetch;
	#usageRequestTimeoutMs: number;
	#usageFetchLeaseMs: number;
	#credentialRankingMode: CredentialRankingMode = "balanced";
	#usageProbeMode: UsageProbeMode = "network";
	#usageLogger?: UsageLogger;
	#fallbackResolver?: (provider: string) => string | undefined;
	#ownedFallbackResolvers: Map<object, (provider: string) => string | undefined> = new Map();
	#ownerProviderGenerations = new WeakMap<object, Map<string, number>>();
	#ownerFallbackGenerations = new WeakMap<object, number>();
	#observedConfigOwners = new WeakSet<object>();
	#sharedProviderGenerations = new Map<string, number>();
	#sharedProviderConfigurationGenerations = new Map<string, number>();
	#fallbackGeneration = 0;
	#store: AuthCredentialStore;
	#configValueResolver: (config: string, cacheScope?: string, provider?: string) => Promise<string | undefined>;
	#resolvedStoredApiKeyValues: Map<string, Map<string, { fingerprint: string; usable: boolean }>> = new Map();
	/** Recent values resolved from stored API-key references, bounded by MAX_RESOLVED_STORED_API_KEY_SECRETS. */
	#resolvedStoredApiKeySecrets = new Map<string, { storageProvider: string; reference: string; secret: string }>();
	#storedApiKeyResolutionInFlight: Map<string, Map<string, Promise<string | undefined>>> = new Map();
	#refreshOAuthCredentialOverride?: AuthStorageOptions["refreshOAuthCredential"];
	#fetchUsageReportsOverride?: AuthStorageOptions["fetchUsageReports"];
	#fetchUsageReportsForProviderOverride?: AuthStorageOptions["fetchUsageReportsForProvider"];
	#sourceLabel?: string;
	#credentialStoreIdentity?: string;
	#hideBrokerLocalProviders = false;
	#credentialDisabledListeners: Set<(event: CredentialDisabledEvent) => void | Promise<void>> = new Set();
	/**
	 * Buffer for credential_disabled events fired while no listener is subscribed.
	 * Drained (in insertion order) to the first listener that triggers the empty→non-empty
	 * transition via {@link AuthStorage.onCredentialDisabled}. Bounded at
	 * {@link MAX_PENDING_DISABLED_EVENTS}; oldest entries are dropped to keep memory predictable
	 * if a long-lived AuthStorage somehow accumulates a backlog (provider count is naturally small,
	 * but a process that runs without subscribers for a long time shouldn't grow this unboundedly).
	 */
	#pendingDisabledEvents: CredentialDisabledEvent[] = [];
	#oauthWarningListeners: Set<(event: OAuthWarningEvent) => void | Promise<void>> = new Set();
	/**
	 * Buffer for OAuth warning events fired while no listener is subscribed.
	 * Drained (in insertion order) to the first listener that triggers the empty→non-empty
	 * transition via {@link AuthStorage.onOAuthWarning}. Bounded at
	 * {@link MAX_PENDING_OAUTH_WARNING_EVENTS}; oldest entries are dropped to keep memory predictable.
	 */
	#pendingOAuthWarningEvents: OAuthWarningEvent[] = [];
	#generation = 1;
	#providerGenerations = new Map<string, number>();
	#providerConfigurationGenerations = new Map<string, number>();
	#providerOAuthRefreshGenerations = new Map<string, number>();
	/** Recent access tokens replaced by same-account rotation, keyed by storage provider and row id. */
	#rotatedOAuthAccessTokens = new Map<string, string[]>();
	#generationListeners: Set<(generation: number) => void> = new Set();
	#oauthRefreshInFlight: Map<number, Promise<AuthCredentialSnapshotEntry>> = new Map();
	#oauthCredentialRefreshInFlight: Map<number, Promise<RefreshedOAuthCredentials>> = new Map();
	#oauthRefreshLeaseHolders = new Map<number, { lease: OAuthRefreshLease; count: number; marked: boolean }>();

	#markActiveRejectedRefresh(id: number): void {
		const active = this.#oauthRefreshLeaseHolders.get(id);
		if (!active || active.marked) return;
		this.#store.markRejectedOAuthRefreshAttempt?.(active.lease);
		active.marked = true;
	}
	/**
	 * Locally failed refresh attempts keyed by `${credentialId}:${refreshToken}`.
	 * See {@link OAUTH_REFRESH_FAILURE_REPLAY_GUARD_MS}.
	 */
	#recentOAuthRefreshFailures = new Map<string, { expiresAt: number; error: unknown }>();
	/**
	 * Access tokens a provider rejected before their local expiry, keyed by row id.
	 * Set only for the duration of {@link AuthStorage.refreshRejectedOAuthCredential};
	 * a selection whose row still holds that exact token treats it as expired.
	 */
	#rejectedOAuthAccessTokens = new Map<number, string>();
	#oauthResolutionCapture = new AsyncLocalStorage<{ credential?: ResolvedOAuthCredential }>();
	#oauthRefreshLeaseOwner = crypto.randomUUID();

	#closed = false;

	constructor(store: AuthCredentialStore, options: AuthStorageOptions = {}) {
		this.#store = store;
		store.onSnapshotChanged?.(() => {
			this.#reloadCredentialRowsFromStore();
			void this.reload();
		});
		this.#configValueResolver = options.configValueResolver ?? defaultConfigValueResolver;
		this.#usageProviderResolver = options.usageProviderResolver ?? resolveDefaultUsageProvider;
		this.#rankingStrategyResolver = options.rankingStrategyResolver ?? resolveDefaultRankingStrategy;
		this.#usageCache = new AuthStorageUsageCache(this.#store);
		this.#usageFetch = options.usageFetch ?? fetch;
		this.#usageRequestTimeoutMs = options.usageRequestTimeoutMs ?? DEFAULT_USAGE_REQUEST_TIMEOUT_MS;
		const usageTimeoutForLease =
			typeof this.#usageRequestTimeoutMs === "number" &&
			Number.isFinite(this.#usageRequestTimeoutMs) &&
			this.#usageRequestTimeoutMs > 0
				? this.#usageRequestTimeoutMs
				: DEFAULT_USAGE_REQUEST_TIMEOUT_MS;
		this.#usageFetchLeaseMs = usageTimeoutForLease + USAGE_FETCH_LEASE_GRACE_MS;
		this.#credentialRankingMode = options.credentialRankingMode ?? "balanced";
		for (const [provider, preferences] of Object.entries(options.credentialPreferences ?? {})) {
			if (preferences.length > 0) {
				this.#configuredCredentialPreferences.set(resolveOAuthStorageProvider(provider), preferences);
			}
		}
		this.#refreshOAuthCredentialOverride = options.refreshOAuthCredential;
		this.#fetchUsageReportsOverride = options.fetchUsageReports;
		this.#fetchUsageReportsForProviderOverride = options.fetchUsageReportsForProvider;
		this.#sourceLabel = options.sourceLabel;
		this.#credentialStoreIdentity = options.credentialStoreIdentity;
		if (options.onCredentialDisabled) {
			// Constructor-registered subscribers are permanent for this AuthStorage's lifetime;
			// the unsubscribe handle is intentionally discarded.
			this.onCredentialDisabled(options.onCredentialDisabled);
		}
		this.#usageLogger =
			options.usageLogger ??
			({
				debug: (message, meta) => logger.debug(message, meta),
				warn: (message, meta) => logger.warn(message, meta),
			} satisfies UsageLogger);
	}

	/** Opaque identity of the active credential store authority, when supplied by discovery. */
	get credentialStoreIdentity(): string | undefined {
		return this.#credentialStoreIdentity;
	}

	/** Broker servers hide client-local fallback rows persisted in a shared agent.db. */
	hideBrokerLocalProviders(): void {
		this.#hideBrokerLocalProviders = true;
		for (const provider of [...this.#data.keys()]) {
			if (this.#store.isBrokerLocalOnlyProvider?.(provider)) this.#setStoredCredentials(provider, []);
		}
	}

	/** Select whether credential selection may probe provider usage endpoints. */
	setUsageProbeMode(mode: UsageProbeMode): void {
		this.#usageProbeMode = mode;
	}

	/**
	 * Create an AuthStorage instance backed by a AuthCredentialStore.
	 * Convenience factory for standalone use (e.g., pi-ai CLI).
	 * @param dbPath - Path to SQLite database
	 */
	static async create(dbPath: string, options: AuthStorageOptions = {}): Promise<AuthStorage> {
		const store = await SqliteAuthCredentialStore.open(dbPath);
		const storage = new AuthStorage(store, options);
		await storage.reload();
		return storage;
	}

	/**
	 * Close the underlying credential store.
	 *
	 * After calling this, the instance must not be reused.
	 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#credentialScopeLeases.clear();
		this.#sessionCredentialSelectors.clear();
		this.#sessionCredentialAutoMasks.clear();
		this.#sessionCredentialUnavailable.clear();
		this.#sessionLastCredential.clear();
		this.#sessionApiKeyResolutions.clear();
		this.#sessionCredentialSwitchGenerations.clear();
		this.#store.close();
	}

	getGeneration(): number {
		return this.#generation;
	}
	getCache(key: string, options?: { includeExpired?: boolean }): string | null {
		return this.#store.getCache(key, options);
	}
	setCache(key: string, value: string, expiresAtSec: number): void {
		this.#store.setCache(key, value, expiresAtSec);
	}
	allocateMonotonicSequence(key: string, expiresAtSec: number): number {
		return this.#store.allocateMonotonicSequence(key, expiresAtSec);
	}
	/**
	 * Durable identity of the broker database, stable across restarts and replaced with a new database.
	 * Built-in SQLite stores allocate it in their own table. Sequence-only custom stores remain valid
	 * broker databases: the identity is recorded in the store's persistent cache, and only a store
	 * that cannot persist it is rejected, before the server binds a listener.
	 */
	getOrCreateBrokerIncarnation(): string {
		const allocate = this.#store.getOrCreateBrokerIncarnation;
		if (allocate) return allocate.call(this.#store);
		const cached = this.getCache(BROKER_INCARNATION_CACHE_KEY);
		if (cached) return cached;
		const created = crypto.randomUUID();
		this.setCache(BROKER_INCARNATION_CACHE_KEY, created, Math.floor(Date.now() / 1000) + BROKER_INCARNATION_TTL_S);
		if (this.getCache(BROKER_INCARNATION_CACHE_KEY) === created) return created;
		throw new Error(
			"Auth broker storage must persist a durable broker incarnation: implement getOrCreateBrokerIncarnation() or a getCache/setCache slot that survives restarts. See docs/auth-broker-gateway.md.",
		);
	}
	isBrokerLocalOnlyProvider(provider: string): boolean {
		return this.#store.isBrokerLocalOnlyProvider?.(provider) ?? false;
	}
	getProviderConfigurationGeneration(provider: string, owner?: object): number {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (!owner) return this.#getProviderConfigurationGeneration(storageProvider) + this.#fallbackGeneration;
		this.#observedConfigOwners.add(owner);
		return (
			this.#getSharedProviderConfigurationGeneration(storageProvider) +
			this.#getOwnerProviderGeneration(owner, storageProvider) +
			this.#getOwnerFallbackGeneration(owner)
		);
	}
	getProviderOAuthRefreshGeneration(provider: string): number {
		return this.#providerOAuthRefreshGenerations.get(resolveOAuthStorageProvider(provider)) ?? 0;
	}
	#getProviderGeneration(provider: string): number {
		return this.#providerGenerations.get(resolveOAuthStorageProvider(provider)) ?? 1;
	}
	#getProviderConfigurationGeneration(provider: string): number {
		return this.#providerConfigurationGenerations.get(resolveOAuthStorageProvider(provider)) ?? 1;
	}
	#getSharedProviderGeneration(provider: string): number {
		return this.#sharedProviderGenerations.get(resolveOAuthStorageProvider(provider)) ?? 1;
	}
	#getSharedProviderConfigurationGeneration(provider: string): number {
		return this.#sharedProviderConfigurationGenerations.get(resolveOAuthStorageProvider(provider)) ?? 1;
	}
	#getOwnerProviderGeneration(owner: object, provider: string): number {
		const storageProvider = resolveOAuthStorageProvider(provider);
		return (
			this.#configOwnerForks.get(owner)?.providerGenerations.get(storageProvider) ??
			this.#ownerProviderGenerations.get(owner)?.get(storageProvider) ??
			0
		);
	}
	#getOwnerFallbackGeneration(owner: object): number {
		return this.#configOwnerForks.get(owner)?.fallbackGeneration ?? this.#ownerFallbackGenerations.get(owner) ?? 0;
	}
	#bumpOwnerProviderGeneration(owner: object, provider: string): void {
		const key = resolveOAuthStorageProvider(provider);
		const fork = this.#configOwnerForks.get(owner);
		const generations = fork?.providerGenerations ?? this.#ownerProviderGenerations.get(owner) ?? new Map();
		generations.set(key, (generations.get(key) ?? 0) + 1);
		this.#observedConfigOwners.add(owner);
		if (!fork) this.#ownerProviderGenerations.set(owner, generations);
	}
	#bumpOwnerFallbackGeneration(owner: object): void {
		const fork = this.#configOwnerForks.get(owner);
		if (fork) fork.fallbackGeneration += 1;
		else this.#ownerFallbackGenerations.set(owner, this.#getOwnerFallbackGeneration(owner) + 1);
	}
	#configOverrideRegistration(provider: string, owner?: object): ConfigApiKeyRegistration | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (owner) {
			this.#observedConfigOwners.add(owner);
			const fork = this.#configOwnerForks.get(owner);
			if (fork) return fork.registrations.get(storageProvider);
			if (this.#disposedConfigOwnerForks.has(owner)) return undefined;
			return (
				this.#configOverrideRegistrations.get(storageProvider)?.get(owner) ??
				this.#unownedConfigOverrides.get(storageProvider)
			);
		}
		const apiKey = this.#configOverrides.get(storageProvider);
		return apiKey === undefined
			? undefined
			: { apiKey, envSourced: this.#configOverrideEnvSourced.has(storageProvider), order: 0 };
	}
	#hasConfigOverride(provider: string, owner?: object): boolean {
		return this.#configOverrideRegistration(provider, owner) !== undefined;
	}
	/**
	 * Return provider-specific discovery evidence. `stagedConfigApiKey` lets a read-only
	 * config candidate derive the same fingerprint before its owner-scoped override is published.
	 */
	getProviderEvidenceGeneration(
		provider: string,
		resolvedApiKey?: string,
		owner?: object,
		stagedConfigApiKey?: { apiKey: string },
	): string {
		const storageProvider = resolveOAuthStorageProvider(provider);
		provider = storageProvider;
		const configOverride = stagedConfigApiKey ?? this.#configOverrideRegistration(storageProvider, owner);
		const ownerGeneration = owner ? this.#getOwnerProviderGeneration(owner, storageProvider) : 0;
		const ownerFallbackGeneration = owner ? this.#getOwnerFallbackGeneration(owner) : this.#fallbackGeneration;
		const generation = owner
			? this.#getSharedProviderGeneration(storageProvider) + ownerGeneration + ownerFallbackGeneration
			: this.#getProviderGeneration(storageProvider) + this.#fallbackGeneration;
		const forkGenerationFingerprint =
			ownerGeneration || ownerFallbackGeneration ? `\u0000${ownerGeneration}\u0000${ownerFallbackGeneration}` : "";
		const runtimeOverride = this.#runtimeOverrides.get(storageProvider);
		const environmentOverride = runtimeOverride || configOverride?.apiKey ? undefined : getEnvApiKey(storageProvider);
		// Discovery callers may fingerprint the provider before resolving its
		// already-effective override or environment key, then pass that resolved
		// key on the live path. Use the same effective key for the omitted form
		// so both paths share one credential-sensitive generation.
		const evidenceApiKey =
			resolvedApiKey ?? (runtimeOverride || configOverride?.apiKey || environmentOverride || undefined);
		const storedLiteral =
			evidenceApiKey === undefined || this.#runtimeOverrides.has(storageProvider) || configOverride !== undefined
				? undefined
				: this.#getCredentialsForProvider(storageProvider).find(
						(credential): credential is Extract<AuthCredential, { type: "api_key" }> =>
							credential.type === "api_key" &&
							credential.key === evidenceApiKey &&
							!credential.key.startsWith("!") &&
							process.env[credential.key] === undefined,
					);
		if (storedLiteral) {
			return crypto
				.createHash("sha256")
				.update(
					`${generation}\u0000stored-literal\u0000${storageProvider}\u0000${storedLiteral.key}${forkGenerationFingerprint}`,
				)
				.digest("hex");
		}
		let selectedCredential: ({ index: number } & StoredCredential) | undefined;
		try {
			selectedCredential = this.#resolveSelectedStoredCredential(provider, owner ? { owner } : undefined, undefined);
		} catch {
			return crypto
				.createHash("sha256")
				.update(`${generation}${forkGenerationFingerprint}\u0000unavailable-selector`)
				.digest("hex");
		}
		const storedEntries: StoredCredential[] = selectedCredential
			? [selectedCredential]
			: this.#getStoredCredentials(provider);
		const credentials = storedEntries.map(entry => entry.credential);
		const hasApiKey = credentials.some(credential => credential.type === "api_key");
		const hasUsableOAuth = credentials.some(
			credential =>
				credential.type === "oauth" && Number.isFinite(credential.expires) && credential.expires > Date.now(),
		);
		const effectiveEnvKey =
			runtimeOverride || configOverride?.apiKey || hasApiKey || hasUsableOAuth ? undefined : getEnvApiKey(provider);
		const storedApiKeyFingerprint = credentials
			.filter(
				(credential): credential is Extract<AuthCredential, { type: "api_key" }> => credential.type === "api_key",
			)
			.map(credential => {
				const resolved = this.#resolvedStoredApiKeyValues.get(storageProvider)?.get(credential.key);
				return `${credential.key}\u0000${
					credential.key.startsWith("!")
						? (resolved?.fingerprint ?? "")
						: (process.env[credential.key] ?? credential.key)
				}`;
			})
			.join("\u0001");
		// Account-backed OAuth rows fingerprint by row, identity, request metadata, and usability rather than token
		// expiry, so a refresh keeps discovery evidence valid. Rows without a resolvable identity keep the expiry
		// fingerprint.
		const now = Date.now();
		const oauthIdentityKeys = storedEntries.map(entry =>
			entry.credential.type === "oauth" ? resolveMemoizedOAuthIdentityKey(storageProvider, entry.credential) : null,
		);
		const storedOAuthFingerprint = storedEntries
			.map((entry, index) => {
				const credential = entry.credential;
				if (credential.type !== "oauth") return undefined;
				const usability = credential.expires > now ? "usable" : "expired";
				const identityKey = oauthIdentityKeys[index];
				if (!identityKey) return `${credential.expires}\u0000${usability}`;
				return [
					entry.id,
					identityKey,
					usability,
					credential.projectId ?? "",
					credential.enterpriseUrl ?? "",
					credential.profileArn ?? "",
					credential.mcpBinding?.resourceOrigin ?? "",
					credential.mcpBinding?.tokenEndpoint ?? "",
				].join("\u0000");
			})
			.filter(fingerprint => fingerprint !== undefined)
			.join("\u0001");
		// A key resolved from an account-backed OAuth row is covered by that row's fingerprint. Hashing the raw
		// token, or a structured key carrying it, would make every refresh look like a different credential.
		const identityBackedEntries = storedEntries.filter((_, index) => oauthIdentityKeys[index]);
		let oauthKeyEntry: StoredCredential | undefined;
		if (evidenceApiKey !== undefined && identityBackedEntries.length > 0) {
			const structuredKey = parseStructuredOAuthKey(evidenceApiKey);
			const keyToken = structuredKey ? structuredKey.token : evidenceApiKey;
			// Callers may still hold the key they resolved before the row rotated, so the row's recently rotated
			// tokens map to it as well. A structured key for another project stays distinct.
			const matchesRow = (entry: StoredCredential, tokens: readonly string[] | undefined): boolean => {
				const credential = entry.credential;
				if (credential.type !== "oauth" || keyToken.length === 0 || !tokens?.includes(keyToken)) return false;
				return (
					(structuredKey?.projectId === undefined || structuredKey.projectId === credential.projectId) &&
					(structuredKey?.profileArn === undefined || structuredKey.profileArn === credential.profileArn)
				);
			};
			// Current tokens win over rotated ones so a row's old token can never shadow another row's live token.
			oauthKeyEntry =
				identityBackedEntries.find(
					entry => entry.credential.type === "oauth" && matchesRow(entry, [entry.credential.access]),
				) ??
				identityBackedEntries.find(entry =>
					matchesRow(entry, this.#rotatedOAuthAccessTokens.get(`${storageProvider}\u0000${entry.id}`)),
				);
		}
		const evidenceKeyFingerprint = oauthKeyEntry ? `oauth-row:${oauthKeyEntry.id}` : (evidenceApiKey ?? "");
		return crypto
			.createHash("sha256")
			.update(
				`${generation}${forkGenerationFingerprint}\u0000${effectiveEnvKey ?? ""}\u0000${storedApiKeyFingerprint}\u0000${storedOAuthFingerprint}\u0000${evidenceKeyFingerprint}`,
			)
			.digest("hex");
	}
	onGenerationChanged(listener: (generation: number) => void): () => void {
		this.#generationListeners.add(listener);
		return () => {
			this.#generationListeners.delete(listener);
		};
	}

	offGenerationChanged(listener: (generation: number) => void): void {
		this.#generationListeners.delete(listener);
	}

	#bumpGeneration(reason: string, provider?: string, owner?: object): void {
		this.#generation += 1;
		if (provider) {
			const key = resolveOAuthStorageProvider(provider);
			this.#providerGenerations.set(key, this.#getProviderGeneration(key) + 1);
			if (owner) this.#bumpOwnerProviderGeneration(owner, key);
			else this.#sharedProviderGenerations.set(key, this.#getSharedProviderGeneration(key) + 1);
			if (reason !== "stored-api-key-usability") {
				this.#providerConfigurationGenerations.set(key, this.#getProviderConfigurationGeneration(key) + 1);
				if (!owner) {
					this.#sharedProviderConfigurationGenerations.set(
						key,
						this.#getSharedProviderConfigurationGeneration(key) + 1,
					);
				}
			}
		}
		for (const listener of [...this.#generationListeners]) {
			try {
				listener(this.#generation);
			} catch (error) {
				logger.debug("AuthStorage generation listener failed", { reason, error: String(error) });
			}
		}
	}

	/**
	 * Subscribe to {@link CredentialDisabledEvent}s. Multiple subscribers are supported and
	 * each fires for every disable event; subscribers are invoked in registration order with
	 * exceptions and async rejections isolated per-listener so a misbehaving subscriber
	 * cannot break the disable path or starve the rest of the chain.
	 *
	 * If `credential_disabled` events were emitted while no listener was subscribed, they are
	 * replayed (in insertion order) to the listener that triggers the empty→non-empty
	 * transition. The drain is one-shot — listeners that subscribe after that no longer see
	 * past events.
	 *
	 * Returns an unsubscribe function. The function is idempotent: calling it more than once
	 * is a no-op. After every subscriber has unsubscribed, subsequent disable events buffer
	 * again until the next subscribe.
	 *
	 * @param listener Callback invoked with each disable event. May be sync or async.
	 * @returns A function that removes this listener from the subscriber set.
	 */
	onCredentialDisabled(listener: (event: CredentialDisabledEvent) => void | Promise<void>): () => void {
		const wasEmpty = this.#credentialDisabledListeners.size === 0;
		this.#credentialDisabledListeners.add(listener);
		if (wasEmpty && this.#pendingDisabledEvents.length > 0) {
			const drained = this.#pendingDisabledEvents;
			this.#pendingDisabledEvents = [];
			for (const event of drained) {
				this.#invokeListener(listener, event);
			}
		}
		return () => {
			this.#credentialDisabledListeners.delete(listener);
		};
	}

	/**
	 * Subscribe to {@link OAuthWarningEvent}s. Multiple subscribers are supported and
	 * each fires for every warning event; subscribers are invoked in registration order with
	 * exceptions and async rejections isolated per-listener so a misbehaving subscriber
	 * cannot break the warning path or starve the rest of the chain.
	 *
	 * If `oauth_warning` events were emitted while no listener was subscribed, they are
	 * replayed (in insertion order) to the listener that triggers the empty→non-empty
	 * transition. The drain is one-shot — listeners that subscribe after that no longer see
	 * past events.
	 *
	 * Returns an unsubscribe function. The function is idempotent: calling it more than once
	 * is a no-op. After every subscriber has unsubscribed, subsequent warning events buffer
	 * again until the next subscribe.
	 *
	 * @param listener Callback invoked with each warning event. May be sync or async.
	 * @returns A function that removes this listener from the subscriber set.
	 */
	onOAuthWarning(listener: (event: OAuthWarningEvent) => void | Promise<void>): () => void {
		const wasEmpty = this.#oauthWarningListeners.size === 0;
		this.#oauthWarningListeners.add(listener);
		if (wasEmpty && this.#pendingOAuthWarningEvents.length > 0) {
			const drained = this.#pendingOAuthWarningEvents;
			this.#pendingOAuthWarningEvents = [];
			for (const event of drained) {
				this.#invokeOAuthWarningListener(listener, event);
			}
		}
		return () => {
			this.#oauthWarningListeners.delete(listener);
		};
	}

	/**
	 * Set a runtime API key override (not persisted to disk).
	 * Used for CLI --api-key flag.
	 */
	setRuntimeApiKey(provider: string, apiKey: string): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimeOverrides.get(storageProvider) === apiKey) return;
		this.#runtimeOverrides.set(storageProvider, apiKey);
		this.#bumpGeneration("set-runtime-api-key", storageProvider);
	}

	/**
	 * Pin credential selection for a provider (not persisted to disk).
	 * Used for CLI --credential.
	 */
	setRuntimeCredentialSelector(provider: string, selector: AuthCredentialSelector): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimePreferredCredentialSelectors.has(storageProvider)) {
			throw new Error(`Credential selector cannot be combined with a preferred credential selector for ${provider}`);
		}
		this.#assertCredentialSelectorUsable(storageProvider, selector);
		this.#runtimeCredentialSelectors.set(storageProvider, selector);
		this.#bumpGeneration("set-runtime-credential-selector", provider);
	}

	/** Acquire a reference-counted credential scope for a session or shared subagent scope. */
	acquireCredentialScope(scopeId: string): void {
		const scope = scopeId.trim();
		if (!scope) throw new Error("Credential scope id must not be empty");
		this.#credentialScopeLeases.set(scope, (this.#credentialScopeLeases.get(scope) ?? 0) + 1);
	}

	/** Whether a credential scope already has at least one live owner. */
	hasCredentialScopeLease(scopeId: string): boolean {
		const scope = scopeId.trim();
		return scope.length > 0 && (this.#credentialScopeLeases.get(scope) ?? 0) > 0;
	}

	/** Release one credential-scope lease; final release clears only that scope's derived state. */
	releaseCredentialScope(scopeId: string): void {
		const scope = scopeId.trim();
		if (!scope) return;
		const leases = this.#credentialScopeLeases.get(scope);
		if (leases === undefined) return;
		if (leases > 1) {
			this.#credentialScopeLeases.set(scope, leases - 1);
			return;
		}
		this.#credentialScopeLeases.delete(scope);
		this.#sessionCredentialSelectors.delete(scope);
		this.#sessionCredentialAutoMasks.delete(scope);
		this.#sessionCredentialUnavailable.delete(scope);
		this.#sessionCredentialSwitchGenerations.delete(scope);
		for (const [provider, sessions] of this.#sessionLastCredential) {
			if (!sessions.delete(scope)) continue;
			if (sessions.size === 0) this.#sessionLastCredential.delete(provider);
		}
	}

	/**
	 * Set the selector derived from a durable session pin or a session seed.
	 * `owner` scopes config-override validation to one ModelRegistry; omitted
	 * owners retain process-wide caller semantics.
	 */
	setSessionCredentialSelector(
		scopeId: string,
		provider: string,
		selector: AuthCredentialSelector,
		owner?: object,
	): void {
		const scope = scopeId.trim();
		if (!scope) throw new Error("Credential scope id must not be empty");
		const storageProvider = resolveOAuthStorageProvider(provider);
		this.#assertCredentialSelectorUsable(storageProvider, selector, owner);
		this.#sessionCredentialUnavailable.get(scope)?.delete(storageProvider);
		const selectors = this.#sessionCredentialSelectors.get(scope) ?? new Map<string, AuthCredentialSelector>();
		selectors.set(storageProvider, selector);
		this.#sessionCredentialSelectors.set(scope, selectors);
		this.#sessionCredentialAutoMasks.get(scope)?.delete(storageProvider);
		// Scope-local selection invalidates availability, not the provenance of
		// an unchanged provider credential used by discovery outside this scope.
		this.#bumpGeneration("set-session-credential-selector");
	}

	/** Explicitly mask persistent/process-global selection and return the provider to AUTO for one scope. */
	setSessionCredentialAuto(provider: string, scopeId: string): void {
		const scope = scopeId.trim();
		if (!scope) throw new Error("Credential scope id must not be empty");
		const storageProvider = resolveOAuthStorageProvider(provider);
		this.#sessionCredentialSelectors.get(scope)?.delete(storageProvider);
		this.#sessionCredentialUnavailable.get(scope)?.delete(storageProvider);
		const masks = this.#sessionCredentialAutoMasks.get(scope) ?? new Set<string>();
		masks.add(storageProvider);
		this.#sessionCredentialAutoMasks.set(scope, masks);
		this.#bumpGeneration("set-session-credential-auto");
	}

	/** Clear a scope's explicit selector and AUTO mask, restoring normal precedence. */
	clearSessionCredentialSelector(provider: string, scopeId: string): void {
		const scope = scopeId.trim();
		if (!scope) return;
		const storageProvider = resolveOAuthStorageProvider(provider);
		const selectors = this.#sessionCredentialSelectors.get(scope);
		const masks = this.#sessionCredentialAutoMasks.get(scope);
		const changed = Boolean(selectors?.delete(storageProvider) || masks?.delete(storageProvider));
		if (selectors?.size === 0) this.#sessionCredentialSelectors.delete(scope);
		if (masks?.size === 0) this.#sessionCredentialAutoMasks.delete(scope);
		if (changed) this.#bumpGeneration("clear-session-credential-selector");
	}

	/** Preserve a failed hard pin as unavailable instead of allowing AUTO fallback. */
	markSessionCredentialUnavailable(scopeId: string, provider: string, selector: AuthCredentialSelector): void {
		const scope = scopeId.trim();
		if (!scope) throw new Error("Credential scope id must not be empty");
		const storageProvider = resolveOAuthStorageProvider(provider);
		const unavailable = this.#sessionCredentialUnavailable.get(scope) ?? new Map<string, AuthCredentialSelector>();
		unavailable.set(storageProvider, selector);
		this.#sessionCredentialUnavailable.set(scope, unavailable);
		this.#sessionCredentialSelectors.get(scope)?.delete(storageProvider);
		this.#sessionCredentialAutoMasks.get(scope)?.delete(storageProvider);
		this.#bumpGeneration("mark-session-credential-unavailable");
	}

	/** Return a failed hard pin retained for this scope, if any. */
	hasSessionCredentialUnavailable(provider: string, scopeId?: string): boolean {
		const scope = scopeId?.trim();
		return (
			scope !== undefined &&
			this.#sessionCredentialUnavailable.get(scope)?.has(resolveOAuthStorageProvider(provider)) === true
		);
	}

	/** Whether the effective selection for a scope is explicitly pinned (AUTO masks are not pins). */
	hasSessionCredentialSelector(provider: string, scopeId?: string): boolean {
		if (!scopeId) return false;
		return this.#getCredentialSelector(provider, undefined, scopeId) !== undefined;
	}

	/** Whether this scope explicitly masks provider pins and uses AUTO ranking. */
	hasSessionCredentialAuto(provider: string, scopeId?: string): boolean {
		if (!scopeId) return false;
		return this.#sessionCredentialAutoMasks.get(scopeId)?.has(resolveOAuthStorageProvider(provider)) === true;
	}

	/** Resolve the effective selector precedence for a provider/scope. */
	resolveEffectiveCredentialSelector(
		provider: string,
		scopeId?: string,
		explicitSelector?: AuthCredentialSelector,
	): AuthCredentialSelector | undefined {
		return this.#getCredentialSelector(
			provider,
			explicitSelector ? { credentialSelector: explicitSelector } : undefined,
			scopeId,
		);
	}

	/** @internal Return cache provenance for an exact stored literal API-key row without resolving its value. */
	getStoredLiteralApiKeyEvidenceGeneration(
		provider: string,
		selector: AuthCredentialSelector,
		owner?: object,
	): string | undefined {
		if (selector.kind !== "id") return undefined;
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimeOverrides.has(storageProvider) || this.#hasConfigOverride(storageProvider, owner))
			return undefined;
		const selected = this.#findCredentialBySelector(storageProvider, selector);
		if (selected?.credential.type !== "api_key") return undefined;
		const key = selected.credential.key;
		if (!key || key.startsWith("!") || process.env[key] !== undefined) return undefined;
		return this.getProviderEvidenceGeneration(storageProvider, key, owner);
	}

	/**
	 * Validate and canonicalize an OAuth-only selector for account pinning.
	 * `owner` scopes config-override checks to one ModelRegistry; omitted owners
	 * retain process-wide caller semantics.
	 */
	resolveOAuthPinTarget(provider: string, selector: AuthCredentialSelector, owner?: object): OAuthPinTarget {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (
			this.#runtimeOverrides.has(storageProvider) ||
			this.#hasConfigOverride(storageProvider, owner) ||
			getEnvApiKey(storageProvider)
		) {
			throw new OAuthCredentialSelectorError(
				"override-active",
				storageProvider,
				selector,
				`Credential selector ${this.#formatCredentialSelector(selector)} cannot be used for ${storageProvider} while an API-key override is active; remove the override or choose AUTO`,
			);
		}
		const allRows = this.#store.listCredentialInventory?.(storageProvider) ?? [];
		const matchingCredentials = this.#entriesDesignatedBySelector(
			this.#getStoredCredentials(storageProvider),
			selector,
		);
		const matchingIds = new Set(matchingCredentials.map(entry => entry.id));
		const matchingRows = allRows.filter(
			row => matchingIds.has(row.id) && !row.disabled && row.credentialKind === "oauth",
		);
		if (matchingRows.length === 0) {
			const providerRows = allRows.filter(row => row.provider === storageProvider);
			if (
				selector.kind === "id" &&
				providerRows.some(row => String(row.id) === selector.value && row.credentialKind === "api_key")
			) {
				throw new OAuthCredentialSelectorError(
					"api-key-row",
					storageProvider,
					selector,
					`Credential ${selector.value} is an API-key row and cannot be pinned; choose an OAuth account`,
				);
			}
			if (providerRows.length > 0 && providerRows.every(row => row.credentialKind === "api_key")) {
				throw new OAuthCredentialSelectorError(
					"api-key-provider",
					storageProvider,
					selector,
					`Provider ${storageProvider} has no OAuth credentials to pin`,
				);
			}
			const disabled = providerRows.find(
				row => row.disabled && this.#credentialMatchesInventorySelector(row, selector),
			);
			if (disabled) {
				throw new OAuthCredentialSelectorError(
					"disabled",
					storageProvider,
					selector,
					`Credential ${this.#formatCredentialSelector(selector)} is disabled${disabled.disabledCause ? `: ${disabled.disabledCause}` : ""}; run /login ${storageProvider} or choose an active account`,
				);
			}
			throw new OAuthCredentialSelectorError(
				"not-found",
				storageProvider,
				selector,
				`No active OAuth credential found for ${storageProvider} matching ${this.#formatCredentialSelector(selector)}; run /login ${storageProvider} or choose AUTO`,
			);
		}
		if (matchingRows.length > 1) {
			throw new OAuthCredentialSelectorError(
				"ambiguous",
				storageProvider,
				selector,
				`Selector ${this.#formatCredentialSelector(selector)} matches multiple OAuth credentials (ids: ${matchingRows.map(row => row.id).join(", ")}); choose one with id:<row-id>`,
				matchingRows.map(row => row.id),
			);
		}
		const target = matchingRows[0];
		if (!target || target.disabled || target.credentialKind !== "oauth") {
			throw new OAuthCredentialSelectorError(
				"disabled",
				storageProvider,
				selector,
				`Credential ${this.#formatCredentialSelector(selector)} is not an active OAuth credential; choose an active account`,
			);
		}
		return { credentialId: target.id, canonicalSelector: { kind: "id", value: String(target.id) } };
	}

	/**
	 * Translate a broker credential id to a portable selector persisted when that provider fell back
	 * to local storage and both rows were proved to be the same account.
	 */
	resolveFallbackCredentialPin(
		provider: string,
		brokerCredentialId: number,
		expectedBrokerIncarnation?: string,
	): AuthCredentialSelector | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		return this.#store.resolveFallbackCredentialPin?.(storageProvider, brokerCredentialId, expectedBrokerIncarnation);
	}

	/** Return all local inventory rows, including soft-disabled metadata, without payloads. */
	listCredentialInventory(provider?: string, options?: CredentialInventoryOptions): CredentialInventoryRecord[] {
		const rows = this.#store.listCredentialInventory?.(provider, options) ?? [];
		if (!this.#hideBrokerLocalProviders) return rows;
		return rows.filter(row => !this.#store.isBrokerLocalOnlyProvider?.(row.provider));
	}

	/**
	 * Whether `value` (an inventory row's email or organization) carries a secret of stored row
	 * `rowId`: its API key, or its OAuth access or refresh token. Checked against the credential held
	 * here, not {@link exportSnapshot}, which replaces every refresh token with
	 * {@link REMOTE_REFRESH_SENTINEL}. A refresh token this process never holds (a broker-backed
	 * store) cannot be checked, so only what is held counts.
	 */
	credentialRowExposedBy(provider: string, rowId: number, value: string): boolean {
		const stored = this.#getStoredCredentials(provider).find(entry => entry.id === rowId);
		if (!stored) return false;
		const secrets = credentialSecrets(stored.credential).filter(secret => secret !== REMOTE_REFRESH_SENTINEL);
		return exposesCredential(value, secrets);
	}

	/** Return local credential hard-removal action targets, including disabled rows. */
	listCredentialRemovalTargets(provider?: string): CredentialRemovalTarget[] {
		return this.#store.listCredentialRemovalTargets?.(provider) ?? [];
	}

	/** Remove selected local credential rows atomically; conflict leaves all rows intact. */
	removeAuthCredentialsHard(
		provider: string,
		targets: readonly CredentialRemovalTarget[],
	): AuthCredentialHardRemovalResult {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const result = this.#store.removeAuthCredentialsHard?.(storageProvider, targets) ?? {
			kind: "conflict",
			currentIds: [],
		};
		if (result.kind !== "removed") return result;
		const removed = new Set(result.ids);
		const previousEntries = this.#getStoredCredentials(storageProvider);
		const entries = previousEntries.filter(entry => !removed.has(entry.id));
		this.#setStoredCredentials(storageProvider, entries);
		this.#usageRequestInFlight.clear();
		this.#usageReportsInFlight.clear();
		this.#usageCache.deletePrefix?.(`report:${storageProvider}:`);
		this.#usageCache.deletePrefix?.("reports:");
		for (const [scopeId, selectors] of this.#sessionCredentialSelectors) {
			const selector = selectors.get(storageProvider);
			const selected = selector ? this.#entriesSelectedBySelector(previousEntries, selector) : [];
			if (selected.some(entry => removed.has(entry.id)))
				this.clearSessionCredentialSelector(storageProvider, scopeId);
		}
		for (const [sessionId, sticky] of this.#sessionLastCredential.get(storageProvider) ?? []) {
			if (removed.has(previousEntries[sticky.index]?.id ?? -1))
				this.#clearSessionCredential(storageProvider, sessionId);
		}
		for (const [sessionId, resolution] of this.#sessionApiKeyResolutions.get(storageProvider) ?? []) {
			if (resolution.rowId !== undefined && removed.has(resolution.rowId))
				this.#sessionApiKeyResolutions.get(storageProvider)?.delete(sessionId);
		}
		this.#resetProviderAssignments(storageProvider);
		return result;
	}
	/**
	 * Remove a runtime credential selector.
	 */
	removeRuntimeCredentialSelector(provider: string): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimeCredentialSelectors.delete(storageProvider)) {
			this.#bumpGeneration("remove-runtime-credential-selector", provider);
		}
	}

	/** Whether a provider currently has a soft runtime credential preference. */
	hasRuntimePreferredCredentialSelector(provider: string): boolean {
		return this.#runtimePreferredCredentialSelectors.has(resolveOAuthStorageProvider(provider));
	}

	/** Resolve an unqualified preferred selector to the single active OAuth provider it matches. */
	resolveRuntimePreferredCredentialSelectorProvider(selector: AuthCredentialSelector): string {
		const providers = [...this.#data.entries()]
			.filter(([, entries]) =>
				entries.some(
					entry => entry.credential.type === "oauth" && this.#credentialMatchesSelector(entry, selector),
				),
			)
			.map(([provider]) => provider);
		if (providers.length === 0) {
			throw new Error(`No active credential found matching ${this.#formatCredentialSelector(selector)}`);
		}
		if (providers.length > 1) {
			throw new Error(
				`Preferred credential selector ${this.#formatCredentialSelector(selector)} matches multiple providers; use provider/${this.#formatCredentialSelector(selector)}`,
			);
		}
		return providers[0]!;
	}

	/**
	 * Prefer one stored OAuth credential for a provider while retaining quota
	 * fallback to the rest of the pool (not persisted to disk). Used for CLI
	 * `--prefer-credential`. Unlike {@link setRuntimeCredentialSelector}, a
	 * quota/rate-limit failure on the preferred row still rotates to another
	 * active credential instead of failing the session.
	 */
	setRuntimePreferredCredentialSelector(provider: string, selector: AuthCredentialSelector): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimeCredentialSelectors.has(storageProvider)) {
			throw new Error(`Preferred credential selector cannot be combined with a credential selector for ${provider}`);
		}
		this.#assertPreferredCredentialSelectorUsable(storageProvider, selector);
		const existing = this.#runtimePreferredCredentialSelectors.get(storageProvider);
		if (existing?.kind === selector.kind && existing.value === selector.value) return;
		this.#runtimePreferredCredentialSelectors.set(storageProvider, selector);
		this.#bumpGeneration("set-runtime-preferred-credential-selector", provider);
	}

	/**
	 * Remove a runtime preferred credential selector.
	 */
	removeRuntimePreferredCredentialSelector(provider: string): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimePreferredCredentialSelectors.delete(storageProvider)) {
			this.#bumpGeneration("remove-runtime-preferred-credential-selector", provider);
		}
	}

	/**
	 * Remove a runtime API key override.
	 */
	removeRuntimeApiKey(provider: string): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimeOverrides.delete(storageProvider))
			this.#bumpGeneration("remove-runtime-api-key", storageProvider);
	}

	/** Whether a provider is currently authenticated by a runtime API-key override. */
	hasRuntimeApiKey(provider: string): boolean {
		return Boolean(this.#runtimeOverrides.get(resolveOAuthStorageProvider(provider)));
	}

	/** Private snapshot for a parent to hand off to a hosted child; never persisted or logged. */
	exportRuntimeCredentialHandoff(provider: string, sessionId?: string): RuntimeCredentialHandoff | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const runtimeKey = this.#runtimeOverrides.get(storageProvider);
		if (runtimeKey) return { kind: "api_key", provider: storageProvider, apiKey: runtimeKey };
		const selector = this.#getCredentialSelector(storageProvider, undefined, sessionId);
		if (selector) {
			return { kind: "credential_selector", provider: storageProvider, selector: { ...selector } };
		}
		const preferred = this.#runtimePreferredCredentialSelectors.get(storageProvider);
		if (preferred) {
			return { kind: "preferred_credential_selector", provider: storageProvider, selector: { ...preferred } };
		}
		return undefined;
	}

	/** Validate a runtime credential selector before sealing it into a hosted child handoff. */
	assertTransferableRuntimeCredentialSelector(
		provider: string,
		selector: AuthCredentialSelector,
		owner?: object,
	): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		this.#assertCredentialSelectorUsable(storageProvider, selector, owner);
		const selected = this.#findCredentialBySelector(storageProvider, selector);
		if (selected?.credential.type === "api_key" && isStoredApiKeyReference(selected.credential.key)) {
			throw new Error(
				"Hosted children require persisted auth login or sealed inherited runtime credentials without command-backed credentials.",
			);
		}
	}

	/** Whether this storage only permits persisted credentials for its bound provider. */
	get persistedCredentialsRequired(): boolean {
		return this.#persistedCredentialsRequired;
	}

	/**
	 * Whether this storage holds credential authority for `provider`.
	 *
	 * A hosted child holds exactly one persisted row inherited from its parent.
	 * Its process still registers providers, discovers models and attributes
	 * usage for providers outside that bind, so inspection there answers "no
	 * credential" instead of aborting the host before it can register.
	 * Credential-bearing paths (`getApiKey`, `peekApiKey`, `getOAuthAccess`) keep
	 * rejecting them in {@link AuthStorage.assertPersistedCredentialContext}.
	 */
	#hasCredentialAuthorityFor(provider: string): boolean {
		if (!this.#persistedCredentialsRequired || this.#persistedCredentialProvider === undefined) return true;
		return this.#persistedCredentialProvider === resolveOAuthStorageProvider(provider);
	}

	/** Hosted children cannot adopt a host process's ambient or runtime credential authority. */
	requirePersistedCredentials(provider: string, credentialRowId?: number): void {
		const canonical = resolveOAuthStorageProvider(provider);
		if (credentialRowId !== undefined && (!Number.isSafeInteger(credentialRowId) || credentialRowId < 1))
			throw new Error("Hosted children require a valid persisted credential row.");
		if (this.#persistedCredentialRowId !== undefined && credentialRowId !== this.#persistedCredentialRowId)
			throw new Error("Inherited credential row cannot be changed.");
		if (this.#persistedCredentialRowId === undefined && credentialRowId !== undefined) {
			if (!this.#getStoredCredentials(canonical).some(entry => entry.id === credentialRowId))
				throw new Error("Hosted children require the parent's persisted credential row.");
			this.#persistedCredentialRowId = credentialRowId;
		}
		this.#persistedCredentialsRequired = true;
		if (this.#persistedCredentialProvider !== undefined && this.#persistedCredentialProvider !== canonical)
			throw new Error("Inherited credential provider cannot be changed.");
		this.#persistedCredentialProvider = canonical;
	}

	/** Permit credentials explicitly installed by a sealed inherited-context handoff. */
	allowInheritedRuntimeAuth(
		provider: string,
		kind: "api_key" | "credential_selector" | "preferred_credential_selector",
	): void {
		const canonical = resolveOAuthStorageProvider(provider);
		this.#inheritedRuntimeAuthProviders.add(canonical);
		if (kind === "api_key") this.#inheritedRuntimeApiKeyProviders.add(canonical);
	}

	assertPersistedCredentialContext(provider: string, sessionId?: string, owner?: object): void {
		provider = resolveOAuthStorageProvider(provider);
		const storedResolution = sessionId ? this.#sessionApiKeyResolutions.get(provider)?.get(sessionId) : undefined;
		const lastResolution =
			storedResolution?.switchGeneration === this.getSessionCredentialSwitchGeneration(provider, sessionId)
				? storedResolution
				: undefined;
		const inheritedRuntimeAllowed = this.#inheritedRuntimeAuthProviders.has(provider);
		const runtimeKey = this.hasRuntimeApiKey(provider);
		const inheritedRuntimeApiKey = runtimeKey && this.#inheritedRuntimeApiKeyProviders.has(provider);
		const effectiveSelector = this.hasEffectiveCredentialSelector(provider, sessionId);
		const preferredSelector = this.hasRuntimePreferredCredentialSelector(provider);
		const credentials = this.#getCredentialsForProvider(provider);
		const hasRuntimeAuthority = runtimeKey || effectiveSelector || preferredSelector;
		const inheritedSelector = inheritedRuntimeAllowed
			? (this.#getCredentialSelector(provider, undefined, sessionId) ??
				this.#getPreferredCredentialSelector(provider))
			: undefined;
		let inheritedSelectorSafe = false;
		if (inheritedSelector) {
			try {
				const selected = this.#findCredentialBySelector(provider, inheritedSelector);
				inheritedSelectorSafe =
					selected !== undefined &&
					!(selected.credential.type === "api_key" && isStoredApiKeyReference(selected.credential.key));
			} catch {
				inheritedSelectorSafe = false;
			}
		}
		const commandBackedCredentialGuard = !inheritedRuntimeApiKey && !inheritedSelectorSafe;
		if (
			(lastResolution !== undefined && lastResolution.rowId === undefined) ||
			(this.#persistedCredentialProvider !== undefined && this.#persistedCredentialProvider !== provider) ||
			(!inheritedRuntimeAllowed && hasRuntimeAuthority) ||
			(this.#persistedCredentialRowId !== undefined &&
				!this.#getStoredCredentials(provider).some(entry => entry.id === this.#persistedCredentialRowId)) ||
			this.#hasConfigOverride(provider, owner) ||
			(inheritedSelector !== undefined && !inheritedSelectorSafe) ||
			(commandBackedCredentialGuard &&
				credentials.some(credential => credential.type === "api_key" && isStoredApiKeyReference(credential.key))) ||
			(!inheritedRuntimeAllowed && credentials.length === 0) ||
			(inheritedRuntimeAllowed && !hasRuntimeAuthority && credentials.length === 0)
		)
			throw new Error(
				"Hosted children require persisted auth login or sealed inherited runtime credentials without command-backed credentials.",
			);
	}

	/** Whether a provider is currently authenticated by a config API-key override. */
	hasConfigApiKey(provider: string, owner?: object): boolean {
		return Boolean(this.#configOverrideRegistration(provider, owner)?.apiKey);
	}

	/**
	 * Whether a provider's config override is a literal `apiKey`, not an `apiKeyEnv`
	 * indirection. Startup pin policy treats only a literal key as explicit, because
	 * an env-sourced override yields to a stored api_key account (see {@link getApiKey}).
	 */
	hasLiteralConfigApiKey(provider: string, owner?: object): boolean {
		const registration = this.#configOverrideRegistration(provider, owner);
		return Boolean(registration?.apiKey) && !registration?.envSourced;
	}

	/**
	 * Whether credential selection for a provider is pinned to one stored row by
	 * a runtime selector (`--credential`).
	 *
	 * Distinct from {@link AuthStorage.hasRuntimeApiKey}: that reports the
	 * `--api-key` override, which lives in a different map and is mutually
	 * exclusive with a selector. Callers that must not rotate away from a pinned
	 * credential have to consult BOTH.
	 */
	hasRuntimeCredentialSelector(provider: string): boolean {
		return this.#runtimeCredentialSelectors.has(resolveOAuthStorageProvider(provider));
	}

	/** Whether the effective selector for a session scope is pinned. */
	hasEffectiveCredentialSelector(provider: string, sessionId?: string): boolean {
		return this.#getCredentialSelector(provider, undefined, sessionId) !== undefined;
	}

	/**
	 * Whether `key` is still a usable stored credential of `provider`: a literal stored API
	 * key, or the access token of a stored, unexpired OAuth credential. Non-secret check for
	 * callers that hold a key from an earlier peek and must not reuse it after a rotation.
	 */
	hasStoredCredentialKey(provider: string, key: string): boolean {
		const now = Date.now();
		return this.#getStoredCredentials(provider).some(({ credential }) =>
			credential.type === "api_key"
				? !credential.key.startsWith("!") && credential.key === key
				: credential.access === key && Number.isFinite(credential.expires) && credential.expires > now,
		);
	}

	/** Whether any runtime/session scope has a credential pin, including an unavailable hard pin. */
	hasAnyCredentialPin(provider: string): boolean {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimeCredentialSelectors.has(storageProvider)) return true;
		for (const selectors of this.#sessionCredentialSelectors.values()) {
			if (selectors.has(storageProvider)) return true;
		}
		for (const unavailable of this.#sessionCredentialUnavailable.values()) {
			if (unavailable.has(storageProvider)) return true;
		}
		return false;
	}

	/**
	 * Opaque stored row id of the credential this session is currently using.
	 *
	 * Deliberately non-identifying: the persisted primary key, never an email,
	 * account id, project id, or key material. Callers that need to correlate a
	 * credential across a session boundary use this instead of projecting
	 * personal metadata.
	 *
	 * Returns `undefined` when the session has not been routed to a stored
	 * credential yet, or when it authenticated through an env key or fallback
	 * resolver rather than a stored row.
	 */
	getSessionCredentialRowId(provider: string, sessionId?: string): number | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const session = this.#getSessionCredential(storageProvider, sessionId);
		if (!session) return undefined;
		return this.#getStoredCredentials(storageProvider)[session.index]?.id;
	}

	/**
	 * Resolve the stored row that currently represents this parent session's effective
	 * persisted account, including an explicit /credential sticky selection.
	 */
	getEffectivePersistedCredentialRowId(
		provider: string,
		sessionId: string | undefined,
		options?: Pick<AuthApiKeyOptions, "owner" | "baseUrl">,
	): number | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (!sessionId) return undefined;
		const resolved = this.#sessionApiKeyResolutions.get(storageProvider)?.get(sessionId);
		if (
			resolved !== undefined &&
			resolved.switchGeneration === this.getSessionCredentialSwitchGeneration(storageProvider, sessionId)
		) {
			if (options?.baseUrl !== undefined && resolved.baseUrl !== undefined && resolved.baseUrl !== options.baseUrl)
				return undefined;
			if (resolved.rowId === undefined) return undefined;
			const row = this.#getStoredCredentials(storageProvider).find(entry => entry.id === resolved.rowId);
			if (!row) return undefined;
			if (options?.baseUrl !== undefined && !credentialMatchesOrigin(row.credential, options.baseUrl))
				return undefined;
			return row.id;
		}
		const sticky = this.#getSessionCredential(storageProvider, sessionId);
		if (sticky) {
			const row = this.#getStoredCredentials(storageProvider)[sticky.index];
			if (row && row.credential.type === sticky.type) return row.id;
		}
		return this.getProspectiveCredentialRowId(storageProvider, sessionId, options);
	}

	/** Fence asynchronous work against explicit soft account switches, including switch-away-and-back. */
	getSessionCredentialSwitchGeneration(provider: string, sessionId?: string): number {
		return sessionId
			? (this.#sessionCredentialSwitchGenerations.get(sessionId)?.get(resolveOAuthStorageProvider(provider)) ?? 0)
			: 0;
	}

	/** Return the stored OAuth row pinned by a credential selector without resolving tokens. */
	getSelectedOAuthCredentialRowId(
		provider: string,
		sessionId?: string,
		options?: Pick<AuthApiKeyOptions, "owner">,
	): number | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		try {
			const selected = this.#resolveSelectedStoredCredential(storageProvider, options, sessionId);
			return selected?.credential.type === "oauth" ? selected.id : undefined;
		} catch {
			return undefined;
		}
	}

	/** Preview the Copilot subscription without resolving tokens or advancing round-robin discovery. */
	getCopilotDiscoveryAccount(
		sessionId: string | undefined,
		options: Pick<AuthApiKeyOptions, "owner" | "baseUrl">,
	): { rowId: number; enterpriseUrl?: string } | undefined {
		const provider = "github-copilot";
		if (this.getEffectiveCredentialType(provider, sessionId, options) !== "oauth") return undefined;
		const rows = this.#getStoredCredentials(provider);
		const selected = sessionId
			? this.getProspectiveCredentialRowId(provider, sessionId, options)
			: (this.getSelectedOAuthCredentialRowId(provider, undefined, options) ??
				this.getPreferredOAuthCredentialRowId(provider));
		// Sessionless catalog reads (e.g. --list-models) use a stable default, not
		// whichever account an unrelated session happened to discover last.
		const row =
			selected !== undefined
				? rows.find(entry => entry.id === selected)
				: !sessionId && !this.hasEffectiveCredentialSelector(provider)
					? rows.find(
							entry =>
								entry.credential.type === "oauth" &&
								credentialMatchesOrigin(entry.credential, options.baseUrl) &&
								this.isCredentialAvailable(provider, entry.id),
						)
					: undefined;
		if (row?.credential.type !== "oauth" || !credentialMatchesOrigin(row.credential, options.baseUrl))
			return undefined;
		return { rowId: row.id, enterpriseUrl: row.credential.enterpriseUrl };
	}

	/** Return the usable OAuth row selected by a soft preferred-credential selector. */
	getPreferredOAuthCredentialRowId(provider: string): number | undefined {
		const preferredSelector = this.#getPreferredCredentialSelector(provider);
		if (!preferredSelector) return undefined;
		const selected = this.#findCredentialBySelector(provider, preferredSelector);
		if (selected?.credential.type !== "oauth" || !this.isCredentialAvailable(provider, selected.id)) return undefined;
		return selected.id;
	}

	/**
	 * Get the stored OAuth credential by row ID, returning the access token and refresh token.
	 * Returns `undefined` if the row does not exist, is not an OAuth credential, or is unavailable.
	 */
	getOAuthCredentialByRowId(provider: string, rowId: number): { access: string; refresh: string } | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const credentials = this.#getStoredCredentials(storageProvider);
		const entry = credentials.find(e => e.id === rowId);
		if (entry?.credential.type === "oauth") {
			return {
				access: entry.credential.access,
				refresh: entry.credential.refresh,
			};
		}
		return undefined;
	}

	/** Return the stored API-key row pinned by a credential selector without resolving values. */
	getSelectedApiKeyCredentialRowId(
		provider: string,
		sessionId?: string,
		options?: Pick<AuthApiKeyOptions, "owner">,
	): number | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		try {
			const selected = this.#resolveSelectedStoredCredential(storageProvider, options, sessionId);
			return selected?.credential.type === "api_key" ? selected.id : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Preview the stored API-key row request dispatch would try for this session.
	 * Requires a session id so the deterministic session order is used instead
	 * of advancing the provider's round-robin cursor. Does not resolve key values
	 * or mutate session selection.
	 */
	getProspectiveApiKeyCredentialRowId(
		provider: string,
		sessionId: string | undefined,
		options?: Pick<AuthApiKeyOptions, "owner">,
	): number | undefined {
		if (!sessionId) return undefined;
		const storageProvider = resolveOAuthStorageProvider(provider);
		let selected: IndexedStoredCredential | undefined;
		try {
			selected = this.#resolveSelectedStoredCredential(storageProvider, options, sessionId);
		} catch {
			return undefined;
		}
		if (selected?.credential.type === "api_key") {
			const usable = this.#storedApiKeyUsability(storageProvider, selected.credential.key);
			return selected.credential.key.startsWith("!") && usable !== true ? undefined : selected.id;
		}
		const candidate = this.#selectApiKeyCredential(storageProvider, sessionId);
		if (!candidate) return undefined;
		const usable = this.#storedApiKeyUsability(storageProvider, candidate.credential.key);
		return candidate.credential.key.startsWith("!") && usable !== true ? undefined : candidate.id;
	}

	/** Preview dispatch without running commands, refreshing tokens, or fetching usage for ranking. */
	getProspectiveCredentialRowId(
		provider: string,
		sessionId: string,
		options: Pick<AuthApiKeyOptions, "owner" | "baseUrl"> = {},
	): number | undefined {
		provider = resolveOAuthStorageProvider(provider);
		if (!sessionId || this.hasRuntimeApiKey(provider) || this.hasSessionCredentialUnavailable(provider, sessionId))
			return undefined;
		const config = this.#configOverrideRegistration(provider, options.owner);
		if (config?.apiKey && !config.envSourced) return undefined;
		let selected: IndexedStoredCredential | undefined;
		try {
			selected = this.#resolveSelectedStoredCredential(provider, options, sessionId);
		} catch {
			return undefined;
		}
		const matches = (credential: AuthCredential) =>
			this.credentialMatchesProviderOrigin(provider, credential, options.baseUrl);
		if (selected && (selected.credential.type === "api_key" || !config?.apiKey)) {
			if (!matches(selected.credential)) return undefined;
			return selected.credential.type === "oauth" || this.#storedApiKeyUsability(provider, selected.credential.key)
				? selected.id
				: undefined;
		}

		const sticky = this.#getSessionCredential(provider, sessionId);
		const oauth = config?.apiKey
			? []
			: this.#getStoredCredentials(provider)
					.filter(entry => entry.credential.type === "oauth")
					.map((entry, index) => ({ id: entry.id, index, credential: entry.credential }))
					.filter(entry => matches(entry.credential));
		const providerKey = this.#getProviderTypeKey(provider, "oauth");
		const available = (entry: { index: number }) => !this.#isCredentialBlocked(providerKey, entry.index);
		if (sticky?.type === "oauth" && oauth.length) {
			const current = oauth.find(entry => entry.index === sticky.index && available(entry));
			if (current) return current.id;
		} else {
			const skipped = new Set<number>();
			for (;;) {
				const key = this.#selectApiKeyCredential(provider, sessionId, skipped);
				if (!key) break;
				if (matches(key.credential))
					return this.#storedApiKeyUsability(provider, key.credential.key) ? key.id : undefined;
				skipped.add(key.index);
			}
		}
		if (!oauth.length) return undefined;
		if (this.#getPreferredCredentialSelector(provider)) {
			const preferred = this.getPreferredOAuthCredentialRowId(provider);
			if (oauth.some(entry => entry.id === preferred && available(entry))) return preferred;
		} else {
			const preferences = this.#configuredCredentialPreferences.get(provider);
			if (preferences && this.#duplicateConfiguredPreferenceRow(provider, preferences) === undefined) {
				// As in dispatch with unknown usage, a cap alone does not disqualify a row.
				for (const { selector } of preferences) {
					const id = this.#findPreferredCredential(provider, selector)?.id;
					if (oauth.some(entry => entry.id === id && available(entry))) return id;
				}
			}
		}
		const ordered = this.#getCredentialOrder(providerKey, sessionId, oauth.length).map(index => oauth[index]);
		return (ordered.find(available) ?? ordered[0]).id;
	}

	/** Cached usability of a stored API key; never resolves command-backed values. */
	getStoredApiKeyUsability(provider: string, rowId: number): boolean | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const entry = this.#getStoredCredentials(storageProvider).find(candidate => candidate.id === rowId);
		if (entry?.credential.type !== "api_key") return undefined;
		return this.#storedApiKeyUsability(storageProvider, entry.credential.key);
	}

	/**
	 * Whether an enabled stored row is currently available outside quota backoff.
	 * Pass `modelId` when the caller knows the requested model so a backoff scoped
	 * to another model does not hide the row; without it every backoff applies.
	 */
	isCredentialAvailable(provider: string, rowId: number, modelId?: string): boolean {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const entries = this.#getStoredCredentials(storageProvider);
		const index = entries.findIndex(entry => entry.id === rowId);
		if (index === -1) return false;

		const inventory = this.#store.listCredentialInventory?.(storageProvider);
		if (inventory) {
			const row = inventory.find(candidate => candidate.id === rowId);
			if (!row || row.disabled) return false;
		}

		const entry = entries[index];
		return (
			entry !== undefined &&
			!this.#isCredentialBlocked(this.#getProviderTypeKey(storageProvider, entry.credential.type), index, modelId)
		);
	}

	/**
	 * Whether an enabled stored row satisfies selection constraints for `provider`
	 * at `baseUrl` (origin match and known API-key usability), ignoring temporary
	 * backoff. Does not resolve OAuth tokens or execute command-backed keys.
	 */
	isCredentialRowSelectable(provider: string, rowId: number, options?: { baseUrl?: string }): boolean {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const entry = this.#getStoredCredentials(storageProvider).find(candidate => candidate.id === rowId);
		if (!entry) return false;

		const inventory = this.#store.listCredentialInventory?.(storageProvider);
		if (inventory) {
			const row = inventory.find(candidate => candidate.id === rowId);
			if (!row || row.disabled) return false;
		}

		if (!this.credentialMatchesProviderOrigin(storageProvider, entry.credential, options?.baseUrl)) return false;
		if (entry.credential.type === "api_key") {
			return this.#storedApiKeyUsability(storageProvider, entry.credential.key) !== false;
		}
		return true;
	}

	/**
	 * Force a running session's OAuth credential for a provider to a specific
	 * stored row, independent of quota/rate-limit state. Used for a mid-session
	 * `/credential <selector>` switch that has nothing to do with exhaustion —
	 * the user just wants a different account for the rest of the session.
	 *
	 * This mutates ONLY the session-scoped sticky pointer
	 * ({@link AuthStorage.#recordSessionCredential}), never a provider-wide
	 * runtime override, so it cannot bleed into other sessions in the same
	 * process whose credential identity differs. The sticky pointer is keyed by
	 * `sessionId`, and subagents/team workers inherit their parent's
	 * `credentialSessionId` by design so they keep using the same account as
	 * the parent — a switch therefore applies to the whole session family
	 * sharing that identity, not to unrelated sessions.
	 *
	 * Fails closed rather than silently no-op when a stronger override already
	 * decides this provider's credential every call: a hard pin
	 * ({@link AuthStorage.setRuntimeCredentialSelector}, `--credential`), a
	 * runtime API-key override (`--api-key`), or a config-sourced API key
	 * (`models.yml` `apiKey`) would each re-decide the credential on the very
	 * next {@link AuthStorage.getApiKey} call and make this switch appear to
	 * silently do nothing. `owner` scopes the config-override check to one
	 * ModelRegistry; omitted owners retain process-wide caller semantics.
	 *
	 * Deliberately does not touch credential-blocked state: if the target row
	 * is still backoff-blocked from a prior quota failure, the existing
	 * `#resolveOAuthSelection` ranking safely ignores this sticky pointer and
	 * falls back to a usable account instead of re-issuing a request that would
	 * just draw another 429/quota error.
	 */
	switchSessionCredential(
		provider: string,
		sessionId: string,
		selector: AuthCredentialSelector,
		owner?: object,
	): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#runtimeOverrides.has(storageProvider)) {
			throw new Error(
				`Cannot switch credential for ${provider}: a runtime API key override (--api-key) is active and always wins`,
			);
		}
		if (this.#hasConfigOverride(storageProvider, owner)) {
			throw new Error(
				`Cannot switch credential for ${provider}: a config API key override (models.yml) is active and always wins`,
			);
		}
		if (this.#runtimeCredentialSelectors.has(storageProvider)) {
			throw new Error(
				`Cannot switch credential for ${provider}: --credential already pins this session to one stored row`,
			);
		}
		const matched = this.#findCredentialBySelector(storageProvider, selector);
		if (matched?.credential.type !== "oauth") {
			throw new Error(
				`No active OAuth credential found for ${provider} matching ${this.#formatCredentialSelector(selector)}`,
			);
		}
		this.#recordSessionCredential(storageProvider, sessionId, "oauth", matched.index);
		this.#sessionApiKeyResolutions.get(storageProvider)?.delete(sessionId);
		const generations = this.#sessionCredentialSwitchGenerations.get(sessionId) ?? new Map<string, number>();
		generations.set(storageProvider, this.getSessionCredentialSwitchGeneration(storageProvider, sessionId) + 1);
		this.#sessionCredentialSwitchGenerations.set(sessionId, generations);
		this.#bumpGeneration("switch-session-credential");
	}

	/**
	 * Capture one owner's config API keys and fallback resolver in an isolated
	 * scope. Credentials, selectors, runtime overrides, and OAuth remain shared.
	 */
	forkConfigOwner(sourceOwner: object): object {
		if (this.#disposedConfigOwnerForks.has(sourceOwner)) {
			throw new Error("Cannot fork a released config owner");
		}
		const registrations = new Map<string, ConfigApiKeyRegistration>();
		const providers = new Set([
			...this.#unownedConfigOverrides.keys(),
			...this.#configOverrideRegistrations.keys(),
			...(this.#configOwnerForks.get(sourceOwner)?.registrations.keys() ?? []),
		]);
		let nextRegistrationOrder = 0;
		for (const provider of providers) {
			const registration = this.#configOverrideRegistration(provider, sourceOwner);
			if (!registration) continue;
			registrations.set(provider, { ...registration });
			nextRegistrationOrder = Math.max(nextRegistrationOrder, registration.order);
		}
		this.#observedConfigOwners.add(sourceOwner);
		const owner = {};
		const sourceFork = this.#configOwnerForks.get(sourceOwner);
		this.#configOwnerForks.set(owner, {
			registrations,
			providerGenerations: new Map(
				sourceFork?.providerGenerations ?? this.#ownerProviderGenerations.get(sourceOwner),
			),
			fallbackGeneration: this.#getOwnerFallbackGeneration(sourceOwner),
			nextRegistrationOrder,
		});
		const resolver = this.#ownedFallbackResolvers.get(sourceOwner);
		if (resolver) this.#ownedFallbackResolvers.set(owner, resolver);
		return owner;
	}

	/**
	 * Register a per-provider API key sourced from user configuration
	 * (e.g. `models.yml` `providers.<name>.apiKey`). Higher priority than
	 * stored credentials and OAuth tokens — when the user pins a key in
	 * config, that key is what authenticates outbound requests, regardless
	 * of whatever the broker happens to have loaded for that provider.
	 *
	 * Lower priority than {@link setRuntimeApiKey} so a CLI `--api-key`
	 * still wins for the duration of a single invocation.
	 *
	 * `options.owner` scopes the override to one registry or other caller. The
	 * unscoped form is process-wide and is retained for standalone callers.
	 *
	 * `options.envSourced` marks the value as resolved from a models.yml
	 * `apiKeyEnv` indirection. Unlike a literal pin, an env pointer only says
	 * where to look for a key; when the user has since run `auth login`, the
	 * stored api_key credential is the fresher, actively-managed secret and
	 * wins over the indirection (stored OAuth credentials still yield, so a
	 * custom-endpoint bearer is never replaced by an upstream OAuth token).
	 */
	setConfigApiKey(provider: string, apiKey: string, options: { envSourced?: boolean; owner?: object } = {}): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (options.owner) {
			const fork = this.#configOwnerForks.get(options.owner);
			if (fork) {
				fork.registrations.set(storageProvider, {
					apiKey,
					envSourced: options.envSourced === true,
					order: ++fork.nextRegistrationOrder,
				});
				fork.providerGenerations.set(storageProvider, (fork.providerGenerations.get(storageProvider) ?? 0) + 1);
				this.#observedConfigOwners.add(options.owner);
				return;
			}
			if (this.#disposedConfigOwnerForks.has(options.owner)) {
				throw new Error("Cannot update a released config owner");
			}
		}
		const registration = {
			apiKey,
			envSourced: options.envSourced === true,
			order: ++this.#configOverrideOrder,
		};
		if (options.owner) {
			const registrations = this.#configOverrideRegistrations.get(storageProvider) ?? new Map();
			registrations.set(options.owner, registration);
			this.#configOverrideRegistrations.set(storageProvider, registrations);
		} else {
			this.#unownedConfigOverrides.set(storageProvider, registration);
		}
		this.#reconcileConfigApiKey(storageProvider, "set-config-api-key", true, options.owner);
	}

	/**
	 * Remove a single config-sourced API key override.
	 */
	removeConfigApiKey(provider: string, owner?: object): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (owner) {
			const fork = this.#configOwnerForks.get(owner);
			if (fork) {
				if (!fork.registrations.delete(storageProvider)) return;
				fork.providerGenerations.set(storageProvider, (fork.providerGenerations.get(storageProvider) ?? 0) + 1);
				this.#observedConfigOwners.add(owner);
				return;
			}
			if (this.#disposedConfigOwnerForks.has(owner)) return;
			const registrations = this.#configOverrideRegistrations.get(storageProvider);
			if (!registrations?.delete(owner)) return;
			if (registrations.size === 0) this.#configOverrideRegistrations.delete(storageProvider);
		} else {
			if (!this.#unownedConfigOverrides.delete(storageProvider)) return;
		}
		this.#reconcileConfigApiKey(storageProvider, "remove-config-api-key", true, owner);
	}

	/**
	 * Drop config-sourced API keys. An owner removes only its own registrations;
	 * the unscoped form remains an explicit global reset for callers that own the
	 * entire AuthStorage instance. Clearing a fork retains its isolated writable
	 * scope; call releaseConfigOwner when that owner is permanently disposed.
	 */
	clearConfigApiKeys(owner?: object): void {
		if (owner) {
			const fork = this.#configOwnerForks.get(owner);
			if (fork) {
				for (const provider of fork.registrations.keys()) {
					fork.providerGenerations.set(provider, (fork.providerGenerations.get(provider) ?? 0) + 1);
				}
				this.#observedConfigOwners.add(owner);
				fork.registrations.clear();
				return;
			}
			if (this.#disposedConfigOwnerForks.has(owner)) return;
			const providers = [...this.#configOverrideRegistrations.entries()]
				.filter(([, registrations]) => registrations.has(owner))
				.map(([provider]) => provider);
			for (const provider of providers) this.removeConfigApiKey(provider, owner);
			return;
		}
		const providers = new Set([
			...this.#configOverrides.keys(),
			...this.#unownedConfigOverrides.keys(),
			...this.#configOverrideRegistrations.keys(),
		]);
		this.#unownedConfigOverrides.clear();
		this.#configOverrideRegistrations.clear();
		for (const provider of providers) this.#reconcileConfigApiKey(provider, "clear-config-api-keys", true);
	}

	/** Permanently release an owner returned by forkConfigOwner. Idempotent for forks. */
	releaseConfigOwner(owner: object): void {
		if (this.#disposedConfigOwnerForks.has(owner)) return;
		const fork = this.#configOwnerForks.get(owner);
		if (!fork) throw new Error("Cannot release an owner that was not created by forkConfigOwner");
		for (const provider of fork.registrations.keys()) this.#bumpOwnerProviderGeneration(owner, provider);
		if (this.#ownedFallbackResolvers.delete(owner)) this.#bumpOwnerFallbackGeneration(owner);
		this.#ownerProviderGenerations.set(owner, new Map(fork.providerGenerations));
		this.#ownerFallbackGenerations.set(owner, fork.fallbackGeneration);
		this.#configOwnerForks.delete(owner);
		this.#disposedConfigOwnerForks.add(owner);
	}

	#reconcileConfigApiKey(provider: string, reason: string, forceGeneration = false, owner?: object): void {
		const previous = this.#configOverrides.get(provider);
		const previousEnvSourced = this.#configOverrideEnvSourced.has(provider);
		let winner: { apiKey: string; envSourced: boolean; order: number } | undefined =
			this.#unownedConfigOverrides.get(provider);
		for (const registration of this.#configOverrideRegistrations.get(provider)?.values() ?? []) {
			if (!winner || registration.order > winner.order) winner = registration;
		}
		if (!winner) {
			this.#configOverrides.delete(provider);
			this.#configOverrideEnvSourced.delete(provider);
		} else {
			this.#configOverrides.set(provider, winner.apiKey);
			if (winner.envSourced) this.#configOverrideEnvSourced.add(provider);
			else this.#configOverrideEnvSourced.delete(provider);
		}
		const current = this.#configOverrides.get(provider);
		const currentEnvSourced = this.#configOverrideEnvSourced.has(provider);
		if (forceGeneration || previous !== current || previousEnvSourced !== currentEnvSourced) {
			this.#bumpGeneration(reason, provider, owner);
		}
	}

	/**
	 * Set a fallback resolver for API keys not found in storage or env vars.
	 * Used for custom provider keys from models.json.
	 */
	setFallbackResolver(resolver: (provider: string) => string | undefined, owner?: object): () => void {
		if (owner) {
			if (this.#disposedConfigOwnerForks.has(owner)) throw new Error("Cannot update a released config owner");
			const previous = this.#ownedFallbackResolvers.get(owner);
			this.#ownedFallbackResolvers.set(owner, resolver);
			if (previous || this.#observedConfigOwners.has(owner)) {
				this.#bumpOwnerFallbackGeneration(owner);
				this.#bumpGeneration(previous ? "replace-fallback-resolver" : "set-fallback-resolver");
			}
			this.#observedConfigOwners.add(owner);
			return () => {
				if (this.#ownedFallbackResolvers.get(owner) !== resolver) return;
				this.#ownedFallbackResolvers.delete(owner);
				this.#bumpOwnerFallbackGeneration(owner);
				this.#bumpGeneration("remove-fallback-resolver");
			};
		}
		this.#fallbackResolver = resolver;
		this.#fallbackGeneration += 1;
		this.#bumpGeneration("set-fallback-resolver");
		return () => {
			if (this.#fallbackResolver !== resolver) return;
			this.#fallbackResolver = undefined;
			this.#fallbackGeneration += 1;
			this.#bumpGeneration("remove-fallback-resolver");
		};
	}

	#resolveFallback(provider: string, owner?: object): string | undefined {
		if (owner) {
			this.#observedConfigOwners.add(owner);
			return this.#ownedFallbackResolvers.get(owner)?.(provider);
		}
		for (const resolver of [...this.#ownedFallbackResolvers.values()].reverse()) {
			const value = resolver(provider);
			if (value !== undefined) return value;
		}
		return this.#fallbackResolver?.(provider);
	}

	/**
	 * Reload credentials from storage.
	 */
	async reload(): Promise<void> {
		await this.#store.waitForReady?.();
		this.#reloadCredentialRowsFromStore();
	}

	/**
	 * Reload credentials after asking a snapshot-backed store (the credential broker) for a fresh
	 * snapshot, so rows another client already stored are seen. For a local store this is `reload()`.
	 */
	async reloadFresh(): Promise<void> {
		await this.#store.refreshSnapshot?.();
		await this.reload();
	}

	/**
	 * Whether the store answers from a snapshot (the credential broker): a key another client stores
	 * becomes visible only later, and no read or write here is ordered with that client's writes.
	 */
	get snapshotBacked(): boolean {
		return this.#store.refreshSnapshot !== undefined;
	}

	/**
	 * Run `fn` synchronously while no credential write can commit, from this or any other process
	 * sharing the local store (its write lock). A store without one (a broker) runs `fn` directly.
	 * `fn` must not await; credential reads inside it see every committed row.
	 */
	underCredentialWriteLock<T>(fn: () => T): T {
		return this.#store.withWriteLock ? this.#store.withWriteLock(fn) : fn();
	}

	/**
	 * Acquire a store-owned provider-admission ticket when the backing store
	 * provides one (for example, a remote broker snapshot store). Local stores
	 * need no additional ordering and return `undefined`.
	 */
	async acquireCredentialDispatchTicket(
		provider: Provider,
		signal?: AbortSignal,
	): Promise<CredentialDispatchTicket | undefined> {
		return this.#store.acquireCredentialDispatchTicket?.(resolveOAuthStorageProvider(provider), signal);
	}

	#reloadCredentialRowsFromStore(): void {
		const records = this.#store.listAuthCredentials();
		const grouped = new Map<string, StoredCredential[]>();
		for (const record of records) {
			if (this.#hideBrokerLocalProviders && this.#store.isBrokerLocalOnlyProvider?.(record.provider)) continue;
			const list = grouped.get(record.provider) ?? [];
			list.push({ id: record.id, credential: record.credential, revision: record.revision });
			grouped.set(record.provider, list);
		}

		const dedupedGrouped = new Map<string, StoredCredential[]>();
		for (const [provider, entries] of grouped.entries()) {
			const deduped = this.#pruneDuplicateStoredCredentials(provider, entries);
			if (deduped.length > 0) {
				dedupedGrouped.set(provider, deduped);
			}
		}

		const removedProviders = new Set(this.#data.keys());
		for (const [provider, entries] of dedupedGrouped) {
			this.#setStoredCredentials(provider, entries);
			removedProviders.delete(provider);
			// A configured endpoint-owned provider that gains an originless row outside startup
			// reconciliation (for example a broker CLI import) is as ambiguous as a legacy row: fail
			// closed for it too. A provider that was endpoint-owned before its configured endpoint
			// was removed keeps its durable quarantine until the row is explicitly rebound/replaced.
			const originless = entries.some(
				entry =>
					entry.credential.origin === undefined &&
					!isBrokerRestrictedLocalInferenceCredential(provider, entry.credential),
			);
			if (
				originless &&
				(this.#endpointOwnedProviders.has(provider) ||
					this.#originBoundProviders.has(provider) ||
					this.#hasOriginQuarantineMarker(provider))
			) {
				this.#originBoundProviders.add(provider);
				this.#persistOriginQuarantineMarker(provider);
			}
		}
		for (const provider of removedProviders) {
			this.#setStoredCredentials(provider, []);
		}
	}

	/**
	 * Gets cached credentials for a provider.
	 * @param provider - Provider name (e.g., "anthropic", "openai")
	 * @returns Array of stored credentials, empty if none exist
	 */
	#getStoredCredentials(provider: string): StoredCredential[] {
		const storageProvider = resolveOAuthStorageProvider(provider);
		return this.#data.get(storageProvider) ?? [];
	}

	/**
	 * Updates in-memory credential cache for a provider.
	 * Removes the provider entry entirely if credentials array is empty.
	 * @param provider - Provider name (e.g., "anthropic", "openai")
	 * @param credentials - Array of stored credentials to cache
	 */
	#setStoredCredentials(provider: string, credentials: StoredCredential[]): void {
		const loaded = this.#data.has(provider);
		const current = this.#data.get(provider) ?? [];
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (
			!credentials.some(entry => entry.credential.origin === undefined) &&
			(this.#originBoundProviders.has(storageProvider) || this.#hasOriginQuarantineMarker(storageProvider))
		) {
			this.#originBoundProviders.delete(storageProvider);
			this.#clearOriginQuarantineMarker(storageProvider);
		}
		if (storedCredentialArraysEqual(current, credentials)) return;
		const identityOrderChanged =
			current.length !== credentials.length ||
			current.some(
				(entry, index) =>
					entry.id !== credentials[index]?.id || entry.credential.type !== credentials[index]?.credential.type,
			);
		// Refreshing tokens for the same OAuth account is not a configuration change: keep the provider's
		// evidence and configuration generations so catalogs discovered for that account stay current.
		const tokenRotationOnly =
			!identityOrderChanged && isOAuthTokenRotationOnly(storageProvider, current, credentials);
		if (tokenRotationOnly) {
			this.#rememberRotatedAccessTokens(storageProvider, current, credentials);
		} else {
			this.#forgetRotatedAccessTokens(storageProvider);
			this.#pruneResolvedStoredApiKeySecrets(storageProvider, credentials);
			this.#resolvedStoredApiKeyValues.delete(provider);
			this.#storedApiKeyResolutionInFlight.delete(provider);
		}
		if (credentials.length === 0) {
			this.#data.delete(provider);
		} else {
			this.#data.set(provider, credentials);
		}
		if (identityOrderChanged) this.#resetProviderAssignments(storageProvider);
		// The persisted usage cache is keyed by credential identity and shared with
		// sibling processes through agent.db. A first load of a provider's rows is
		// not a configuration change; purging there made every new process discard
		// its peers' reports and re-fetch provider usage at startup (#5939).
		if (!tokenRotationOnly && loaded) this.#invalidateUsageCacheForProvider(storageProvider);
		if (tokenRotationOnly) this.#bumpGeneration("oauth-token-rotation");
		else this.#bumpGeneration("credentials", provider);
	}

	#rememberRotatedAccessTokens(storageProvider: string, previous: StoredCredential[], next: StoredCredential[]): void {
		for (let index = 0; index < previous.length; index += 1) {
			const before = previous[index];
			const after = next[index];
			if (before?.credential.type !== "oauth" || after?.credential.type !== "oauth") continue;
			if (!before.credential.access || before.credential.access === after.credential.access) continue;
			const key = `${storageProvider}\u0000${before.id}`;
			const history = [before.credential.access, ...(this.#rotatedOAuthAccessTokens.get(key) ?? [])].slice(0, 4);
			this.#rotatedOAuthAccessTokens.set(key, history);
		}
	}

	#forgetRotatedAccessTokens(storageProvider: string): void {
		const prefix = `${storageProvider}\u0000`;
		for (const key of [...this.#rotatedOAuthAccessTokens.keys()]) {
			if (key.startsWith(prefix)) this.#rotatedOAuthAccessTokens.delete(key);
		}
	}

	#rememberResolvedStoredApiKeySecrets(storageProvider: string, reference: string, value: string): void {
		if (!value || value === REMOTE_REFRESH_SENTINEL) return;
		const values = [value];
		const token = parseStructuredApiKeyToken(value);
		if (token && token !== REMOTE_REFRESH_SENTINEL) values.push(token);
		for (const secret of values) {
			if (!secret || secret === REMOTE_REFRESH_SENTINEL) continue;
			const cacheKey = `${storageProvider}\u0000${reference}\u0000${secret}`;
			this.#resolvedStoredApiKeySecrets.delete(cacheKey);
			this.#resolvedStoredApiKeySecrets.set(cacheKey, { storageProvider, reference, secret });
		}
		while (this.#resolvedStoredApiKeySecrets.size > MAX_RESOLVED_STORED_API_KEY_SECRETS) {
			const oldest = this.#resolvedStoredApiKeySecrets.keys().next().value;
			if (oldest === undefined) break;
			this.#resolvedStoredApiKeySecrets.delete(oldest);
		}
	}

	#pruneResolvedStoredApiKeySecrets(storageProvider: string, credentials: readonly StoredCredential[]): void {
		// Usability must be recomputed after a store change. Redaction still needs
		// the values already handed to callers for references that remain active.
		for (const [cacheKey, entry] of this.#resolvedStoredApiKeySecrets) {
			if (entry.storageProvider !== storageProvider) continue;
			if (!credentials.some(({ credential }) => credential.type === "api_key" && credential.key === entry.reference))
				this.#resolvedStoredApiKeySecrets.delete(cacheKey);
		}
	}

	#resolveOAuthDedupeIdentityKey(provider: string, credential: OAuthCredential): string | null {
		return resolveCredentialIdentityKey(provider, credential);
	}

	#dedupeOAuthCredentials(provider: string, credentials: AuthCredential[]): AuthCredential[] {
		const seen = new Set<string>();
		const deduped: AuthCredential[] = [];
		for (let index = credentials.length - 1; index >= 0; index -= 1) {
			const credential = credentials[index];
			if (credential.type !== "oauth") {
				deduped.push(credential);
				continue;
			}
			const identityKey = this.#resolveOAuthDedupeIdentityKey(provider, credential);
			if (!identityKey) {
				deduped.push(credential);
				continue;
			}
			if (seen.has(identityKey)) {
				continue;
			}
			seen.add(identityKey);
			deduped.push(credential);
		}
		return deduped.reverse();
	}

	/**
	 * A refresh that establishes a legacy row's organization keeps that row and prunes any other row of the same
	 * identity (see {@link AuthStorage.#pruneDuplicateStoredCredentials}). The pruned row may be a newer login that
	 * carries the organization's display name, which refresh responses do not always return (OpenAI Codex looks the
	 * workspace name up only at login). Carry that name over so the surviving row keeps its label and stays
	 * selectable by `org:<name>`.
	 */
	#withDuplicateOrganizationName<T extends AuthCredential>(
		provider: string,
		entries: readonly StoredCredential[],
		targetId: number,
		credential: T,
	): T {
		if (credential.type !== "oauth" || credential.organizationName?.trim() || !credential.organizationId?.trim()) {
			return credential;
		}
		const identityKey = this.#resolveOAuthDedupeIdentityKey(provider, credential);
		if (!identityKey) return credential;
		for (const entry of entries) {
			if (entry.id === targetId || entry.credential.type !== "oauth") continue;
			const organizationName = entry.credential.organizationName?.trim();
			if (!organizationName) continue;
			if (this.#resolveOAuthDedupeIdentityKey(provider, entry.credential) !== identityKey) continue;
			return { ...credential, organizationName };
		}
		return credential;
	}

	#pruneDuplicateStoredCredentials(
		provider: string,
		entries: StoredCredential[],
		preferredCredentialId?: number,
	): StoredCredential[] {
		const selectedByIdentity = new Map<string, number>();
		for (let index = entries.length - 1; index >= 0; index -= 1) {
			const entry = entries[index];
			if (entry.credential.type !== "oauth") continue;
			const identityKey = this.#resolveOAuthDedupeIdentityKey(provider, entry.credential);
			if (!identityKey) continue;
			if (!selectedByIdentity.has(identityKey) || entry.id === preferredCredentialId) {
				selectedByIdentity.set(identityKey, entry.id);
			}
		}

		const selectedIds = new Set(selectedByIdentity.values());
		const kept: StoredCredential[] = [];
		const removed: StoredCredential[] = [];
		for (const entry of entries) {
			const identityKey =
				entry.credential.type === "oauth" ? this.#resolveOAuthDedupeIdentityKey(provider, entry.credential) : null;
			if (identityKey && !selectedIds.has(entry.id)) removed.push(entry);
			else kept.push(entry);
		}
		if (removed.length === 0) return kept;
		// A remote store's snapshot is the broker's truth and its synchronous delete can only throw: the broker owns
		// deduplication, so this client keeps the rows as served instead of failing (and warning) on every reload.
		if (this.#store.disableAuthCredentialRemote) return entries;
		// A duplicate whose delete failed is still active on disk, so it stays in memory too: this process never
		// publishes a pruned view that a reload would contradict.
		const stillActive = new Set<number>();
		for (const entry of removed) {
			try {
				this.#store.deleteAuthCredential(entry.id, "deduplicated duplicate credential");
			} catch (error) {
				stillActive.add(entry.id);
				logger.warn("Could not retire a deduplicated credential; keeping it", {
					provider,
					credentialId: entry.id,
					error: String(error),
				});
			}
		}
		const pruned = removed.filter(entry => !stillActive.has(entry.id));
		if (pruned.length === 0) return entries;
		const prunedIds = new Set(pruned.map(entry => entry.id));
		this.#clearSelectorsForRemovedCredential(provider, prunedIds, entries);
		this.#resetProviderAssignments(provider);
		return stillActive.size > 0 ? entries.filter(entry => !prunedIds.has(entry.id)) : kept;
	}

	/** Returns all credentials for a provider as an array */
	#getCredentialsForProvider(provider: string): AuthCredential[] {
		return this.#getStoredCredentials(provider).map(entry => entry.credential);
	}

	/** Composite key for round-robin tracking: "anthropic:oauth" or "openai:api_key" */
	#getProviderTypeKey(provider: string, type: AuthCredential["type"]): string {
		return `${provider}:${type}`;
	}

	/**
	 * Returns next index in round-robin sequence for load distribution.
	 * Increments stored counter and wraps at total.
	 */
	#getNextRoundRobinIndex(providerKey: string, total: number): number {
		if (total <= 1) return 0;
		const current = this.#providerRoundRobinIndex.get(providerKey) ?? -1;
		const next = (current + 1) % total;
		this.#providerRoundRobinIndex.set(providerKey, next);
		return next;
	}

	/**
	 * FNV-1a hash for deterministic session-to-credential mapping.
	 * Ensures the same session always starts with the same credential.
	 */
	#getHashedIndex(sessionId: string, total: number): number {
		if (total <= 1) return 0;
		return Bun.hash.xxHash32(sessionId) % total;
	}

	/**
	 * Returns credential indices in priority order for selection.
	 * With sessionId: starts from hashed index (consistent per session).
	 * Without sessionId: starts from round-robin index (load balancing).
	 * Order wraps around so all credentials are tried if earlier ones are blocked.
	 */
	#getCredentialOrder(providerKey: string, sessionId: string | undefined, total: number): number[] {
		if (total <= 1) return [0];
		const start = sessionId
			? this.#getHashedIndex(sessionId, total)
			: this.#getNextRoundRobinIndex(providerKey, total);
		const order: number[] = [];
		for (let i = 0; i < total; i++) {
			order.push((start + i) % total);
		}
		return order;
	}

	/**
	 * Returns the block expiry for a credential, cleaning up expired entries.
	 * A block recorded for one model only applies to that model; a block without a
	 * model applies to the whole credential. `modelId` is the requested model;
	 * omitting it conservatively treats every live block, scoped or not, as applicable.
	 */
	#getLiveCredentialBackoffEntries(providerKey: string, credentialIndex: number): CredentialBackoffEntry[] {
		const backoffMap = this.#credentialBackoff.get(providerKey);
		if (!backoffMap) return [];
		const entries = backoffMap.get(credentialIndex);
		if (!entries || entries.length === 0) return [];
		const now = Date.now();
		const live = entries.filter(entry => entry.untilMs > now);
		if (live.length !== entries.length) {
			if (live.length > 0) backoffMap.set(credentialIndex, live);
			else backoffMap.delete(credentialIndex);
			if (backoffMap.size === 0) this.#credentialBackoff.delete(providerKey);
		}
		return live;
	}

	/**
	 * A recorded scope may name a model or a model-family tier, so match a tier
	 * against the model id the same way limit scoping does. Without a requested
	 * model, callers that check availability stay conservative, while success
	 * clearing treats a scoped entry as unrelated to the unknown model.
	 */
	#backoffEntryMatchesModel(
		entryModel: string | undefined,
		modelId: string | undefined,
		conservativeWithoutModel: boolean,
	): boolean {
		if (entryModel === undefined) return true;
		const wanted = modelId?.trim().toLowerCase();
		if (wanted === undefined) return conservativeWithoutModel;
		const scope = entryModel.toLowerCase();
		if (scope === wanted) return true;
		return MODEL_FAMILY_TIERS.has(scope) && wanted.includes(scope);
	}

	#getApplicableCredentialBackoffs(
		providerKey: string,
		credentialIndex: number,
		modelId?: string,
	): CredentialBackoffEntry[] {
		return this.#getLiveCredentialBackoffEntries(providerKey, credentialIndex).filter(entry =>
			this.#backoffEntryMatchesModel(entry.modelId, modelId, true),
		);
	}

	#getCredentialBlockedUntil(providerKey: string, credentialIndex: number, modelId?: string): number | undefined {
		let blockedUntil: number | undefined;
		for (const entry of this.#getApplicableCredentialBackoffs(providerKey, credentialIndex, modelId)) {
			if (blockedUntil === undefined || entry.untilMs > blockedUntil) blockedUntil = entry.untilMs;
		}
		return blockedUntil;
	}

	/** Clears matching recorded blocks for one credential row. */
	#clearCredentialBackoffEntries(
		providerKey: string,
		credentialIndex: number,
		predicate: (entry: CredentialBackoffEntry) => boolean,
	): void {
		const backoffMap = this.#credentialBackoff.get(providerKey);
		if (!backoffMap) return;
		const entries = backoffMap.get(credentialIndex);
		if (!entries) return;
		const remaining = entries.filter(entry => !predicate(entry));
		if (remaining.length > 0) backoffMap.set(credentialIndex, remaining);
		else backoffMap.delete(credentialIndex);
		if (backoffMap.size === 0) this.#credentialBackoff.delete(providerKey);
	}

	/**
	 * Returns the live backoff for one stored row for the requested model, if any.
	 * `usageLimit` is true only when every applicable recorded cause is a usage limit.
	 */
	getCredentialBackoff(provider: string, rowId: number, modelId?: string): CredentialBackoffStatus | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const entries = this.#getStoredCredentials(storageProvider);
		const index = entries.findIndex(entry => entry.id === rowId);
		const entry = index === -1 ? undefined : entries[index];
		if (!entry) return undefined;
		const live = this.#getApplicableCredentialBackoffs(
			this.#getProviderTypeKey(storageProvider, entry.credential.type),
			index,
			modelId,
		);
		if (live.length === 0) return undefined;
		let untilMs = 0;
		for (const block of live) if (block.untilMs > untilMs) untilMs = block.untilMs;
		return { untilMs, usageLimit: live.every(block => block.cause === "usage_limit") };
	}

	/** Whether a stored row has a live usage-limit block that applies to every model. */
	hasWideUsageLimitBackoff(provider: string, rowId: number): boolean {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const entries = this.#getStoredCredentials(storageProvider);
		const index = entries.findIndex(entry => entry.id === rowId);
		const entry = index === -1 ? undefined : entries[index];
		if (!entry) return false;
		return this.#getLiveCredentialBackoffEntries(
			this.#getProviderTypeKey(storageProvider, entry.credential.type),
			index,
		).some(block => block.modelId === undefined && block.cause === "usage_limit");
	}

	/**
	 * Clears usage-limit backoff that a successful provider request disproves. A
	 * model-scoped block for another model survives success on this model.
	 */
	recordRequestSuccess(provider: string, rowId: number, modelId?: string): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const entries = this.#getStoredCredentials(storageProvider);
		const index = entries.findIndex(entry => entry.id === rowId);
		const entry = index === -1 ? undefined : entries[index];
		if (!entry) return;
		this.#clearCredentialBackoffEntries(
			this.#getProviderTypeKey(storageProvider, entry.credential.type),
			index,
			backoff => backoff.cause === "usage_limit" && this.#backoffEntryMatchesModel(backoff.modelId, modelId, false),
		);
	}

	/** Checks if a credential is temporarily blocked due to usage limits. */
	#isCredentialBlocked(providerKey: string, credentialIndex: number, modelId?: string): boolean {
		return this.#getCredentialBlockedUntil(providerKey, credentialIndex, modelId) !== undefined;
	}

	/** Marks a credential as blocked until the specified time, optionally for one model. */
	#markCredentialBlocked(
		providerKey: string,
		credentialIndex: number,
		blockedUntilMs: number,
		modelId?: string,
		cause: CredentialBackoffCause = "usage_limit",
	): void {
		const scoped = modelId?.trim() || undefined;
		const backoffMap = this.#credentialBackoff.get(providerKey) ?? new Map<number, CredentialBackoffEntry[]>();
		const entries = backoffMap.get(credentialIndex) ?? [];
		// Keep scopes and causes independent so clearing a usage-limit block never
		// drops a live auth-failure or refresh-failure block for the same scope.
		const existing = entries.find(entry => entry.modelId === scoped && entry.cause === cause);
		if (existing) {
			if (blockedUntilMs > existing.untilMs) existing.untilMs = blockedUntilMs;
		} else entries.push({ untilMs: blockedUntilMs, modelId: scoped, cause });
		backoffMap.set(credentialIndex, entries);
		this.#credentialBackoff.set(providerKey, backoffMap);
	}

	#recordSessionApiKeyResolution(
		provider: string,
		sessionId: string | undefined,
		rowId: number | undefined,
		options: AuthApiKeyOptions | undefined,
		switchGeneration: number,
	): void {
		if (!sessionId) return;
		if (this.getSessionCredentialSwitchGeneration(provider, sessionId) !== switchGeneration) return;
		const sessions = this.#sessionApiKeyResolutions.get(provider) ?? new Map();
		sessions.set(sessionId, {
			rowId,
			switchGeneration,
			...(options?.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
			...(options?.modelId === undefined ? {} : { modelId: options.modelId }),
		});
		this.#sessionApiKeyResolutions.set(provider, sessions);
	}

	/** Records which credential was used for a session (for rate-limit switching). */
	#recordSessionCredential(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
		index: number,
	): void {
		if (!sessionId) return;
		const sessionMap = this.#sessionLastCredential.get(provider) ?? new Map();
		sessionMap.set(sessionId, { type, index });
		this.#sessionLastCredential.set(provider, sessionMap);
	}

	/** Retrieves the last credential used by a session. */
	#getSessionCredential(
		provider: string,
		sessionId: string | undefined,
	): { type: AuthCredential["type"]; index: number } | undefined {
		if (!sessionId) return undefined;
		return this.#sessionLastCredential.get(provider)?.get(sessionId);
	}

	/** Returns the credential type selected for a provider/session, if one has been recorded. */
	getSessionCredentialType(provider: string, sessionId?: string): AuthCredential["type"] | undefined {
		return this.#getSessionCredential(resolveOAuthStorageProvider(provider), sessionId)?.type;
	}

	/** Clears the last credential used by a session for a provider. */
	#clearSessionCredential(provider: string, sessionId: string | undefined): void {
		if (!sessionId) return;
		const sessionMap = this.#sessionLastCredential.get(provider);
		if (!sessionMap) return;
		sessionMap.delete(sessionId);
		if (sessionMap.size === 0) {
			this.#sessionLastCredential.delete(provider);
		}
	}

	#formatCredentialSelector(selector: AuthCredentialSelector): string {
		return `${selector.kind}:${selector.value}`;
	}

	#credentialMatchesSelector(entry: StoredCredential, selector: AuthCredentialSelector): boolean {
		switch (selector.kind) {
			case "id":
				return String(entry.id) === selector.value;
			case "email":
				return (
					entry.credential.type === "oauth" &&
					typeof entry.credential.email === "string" &&
					entry.credential.email.toLowerCase() === selector.value.toLowerCase()
				);
			case "account":
				return entry.credential.type === "oauth" && entry.credential.accountId === selector.value;
			case "project":
				return entry.credential.type === "oauth" && entry.credential.projectId === selector.value;
			case "org":
				return (
					entry.credential.type === "oauth" && oauthCredentialMatchesOrganization(entry.credential, selector.value)
				);
		}
	}

	#findCredentialBySelector(provider: string, selector: AuthCredentialSelector): IndexedStoredCredential | undefined {
		const stored = this.#getStoredCredentials(provider);
		const designated = this.#entriesDesignatedBySelector(stored, selector);
		// Organization names are not unique, so an organization selector naming several rows is rejected rather than
		// resolved to the first. Email/account/project selectors keep resolving to the first row: pins persisted in
		// config and session history use those kinds, and they are not organization-aware.
		if (selector.kind === "org" && designated.length > 1) {
			const ids = designated.map(entry => entry.id);
			throw new OAuthCredentialSelectorError(
				"ambiguous",
				resolveOAuthStorageProvider(provider),
				selector,
				`Selector ${this.#formatCredentialSelector(selector)} matches multiple stored credentials for ${provider} (ids: ${ids.join(", ")}); choose one with id:<row-id>`,
				ids,
			);
		}
		const [entry] = designated;
		return entry ? { ...entry, index: stored.indexOf(entry) } : undefined;
	}

	/**
	 * Rows whose removal invalidates a selector, mirroring {@link AuthStorage.#findCredentialBySelector}: the row an
	 * email/account/project/id selector resolves to (the first match), or every row an `org:` selector designates,
	 * because removing one of several designated organizations would otherwise retarget the selector to another.
	 */
	#entriesSelectedBySelector<T extends StoredCredential>(
		entries: readonly T[],
		selector: AuthCredentialSelector,
	): T[] {
		const designated = this.#entriesDesignatedBySelector(entries, selector);
		return selector.kind === "org" ? designated : designated.slice(0, 1);
	}

	/**
	 * Every stored row a selector designates. An `org:` value prefers an exact organization-id match over
	 * display-name matches; more than one designated row means the selector is ambiguous.
	 */
	#entriesDesignatedBySelector<T extends StoredCredential>(
		entries: readonly T[],
		selector: AuthCredentialSelector,
	): T[] {
		if (selector.kind === "org") {
			return selectOrganizationMatches(entries, selector.value, entry =>
				entry.credential.type === "oauth" ? entry.credential : undefined,
			);
		}
		return entries.filter(entry => this.#credentialMatchesSelector(entry, selector));
	}

	#credentialMatchesInventorySelector(row: CredentialInventoryRecord, selector: AuthCredentialSelector): boolean {
		if (row.disabled || row.credentialKind !== "oauth") return false;
		switch (selector.kind) {
			case "id":
				return String(row.id) === selector.value;
			case "email":
				return (row.email ?? row.identityLabel)?.toLowerCase() === selector.value.toLowerCase();
			case "account":
				return (row.accountId ?? row.identityLabel) === selector.value;
			case "project":
				return (row.projectId ?? row.identityLabel) === selector.value;
			case "org":
				return oauthCredentialMatchesOrganization(row, selector.value);
		}
	}
	#getCredentialSelector(
		provider: string,
		options?: AuthApiKeyOptions,
		sessionId?: string,
	): AuthCredentialSelector | undefined {
		if (options?.credentialSelector) return options.credentialSelector;
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (sessionId) {
			if (this.#sessionCredentialAutoMasks.get(sessionId)?.has(storageProvider)) return undefined;
			const scoped = this.#sessionCredentialSelectors.get(sessionId)?.get(storageProvider);
			if (scoped) return scoped;
		}
		return this.#runtimeCredentialSelectors.get(storageProvider);
	}

	#getPreferredCredentialSelector(provider: string, options?: AuthApiKeyOptions): AuthCredentialSelector | undefined {
		return (
			options?.preferredCredentialSelector ??
			this.#runtimePreferredCredentialSelectors.get(resolveOAuthStorageProvider(provider))
		);
	}

	/**
	 * Providers whose configured preference list names one stored credential row through more than one entry, for
	 * example `email:` and `account:` selectors for the same login. Startup rejects such a list.
	 */
	findDuplicateCredentialPreferences(): Array<{ provider: string; credentialId: number }> {
		const duplicates: Array<{ provider: string; credentialId: number }> = [];
		for (const [provider, preferences] of this.#configuredCredentialPreferences) {
			const credentialId = this.#duplicateConfiguredPreferenceRow(provider, preferences);
			if (credentialId !== undefined) duplicates.push({ provider, credentialId });
		}
		return duplicates;
	}

	/** Id of the first stored row that two entries of `preferences` both designate; undefined when every entry differs. */
	#duplicateConfiguredPreferenceRow(
		provider: string,
		preferences: readonly ConfiguredCredentialPreference[],
	): number | undefined {
		const designatedIds = new Set<number>();
		for (const { selector } of preferences) {
			const credentialId = this.#findPreferredCredential(provider, selector)?.id;
			if (credentialId === undefined) continue;
			if (designatedIds.has(credentialId)) return credentialId;
			designatedIds.add(credentialId);
		}
		return undefined;
	}

	/**
	 * Row a configured preference designates. An `org:` preference names an organization id only, never a display name,
	 * so removing one row cannot retarget it to another organization whose name equals that id. It designates the one
	 * OAuth row of that organization; when a later login adds a second row of the same organization it designates
	 * nothing, because a soft preference must never fail credential selection.
	 */
	#findPreferredCredential(provider: string, selector: AuthCredentialSelector): IndexedStoredCredential | undefined {
		if (selector.kind !== "org") return this.#findCredentialBySelector(provider, selector);
		const wanted = selector.value.trim().toLowerCase();
		if (!wanted) return undefined;
		const stored = this.#getStoredCredentials(provider);
		const designated = stored.filter(
			entry => entry.credential.type === "oauth" && entry.credential.organizationId?.trim().toLowerCase() === wanted,
		);
		if (designated.length !== 1) return undefined;
		const [entry] = designated;
		return { ...entry!, index: stored.indexOf(entry!) };
	}

	/**
	 * Reorder `candidates` by the provider's configured preference list: usable entries under their cap first, in list
	 * order; then the remaining candidates in their ranked order; then entries at or over their cap, in list order.
	 * Missing and blocked entries are skipped and keep their ranked position. A list that names one stored row twice
	 * (startup rejects it, but a later login can make two entries resolve to one row) is ignored as a whole rather than
	 * applying one entry's position and cap and dropping the other's.
	 */
	async #applyConfiguredCredentialPreferences(
		provider: string,
		providerKey: string,
		candidates: Array<{
			selection: OAuthCredentialSelection;
			usage: UsageReport | null;
			usageChecked: boolean;
		}>,
		strategy: CredentialRankingStrategy | undefined,
		options?: AuthApiKeyOptions,
	): Promise<void> {
		const preferences = this.#configuredCredentialPreferences.get(resolveOAuthStorageProvider(provider));
		if (!preferences) return;
		const duplicateCredentialId = this.#duplicateConfiguredPreferenceRow(provider, preferences);
		if (duplicateCredentialId !== undefined) {
			const storageProvider = resolveOAuthStorageProvider(provider);
			if (!this.#warnedDuplicateCredentialPreferences.has(storageProvider)) {
				this.#warnedDuplicateCredentialPreferences.add(storageProvider);
				logger.warn("Configured credential preferences name one account twice; using normal ranking", {
					provider: storageProvider,
					credentialId: duplicateCredentialId,
				});
			}
			return;
		}
		type Candidate = (typeof candidates)[number];
		const matched: Array<{ candidate: Candidate; maxUsedFraction: number | undefined }> = [];
		const claimed = new Set<Candidate>();
		for (const preference of preferences) {
			const designated = this.#findPreferredCredential(provider, preference.selector);
			if (!designated) continue;
			const position = this.#findUsableOAuthCandidate(
				provider,
				providerKey,
				candidates,
				{ kind: "id", value: String(designated.id) },
				options?.modelId,
			);
			if (position < 0) continue;
			const candidate = candidates[position]!;
			claimed.add(candidate);
			matched.push({ candidate, maxUsedFraction: preference.maxUsedFraction });
		}
		if (matched.length === 0) return;
		// Ranking already fetched usage for strategy-backed providers; fetch only what a cap still needs.
		await Promise.all(
			matched.map(async ({ candidate, maxUsedFraction }) => {
				if (maxUsedFraction === undefined || candidate.usageChecked) return;
				candidate.usage = await this.#getUsageReport(provider, candidate.selection.credential, {
					baseUrl: options?.baseUrl,
					timeoutMs: this.#usageRequestTimeoutMs,
					signal: options?.signal,
					credentialId: candidate.selection.id,
				});
				candidate.usageChecked = true;
			}),
		);
		const preferred: Candidate[] = [];
		const capped: Candidate[] = [];
		for (const { candidate, maxUsedFraction } of matched) {
			const scopedUsage =
				candidate.usage && options?.modelId
					? {
							...candidate.usage,
							limits: candidate.usage.limits.filter(limit =>
								this.#limitAppliesToModel(limit, options.modelId, candidate.usage!.limits),
							),
						}
					: candidate.usage;
			const usedFraction =
				maxUsedFraction === undefined ? undefined : this.#maxKnownUsedFraction(scopedUsage, strategy);
			if (maxUsedFraction !== undefined && usedFraction !== undefined && usedFraction >= maxUsedFraction) {
				capped.push(candidate);
			} else {
				preferred.push(candidate);
			}
		}
		const rest = candidates.filter(candidate => !claimed.has(candidate));
		candidates.splice(0, candidates.length, ...preferred, ...rest, ...capped);
	}

	/**
	 * Position in `candidates` of the OAuth row `selector` designates, or -1 when it is missing, not OAuth, or blocked.
	 * Candidates are matched by stored row id: `#findCredentialBySelector` indexes the full provider list (API-key rows
	 * included) while candidate selections and the OAuth backoff map use OAuth-only indices.
	 */
	#findUsableOAuthCandidate(
		provider: string,
		providerKey: string,
		candidates: ReadonlyArray<{ selection: OAuthCredentialSelection }>,
		selector: AuthCredentialSelector,
		modelId?: string,
	): number {
		const designated = this.#findCredentialBySelector(provider, selector);
		if (designated?.credential.type !== "oauth") return -1;
		const position = candidates.findIndex(candidate => candidate.selection.id === designated.id);
		if (position < 0) return -1;
		return this.#isCredentialBlocked(providerKey, candidates[position]!.selection.index, modelId) ? -1 : position;
	}

	/** Highest reported used fraction across known usage windows; undefined when no window reports one. */
	#maxKnownUsedFraction(
		usage: UsageReport | null,
		strategy: CredentialRankingStrategy | undefined,
	): number | undefined {
		if (!usage) return undefined;
		const limits = strategy ? Object.values(strategy.findWindowLimits(usage)) : usage.limits;
		let maxUsed: number | undefined;
		for (const limit of limits) {
			const usedFraction = limit?.amount.usedFraction;
			if (typeof usedFraction !== "number" || !Number.isFinite(usedFraction)) continue;
			maxUsed = maxUsed === undefined ? usedFraction : Math.max(maxUsed, usedFraction);
		}
		return maxUsed;
	}

	#assertCredentialSelectorUsable(provider: string, selector: AuthCredentialSelector, owner?: object): void {
		if (this.#runtimeOverrides.has(provider)) {
			throw new Error(
				`Credential selector ${this.#formatCredentialSelector(selector)} cannot be used for ${provider} while a runtime API key override is active`,
			);
		}
		const selected = this.#findCredentialBySelector(provider, selector);
		const configOverride = this.#configOverrideRegistration(provider, owner);
		if (configOverride && !(configOverride.envSourced && selected?.credential.type === "api_key")) {
			throw new Error(
				`Credential selector ${this.#formatCredentialSelector(selector)} cannot be used for ${provider} while a config API key override is active`,
			);
		}
		if (!selected) {
			throw new Error(`No credential found for ${provider} matching ${this.#formatCredentialSelector(selector)}`);
		}
	}

	/**
	 * Validates a preferred-credential selector (`--prefer-credential`). Unlike
	 * {@link AuthStorage.#assertCredentialSelectorUsable}, the match must resolve
	 * to an OAuth row specifically — the soft-preference/quota-fallback path is
	 * meaningless for a single static API key.
	 */
	#assertPreferredCredentialSelectorUsable(provider: string, selector: AuthCredentialSelector, owner?: object): void {
		if (this.#runtimeOverrides.has(provider) || this.#hasConfigOverride(provider, owner)) {
			throw new Error(
				`Preferred credential selector ${this.#formatCredentialSelector(selector)} cannot be used for ${provider} while an API key override is active`,
			);
		}
		const selected = this.#findCredentialBySelector(provider, selector);
		if (selected?.credential.type !== "oauth") {
			throw new Error(
				`No active credential found for ${provider} matching ${this.#formatCredentialSelector(selector)}`,
			);
		}
	}

	#resolveSelectedStoredCredential(
		provider: string,
		options?: AuthApiKeyOptions,
		sessionId?: string,
	): IndexedStoredCredential | undefined {
		if (this.#persistedCredentialsRequired && this.#persistedCredentialRowId !== undefined) {
			const storageProvider = resolveOAuthStorageProvider(provider);
			if (this.#persistedCredentialProvider !== storageProvider)
				throw new Error("Hosted children require the parent's persisted credential provider.");
			const stored = this.#getStoredCredentials(storageProvider);
			const index = stored.findIndex(entry => entry.id === this.#persistedCredentialRowId);
			const entry = index < 0 ? undefined : stored[index];
			if (!entry) throw new Error("Hosted children require the parent's persisted credential row.");
			return { id: entry.id, credential: entry.credential, index, revision: entry.revision };
		}
		const selector = this.#getCredentialSelector(provider, options, sessionId);
		if (!selector) return undefined;
		this.#assertCredentialSelectorUsable(resolveOAuthStorageProvider(provider), selector, options?.owner);
		const selected = this.#findCredentialBySelector(provider, selector);
		if (!selected) {
			throw new Error(`No credential found for ${provider} matching ${this.#formatCredentialSelector(selector)}`);
		}
		return selected;
	}
	/**
	 * Selects a credential of the specified type for a provider.
	 * Returns both the credential and its index in the original array (for updates/removal).
	 * Uses deterministic hashing for session stickiness and skips blocked credentials when possible.
	 */
	#selectCredentialByType<T extends AuthCredential["type"]>(
		provider: string,
		type: T,
		sessionId?: string,
		isUsable?: (credential: Extract<AuthCredential, { type: T }>, index: number) => boolean | undefined,
	): IndexedStoredCredential<Extract<AuthCredential, { type: T }>> | undefined {
		const credentials = this.#getStoredCredentials(provider)
			.map((entry, index) => ({ entry, index }))
			.filter(
				(
					item,
				): item is {
					entry: StoredCredential & { credential: Extract<AuthCredential, { type: T }> };
					index: number;
				} => item.entry.credential.type === type,
			)
			.map(({ entry, index }) => ({
				id: entry.id,
				credential: entry.credential,
				index,
				revision: entry.revision,
			}));

		if (credentials.length === 0) return undefined;

		const providerKey = this.#getProviderTypeKey(provider, type);
		const order = this.#getCredentialOrder(providerKey, sessionId, credentials.length);
		for (const idx of order) {
			const candidate = credentials[idx];
			if (
				!this.#isCredentialBlocked(providerKey, candidate.index) &&
				(isUsable === undefined || isUsable(candidate.credential, candidate.index) !== false)
			) {
				return candidate;
			}
		}

		return order
			.map(idx => credentials[idx])
			.find(candidate => isUsable === undefined || isUsable(candidate.credential, candidate.index) !== false);
	}

	#selectApiKeyCredential(
		provider: string,
		sessionId?: string,
		excludedIndices: ReadonlySet<number> = new Set(),
		modelId?: string,
		includeKnownUnusable = false,
	): IndexedStoredCredential<ApiKeyCredential> | undefined {
		const skipCommandBacked = this.#persistedCredentialsRequired && this.#inheritedRuntimeAuthProviders.has(provider);
		const credentials = this.#getStoredCredentials(provider)
			.map((entry, index) => ({ entry, index }))
			.filter(
				(item): item is { entry: StoredCredential & { credential: ApiKeyCredential }; index: number } =>
					item.entry.credential.type === "api_key" &&
					(!skipCommandBacked || !isStoredApiKeyReference(item.entry.credential.key)),
			)
			.map(({ entry, index }) => ({ id: entry.id, credential: entry.credential, index, revision: entry.revision }));
		if (credentials.length === 0) return undefined;

		const providerKey = this.#getProviderTypeKey(provider, "api_key");
		const order = this.#getCredentialOrder(providerKey, sessionId, credentials.length);
		const ordered = order
			.map(index => credentials[index])
			.filter(entry => !excludedIndices.has(entry.index))
			.filter(
				entry => includeKnownUnusable || this.#storedApiKeyUsability(provider, entry.credential.key) !== false,
			);
		const unblocked = ordered.filter(entry => !this.#isCredentialBlocked(providerKey, entry.index, modelId));
		const candidates = unblocked.length > 0 ? unblocked : ordered;
		return candidates.sort((left, right) => {
			const usabilityRank = (credential: ApiKeyCredential): number =>
				this.#storedApiKeyUsability(provider, credential.key) === true ? 0 : 1;
			return usabilityRank(left.credential) - usabilityRank(right.credential);
		})[0];
	}

	/**
	 * Clears round-robin and session assignment state for a provider.
	 * Called when credentials are added/removed to prevent stale index references.
	 */
	#resetProviderAssignments(provider: string): void {
		for (const key of this.#providerRoundRobinIndex.keys()) {
			if (key.startsWith(`${provider}:`)) {
				this.#providerRoundRobinIndex.delete(key);
			}
		}
		this.#sessionLastCredential.delete(provider);
		for (const key of this.#credentialBackoff.keys()) {
			if (key.startsWith(`${provider}:`)) {
				this.#credentialBackoff.delete(key);
			}
		}
	}

	/**
	 * Updates a credential at index after OAuth token refresh. Returns the credential actually stored, which may
	 * carry an organization name over from a pruned duplicate; callers that compare against or hand out the
	 * refreshed credential must use the returned value.
	 */
	#replaceCredentialAt<T extends AuthCredential>(
		provider: string,
		index: number,
		credential: T,
		persist = true,
		expectedId?: number,
	): T {
		const entries = this.#getStoredCredentials(provider);
		if (index < 0 || index >= entries.length) return credential;
		const target = entries[index];
		if ((expectedId !== undefined && target.id !== expectedId) || target.credential.origin !== credential.origin) {
			throw new Error("Credential authority changed during refresh");
		}
		let named = this.#withDuplicateOrganizationName(provider, entries, target.id, credential);
		let pruneDuplicates = true;
		if (!this.#store.refreshSnapshot) {
			if (persist) {
				this.#store.updateAuthCredential(target.id, named);
			} else if (named !== credential && named.type === "oauth" && named.organizationId && named.organizationName) {
				const carried = this.#persistCarriedOrganizationName(
					provider,
					target.id,
					credential,
					named.organizationId,
					named.organizationName,
				);
				named = carried.credential;
				pruneDuplicates = carried.pruneDuplicates;
			}
		}
		credential = named;
		const updated = [...entries];
		updated[index] = { id: target.id, credential };
		const configurationGeneration = this.#getProviderConfigurationGeneration(provider);
		this.#setStoredCredentials(
			provider,
			pruneDuplicates ? this.#pruneDuplicateStoredCredentials(provider, updated, target.id) : updated,
		);
		// Callers use the refresh generation to discount configuration bumps caused by a refresh, so it only
		// advances when this refresh bumped configuration; token rotation for a known account does not.
		if (
			configurationGeneration !== this.#getProviderConfigurationGeneration(provider) &&
			credential.type === "oauth" &&
			target.credential.type === "oauth" &&
			oauthNonTokenFieldsEqual(credential, target.credential) &&
			(credential.access !== target.credential.access ||
				credential.refresh !== target.credential.refresh ||
				credential.expires !== target.credential.expires)
		) {
			const storageProvider = resolveOAuthStorageProvider(provider);
			this.#providerOAuthRefreshGenerations.set(
				storageProvider,
				this.getProviderOAuthRefreshGeneration(storageProvider) + 1,
			);
		}
		return credential;
	}

	/**
	 * Adds a name carried over from a duplicate row to a row whose refresh lease already persisted the tokens. A peer
	 * may have rotated those tokens since, so only the name is written, conditionally on the row as it is now.
	 *
	 * Returns the credential to cache and return to the refresh caller, and whether the duplicate rows of its identity
	 * may be pruned. Whenever the row could be read, the credential is the row as stored, so a peer's newer tokens are
	 * never replaced by this refresh's snapshot:
	 * - written: the row as stored with the carried name, prune.
	 * - condition lost because a peer named the row first or changed its workspace: the row as stored now, prune.
	 * - condition lost because the row is no longer active: the refreshed credential, and keep the duplicate, since
	 *   pruning it would leave no active row for the identity.
	 * - store has no name-only writer, or the write failed: the refreshed credential without the carried name, prune.
	 *   The row holding the lease-committed tokens stays authoritative: a kept duplicate would win the next reload's
	 *   dedupe (it keeps the later row) with its older, possibly rotated-out tokens. The name is then lost as it was
	 *   before names were carried, and the refresh itself succeeds.
	 * - condition lost and the row cannot be re-read: the refreshed credential, and keep the duplicate, since the row
	 *   may no longer be active.
	 */
	#persistCarriedOrganizationName<T extends AuthCredential>(
		provider: string,
		id: number,
		credential: T,
		organizationId: string,
		carriedName: string,
	): { credential: T; pruneDuplicates: boolean } {
		if (!this.#store.setOAuthOrganizationNameIfUnset) return { credential, pruneDuplicates: true };
		let written: AuthCredential | undefined;
		try {
			written = this.#store.setOAuthOrganizationNameIfUnset(id, organizationId, carriedName);
		} catch (error) {
			logger.warn("OAuth refresh could not persist the workspace name carried from a duplicate credential", {
				provider,
				credentialId: id,
				error: String(error),
			});
			return { credential, pruneDuplicates: true };
		}
		// The writer only updates an active OAuth row, the same row and credential type as `credential`.
		if (written) return { credential: written as T, pruneDuplicates: true };
		try {
			const current = this.#store.listAuthCredentials(provider).find(entry => entry.id === id)?.credential;
			if (current?.type !== credential.type) return { credential, pruneDuplicates: false };
			return { credential: current as T, pruneDuplicates: true };
		} catch (error) {
			// The conditional write lost and the row cannot be read back, so it may no longer be active: keep the
			// duplicate rather than risk leaving the identity without an active row.
			logger.warn("OAuth refresh could not re-read a credential after its workspace name write lost", {
				provider,
				credentialId: id,
				error: String(error),
			});
			return { credential, pruneDuplicates: false };
		}
	}

	/**
	 * CAS-style disable used when OAuth refresh definitively fails: only disables
	 * persisted `data` still matches the credential we attempted to refresh.
	 * Returns `false` when a peer rotated the row between our pre-check and the
	 * disable, so the caller can reload and retry instead of clobbering the
	 * freshly-rotated credential.
	 */
	#tryDisableCredentialAtIfMatches(
		provider: string,
		index: number,
		expectedCredential: AuthCredential,
		disabledCause: string,
		expectedId?: number,
	): boolean {
		const entries = this.#getStoredCredentials(provider);
		const targetIndex = expectedId === undefined ? index : entries.findIndex(entry => entry.id === expectedId);
		if (targetIndex < 0 || targetIndex >= entries.length) return false;
		const target = entries[targetIndex];
		if (expectedId !== undefined && target.id !== expectedId) return false;
		const serialized = serializeCredential(provider, expectedCredential);
		if (!serialized) return false;
		const disabled = this.#store.tryDisableAuthCredentialIfMatches(target.id, serialized.data, disabledCause);
		if (!disabled) return false;
		const updated = entries.filter((_value, idx) => idx !== targetIndex);
		this.#setStoredCredentials(provider, updated);
		this.#clearSelectorsForRemovedCredential(provider, new Set([target.id]), entries);
		this.#resetProviderAssignments(provider);
		this.#emitCredentialDisabled({ provider, disabledCause });
		return true;
	}

	/**
	 * Whether the persisted row `credentialId` is still an OAuth credential holding
	 * `refreshToken`. Used by the refresh-failure path to tell "a peer rotated this
	 * row" (retry is worthwhile) apart from "the row is unchanged but the CAS
	 * predicate cannot match it" (retry replays the same failing refresh).
	 */
	#credentialRowHoldsRefreshToken(provider: string, credentialId: number, refreshToken: string): boolean {
		const row = this.#store.listAuthCredentials(provider).find(entry => entry.id === credentialId);
		const credential = row?.credential;
		return credential?.type === "oauth" && credential.refresh === refreshToken;
	}

	/**
	 * Soft-deletes a row by id, bypassing the data-equality CAS. Only safe when the
	 * caller has confirmed the row still holds the credential it attempted to
	 * refresh, so no peer rotation can be clobbered. The store write runs first:
	 * when it throws, memory, selectors, and listeners are left untouched.
	 */
	#disableCredentialById(provider: string, credentialId: number, disabledCause: string): void {
		this.#store.deleteAuthCredential(credentialId, disabledCause);
		const entries = this.#getStoredCredentials(provider);
		this.#setStoredCredentials(
			provider,
			entries.filter(entry => entry.id !== credentialId),
		);
		this.#clearSelectorsForRemovedCredential(provider, new Set([credentialId]), entries);
		this.#resetProviderAssignments(provider);
		this.#emitCredentialDisabled({ provider, disabledCause });
	}

	/**
	 * Disable one credential through an authoritative remote store and reconcile
	 * this AuthStorage instance only after that write succeeds. Remote stores
	 * must never be mutated through the synchronous local delete path because
	 * their snapshots do not own persistence authority.
	 */
	async #disableCredentialRemotely(
		provider: string,
		credentialId: number,
		disabledCause: string,
		signal?: AbortSignal,
		expectedRevision?: number,
	): Promise<boolean> {
		const disable = this.#store.disableAuthCredentialRemote?.bind(this.#store);
		if (!disable) return false;
		const disabled = await disable(credentialId, disabledCause, signal, expectedRevision);
		if (!disabled) return false;
		const entries = this.#getStoredCredentials(provider);
		if (!entries.some(entry => entry.id === credentialId)) return true;
		this.#setStoredCredentials(
			provider,
			entries.filter(entry => entry.id !== credentialId),
		);
		this.#clearSelectorsForRemovedCredential(provider, new Set([credentialId]), entries);
		this.#resetProviderAssignments(provider);
		this.#emitCredentialDisabled({ provider, disabledCause });
		return true;
	}

	/** Clear every selector whose durable/in-memory target was just removed. */
	#clearSelectorsForRemovedCredential(
		provider: string,
		removedIds: ReadonlySet<number>,
		previousEntries: readonly StoredCredential[] = this.#getStoredCredentials(provider),
	): void {
		const storageProvider = resolveOAuthStorageProvider(provider);
		for (const [scopeId, selectors] of this.#sessionCredentialSelectors) {
			const selector = selectors.get(storageProvider);
			if (!selector) continue;
			const selected = this.#entriesSelectedBySelector(previousEntries, selector);
			if (selected.some(entry => removedIds.has(entry.id))) {
				this.markSessionCredentialUnavailable(scopeId, storageProvider, selector);
			}
		}
		for (const [sessionId, sticky] of this.#sessionLastCredential.get(storageProvider) ?? []) {
			if (removedIds.has(previousEntries[sticky.index]?.id ?? -1))
				this.#clearSessionCredential(storageProvider, sessionId);
		}
	}

	#emitCredentialDisabled(event: CredentialDisabledEvent): void {
		if (this.#credentialDisabledListeners.size === 0) {
			// No subscribers — buffer for later replay. Cap the backlog so a process that runs
			// without subscribers for a long time can't grow memory unboundedly; drop oldest
			// under pressure.
			if (this.#pendingDisabledEvents.length >= MAX_PENDING_DISABLED_EVENTS) {
				this.#pendingDisabledEvents.shift();
			}
			this.#pendingDisabledEvents.push(event);
			return;
		}
		// Snapshot before iteration so a listener that subscribes/unsubscribes during fan-out
		// can't observe a partially-mutated set or receive an event it just registered for.
		const listeners = [...this.#credentialDisabledListeners];
		for (const listener of listeners) {
			this.#invokeListener(listener, event);
		}
	}

	#invokeListener(
		listener: (event: CredentialDisabledEvent) => void | Promise<void>,
		event: CredentialDisabledEvent,
	): void {
		const logListenerError = (error: unknown): void => {
			logger.warn("onCredentialDisabled listener threw", { provider: event.provider, error: String(error) });
		};
		try {
			const result = listener(event);
			if (result && typeof (result as PromiseLike<void>).then === "function") {
				(result as Promise<void>).catch(logListenerError);
			}
		} catch (error) {
			logListenerError(error);
		}
	}

	#invokeOAuthWarningListener(
		listener: (event: OAuthWarningEvent) => void | Promise<void>,
		event: OAuthWarningEvent,
	): void {
		const logListenerError = (error: unknown): void => {
			logger.warn("onOAuthWarning listener threw", { provider: event.provider, error: String(error) });
		};
		try {
			const result = listener(event);
			if (result && typeof (result as PromiseLike<void>).then === "function") {
				(result as Promise<void>).catch(logListenerError);
			}
		} catch (error) {
			logListenerError(error);
		}
	}

	/**
	 * Get credential for a provider (first entry if multiple).
	 */
	get(provider: string): AuthCredential | undefined {
		return this.#getCredentialsForProvider(provider)[0];
	}

	/**
	 * Set credential for a provider.
	 */
	async set(provider: string, credential: AuthCredentialEntry): Promise<void> {
		await this.setWithReceipt(provider, credential);
	}

	/** Return the committed rows, not a later read that could include another login. */
	async setWithReceipt(provider: string, credential: AuthCredentialEntry): Promise<AuthCredentialSnapshotEntry[]> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const normalized = Array.isArray(credential) ? credential : [credential];
		const deduped = this.#dedupeOAuthCredentials(storageProvider, normalized);
		const stored = this.#store.replaceAuthCredentialsRemote
			? await this.#store.replaceAuthCredentialsRemote(storageProvider, deduped)
			: this.#store.replaceAuthCredentialsForProvider(storageProvider, deduped);
		this.#setStoredCredentials(
			storageProvider,
			stored.map(record => ({ id: record.id, credential: record.credential, revision: record.revision })),
		);
		this.#resetProviderAssignments(storageProvider);
		return this.#toSnapshotEntries(storageProvider, stored);
	}

	/** Report whether the store currently exposes any active unbound credential for `provider`. */
	hasUnboundCredentials(provider: string): boolean {
		return this.#store
			.listAuthCredentials(resolveOAuthStorageProvider(provider))
			.some(row => row.credential.origin === undefined);
	}

	/**
	 * Startup recovery for a pre-origin or interrupted endpoint move: when a provider that owns its
	 * stored credential has active originless credentials, treat their historical origin as ambiguous
	 * and fail closed at credential resolution instead of assuming they belong to the current endpoint.
	 *
	 * @param configuredProviders every configured provider, reconciled so endpoint-owned status is
	 * updated for each one.
	 * @param endpointOwnedProviders the subset whose runtime can resolve stored credentials for its
	 * configured endpoint (`credential: store`, applicable `apiKeyEnv`, or no literal config key).
	 * Only this subset stays quarantined for later reloads and imports.
	 */
	reconcileAmbiguousLegacyCredentialOrigins(
		configuredProviders: Iterable<string>,
		endpointOwnedProviders: Iterable<string> = configuredProviders,
	): void {
		// Pull authoritative persisted rows into the in-memory cache before deciding quarantine, so a
		// concurrent bind in another process cannot leave a stale originless row usable at a moved endpoint.
		this.#reloadCredentialRowsFromStore();
		const endpointOwned = new Set([...endpointOwnedProviders].map(resolveOAuthStorageProvider));
		const decisions: Array<{ provider: string; endpointOwned: boolean; quarantine: boolean; clear: boolean }> = [];
		for (const provider of configuredProviders) {
			const storageProvider = resolveOAuthStorageProvider(provider);
			const persistedOriginless = this.#store
				.listAuthCredentials(storageProvider)
				.some(row => row.credential.origin === undefined);
			const cachedOriginless = this.#getStoredCredentials(storageProvider).some(
				entry => entry.credential.origin === undefined,
			);
			const originless = persistedOriginless || cachedOriginless;
			const isEndpointOwned = endpointOwned.has(storageProvider);
			const previouslyQuarantined =
				this.#originBoundProviders.has(storageProvider) || this.#hasOriginQuarantineMarker(storageProvider);
			// Fresh providers without a configured endpoint keep their provider-scoped legacy
			// resolution. A provider that was quarantined while endpoint-owned must not regain that
			// resolution just because a later config omitted baseUrl; fail closed until the row is
			// explicitly rebound or replaced, including across restarts.
			const quarantine = originless && (isEndpointOwned || previouslyQuarantined);
			decisions.push({
				provider: storageProvider,
				endpointOwned: isEndpointOwned,
				quarantine,
				clear: previouslyQuarantined && !quarantine,
			});
		}
		// Persist only after every read succeeded so a failed reconciliation cannot leave a durable
		// marker behind for a state the live registry never published.
		for (const decision of decisions) {
			if (decision.endpointOwned) this.#endpointOwnedProviders.add(decision.provider);
			else this.#endpointOwnedProviders.delete(decision.provider);
			if (decision.quarantine) {
				this.#originBoundProviders.add(decision.provider);
				this.#persistOriginQuarantineMarker(decision.provider);
			} else if (decision.clear) {
				this.#originBoundProviders.delete(decision.provider);
				this.#clearOriginQuarantineMarker(decision.provider);
			}
		}
	}

	/** Whether this local database still holds keys from before the one-time origin migration. */
	isLegacyOriginMigrationPending(): boolean {
		// Broker rows belong to the broker host, which binds them itself.
		if (!this.#store.bindUnboundCredentialsToOrigin || this.#store.bindUnboundCredentialsToOriginRemote) return false;
		return this.#store.getCache(LEGACY_ORIGIN_MIGRATION_CACHE_KEY) !== "1";
	}

	/**
	 * Bind keys saved before origins were recorded to the endpoint their provider already uses (#9174).
	 * Runs once per upgraded database: the previous version sent these keys to the same configured
	 * `baseUrl`, so this exposes them to no new endpoint. Later originless rows stay quarantined.
	 *
	 * A saved catalog from another endpoint means the provider moved, so its keys are not bound. An
	 * existing quarantine marker does not record why it was written, so clearing one requires proof
	 * that the key was used there: a catalog from the configured endpoint that predates the quarantine.
	 *
	 * @returns the providers whose keys were bound.
	 * @throws when the store rejects a bind; the migration then stays pending.
	 */
	migrateLegacyCredentialOrigins(targets: Iterable<LegacyCredentialOriginTarget>): string[] {
		if (!this.isLegacyOriginMigrationPending()) return [];
		// Cache reads and writes swallow SQLite errors. Record completion first and read it back, so a
		// store that cannot remember the migration, or hides a quarantine marker, never binds a key.
		this.#setLegacyOriginMigrationDone(true);
		if (this.isLegacyOriginMigrationPending()) return [];
		try {
			return this.#bindLegacyKeys(targets);
		} catch (error) {
			this.#setLegacyOriginMigrationDone(false);
			throw error;
		}
	}

	#setLegacyOriginMigrationDone(done: boolean): void {
		const expiresAtSec = done ? Math.floor(Date.now() / 1000) + ORIGIN_QUARANTINE_TTL_SECONDS : 0;
		this.#store.setCache(LEGACY_ORIGIN_MIGRATION_CACHE_KEY, done ? "1" : "", expiresAtSec);
	}

	#bindLegacyKeys(targets: Iterable<LegacyCredentialOriginTarget>): string[] {
		const migrated: string[] = [];
		for (const { provider, baseUrl, catalogBaseUrls, catalogPredatesQuarantine } of targets) {
			const storageProvider = resolveOAuthStorageProvider(provider);
			const origin = resolveCanonicalHttpUrl(baseUrl)?.origin;
			if (origin === undefined || !this.hasUnboundCredentials(storageProvider)) continue;
			if (catalogBaseUrls.some(url => resolveCanonicalHttpUrl(url)?.origin !== origin)) continue;
			const provenUse = catalogBaseUrls.length > 0 && catalogPredatesQuarantine;
			if (!provenUse && this.#hasOriginQuarantineMarker(storageProvider)) continue;
			if (this.#store.bindUnboundCredentialsToOrigin!(storageProvider, baseUrl, { apiKeysOnly: true }) === 0) {
				continue;
			}
			const rows = this.#store.listAuthCredentials(storageProvider);
			this.#setStoredCredentials(
				storageProvider,
				rows.map(row => ({ id: row.id, credential: row.credential, revision: row.revision })),
			);
			this.#resetProviderAssignments(storageProvider);
			migrated.push(provider);
		}
		return migrated;
	}

	/** Snapshot the provider-aware quarantine set so staged reloads can roll it back. */
	getOriginBoundProviders(): ReadonlySet<string> {
		return new Set(this.#originBoundProviders);
	}

	/** Restore a previously captured quarantine set and durable markers. */
	restoreOriginBoundProviders(providers: Iterable<string>): void {
		const restored = new Set(providers);
		const affected = new Set([...this.#originBoundProviders, ...restored]);
		this.#originBoundProviders = restored;
		for (const provider of affected) {
			if (restored.has(provider)) this.#persistOriginQuarantineMarker(provider);
			else this.#clearOriginQuarantineMarker(provider);
		}
	}

	/** Snapshot the endpoint-owned provider set so staged reloads can roll it back. */
	getEndpointOwnedProviders(): ReadonlySet<string> {
		return new Set(this.#endpointOwnedProviders);
	}

	/** Restore a previously captured endpoint-owned provider set. */
	restoreEndpointOwnedProviders(providers: Iterable<string>): void {
		this.#endpointOwnedProviders = new Set(providers);
	}

	/** Whether `credential` may serve `provider` at `baseUrl`; ambiguous originless rows fail closed. */
	credentialMatchesProviderOrigin(provider: string, credential: AuthCredential, baseUrl?: string): boolean {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (credential.origin === undefined && this.#originBoundProviders.has(storageProvider)) {
			return false;
		}
		if (credentialMatchesOrigin(credential, baseUrl)) return true;
		// Kiro OAuth discovery and transport use the CodeWhisperer host while the static API
		// catalog carries the q API host; accept only that official same-region pair.
		if (storageProvider !== "kiro" || credential.type !== "oauth" || typeof baseUrl !== "string") return false;
		const credentialEndpoint = officialKiroOrigin(credential.origin);
		const targetEndpoint = officialKiroOrigin(resolveCanonicalHttpUrl(baseUrl)?.origin);
		return (
			credentialEndpoint !== undefined &&
			targetEndpoint !== undefined &&
			credentialEndpoint.region === targetEndpoint.region &&
			credentialEndpoint.kind !== targetEndpoint.kind
		);
	}

	/** Whether `storageProvider` carries a durable endpoint-owned quarantine marker. */
	#hasOriginQuarantineMarker(storageProvider: string): boolean {
		return this.#store.getCache(`${ORIGIN_QUARANTINE_CACHE_PREFIX}${storageProvider}`) === "1";
	}

	#persistOriginQuarantineMarker(storageProvider: string): void {
		this.#store.setCache(
			`${ORIGIN_QUARANTINE_CACHE_PREFIX}${storageProvider}`,
			"1",
			Math.floor(Date.now() / 1000) + ORIGIN_QUARANTINE_TTL_SECONDS,
		);
	}

	#clearOriginQuarantineMarker(storageProvider: string): void {
		this.#store.setCache(`${ORIGIN_QUARANTINE_CACHE_PREFIX}${storageProvider}`, "", 0);
	}

	/** Quarantine originless imports that arrive after startup reconciliation for quarantined providers. */
	#quarantineUnboundImport(storageProvider: string, credential: AuthCredential): void {
		if (
			credential.origin === undefined &&
			(this.#endpointOwnedProviders.has(storageProvider) ||
				this.#originBoundProviders.has(storageProvider) ||
				this.#hasOriginQuarantineMarker(storageProvider))
		) {
			this.#originBoundProviders.add(storageProvider);
			this.#persistOriginQuarantineMarker(storageProvider);
		}
	}

	/**
	 * Bind every stored credential for `provider` that has no recorded origin to `baseUrl`'s
	 * canonical origin. Existing bindings are left untouched, so a key entered for one endpoint
	 * never follows a provider move. The store performs the update in its own transaction, so
	 * concurrent additions, removals, and token updates are preserved. Returns the number of
	 * credentials that gained a binding.
	 */
	async bindUnboundCredentialsToOrigin(
		provider: string,
		baseUrl: string,
		options?: BindUnboundCredentialsToOriginOptions,
	): Promise<number> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const remoteBind = this.#store.bindUnboundCredentialsToOriginRemote;
		if (remoteBind) {
			const changed = await remoteBind.call(this.#store, storageProvider, baseUrl);
			const latestRows = this.#store.listAuthCredentials(storageProvider);
			this.#setStoredCredentials(
				storageProvider,
				latestRows.map(row => ({ id: row.id, credential: row.credential, revision: row.revision })),
			);
			if (changed > 0) this.#resetProviderAssignments(storageProvider);
			return changed;
		}
		const bind = this.#store.bindUnboundCredentialsToOrigin;
		if (!bind) throw new Error("This credential store cannot bind legacy credentials atomically.");
		const changed = bind.call(this.#store, storageProvider, baseUrl, options);
		if (changed > 0) {
			const latestRows = this.#store.listAuthCredentials(storageProvider);
			this.#setStoredCredentials(
				storageProvider,
				latestRows.map(row => ({ id: row.id, credential: row.credential, revision: row.revision })),
			);
			this.#resetProviderAssignments(storageProvider);
		}
		return changed;
	}

	/**
	 * Begin pinning legacy unbound rows for an endpoint move. On a snapshot-backed remote store
	 * this also takes a broker-side provider credential-write guard so no concurrent originless
	 * upload can land between binding and the models.yml commit. The returned transition must be
	 * verified and released by the caller.
	 */
	async beginCredentialOriginTransition(provider: string, baseUrl: string): Promise<CredentialOriginTransition> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const remote = this.#store.beginCredentialOriginTransitionRemote;
		if (remote) {
			const transition = await remote.call(this.#store, storageProvider, baseUrl);
			if (transition.bound > 0) {
				const latestRows = this.#store.listAuthCredentials(storageProvider);
				this.#setStoredCredentials(
					storageProvider,
					latestRows.map(row => ({ id: row.id, credential: row.credential, revision: row.revision })),
				);
				this.#resetProviderAssignments(storageProvider);
			}
			return transition;
		}
		const changed = await this.bindUnboundCredentialsToOrigin(provider, baseUrl);
		return {
			bound: changed,
			verify: async () => undefined,
			release: async () => undefined,
		};
	}

	/**
	 * Local form of the final origin check: run `fn` under the SQLite write lock after pinning any
	 * remaining unbound rows to `baseUrl` in the same transaction. Stores without a synchronous
	 * write lock (a broker, guarded by its transition) just run `fn`.
	 */
	underCredentialWriteLockWithOriginPin<T>(provider: string, baseUrl: string, fn: () => T): T {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const lock: (<T>(fn: () => T) => T) | undefined = this.#store.withWriteLock;
		const bind = this.#store.bindUnboundCredentialsToOrigin;
		if (!lock || !bind) return fn();
		const runLocked = lock.bind(this.#store) as <U>(fn: () => U) => U;
		let changed = 0;
		try {
			for (let attempt = 0; ; attempt += 1) {
				// Commit the bind before taking the final lock, so a crash right after the caller's
				// rename cannot roll it back; the lock itself performs no writes, so it has nothing
				// to lose on a crash and still blocks originless writes until the rename returns.
				changed += bind.call(this.#store, storageProvider, baseUrl);
				const outcome = runLocked<{ raced: false; value: T } | { raced: true }>(
					(): { raced: false; value: T } | { raced: true } => {
						const remaining = this.#store
							.listAuthCredentials(storageProvider)
							.filter(
								row =>
									row.credential.origin === undefined &&
									!isBrokerRestrictedLocalInferenceCredential(storageProvider, row.credential),
							);
						if (remaining.length > 0) return { raced: true };
						return { raced: false, value: fn() };
					},
				);
				if (!outcome.raced) return outcome.value;
				if (attempt >= 4) {
					throw new Error("Unbound credentials remain while changing a provider origin.");
				}
			}
		} finally {
			if (changed > 0) {
				const latestRows = this.#store.listAuthCredentials(storageProvider);
				this.#setStoredCredentials(
					storageProvider,
					latestRows.map(row => ({ id: row.id, credential: row.credential, revision: row.revision })),
				);
				this.#resetProviderAssignments(storageProvider);
			}
		}
	}
	/**
	/**
	 * Store a pasted API key, replacing the provider's API-key rows, unless the provider has an
	 * active sign-in (non-API-key credential); returns `false` and changes nothing in that case.
	 * A local store decides and writes in one transaction. A store without that operation (the
	 * broker) cannot order the decision with a sign-in another client commits, so it is refused.
	 */
	async setApiKeyUnlessSignedIn(provider: string, key: string, baseUrl?: string): Promise<boolean> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const credential: ApiKeyCredential =
			baseUrl === undefined ? { type: "api_key", key } : bindCredentialToOrigin({ type: "api_key", key }, baseUrl);
		if (this.#store.replaceApiKeysIfNoSignIn && !this.#store.replaceAuthCredentialsRemote) {
			const result = this.#store.replaceApiKeysIfNoSignIn(storageProvider, credential);
			if (!result.replaced) {
				this.#reloadCredentialRowsFromStore();
				return false;
			}
			this.#setStoredCredentials(
				storageProvider,
				result.entries.map(record => ({ id: record.id, credential: record.credential, revision: record.revision })),
			);
			this.#resetProviderAssignments(storageProvider);
			return true;
		}
		throw new Error("This credential store cannot store an API key only when no sign-in exists.");
	}

	/**
	 * Resolve every stored `!command` API key of the provider once (running the commands), so
	 * {@link getStoredApiKeyUsability} is known for each row. Literal keys need no resolution.
	 */
	async resolveStoredApiKeys(provider: string, baseUrl?: string): Promise<void> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		for (const entry of this.#getStoredCredentials(storageProvider)) {
			if (entry.credential.type !== "api_key" || !entry.credential.key.startsWith("!")) continue;
			await this.#resolveStoredApiKey(storageProvider, entry.credential, baseUrl).catch(() => undefined);
		}
	}

	#toSnapshotEntries(provider: string, stored: StoredAuthCredential[]): AuthCredentialSnapshotEntry[] {
		return stored.map(entry => {
			const persisted = entry.credential;
			const redacted = toSnapshotCredential(persisted);
			return {
				id: entry.id,
				provider: entry.provider,
				credential: redacted,
				identityKey: resolveCredentialIdentityKey(provider, persisted),
				...(entry.revision === undefined ? {} : { revision: entry.revision }),
			};
		});
	}

	#snapshotSkipResult(provider: string, reason: AuthCredentialIfAbsentReason): AuthCredentialIfAbsentSnapshotResult {
		return {
			inserted: false,
			reason,
			provider,
			entries: this.exportSnapshot().credentials.filter(entry => entry.provider === provider),
		};
	}

	#importSkipReason(storageProvider: string, owner?: object): AuthCredentialIfAbsentReason | undefined {
		if (this.#runtimeOverrides.has(storageProvider)) return "skipped-existing-runtime";
		if (this.#hasConfigOverride(storageProvider, owner)) return "skipped-existing-config";
		if (getEnvApiKey(storageProvider)) return "skipped-existing-env";
		if (this.#resolveFallback(storageProvider, owner)) return "skipped-existing-fallback";
		return undefined;
	}

	async importCredentialIfAbsent(
		provider: string,
		credential: AuthCredential,
		owner?: object,
	): Promise<AuthCredentialIfAbsentSnapshotResult> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const skip = this.#importSkipReason(storageProvider, owner);
		if (skip) return this.#snapshotSkipResult(storageProvider, skip);
		this.#quarantineUnboundImport(storageProvider, credential);
		const result = this.#store.upsertAuthCredentialRemoteIfAbsent
			? await this.#store.upsertAuthCredentialRemoteIfAbsent(storageProvider, credential)
			: this.#store.upsertAuthCredentialForProviderIfAbsent(storageProvider, credential);
		return this.#applyImportResult(storageProvider, result);
	}

	/**
	 * Import only when the provider has no credential row at all, decided by the store in
	 * the same transaction as the insert (the broker's, for a remote store), so a row another
	 * client commits first is never updated. Unlike {@link importCredentialIfAbsent} it never
	 * refreshes a same-account row. Throws {@link CredentialImportUnsupportedError} when the
	 * store (or an older broker) cannot make that check atomically; it never falls back.
	 */
	async importCredentialIfProviderEmpty(
		provider: string,
		credential: AuthCredential,
		owner?: object,
	): Promise<AuthCredentialIfAbsentSnapshotResult> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const skip = this.#importSkipReason(storageProvider, owner);
		if (skip) return this.#snapshotSkipResult(storageProvider, skip);
		this.#quarantineUnboundImport(storageProvider, credential);
		let result: AuthCredentialIfAbsentResult;
		if (this.#store.upsertAuthCredentialRemoteIfAbsent) {
			if (!this.#store.insertAuthCredentialRemoteIfProviderEmpty) throw new CredentialImportUnsupportedError();
			result = await this.#store.insertAuthCredentialRemoteIfProviderEmpty(storageProvider, credential);
		} else {
			if (!this.#store.insertAuthCredentialIfProviderEmpty) throw new CredentialImportUnsupportedError();
			result = this.#store.insertAuthCredentialIfProviderEmpty(storageProvider, credential);
		}
		return this.#applyImportResult(storageProvider, result);
	}

	#applyImportResult(
		storageProvider: string,
		result: AuthCredentialIfAbsentResult,
	): AuthCredentialIfAbsentSnapshotResult {
		this.#setStoredCredentials(
			storageProvider,
			result.entries.map(entry => ({ id: entry.id, credential: entry.credential, revision: entry.revision })),
		);
		this.#resetProviderAssignments(storageProvider);
		if (result.inserted) this.#invalidateUsageCacheForProvider(storageProvider);
		return {
			inserted: result.inserted,
			reason: result.reason,
			provider: result.provider,
			entries: this.#toSnapshotEntries(storageProvider, result.entries),
		};
	}

	async #upsertOAuthCredential(provider: string, credential: OAuthCredential): Promise<void> {
		const stored = this.#store.upsertAuthCredentialRemote
			? await this.#store.upsertAuthCredentialRemote(provider, credential)
			: this.#store.upsertAuthCredentialForProvider(provider, credential);
		this.#setStoredCredentials(
			provider,
			stored.map(record => ({ id: record.id, credential: record.credential, revision: record.revision })),
		);
		this.#resetProviderAssignments(provider);
		this.#invalidateUsageCacheForProvider(provider);
	}

	#invalidateUsageCacheForProvider(provider: string): void {
		this.#usageRequestInFlight.clear();
		this.#usageReportsInFlight.clear();
		this.#usageCache.deletePrefix?.(`report:${provider}:`);
		this.#usageCache.deletePrefix?.("reports:");
	}

	/**
	 * Remove credential for a provider.
	 * Throws when the store write fails; memory is cleared only after it succeeds.
	 */
	async remove(provider: string): Promise<void> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		if (this.#store.deleteAuthCredentialsRemote) {
			await this.#store.deleteAuthCredentialsRemote(storageProvider, "deleted by user");
		} else {
			this.#store.deleteAuthCredentialsForProvider(storageProvider, "deleted by user");
		}
		const previousEntries = this.#getStoredCredentials(storageProvider);
		this.#setStoredCredentials(storageProvider, []);
		this.#clearSelectorsForRemovedCredential(
			storageProvider,
			new Set(previousEntries.map(entry => entry.id)),
			previousEntries,
		);
		this.#resetProviderAssignments(storageProvider);
	}

	/**
	 * List all providers with credentials.
	 */
	list(): string[] {
		return [...this.#data.keys()];
	}

	/**
	 * Check if credentials exist for a provider in storage.
	 */
	has(provider: string): boolean {
		return this.#getCredentialsForProvider(provider).length > 0;
	}

	/**
	 * Check if any form of auth is configured for a provider.
	 * Unlike getApiKey(), this doesn't refresh OAuth tokens.
	 */
	#hasConfiguredAuth(
		storageProvider: string,
		options?: Pick<AuthApiKeyOptions, "owner" | "baseUrl"> & { configOverridePresent?: boolean },
		selected?: AuthCredential,
	): boolean {
		const owner = options?.owner;
		if (this.hasRuntimeApiKey(storageProvider)) return true;
		if (options?.configOverridePresent ?? this.#hasConfigOverride(storageProvider, owner)) return true;
		// Omitted means inventory; an explicitly unknown destination cannot use bound rows.
		if (options && "baseUrl" in options) {
			if (selected) return this.credentialMatchesProviderOrigin(storageProvider, selected, options.baseUrl);
			if (
				this.#getCredentialsForProvider(storageProvider).some(row =>
					this.credentialMatchesProviderOrigin(storageProvider, row, options.baseUrl),
				)
			)
				return true;
		} else if (this.#getCredentialsForProvider(storageProvider).length > 0) return true;
		if (getEnvApiKey(storageProvider)) return true;
		if (options?.configOverridePresent ?? this.#resolveFallback(storageProvider, owner)) return true;
		return false;
	}

	/** Returns `false` for a lost revision check or an unknown row; throws when the store write fails. */
	disableCredentialByIdIfRevision(id: number, expectedRevision: number, disabledCause: string): boolean {
		const cause = normalizeDisabledCause(disabledCause);
		if (this.#store.tryDisableAuthCredentialIfRevision?.(id, expectedRevision, cause) !== true) return false;
		for (const [provider, entries] of this.#data) {
			if (!entries.some(entry => entry.id === id)) continue;
			this.#setStoredCredentials(
				provider,
				entries.filter(entry => entry.id !== id),
			);
			this.#clearSelectorsForRemovedCredential(provider, new Set([id]), entries);
			this.#resetProviderAssignments(provider);
			this.#emitCredentialDisabled({ provider, disabledCause: cause });
			return true;
		}
		return false;
	}

	hasAuth(
		provider: string,
		sessionId?: string,
		options?: Pick<AuthApiKeyOptions, "owner" | "baseUrl"> & {
			/** Current override presence for passive reads, instead of the installed snapshot. */
			configOverridePresent?: boolean;
		},
	): boolean {
		const storageProvider = resolveOAuthStorageProvider(provider);
		let selected: AuthCredential | undefined;
		try {
			selected = this.#resolveSelectedStoredCredential(
				storageProvider,
				options?.owner ? { owner: options.owner } : undefined,
				sessionId,
			)?.credential;
		} catch {
			return false;
		}
		return this.#hasConfiguredAuth(storageProvider, options, selected);
	}

	/**
	 * Credential type that a provider/session will dispatch first without performing I/O.
	 * Mirrors getApiKey selector validation, overrides, session OAuth stickiness,
	 * cached command-key usability, OAuth retry, and environment fallback order.
	 */
	getEffectiveCredentialType(
		provider: string,
		sessionId?: string,
		options?: Pick<AuthApiKeyOptions, "owner" | "credentialSelector">,
	): AuthCredential["type"] | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		let selected: ({ index: number } & StoredCredential) | undefined;
		try {
			selected = this.#resolveSelectedStoredCredential(storageProvider, options, sessionId);
		} catch {
			return undefined;
		}
		if (this.hasRuntimeApiKey(storageProvider) || this.#hasConfigOverride(storageProvider, options?.owner))
			return "api_key";
		if (selected) return selected.credential.type;

		const credentials = this.#getCredentialsForProvider(storageProvider);
		const sessionCredential = this.#getSessionCredential(storageProvider, sessionId);
		if (sessionCredential?.type === "oauth" && credentials[sessionCredential.index]?.type === "oauth") return "oauth";

		const apiKeys = credentials.filter((credential): credential is ApiKeyCredential => credential.type === "api_key");
		if (apiKeys.some(credential => this.#storedApiKeyUsability(storageProvider, credential.key) !== false)) {
			return "api_key";
		}
		if (credentials.some(credential => credential.type === "oauth")) return "oauth";
		if (apiKeys.length > 0) return "api_key";
		if (getEnvApiKey(storageProvider) || this.#resolveFallback(storageProvider, options?.owner)) return "api_key";
		return undefined;
	}

	/**
	 * Check whether configured auth is usable without resolving credentials or refreshing OAuth.
	 * With `baseUrl` present in the options, even as undefined, a stored row counts only when it is
	 * usable and applies to that address, as in `hasAuth`; omitted, every stored row counts.
	 */
	hasUsableAuth(
		provider: string,
		options?: Pick<AuthApiKeyOptions, "owner" | "credentialSelector" | "baseUrl"> & {
			sessionId?: string;
			/** Current override presence for passive reads, instead of the installed snapshot. */
			configOverridePresent?: boolean;
		},
	): boolean {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const atOrigin = (credential: AuthCredential): boolean =>
			!(options && "baseUrl" in options) ||
			this.credentialMatchesProviderOrigin(storageProvider, credential, options.baseUrl);
		try {
			const selectedCredential = this.#resolveSelectedStoredCredential(storageProvider, options, options?.sessionId);
			if (this.hasRuntimeApiKey(storageProvider)) return true;
			if (options?.configOverridePresent ?? this.#hasConfigOverride(storageProvider, options?.owner)) return true;
			if (selectedCredential) {
				if (!atOrigin(selectedCredential.credential)) return false;
				if (selectedCredential.credential.type === "api_key") {
					return (
						!this.#isCredentialBlocked(
							this.#getProviderTypeKey(storageProvider, selectedCredential.credential.type),
							selectedCredential.index,
						) && this.#hasUsableResolvedStoredApiKey(storageProvider, selectedCredential.credential.key)
					);
				}
				return !this.#isCredentialBlocked(
					this.#getProviderTypeKey(storageProvider, selectedCredential.credential.type),
					selectedCredential.index,
				);
			}

			const credentials = this.#getCredentialsForProvider(storageProvider);
			let hasStoredApiKey = false;
			let hasUnblockedApiKey = false;
			let hasUsableApiKey = false;
			for (const [index, credential] of credentials.entries()) {
				if (credential.type !== "api_key" || !atOrigin(credential)) continue;
				hasStoredApiKey = true;
				if (this.#isCredentialBlocked(this.#getProviderTypeKey(storageProvider, credential.type), index)) continue;
				hasUnblockedApiKey = true;
				hasUsableApiKey ||= this.#hasUsableResolvedStoredApiKey(storageProvider, credential.key);
			}
			if (hasUsableApiKey) return true;
			if (hasStoredApiKey && !hasUnblockedApiKey) return false;
			if (
				this.#getCredentialsForProvider(storageProvider).some(
					(credential, index) =>
						credential.type === "oauth" &&
						atOrigin(credential) &&
						!this.#isCredentialBlocked(this.#getProviderTypeKey(storageProvider, credential.type), index),
				)
			) {
				return true;
			}
		} catch {
			return false;
		}
		// The registry's fallback also reads the installed config snapshot.
		return Boolean(
			getEnvApiKey(storageProvider) ||
				(options?.configOverridePresent ?? this.#resolveFallback(storageProvider, options?.owner)),
		);
	}

	/**
	 * Check if OAuth credentials are configured for a provider.
	 */
	hasOAuth(provider: string): boolean {
		return this.#getCredentialsForProvider(provider).some(credential => credential.type === "oauth");
	}

	/**
	 * Get OAuth credentials for a provider.
	 */
	getOAuthCredential(
		provider: string,
		sessionId?: string,
		options?: Pick<AuthApiKeyOptions, "owner" | "baseUrl">,
	): OAuthCredential | undefined {
		// A hosted child owns no credential outside the row its parent bound. Its
		// own startup (provider registration, model discovery, usage attribution)
		// asks about other providers, so answer "none" there instead of failing the
		// host before registration, and never fall through to another provider's
		// stored row.
		if (!this.#hasCredentialAuthorityFor(provider)) return undefined;
		const selected = this.#resolveSelectedStoredCredential(
			resolveOAuthStorageProvider(provider),
			options?.owner ? { owner: options.owner } : undefined,
			sessionId,
		);
		if (selected?.credential.type === "oauth") {
			return this.credentialMatchesProviderOrigin(provider, selected.credential, options?.baseUrl)
				? selected.credential
				: undefined;
		}
		if (selected) return undefined;
		return this.#getCredentialsForProvider(provider).find(
			(credential): credential is OAuthCredential =>
				credential.type === "oauth" && this.credentialMatchesProviderOrigin(provider, credential, options?.baseUrl),
		);
	}

	/**
	 * Get the OAuth `accountId` for a provider, preferring the credential that is
	 * session-sticky for `sessionId` when multiple OAuth credentials are configured.
	 * Falls back to the first OAuth credential when no session preference exists (e.g.
	 * first call before any `getApiKey` has been issued, or single-credential setups).
	 * Returns `undefined` when no OAuth credential carries an `accountId`.
	 */
	getOAuthAccountId(
		provider: string,
		sessionId?: string,
		options?: Pick<AuthApiKeyOptions, "owner">,
	): string | undefined {
		provider = resolveOAuthStorageProvider(provider);
		if (!this.#hasCredentialAuthorityFor(provider)) return undefined;
		const allCredentials = this.#getCredentialsForProvider(provider);
		const oauthCredentials = allCredentials.filter((c): c is OAuthCredential => c.type === "oauth");
		if (oauthCredentials.length === 0) return undefined;

		// Runtime / config overrides bypass OAuth account_uuid attribution — the
		// caller is authenticating with an explicit key, not the broker's OAuth.
		if (this.#runtimeOverrides.has(provider) || this.#hasConfigOverride(provider, options?.owner)) return undefined;

		// Prefer the session-sticky credential when available.

		const scopedSelection = this.#resolveSelectedStoredCredential(
			provider,
			options?.owner ? { owner: options.owner } : undefined,
			sessionId,
		);
		if (scopedSelection?.credential.type === "api_key") return undefined;
		if (scopedSelection?.credential.type === "oauth") {
			const accountId = scopedSelection.credential.accountId;
			return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
		}
		const sessionPref = this.#getSessionCredential(provider, sessionId);
		// If the session has been routed to a stored API key, do not inject OAuth account_uuid.
		if (sessionPref !== undefined && sessionPref.type !== "oauth") return undefined;

		// When no session-sticky credential is recorded yet (first call before any getApiKey,
		// or all stored credentials are unavailable), the request falls through to the env-key
		// or fallback-resolver path in getApiKey() — neither is OAuth-authenticated, so
		// account_uuid injection would misattribute traffic. Only apply this guard when
		// sessionPref is absent; a recorded OAuth sticky (sessionPref.type === "oauth") must
		// NOT be blocked even if an env key also happens to exist.
		if (!sessionPref && (getEnvApiKey(provider) || this.#resolveFallback(provider, options?.owner))) return undefined;
		// Resolve the sticky index against the full credential list — the index is
		// recorded against the unfiltered provider array (by #recordSessionCredential /
		// #tryOAuthCredential), not the OAuth-only subset, so dereferencing it into the
		// filtered array would be off-by-N when any non-OAuth credential precedes the
		// OAuth ones (e.g. [api_key, oauth_A, oauth_B] stored order).
		const stickyCredential = sessionPref?.type === "oauth" ? allCredentials[sessionPref.index] : undefined;
		const preferred = stickyCredential?.type === "oauth" ? stickyCredential : oauthCredentials[0];
		const accountId = preferred?.accountId;
		return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
	}

	/**
	 * Get all credentials.
	 */
	getAll(): AuthStorageData {
		const result: AuthStorageData = {};
		for (const [provider, entries] of this.#data.entries()) {
			const credentials = entries.map(entry => entry.credential);
			if (credentials.length === 1) {
				result[provider] = credentials[0];
			} else if (credentials.length > 1) {
				result[provider] = credentials;
			}
		}
		return result;
	}

	/**
	 * In-memory redaction inputs from stored credentials (including unwrapped
	 * structured API-key tokens and OAuth DPoP private keys), recently rotated
	 * OAuth access tokens, stored API-key references already resolved by
	 * `getApiKey()` (including their unwrapped structured tokens), runtime
	 * overrides, and config/model keys. Keep the raw payload too because callers
	 * can echo it unchanged. Synchronous and side-effect free: it never runs
	 * commands, writes storage, or touches the network. Retained resolved values
	 * are bounded.
	 */
	collectSecretValues(): string[] {
		const secrets = new Set<string>();
		const addApiKeyValue = (value: string | undefined): void => {
			if (!value || value === REMOTE_REFRESH_SENTINEL) return;
			secrets.add(value);
			const token = parseStructuredApiKeyToken(value);
			if (token && token !== REMOTE_REFRESH_SENTINEL) secrets.add(token);
		};
		for (const entries of this.#data.values()) {
			for (const { credential } of entries) {
				for (const secret of credentialSecrets(credential)) {
					if (secret && secret !== REMOTE_REFRESH_SENTINEL) secrets.add(secret);
				}
			}
		}
		for (const tokens of this.#rotatedOAuthAccessTokens.values()) {
			for (const token of tokens) addApiKeyValue(token);
		}
		for (const { secret } of this.#resolvedStoredApiKeySecrets.values()) {
			if (secret && secret !== REMOTE_REFRESH_SENTINEL) secrets.add(secret);
		}
		for (const value of this.#runtimeOverrides.values()) addApiKeyValue(value);
		for (const value of this.#configOverrides.values()) addApiKeyValue(value);
		for (const registration of this.#unownedConfigOverrides.values()) addApiKeyValue(registration.apiKey);
		for (const registrations of this.#configOverrideRegistrations.values()) {
			for (const registration of registrations.values()) addApiKeyValue(registration.apiKey);
		}
		for (const fork of this.#configOwnerForks.values()) {
			for (const registration of fork.registrations.values()) addApiKeyValue(registration.apiKey);
		}
		return [...secrets];
	}

	/**
	 * Login to an OAuth provider.
	 */
	async login(
		provider: OAuthProviderId,
		ctrl: OAuthController & {
			/** onAuth is required by auth-storage but optional in OAuthController */
			onAuth: (info: { url: string; instructions?: string }) => void;
			/** onPrompt is required for some providers (github-copilot, OpenAI code provider) */
			onPrompt: (prompt: OAuthPrompt) => Promise<string>;
		},
		options: OAuthLoginOptions & { baseUrl: string },
	): Promise<void> {
		// This is only a status check; it never saves credentials.
		if (provider === "opencodex") {
			await checkOpenCodexStatus(ctrl.onProgress);
			return;
		}
		// Capture the approved API destination before any provider callback runs.
		const baseUrl = options?.baseUrl;
		if (typeof baseUrl !== "string") throw new Error("Sign-in requires an approved API base URL");
		const binding = { origin: requireCredentialOrigin(baseUrl) };
		let credentials: OAuthCredentials;
		const saveApiKeyCredential = async (apiKey: string): Promise<void> => {
			const newCredential: ApiKeyCredential = { type: "api_key", key: apiKey, ...binding };
			await this.set(provider, newCredential);
		};
		const manualCodeInput = () =>
			ctrl.onPrompt({ message: "Paste the authorization code (or full redirect URL):", kind: "code" });

		switch (provider) {
			case "anthropic": {
				const { loginAnthropic } = await import("./utils/oauth/anthropic");
				credentials = await loginAnthropic(
					{
						...ctrl,
						onManualCodeInput: ctrl.onManualCodeInput ?? manualCodeInput,
					},
					{ manualCode: options.manualCode },
				);
				break;
			}
			case "alibaba-token-plan": {
				const { loginAlibabaTokenPlan } = await import("./utils/oauth/alibaba-token-plan");
				const apiKey = await loginAlibabaTokenPlan(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "github-copilot": {
				const { loginGitHubCopilot } = await import("./utils/oauth/github-copilot");
				credentials = await loginGitHubCopilot({
					onAuth: (url, instructions) => ctrl.onAuth({ url, instructions }),
					onPrompt: ctrl.onPrompt,
					onProgress: ctrl.onProgress,
					signal: ctrl.signal,
				});
				break;
			}

			case "openai-codex": {
				const { loginOpenAICodex } = await import("./utils/oauth/openai-codex");
				credentials = await loginOpenAICodex({
					...ctrl,
					onManualCodeInput: ctrl.onManualCodeInput ?? manualCodeInput,
				});
				break;
			}
			case "openai-codex-device": {
				// Device/headless flow — stores credentials under "OpenAI code provider" so the
				// provider can pick them up without a separate provider configuration.
				const deviceCredentials = await loginOpenAICodexDevice(ctrl);
				const newCredential: OAuthCredential = { type: "oauth", ...deviceCredentials, ...binding };
				await this.#upsertOAuthCredential("openai-codex", newCredential);
				return;
			}
			case "gitlab-duo": {
				const { loginGitLabDuo } = await import("./utils/oauth/gitlab-duo");
				credentials = await loginGitLabDuo({
					...ctrl,
					onManualCodeInput: ctrl.onManualCodeInput ?? manualCodeInput,
				});
				break;
			}
			case "kimi-code": {
				const { loginKimi } = await import("./utils/oauth/kimi");
				credentials = await loginKimi(ctrl);
				break;
			}
			case "kiro": {
				const { loginKiro } = await import("./utils/oauth/kiro");
				credentials = await loginKiro({
					onAuth: (url, instructions) => ctrl.onAuth({ url, instructions }),
					onPrompt: ctrl.onPrompt,
					onProgress: ctrl.onProgress,
					signal: ctrl.signal,
				});
				break;
			}
			case "kilo": {
				const { loginKilo } = await import("./utils/oauth/kilo");
				credentials = await loginKilo(ctrl);
				break;
			}
			case "cursor": {
				const { loginCursor } = await import("./utils/oauth/cursor");
				credentials = await loginCursor(
					url => ctrl.onAuth({ url }),
					ctrl.onProgress ? () => ctrl.onProgress?.("Waiting for browser authentication...") : undefined,
				);
				break;
			}
			case "perplexity": {
				const { loginPerplexity } = await import("./utils/oauth/perplexity");
				credentials = await loginPerplexity(ctrl);
				break;
			}
			case "huggingface": {
				const { loginHuggingface } = await import("./utils/oauth/huggingface");
				const apiKey = await loginHuggingface(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "opencode-zen":
			case "opencode-go": {
				const { loginOpenCode } = await import("./utils/oauth/opencode");
				const apiKey = await loginOpenCode(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "commandcode-goat": {
				const { loginCommandCode } = await import("./utils/oauth/commandcode");
				const apiKey = await loginCommandCode(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "lm-studio": {
				const { loginLmStudio } = await import("./utils/oauth/lm-studio");
				const apiKey = await loginLmStudio(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "ollama": {
				const { loginOllama } = await import("./utils/oauth/ollama");
				const apiKey = await loginOllama(ctrl);
				if (!apiKey) {
					return;
				}
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "ollama-cloud": {
				const { loginOllamaCloud } = await import("./utils/oauth/ollama-cloud");
				const apiKey = await loginOllamaCloud(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "cerebras": {
				const { loginCerebras } = await import("./utils/oauth/cerebras");
				const apiKey = await loginCerebras(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "deepseek": {
				const apiKey = await loginDeepSeek(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "deepinfra": {
				const apiKey = await loginDeepInfra(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "xai": {
				const { loginXai } = await import("./utils/oauth/xai");
				credentials = await loginXai({
					...ctrl,
					onManualCodeInput: ctrl.onManualCodeInput ?? manualCodeInput,
				});
				break;
			}
			case "glm-zcode": {
				const { loginGlmZcode, GLM_ZCODE_MANUAL_INPUT_PROMPT } = await import("./utils/oauth/glm-zcode");
				credentials = await loginGlmZcode({
					...ctrl,
					onManualCodeInput:
						ctrl.onManualCodeInput ??
						(() => ctrl.onPrompt({ message: GLM_ZCODE_MANUAL_INPUT_PROMPT, kind: "code" })),
				});
				break;
			}
			case "fireworks": {
				const { loginFireworks } = await import("./utils/oauth/fireworks");
				const apiKey = await loginFireworks(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "firepass": {
				const { loginFirepass } = await import("./utils/oauth/firepass");
				const apiKey = await loginFirepass(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "fugu": {
				const { loginFugu } = await import("./utils/oauth/fugu");
				const apiKey = await loginFugu(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "zai": {
				const { loginZai } = await import("./utils/oauth/zai");
				const apiKey = await loginZai(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "qianfan": {
				const { loginQianfan } = await import("./utils/oauth/qianfan");
				const apiKey = await loginQianfan(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "minimax-code": {
				const { loginMiniMaxCode } = await import("./utils/oauth/minimax-code");
				const apiKey = await loginMiniMaxCode(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "minimax-code-cn": {
				const { loginMiniMaxCodeCn } = await import("./utils/oauth/minimax-code");
				const apiKey = await loginMiniMaxCodeCn(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "synthetic": {
				const { loginSynthetic } = await import("./utils/oauth/synthetic");
				const apiKey = await loginSynthetic(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "tavily": {
				const { loginTavily } = await import("./utils/oauth/tavily");
				const apiKey = await loginTavily(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "venice": {
				const { loginVenice } = await import("./utils/oauth/venice");
				const apiKey = await loginVenice(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "openrouter": {
				const { loginOpenRouter } = await import("./utils/oauth/openrouter");
				const apiKey = await loginOpenRouter(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "litellm": {
				const { loginLiteLLM } = await import("./utils/oauth/litellm");
				const apiKey = await loginLiteLLM(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "moonshot": {
				const { loginMoonshot } = await import("./utils/oauth/moonshot");
				const apiKey = await loginMoonshot(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "kagi": {
				const { loginKagi } = await import("./utils/oauth/kagi");
				const apiKey = await loginKagi(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "nanogpt": {
				const { loginNanoGPT } = await import("./utils/oauth/nanogpt");
				const apiKey = await loginNanoGPT(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "together": {
				const { loginTogether } = await import("./utils/oauth/together");
				const apiKey = await loginTogether(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "cloudflare-ai-gateway": {
				const { loginCloudflareAiGateway } = await import("./utils/oauth/cloudflare-ai-gateway");
				const apiKey = await loginCloudflareAiGateway(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "vercel-ai-gateway": {
				const { loginVercelAiGateway } = await import("./utils/oauth/vercel-ai-gateway");
				const apiKey = await loginVercelAiGateway(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "vllm": {
				const { loginVllm } = await import("./utils/oauth/vllm");
				const apiKey = await loginVllm(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "sglang": {
				const { loginSglang } = await import("./utils/oauth/sglang");
				const apiKey = await loginSglang(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "parallel": {
				const { loginParallel } = await import("./utils/oauth/parallel");
				const apiKey = await loginParallel(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "qwen-portal": {
				const { loginQwenPortal } = await import("./utils/oauth/qwen-portal");
				const apiKey = await loginQwenPortal(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "nvidia": {
				const { loginNvidia } = await import("./utils/oauth/nvidia");
				const apiKey = await loginNvidia(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "xiaomi": {
				const { loginXiaomi } = await import("./utils/oauth/xiaomi");
				const apiKey = await loginXiaomi(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "xiaomi-token-plan-sgp": {
				const { loginXiaomiTokenPlan } = await import("./utils/oauth/xiaomi");
				const apiKey = await loginXiaomiTokenPlan(ctrl, "sgp");
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "xiaomi-token-plan-ams": {
				const { loginXiaomiTokenPlan } = await import("./utils/oauth/xiaomi");
				const apiKey = await loginXiaomiTokenPlan(ctrl, "ams");
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "xiaomi-token-plan-cn": {
				const { loginXiaomiTokenPlan } = await import("./utils/oauth/xiaomi");
				const apiKey = await loginXiaomiTokenPlan(ctrl, "cn");
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "zenmux": {
				const { loginZenMux } = await import("./utils/oauth/zenmux");
				const apiKey = await loginZenMux(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "bizrouter": {
				const { loginBizRouter } = await import("./utils/oauth/bizrouter");
				const apiKey = await loginBizRouter(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "mara": {
				const { loginMara } = await import("./utils/oauth/mara");
				const apiKey = await loginMara(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			case "opengateway": {
				const { loginOpenGateway } = await import("./utils/oauth/opengateway");
				const apiKey = await loginOpenGateway(ctrl);
				await saveApiKeyCredential(apiKey);
				return;
			}
			default: {
				const customProvider = getOAuthProvider(provider);
				if (!customProvider) {
					throw new UnknownOAuthProviderError(provider);
				}
				const customLoginResult = await customProvider.login({
					onAuth: info => ctrl.onAuth(info),
					onProgress: ctrl.onProgress,
					onPrompt: ctrl.onPrompt,
					onManualCodeInput: ctrl.onManualCodeInput ?? manualCodeInput,
					signal: ctrl.signal,
				});
				if (typeof customLoginResult === "string") {
					await saveApiKeyCredential(customLoginResult);
					return;
				}
				credentials = customLoginResult;
				break;
			}
		}
		const newCredential: OAuthCredential = { type: "oauth", ...credentials, ...binding };
		if (provider === "xai") {
			const existingOAuthCredentials = this.#getCredentialsForProvider(provider).filter(
				(credential): credential is OAuthCredential => credential.type === "oauth",
			);
			await this.set(provider, [...existingOAuthCredentials, newCredential]);
			return;
		}
		await this.#upsertOAuthCredential(provider, newCredential);
	}

	/**
	 * Logout from a provider.
	 */
	async logout(provider: string): Promise<void> {
		await this.remove(provider);
	}

	// ─────────────────────────────────────────────────────────────────────────────
	// Usage API Integration
	// Queries provider usage endpoints to detect rate limits before they occur.
	// ─────────────────────────────────────────────────────────────────────────────

	#buildUsageCredential(credential: OAuthCredential): UsageCredential {
		return {
			type: "oauth",
			origin: credential.origin,
			accessToken: credential.access,
			refreshToken: credential.refresh,
			expiresAt: credential.expires,
			accountId: credential.accountId,
			projectId: credential.projectId,
			email: credential.email,
			enterpriseUrl: credential.enterpriseUrl,
			profileArn: credential.profileArn,
			organizationId: credential.organizationId,
			organizationName: credential.organizationName,
			mcpBinding: credential.mcpBinding,
		};
	}

	#buildUsageCacheIdentity(credential: UsageCredential): string {
		const parts: string[] = [credential.type];
		const accountId = credential.accountId?.trim();
		if (accountId) parts.push(`account:${accountId}`);
		const email = credential.email?.trim().toLowerCase();
		if (email) parts.push(`email:${email}`);
		const projectId = credential.projectId?.trim();
		if (projectId) parts.push(`project:${projectId}`);
		const enterpriseUrl = credential.enterpriseUrl?.trim().toLowerCase();
		if (enterpriseUrl) parts.push(`enterprise:${enterpriseUrl}`);
		const profileArn = credential.profileArn?.trim();
		if (profileArn) parts.push(`profile:${profileArn}`);
		// One account can hold a credential per organization, each with its own limits.
		const organizationId = credential.organizationId?.trim();
		if (organizationId) parts.push(`org:${organizationId}`);
		// Only fall back to a secret-derived key when stable credential identity is unavailable.
		// Including the token hash when accountId/email/profileArn are present causes cache misses on
		// every OAuth refresh — usage data is per-account, not per-token.
		const hasStableIdentifier = Boolean(accountId || email || profileArn);
		if (!hasStableIdentifier) {
			const secret = credential.apiKey?.trim() || credential.refreshToken?.trim() || credential.accessToken?.trim();
			if (secret) {
				parts.push(`secret:${Bun.hash(secret).toString(16)}`);
			} else {
				parts.push("anonymous");
			}
		}
		return parts.join("|");
	}

	#normalizeUsageBaseUrl(baseUrl?: string): string {
		return baseUrl?.trim().replace(/\/+$/, "") ?? "";
	}

	#buildUsageReportCacheKey(request: UsageRequestDescriptor): string {
		const baseUrl = this.#normalizeUsageBaseUrl(request.baseUrl) || "default";
		const identity = this.#buildUsageCacheIdentity(request.credential);
		return `report:${request.provider}:${baseUrl}:${identity}${usageReportSchemaTag(request.provider)}`;
	}

	#buildUsageReportsCacheKey(requests: ReadonlyArray<UsageRequestDescriptor>): string {
		const snapshot = requests
			.map(request => {
				const baseUrl = this.#normalizeUsageBaseUrl(request.baseUrl) || "default";
				const identity = this.#buildUsageCacheIdentity(request.credential);
				return `${request.provider}:${baseUrl}:${identity}${usageReportSchemaTag(request.provider)}`;
			})
			.sort()
			.join("\n");
		return `reports:${Bun.hash(snapshot).toString(16)}`;
	}

	#buildUsageRequest(
		provider: Provider,
		credential: UsageCredential,
		baseUrl?: string,
		credentialId?: number,
	): UsageRequestDescriptor {
		return { provider, credential, baseUrl, ...(credentialId === undefined ? {} : { credentialId }) };
	}

	#buildUsageRequestForOauth(
		provider: Provider,
		credential: OAuthCredential,
		baseUrl?: string,
		credentialId?: number,
	): UsageRequestDescriptor {
		return this.#buildUsageRequest(provider, this.#buildUsageCredential(credential), baseUrl, credentialId);
	}

	#buildRefreshableOauthCredential(credential: UsageCredential): OAuthCredential | null {
		if (!credential.accessToken || !credential.refreshToken || credential.expiresAt === undefined) {
			return null;
		}
		return {
			type: "oauth",
			access: credential.accessToken,
			origin: credential.origin,
			refresh: credential.refreshToken,
			expires: credential.expiresAt,
			accountId: credential.accountId,
			projectId: credential.projectId,
			email: credential.email,
			enterpriseUrl: credential.enterpriseUrl,
			profileArn: credential.profileArn,
			organizationId: credential.organizationId,
			organizationName: credential.organizationName,
			mcpBinding: credential.mcpBinding,
			dpopKey: credential.dpopKey,
			dpopNonce: credential.dpopNonce,
		};
	}

	#mergeRefreshedUsageCredential(credential: UsageCredential, refreshed: OAuthCredentials): UsageCredential {
		return {
			...credential,
			accessToken: refreshed.access,
			refreshToken: refreshed.refresh,
			expiresAt: refreshed.expires,
			accountId: refreshed.accountId ?? credential.accountId,
			projectId: refreshed.projectId ?? credential.projectId,
			email: refreshed.email ?? credential.email,
			enterpriseUrl: refreshed.enterpriseUrl ?? credential.enterpriseUrl,
			profileArn: refreshed.profileArn ?? credential.profileArn,
			organizationId: refreshed.organizationId ?? credential.organizationId,
			organizationName: refreshed.organizationName ?? credential.organizationName,
			mcpBinding: credential.mcpBinding,
			dpopKey: credential.dpopKey,
			dpopNonce: refreshed.dpopNonce ?? credential.dpopNonce,
		};
	}

	/**
	 * Find the stored credential id matching a {@link UsageCredential} so the
	 * refresh override can address the row. Mirrors the matching logic in
	 * {@link AuthStorage.#persistRefreshedUsageCredential}.
	 */
	#findStoredCredentialIdForUsageCredential(provider: Provider, previous: UsageCredential): number | undefined {
		const entries = this.#getStoredCredentials(provider);
		const match = entries.find(entry => {
			if (entry.credential.type !== "oauth" || entry.credential.origin !== previous.origin) return false;
			if (previous.refreshToken && entry.credential.refresh === previous.refreshToken) return true;
			if (previous.accessToken && entry.credential.access === previous.accessToken) return true;
			return (
				entry.credential.accountId === previous.accountId &&
				entry.credential.email === previous.email &&
				entry.credential.projectId === previous.projectId &&
				entry.credential.profileArn === previous.profileArn &&
				entry.credential.organizationId === previous.organizationId
			);
		});
		return match?.id;
	}

	/**
	 * Affirmative evidence that a limit currently has quota available. Missing
	 * amounts with `unknown` status (disabled buckets, reset-only windows) are
	 * not evidence of recovery.
	 */
	#usageLimitShowsAvailableQuota(limit: UsageLimit): boolean {
		if (limit.disabled === true) return false;
		if (this.#isUsageLimitExhausted(limit)) return false;
		if (limit.status === "ok" || limit.status === "warning") return true;
		const amount = limit.amount;
		if (amount.usedFraction !== undefined && Number.isFinite(amount.usedFraction) && amount.usedFraction < 1)
			return true;
		if (
			amount.remainingFraction !== undefined &&
			Number.isFinite(amount.remainingFraction) &&
			amount.remainingFraction > 0
		)
			return true;
		if (
			amount.used !== undefined &&
			amount.limit !== undefined &&
			Number.isFinite(amount.used) &&
			Number.isFinite(amount.limit) &&
			amount.limit > 0 &&
			amount.used < amount.limit
		)
			return true;
		if (amount.remaining !== undefined && Number.isFinite(amount.remaining) && amount.remaining > 0) return true;
		if (amount.unit === "percent" && amount.used !== undefined && Number.isFinite(amount.used) && amount.used < 100)
			return true;
		return false;
	}

	/**
	 * A fresh usage report that affirmatively shows quota supersedes a stale
	 * recorded usage-limit block for the scopes the report covers. Reports with
	 * only unknown or disabled limits leave recorded blocks intact.
	 */
	#clearUsageLimitBackoffForUsageReport(
		provider: Provider,
		credential: UsageCredential,
		report: UsageReport,
		credentialId?: number,
	): void {
		if (report.limits.length === 0) return;
		const storageProvider = resolveOAuthStorageProvider(provider);
		const id = credentialId ?? this.#findStoredCredentialIdForUsageCredential(storageProvider, credential);
		if (id === undefined) return;
		const entries = this.#getStoredCredentials(storageProvider);
		const index = entries.findIndex(entry => entry.id === id);
		const stored = index === -1 ? undefined : entries[index];
		if (!stored) return;
		const providerKey = this.#getProviderTypeKey(storageProvider, stored.credential.type);
		const wideLimits = report.limits.filter(limit => !this.#isModelScopedLimit(limit));
		const hasWideExhausted = wideLimits.some(limit => this.#isUsageLimitExhausted(limit));
		const reportShowsWideQuota =
			!hasWideExhausted && wideLimits.some(limit => this.#usageLimitShowsAvailableQuota(limit));
		this.#clearCredentialBackoffEntries(providerKey, index, entry => {
			if (entry.cause !== "usage_limit") return false;
			if (entry.modelId === undefined) return reportShowsWideQuota;
			const applicableLimits = report.limits.filter(limit =>
				this.#limitAppliesToModel(limit, entry.modelId, report.limits),
			);
			return (
				!applicableLimits.some(limit => this.#isUsageLimitExhausted(limit)) &&
				applicableLimits.some(limit => this.#usageLimitShowsAvailableQuota(limit))
			);
		});
	}

	#isFreshUsageReportForBackoffClearing(report: UsageReport, nowMs = Date.now()): boolean {
		return Number.isFinite(report.fetchedAt) && report.fetchedAt + USAGE_REPORT_TTL_MS > nowMs;
	}

	#clearUsageLimitBackoffForStoreUsageReport(
		provider: Provider,
		credential: OAuthCredential,
		report: UsageReport,
		credentialId?: number,
	): void {
		if (!this.#isFreshUsageReportForBackoffClearing(report)) return;
		this.#clearUsageLimitBackoffForUsageReport(
			provider,
			this.#buildUsageCredential(credential),
			report,
			credentialId,
		);
	}

	#usageReportOrganizationMatchesStoredCredential(
		report: UsageReport,
		credential: OAuthCredential,
		claimedOrganizationIds: ReadonlySet<string>,
	): boolean {
		const credentialOrganization = credential.organizationId?.trim().toLowerCase();
		const reportOrganization = this.#getUsageReportMetadataValue(report, "orgId")?.trim().toLowerCase();
		if (credentialOrganization) return reportOrganization === credentialOrganization;
		return reportOrganization === undefined || !claimedOrganizationIds.has(reportOrganization);
	}

	#usageReportMatchesStoredCredentialIdentity(report: UsageReport, credential: OAuthCredential): boolean {
		const organizationId = credential.organizationId?.trim().toLowerCase();
		if (organizationId) {
			const reportOrganization = this.#getUsageReportMetadataValue(report, "orgId")?.trim().toLowerCase();
			if (reportOrganization && reportOrganization === organizationId) return true;
		}
		const accountId = credential.accountId?.trim().toLowerCase();
		if (accountId) {
			const metaAccount = (
				this.#getUsageReportMetadataValue(report, "accountId") ??
				this.#getUsageReportMetadataValue(report, "account_id")
			)?.toLowerCase();
			if (metaAccount && metaAccount === accountId) return true;
			if (report.limits.some(limit => limit.scope.accountId?.trim().toLowerCase() === accountId)) return true;
		}
		const email = credential.email?.trim().toLowerCase();
		if (email) {
			const metaEmail = this.#getUsageReportMetadataValue(report, "email")?.toLowerCase();
			if (metaEmail && metaEmail === email) return true;
		}
		const projectId = credential.projectId?.trim().toLowerCase();
		if (projectId) {
			const metaProject = (
				this.#getUsageReportMetadataValue(report, "projectId") ??
				this.#getUsageReportMetadataValue(report, "project_id")
			)?.toLowerCase();
			if (metaProject && metaProject === projectId) return true;
			if (report.limits.some(limit => limit.scope.projectId?.trim().toLowerCase() === projectId)) return true;
		}
		return false;
	}

	#usageReportCarriesStoredIdentity(report: UsageReport): boolean {
		for (const key of ["accountId", "account_id", "email", "projectId", "project_id", "orgId", "org_id"]) {
			if (this.#getUsageReportMetadataValue(report, key) !== undefined) return true;
		}
		return report.limits.some(limit => Boolean(limit.scope.accountId || limit.scope.projectId || limit.scope.orgId));
	}

	#clearUsageLimitBackoffsForStoreUsageReports(provider: Provider | undefined, reports: UsageReport[] | null): void {
		if (!reports || reports.length === 0) return;
		const nowMs = Date.now();
		const requestedProvider = provider ? resolveOAuthStorageProvider(provider) : undefined;
		const reportsByProvider = new Map<string, UsageReport[]>();
		for (const report of reports) {
			if (!this.#isFreshUsageReportForBackoffClearing(report, nowMs)) continue;
			const storageProvider = resolveOAuthStorageProvider(report.provider);
			if (requestedProvider && storageProvider !== requestedProvider) continue;
			const existing = reportsByProvider.get(storageProvider);
			if (existing) existing.push(report);
			else reportsByProvider.set(storageProvider, [report]);
		}
		for (const [storageProvider, providerReports] of reportsByProvider) {
			const oauthEntries = this.#getStoredCredentials(storageProvider).filter(
				(entry): entry is StoredCredential & { credential: OAuthCredential } => entry.credential.type === "oauth",
			);
			if (oauthEntries.length === 0) continue;
			const claimedOrganizationIds = new Set<string>();
			for (const entry of oauthEntries) {
				const organizationId = entry.credential.organizationId?.trim().toLowerCase();
				if (organizationId) claimedOrganizationIds.add(organizationId);
			}
			const rowsByReport = new Map<UsageReport, number[]>();
			for (const entry of oauthEntries) {
				const organizationScoped = providerReports.filter(report =>
					this.#usageReportOrganizationMatchesStoredCredential(report, entry.credential, claimedOrganizationIds),
				);
				if (organizationScoped.length === 0) continue;
				let matches = organizationScoped.filter(report =>
					this.#usageReportMatchesStoredCredentialIdentity(report, entry.credential),
				);
				if (
					matches.length === 0 &&
					oauthEntries.length === 1 &&
					organizationScoped.length === 1 &&
					!this.#usageReportCarriesStoredIdentity(organizationScoped[0]!)
				) {
					matches = [organizationScoped[0]!];
				}
				if (matches.length !== 1) continue;
				const report = matches[0]!;
				const rowIds = rowsByReport.get(report);
				if (rowIds) rowIds.push(entry.id);
				else rowsByReport.set(report, [entry.id]);
			}
			for (const [report, rowIds] of rowsByReport) {
				if (rowIds.length !== 1) continue;
				const rowId = rowIds[0]!;
				const entry = oauthEntries.find(candidate => candidate.id === rowId);
				if (!entry) continue;
				this.#clearUsageLimitBackoffForUsageReport(
					storageProvider,
					this.#buildUsageCredential(entry.credential),
					report,
					rowId,
				);
			}
		}
	}

	#persistRefreshedUsageCredential(
		provider: Provider,
		previous: UsageCredential,
		next: UsageCredential,
		persist = true,
	): void {
		const entries = this.#getStoredCredentials(provider);
		const index = entries.findIndex(entry => {
			if (entry.credential.type !== "oauth" || entry.credential.origin !== previous.origin) return false;
			if (previous.refreshToken && entry.credential.refresh === previous.refreshToken) return true;
			if (previous.accessToken && entry.credential.access === previous.accessToken) return true;
			return (
				entry.credential.accountId === previous.accountId &&
				entry.credential.email === previous.email &&
				entry.credential.projectId === previous.projectId &&
				entry.credential.profileArn === previous.profileArn &&
				entry.credential.organizationId === previous.organizationId
			);
		});
		if (index === -1) return;
		const existing = entries[index]!.credential;
		if (existing.type !== "oauth") return;
		this.#replaceCredentialAt(
			provider,
			index,
			{
				type: "oauth",
				access: next.accessToken ?? existing.access,
				origin: existing.origin,
				refresh: next.refreshToken ?? existing.refresh,
				expires: next.expiresAt ?? existing.expires,
				accountId: next.accountId,
				projectId: next.projectId,
				email: next.email,
				enterpriseUrl: next.enterpriseUrl,
				profileArn: next.profileArn ?? existing.profileArn,
				organizationId: next.organizationId ?? existing.organizationId,
				organizationName: next.organizationName ?? existing.organizationName,
				mcpBinding: next.mcpBinding ?? existing.mcpBinding,
				dpopKey: next.dpopKey ?? existing.dpopKey,
				dpopNonce: next.dpopNonce ?? existing.dpopNonce,
			},
			persist,
		);
	}

	async #fetchUsageWithAuthRecovery(
		provider: UsageProvider,
		params: UsageFetchParams,
		ctx: UsageFetchContext,
		credentialId?: number,
	): Promise<{ report: UsageReport | null; credential: UsageCredential }> {
		const fetchUsage = async (credential: UsageCredential) => {
			const request = { ...params, credential };
			try {
				return { report: await provider.fetchUsage(request, ctx), credential };
			} catch (error) {
				if (!(error instanceof UsageAccessDeniedError)) throw error;
				// A refusal of a token that a login or a peer has since replaced says nothing about the current one.
				if (!this.#recordUsageRefusal(request, credentialId)) return { report: null, credential };
				throw error;
			}
		};
		try {
			return await fetchUsage(params.credential);
		} catch (error) {
			if (!(error instanceof UsageAuthenticationError) || params.credential.type !== "oauth") throw error;
			params.signal?.throwIfAborted();
			const refreshable = this.#buildRefreshableOauthCredential(params.credential);
			if (!refreshable) throw error;

			const id = credentialId ?? this.#findStoredCredentialIdForUsageCredential(params.provider, params.credential);
			let refreshed: RefreshedOAuthCredentials;
			try {
				// Invalidate only this request's snapshot. Keep normal lease adoption
				// and the replay guard: a peer may already have rotated the token.
				refreshed = await this.#refreshOAuthCredential(
					params.provider,
					{ ...refreshable, expires: 0 },
					id,
					params.signal,
				);
			} catch (refreshError) {
				throw new Error(
					`OAuth refresh after usage HTTP 401 failed: ${scrubHealthReason(refreshError, [
						refreshable.access,
						refreshable.refresh,
					])}`,
				);
			}
			const credential = this.#mergeRefreshedUsageCredential(params.credential, refreshed);
			this.#persistRefreshedUsageCredential(
				params.provider,
				params.credential,
				credential,
				!refreshed.persistedByLease,
			);
			params.signal?.throwIfAborted();
			// One retry only. A second rejection is an authentication failure,
			// not "no usage data", and must not rotate the token again.
			return await fetchUsage(credential);
		}
	}

	async #fetchUsageUncached(
		request: UsageRequestDescriptor,
		timeoutMs?: number,
		logDetails: boolean = true,
		onRetryAfter?: (retryAt: number) => void,
	): Promise<UsageReport | null> {
		const resolver = this.#usageProviderResolver;
		if (!resolver) return null;

		const providerImpl = resolver(request.provider);
		if (!providerImpl) return null;

		const timeoutSignal =
			typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
				? AbortSignal.timeout(timeoutMs)
				: undefined;
		const requestCredentialId = request.credentialId;
		const { credentialId: _credentialId, ...providerRequest } = request;
		let params: UsageFetchParams = {
			...providerRequest,
			signal: timeoutSignal,
			deadlineAt: timeoutSignal && timeoutMs !== undefined ? Date.now() + timeoutMs : undefined,
		};

		if (
			request.credential.type === "oauth" &&
			request.credential.expiresAt !== undefined &&
			Date.now() + OAUTH_REFRESH_SKEW_MS >= request.credential.expiresAt
		) {
			const refreshableCredential = this.#buildRefreshableOauthCredential(request.credential);
			if (refreshableCredential) {
				try {
					const refreshableCredentialId =
						requestCredentialId ??
						this.#findStoredCredentialIdForUsageCredential(request.provider, request.credential);
					const refreshed = await this.#refreshOAuthCredential(
						request.provider,
						refreshableCredential,
						refreshableCredentialId,
						timeoutSignal,
					);
					const refreshedCredential = this.#mergeRefreshedUsageCredential(request.credential, refreshed);
					this.#persistRefreshedUsageCredential(
						request.provider,
						request.credential,
						refreshedCredential,
						!refreshed.persistedByLease,
					);
					params = {
						...params,
						credential: refreshedCredential,
					};
				} catch (error) {
					if (logDetails) {
						this.#usageLogger?.debug("Usage credential refresh failed, using original credential", {
							provider: request.provider,
							error: String(error),
						});
					}
				}
			}
		}

		if (providerImpl.supports && !providerImpl.supports(params)) return null;

		try {
			const { report, credential } = await this.#fetchUsageWithAuthRecovery(
				providerImpl,
				params,
				{
					fetch: this.#usageFetch,
					logger: logDetails ? this.#usageLogger : undefined,
					onRetryAfter,
				},
				requestCredentialId,
			);
			if (report)
				this.#clearUsageLimitBackoffForUsageReport(request.provider, credential, report, requestCredentialId);
			return report;
		} catch (error) {
			if (logDetails) {
				logger.debug("AuthStorage usage fetch failed", {
					provider: request.provider,
					error: String(error),
				});
			}
			return null;
		}
	}

	async #fetchUsageCached(
		request: UsageRequestDescriptor,
		timeoutMs?: number,
		logDetails: boolean = true,
	): Promise<UsageReport | null> {
		const cacheKey = this.#buildUsageReportCacheKey(request);
		const provider = resolveOAuthStorageProvider(request.provider);
		const credentialGeneration = this.#getProviderGeneration(provider);
		const now = Date.now();
		const cached = this.#usageCache.get<UsageReport | null>(cacheKey);
		// Fresh cache hit: return whatever's there (success or null fallback).
		if (cached && cached.expiresAt > now) {
			return this.#withoutRefusedReport(request, cached.value);
		}

		const inFlight = this.#usageRequestInFlight.get(cacheKey);
		if (inFlight) return inFlight;

		const promise = (async () => {
			// Cross-process single flight: the lease owner fetches; peers wait for
			// the owner's cached outcome instead of issuing their own request.
			// `undefined` means the store has no lease support: fetch locally.
			const leaseClaim = this.#tryAcquireUsageFetchLease(cacheKey);
			if (leaseClaim === false) {
				const shared = await this.#waitForUsageReportFromPeer(cacheKey);
				if (!shared.leaseAcquired) return this.#withoutRefusedReport(request, shared.value);
			}
			const leaseOwned = leaseClaim !== undefined;
			try {
				return await this.#fetchAndCacheUsageReport(
					request,
					cacheKey,
					provider,
					credentialGeneration,
					timeoutMs,
					logDetails,
				);
			} finally {
				if (leaseOwned) this.#releaseUsageFetchLease(cacheKey);
			}
		})().finally(() => {
			if (this.#usageRequestInFlight.get(cacheKey) === promise) {
				this.#usageRequestInFlight.delete(cacheKey);
			}
		});

		this.#usageRequestInFlight.set(cacheKey, promise);
		return promise;
	}

	/**
	 * Wait while a peer process holds the per-credential usage lease. Returns the
	 * peer's cached outcome, or reports that this process now owns the lease.
	 * If the peer neither publishes nor releases in time, serve the last-good
	 * value (or null) rather than piling another request onto the endpoint.
	 */
	async #waitForUsageReportFromPeer(
		cacheKey: string,
	): Promise<{ value: UsageReport | null; leaseAcquired: false } | { leaseAcquired: true }> {
		const deadline = Date.now() + this.#usageFetchLeaseMs;
		while (Date.now() < deadline) {
			await Bun.sleep(USAGE_FETCH_WAIT_POLL_MS);
			const cached = this.#usageCache.get<UsageReport | null>(cacheKey);
			if (cached && cached.expiresAt > Date.now()) return { value: cached.value, leaseAcquired: false };
			if (this.#tryAcquireUsageFetchLease(cacheKey) === true) return { leaseAcquired: true };
		}
		return { value: this.#readRetainedLastGoodUsage(cacheKey), leaseAcquired: false };
	}

	/**
	 * Last successful report for a credential, if it is still inside the last-good
	 * retention window. Age is measured from the report's own `fetchedAt`, which
	 * failure cool-down rewrites never change, so repeated failures cannot keep an
	 * old (possibly exhausted) report alive past retention. Rows survive process
	 * startup (#5939) and expired rows are not swept, so this bound is enforced
	 * on read.
	 */
	#readRetainedLastGoodUsage(cacheKey: string): UsageReport | null {
		const report = this.#usageCache.getStale<UsageReport | null>(cacheKey)?.value ?? null;
		if (!report) return null;
		const fetchedAt = Number.isFinite(report.fetchedAt) ? report.fetchedAt : 0;
		return fetchedAt + USAGE_LAST_GOOD_RETENTION_MS > Date.now() ? report : null;
	}

	async #fetchAndCacheUsageReport(
		request: UsageRequestDescriptor,
		cacheKey: string,
		provider: string,
		credentialGeneration: number,
		timeoutMs: number | undefined,
		logDetails: boolean,
	): Promise<UsageReport | null> {
		let retryAt = 0;
		const report = await this.#fetchUsageUncached(request, timeoutMs, logDetails, at => {
			retryAt = at;
		});
		if (this.#getProviderGeneration(provider) !== credentialGeneration) return null;
		if (report !== null && this.#acceptUsageReport(request, report)) {
			// Success: stagger per-credential cache expiry so all accounts don't
			// refresh in the same window — Anthropic / OpenAI rate-limit `/usage`
			// per source IP regardless of account, and synchronized 5-credential
			// fan-out trips 429s every cycle. With ±25% jitter on TTL the refresh
			// times decorrelate within a few cycles.
			const ttlJitter = USAGE_REPORT_TTL_MS * (Math.random() * 0.5 - 0.25);
			this.#usageCache.set(cacheKey, { value: report, expiresAt: Date.now() + USAGE_REPORT_TTL_MS + ttlJitter });
			return report;
		}
		// Failure: cache the LAST GOOD value (if any) with a short jittered TTL
		// so the credential cools down briefly without dropping out of the
		// report. Without a previous value, persist the failure itself for a
		// longer cool-down so neither this process nor its siblings re-probe a
		// rate-limited endpoint on every credential selection.
		const lastGood = this.#withoutRefusedReport(request, this.#readRetainedLastGoodUsage(cacheKey));
		const backoffMs = lastGood !== null ? USAGE_FAILURE_BACKOFF_MS : USAGE_FAILURE_NEGATIVE_TTL_MS;
		const backoffJitter = backoffMs * (Math.random() * 0.5 - 0.25);
		// Never probe again before the provider's own `Retry-After`; the jitter then only adds to it.
		const expiresAt = Math.max(Date.now() + backoffMs + backoffJitter, retryAt && retryAt + Math.abs(backoffJitter));
		this.#usageCache.set(cacheKey, { value: lastGood, expiresAt });
		return lastGood;
	}

	/**
	 * Refusals are kept per account, not per report key: an explicit check pins the
	 * adapter's destination while ranking passes the model URL, so the same account
	 * has reports under more than one key. They stay outside the `report:` prefix
	 * because a change to any account of the provider clears that.
	 */
	#buildUsageDenialCacheKey(request: UsageRequestDescriptor): string {
		return `refusal:${request.provider}:${this.#buildUsageCacheIdentity(request.credential)}`;
	}

	/**
	 * A 403 is the provider's answer about this account, not a transient failure,
	 * so remember it past the probe cool-down. Later 429s and timeouts do not end
	 * it; only a successful report or a new token does.
	 */
	#recordUsageRefusal(request: UsageRequestDescriptor, credentialId?: number): boolean {
		const refusal = { deniedAt: Date.now(), token: usageRefusalToken(request.credential.accessToken) };
		let current = true;
		this.#updateUsageRefusal(request, known => {
			current = this.#isStoredUsageCredential(request.provider, request.credential);
			return current && !(known && known.deniedAt >= refusal.deniedAt) ? refusal : undefined;
		});
		const id = credentialId ?? this.#findStoredCredentialIdForUsageCredential(request.provider, request.credential);
		if (current && id !== undefined)
			this.#store.recordCredentialUsageRefusal?.(resolveOAuthStorageProvider(request.provider), id, refusal);
		return current;
	}

	/** Compare and write as one step, so processes sharing the store cannot replace a later refusal. */
	#updateUsageRefusal(
		request: UsageRequestDescriptor,
		update: (known: UsageRefusal | undefined) => UsageRefusal | undefined,
	): void {
		const apply = () => {
			const next = update(this.#readUsageRefusal(request));
			if (next)
				this.#usageCache.set(this.#buildUsageDenialCacheKey(request), {
					value: next,
					expiresAt: next.deniedAt + USAGE_REFUSAL_RETENTION_MS,
				});
		};
		try {
			this.underCredentialWriteLock(apply);
		} catch (error) {
			logger.debug("AuthStorage usage refusal updated without the store lock", { error: String(error) });
			apply();
		}
	}

	/** Reads the store, not memory, so a login in another process counts too. */
	#isStoredUsageCredential(provider: Provider, credential: UsageCredential): boolean {
		if (credential.type !== "oauth") return true;
		return this.#store
			.listAuthCredentials(resolveOAuthStorageProvider(provider))
			.some(row => row.credential.type === "oauth" && row.credential.access === credential.accessToken);
	}

	/**
	 * A successful report ends a refusal only when the provider answered it later.
	 * Concurrent requests can finish out of order, so an older success is discarded.
	 */
	#acceptUsageReport(request: UsageRequestDescriptor, report: UsageReport, credentialId?: number): boolean {
		if (!this.#withoutRefusedReport(request, report, credentialId)) return false;
		if (!this.#readUsageRefusal(request)) return true;
		let accepted = true;
		this.#updateUsageRefusal(request, known => {
			accepted = !known || report.fetchedAt > known.deniedAt;
			return known && accepted && !known.ended ? { ...known, ended: true } : undefined;
		});
		return accepted;
	}

	#readUsageRefusal(request: UsageRequestDescriptor): UsageRefusal | undefined {
		const cached = this.#usageCache.get<UsageRefusal>(this.#buildUsageDenialCacheKey(request));
		return cached && cached.expiresAt > Date.now() ? cached.value : undefined;
	}

	/**
	 * Drop a report fetched before the account's last refusal, even one that has ended: reports are cached per
	 * base URL, so a recovery seen at one URL leaves older reports behind under others.
	 * Pass the row id where the store may know of a refusal this process did not see.
	 */
	#withoutRefusedReport(
		request: UsageRequestDescriptor,
		report: UsageReport | null,
		credentialId = request.credentialId,
	): UsageReport | null {
		if (!report) return null;
		const shared =
			credentialId === undefined
				? undefined
				: this.#store.peekCachedUsageRefusal?.(resolveOAuthStorageProvider(request.provider), credentialId);
		return [this.#readUsageRefusal(request), shared].some(
			refusal => refusal && !(report.fetchedAt > refusal.deniedAt),
		)
			? null
			: report;
	}

	/**
	 * Drop reports the provider has since refused to renew from a list built elsewhere or before the refusal.
	 * A report that also matches an account without such a refusal stays.
	 */
	#withoutRefusedReports(reports: UsageReport[] | null): UsageReport[] | null {
		return (
			reports?.filter(report => {
				const provider = resolveOAuthStorageProvider(report.provider);
				const credentials = this.#getStoredCredentials(provider).flatMap(({ id, credential }) =>
					credential.type === "oauth" ? [{ id, credential }] : [],
				);
				const claimedOrganizationIds = new Set(
					credentials.flatMap(({ credential }) => credential.organizationId?.trim().toLowerCase() || []),
				);
				const matches = credentials.filter(
					({ credential }) =>
						this.#usageReportOrganizationMatchesStoredCredential(report, credential, claimedOrganizationIds) &&
						this.#usageReportMatchesStoredCredentialIdentity(report, credential),
				);
				// Members of one organization share its id, and Claude may report that id as the account's.
				const email = this.#getUsageReportMetadataValue(report, "email")?.toLowerCase();
				const emailOf = (credential: OAuthCredential) => credential.email?.trim().toLowerCase();
				const sameEmail = matches.filter(({ credential }) => email && emailOf(credential) === email);
				const owners =
					sameEmail.length > 0 ? sameEmail : matches.filter(({ credential }) => !email || !emailOf(credential));
				return (
					owners.length === 0 ||
					owners.some(({ id, credential }) =>
						this.#withoutRefusedReport(
							this.#buildUsageRequestForOauth(provider, credential, undefined, id),
							report,
						),
					)
				);
			}) ?? null
		);
	}

	/** Cache-only: the provider's latest answer for this stored account was to refuse usage data (HTTP 403). */
	getUsageAccessDenial(provider: Provider, credentialId: number): UsageAccessDenial | undefined {
		const refusal = this.#activeUsageRefusal(provider, credentialId);
		return refusal && { deniedAt: refusal.deniedAt };
	}

	#activeUsageRefusal(provider: Provider, credentialId: number): UsageRefusal | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const entry = this.#getStoredCredentials(storageProvider).find(candidate => candidate.id === credentialId);
		if (entry?.credential.type !== "oauth") return undefined;
		const token = usageRefusalToken(entry.credential.access);
		const refusals = [
			this.#readUsageRefusal(this.#buildUsageRequestForOauth(storageProvider, entry.credential)),
			this.#store.peekCachedUsageRefusal?.(storageProvider, credentialId),
		].filter(refusal => refusal !== undefined);
		// A broker store fetches its own reports, so a newer one there supersedes a refusal seen by a local check.
		const answeredAt = Math.max(
			this.#store.peekCachedUsagePresentation?.(storageProvider, credentialId)?.fetchedAt ?? 0,
			...refusals.filter(refusal => refusal.ended).map(refusal => refusal.deniedAt),
		);
		return refusals
			.filter(
				refusal =>
					!refusal.ended &&
					refusal.token === token &&
					refusal.deniedAt > Math.max(answeredAt, Date.now() - PRESENTATION_RETENTION_MS),
			)
			.sort((a, b) => b.deniedAt - a.deniedAt)[0];
	}

	/** Refusals known for the stored accounts, for a broker to pass on to its clients. */
	listUsageAccessDenials(provider?: Provider): UsageAccessDenialEntry[] {
		return this.#store
			.listAuthCredentials(provider && resolveOAuthStorageProvider(provider))
			.flatMap(({ id, provider: storageProvider }) => {
				const refusal = this.#activeUsageRefusal(storageProvider as Provider, id);
				return refusal ? [{ credentialId: id, deniedAt: refusal.deniedAt, token: refusal.token }] : [];
			});
	}

	#captureUsageProviderGenerations(requests: ReadonlyArray<UsageRequestDescriptor>): Map<string, number> {
		const generations = new Map<string, number>();
		for (const request of requests) {
			const provider = resolveOAuthStorageProvider(request.provider);
			if (!generations.has(provider)) generations.set(provider, this.#getProviderGeneration(provider));
		}
		return generations;
	}

	#usageProviderGenerationsMatch(generations: ReadonlyMap<string, number>): boolean {
		for (const [provider, generation] of generations) {
			if (this.#getProviderGeneration(provider) !== generation) return false;
		}
		return true;
	}

	#readAggregateUsageCache(cacheKey: string): UsageReport[] | undefined {
		const cached = this.#usageCache.get<UsageReport[]>(cacheKey);
		if (!cached || cached.expiresAt <= Date.now() || !Array.isArray(cached.value)) return undefined;
		return cached.value;
	}

	#tryAcquireUsageFetchLease(cacheKey: string): boolean | undefined {
		const claim = this.#store.tryAcquireUsageFetchLease;
		if (!claim) return undefined;
		return claim.call(this.#store, cacheKey, this.#oauthRefreshLeaseOwner, Date.now(), this.#usageFetchLeaseMs);
	}

	async #waitForAggregateUsagePoll(
		cacheKey: string,
	): Promise<{ cached: UsageReport[] | undefined; leaseAcquired: boolean }> {
		const deadline = Date.now() + this.#usageFetchLeaseMs;
		while (Date.now() < deadline) {
			const cached = this.#readAggregateUsageCache(cacheKey);
			if (cached !== undefined) return { cached, leaseAcquired: false };
			if (this.#tryAcquireUsageFetchLease(cacheKey) === true) return { cached: undefined, leaseAcquired: true };
			await Bun.sleep(USAGE_FETCH_WAIT_POLL_MS);
		}
		return { cached: this.#readAggregateUsageCache(cacheKey), leaseAcquired: false };
	}

	#releaseUsageFetchLease(cacheKey: string): void {
		this.#store.releaseUsageFetchLease?.(cacheKey, this.#oauthRefreshLeaseOwner);
	}

	#collectUsageRequests(options?: {
		provider?: Provider;
		baseUrlResolver?: (provider: Provider) => string | undefined;
	}): UsageRequestDescriptor[] {
		const resolver = this.#usageProviderResolver;
		if (!resolver) return [];

		const requests: UsageRequestDescriptor[] = [];
		const providers = new Set<string>([
			...this.#data.keys(),
			...DEFAULT_USAGE_PROVIDER_DESCRIPTORS.map(descriptor => descriptor.id),
		]);

		for (const providerId of providers) {
			const provider = providerId as Provider;
			if (options?.provider && options.provider !== provider) continue;
			const providerImpl = resolver(provider);
			if (!providerImpl) continue;
			const baseUrl = options?.baseUrlResolver?.(provider);
			let entries = this.#getStoredCredentials(providerId);
			if (entries.length > 0) {
				const dedupedEntries = this.#pruneDuplicateStoredCredentials(providerId, entries);
				if (dedupedEntries.length !== entries.length) {
					this.#setStoredCredentials(providerId, dedupedEntries);
				}
				entries = dedupedEntries;
			}

			if (entries.length === 0) {
				if (providerId === "agy" && options?.provider === "agy") {
					const request = this.#buildUsageRequest(provider, { type: "api_key", apiKey: "" }, baseUrl);
					if (!providerImpl.supports || providerImpl.supports(request)) {
						requests.push(request);
					}
					continue;
				}
				const runtimeKey = this.#runtimeOverrides.get(providerId);
				const envKey = getEnvApiKey(providerId);
				const apiKey = runtimeKey ?? envKey;
				if (!apiKey) continue;
				const request = this.#buildUsageRequest(provider, { type: "api_key", apiKey }, baseUrl);
				if (providerImpl.supports && !providerImpl.supports(request)) continue;
				requests.push(request);
				continue;
			}

			for (const entry of entries) {
				const credential = entry.credential;
				const request =
					credential.type === "api_key"
						? this.#buildUsageRequest(provider, { type: "api_key", apiKey: credential.key }, baseUrl, entry.id)
						: this.#buildUsageRequestForOauth(provider, credential, baseUrl, entry.id);
				if (providerImpl.supports && !providerImpl.supports(request)) continue;
				if (
					!pinUsageDestination(
						providerImpl,
						credential,
						request,
						this.#originBoundProviders.has(resolveOAuthStorageProvider(providerId)),
					)
				)
					continue;
				requests.push(request);
			}
		}

		return requests;
	}

	#getUsageReportMetadataValue(report: UsageReport, key: string): string | undefined {
		const metadata = report.metadata;
		if (!metadata || typeof metadata !== "object") return undefined;
		const value = metadata[key];
		return typeof value === "string" ? value.trim() : undefined;
	}

	#getUsageReportScopeAccountId(report: UsageReport): string | undefined {
		const ids = new Set<string>();
		for (const limit of report.limits) {
			const accountId = limit.scope.accountId?.trim();
			if (accountId) ids.add(accountId);
		}
		if (ids.size === 1) return [...ids][0];
		return undefined;
	}

	#getUsageReportIdentifiers(report: UsageReport): string[] {
		const identifiers: string[] = [];
		const email = this.#getUsageReportMetadataValue(report, "email");
		if (email) identifiers.push(`email:${email.toLowerCase()}`);
		if (report.provider === "openai-codex" || report.provider === "anthropic") {
			// One account can sign in to several Anthropic organizations or ChatGPT workspaces; each has its own limits.
			const orgId = this.#getUsageReportMetadataValue(report, "orgId");
			if (orgId) return identifiers.map(identifier => `${report.provider}:${identifier}|org:${orgId}`.toLowerCase());
			return identifiers.map(identifier => `${report.provider}:${identifier.toLowerCase()}`);
		}
		const accountId = this.#getUsageReportMetadataValue(report, "accountId");
		if (accountId) identifiers.push(`account:${accountId}`);
		const account = this.#getUsageReportMetadataValue(report, "account");
		if (account) identifiers.push(`account:${account}`);
		const user = this.#getUsageReportMetadataValue(report, "user");
		if (user) identifiers.push(`account:${user}`);
		const username = this.#getUsageReportMetadataValue(report, "username");
		if (username) identifiers.push(`account:${username}`);
		const scopeAccountId = this.#getUsageReportScopeAccountId(report);
		if (scopeAccountId) identifiers.push(`account:${scopeAccountId}`);
		return identifiers.map(identifier => `${report.provider}:${identifier.toLowerCase()}`);
	}

	#mergeUsageReportGroup(reports: UsageReport[]): UsageReport {
		if (reports.length === 1) return reports[0];
		const sorted = [...reports].sort((a, b) => {
			const limitDiff = b.limits.length - a.limits.length;
			if (limitDiff !== 0) return limitDiff;
			return (b.fetchedAt ?? 0) - (a.fetchedAt ?? 0);
		});
		const base = sorted[0];
		const mergedLimits = [...base.limits];
		const limitIds = new Set(mergedLimits.map(limit => limit.id));
		const mergedMetadata: Record<string, unknown> = { ...(base.metadata ?? {}) };
		let fetchedAt = base.fetchedAt;

		for (const report of sorted.slice(1)) {
			fetchedAt = Math.max(fetchedAt, report.fetchedAt);
			for (const limit of report.limits) {
				if (!limitIds.has(limit.id)) {
					limitIds.add(limit.id);
					mergedLimits.push(limit);
				}
			}
			if (report.metadata) {
				for (const [key, value] of Object.entries(report.metadata)) {
					if (mergedMetadata[key] === undefined) {
						mergedMetadata[key] = value;
					}
				}
			}
		}

		return {
			...base,
			fetchedAt,
			limits: mergedLimits,
			metadata: Object.keys(mergedMetadata).length > 0 ? mergedMetadata : undefined,
		};
	}

	#dedupeUsageReports(reports: UsageReport[]): UsageReport[] {
		const groups: UsageReport[][] = [];
		const idToGroup = new Map<string, number>();

		for (const report of reports) {
			const identifiers = this.#getUsageReportIdentifiers(report);
			let groupIndex: number | undefined;
			for (const identifier of identifiers) {
				const existing = idToGroup.get(identifier);
				if (existing !== undefined) {
					groupIndex = existing;
					break;
				}
			}
			if (groupIndex === undefined) {
				groupIndex = groups.length;
				groups.push([]);
			}
			groups[groupIndex].push(report);
			for (const identifier of identifiers) {
				idToGroup.set(identifier, groupIndex);
			}
		}

		const deduped = groups.map(group => this.#mergeUsageReportGroup(group));
		if (deduped.length !== reports.length) {
			this.#usageLogger?.debug("Usage reports deduped", {
				before: reports.length,
				after: deduped.length,
			});
		}
		return deduped;
	}

	#isUsageLimitExhausted(limit: UsageLimit): boolean {
		if (limit.status === "exhausted") return true;
		const amount = limit.amount;
		if (amount.usedFraction !== undefined && amount.usedFraction >= 1) return true;
		if (amount.remainingFraction !== undefined && amount.remainingFraction <= 0) return true;
		if (amount.used !== undefined && amount.limit !== undefined && amount.used >= amount.limit) return true;
		if (amount.remaining !== undefined && amount.remaining <= 0) return true;
		if (amount.unit === "percent" && amount.used !== undefined && amount.used >= 100) return true;
		return false;
	}

	/** Returns true if usage indicates rate limit has been reached. */
	/**
	 * True when an exhausted limit applies to `modelId`. A limit scoped to one
	 * model (or one tier's model entry) does not exhaust the credential for other
	 * models; a limit with no model scope and not marked shared-blocking applies to
	 * every model.
	 */
	#isModelScopedLimit(limit: UsageLimit): boolean {
		if (limit.scope?.modelId?.trim()) return true;
		const tier = limit.scope?.tier?.trim().toLowerCase();
		return Boolean(tier && MODEL_FAMILY_TIERS.has(tier));
	}

	#isUsageLimitReached(report: UsageReport, modelId?: string): boolean {
		const wanted = modelId?.trim();
		if (wanted === undefined) {
			const hasExhaustedWideLimit = report.limits.some(
				limit => !this.#isModelScopedLimit(limit) && this.#isUsageLimitExhausted(limit),
			);
			if (hasExhaustedWideLimit) return true;
			const scopedLimits = report.limits.filter(limit => this.#isModelScopedLimit(limit));
			return scopedLimits.length > 0 && scopedLimits.every(limit => this.#isUsageLimitExhausted(limit));
		}
		return report.limits.some(
			limit => this.#limitAppliesToModel(limit, wanted, report.limits) && this.#isUsageLimitExhausted(limit),
		);
	}

	/**
	 * Whether a usage limit constrains the requested model. Only model-family
	 * tiers are treated as model scoping: `scope.tier` also carries plans
	 * (Codex/Copilot) and quota tiers (Gemini), which apply to every model.
	 */
	#limitAppliesToModel(limit: UsageLimit, modelId?: string, _allLimits?: readonly UsageLimit[]): boolean {
		const wanted = modelId?.trim();
		// Without a requested model, every limit applies: callers that do not know
		// the model keep today's conservative "any exhausted limit blocks".
		if (wanted === undefined) return true;
		const wantedLower = wanted.toLowerCase();
		const scopedModel = limit.scope?.modelId?.trim();
		if (scopedModel) {
			if (wantedLower === scopedModel.toLowerCase()) return true;
			return false;
		}
		const tier = limit.scope?.tier?.trim().toLowerCase();
		if (tier && MODEL_FAMILY_TIERS.has(tier)) return wantedLower.includes(tier);
		return true;
	}

	/** Extracts the earliest reset timestamp from exhausted windows (in ms). */
	#getUsageResetAtMs(report: UsageReport, nowMs: number, modelId?: string): number | undefined {
		const candidates: number[] = [];
		for (const limit of report.limits) {
			if (!this.#limitAppliesToModel(limit, modelId, report.limits) || !this.#isUsageLimitExhausted(limit)) continue;
			const window = limit.window;
			if (window?.resetsAt && window.resetsAt > nowMs) {
				candidates.push(window.resetsAt);
			}
		}
		if (candidates.length === 0) return undefined;
		return Math.min(...candidates);
	}

	/**
	 * Backoff targets implied by an exhausted usage report: a credential-wide
	 * until for limits that are not model-scoped, plus one entry per exhausted
	 * model-scoped limit must not take the whole credential
	 * out of rotation for other models.
	 *
	 * An exhausted limit without a usable (future) reset still produces a target,
	 * expiring at `fallbackUntilMs`, so a reset-less wide limit keeps blocking the
	 * credential and a reset-less scoped limit stays confined to its model.
	 */
	#exhaustedLimitBlockTargets(
		report: UsageReport,
		nowMs: number,
		fallbackUntilMs: number,
	): { wideUntil?: number; scoped: Array<{ modelId: string; untilMs: number }> } {
		let wideUntil: number | undefined;
		let wideWithoutReset = false;
		const scoped: Array<{ modelId: string; untilMs: number }> = [];
		for (const limit of report.limits) {
			if (!this.#isUsageLimitExhausted(limit)) continue;
			const resetsAt = limit.window?.resetsAt;
			const usableReset = resetsAt !== undefined && resetsAt > nowMs ? resetsAt : undefined;
			const scopeModel = limit.scope?.modelId?.trim();
			const tier = limit.scope?.tier?.trim().toLowerCase();
			if (!scopeModel && !(tier && MODEL_FAMILY_TIERS.has(tier))) {
				if (usableReset === undefined) wideWithoutReset = true;
				else wideUntil = wideUntil === undefined ? usableReset : Math.min(wideUntil, usableReset);
				continue;
			}
			scoped.push({ modelId: scopeModel ?? tier!, untilMs: usableReset ?? fallbackUntilMs });
		}
		if (wideUntil === undefined && wideWithoutReset) wideUntil = fallbackUntilMs;
		return wideUntil === undefined ? { scoped } : { wideUntil, scoped };
	}

	/**
	 * Records the backoff implied by an exhausted usage report on one credential:
	 * a credential-wide block only when a non-model-scoped limit is exhausted (or
	 * nothing more specific is known), plus one block per exhausted scoped limit.
	 */
	#markExhaustedUsageBlocks(
		providerKey: string,
		credentialIndex: number,
		report: UsageReport,
		nowMs: number,
		fallbackUntilMs: number,
	): void {
		const targets = this.#exhaustedLimitBlockTargets(report, nowMs, fallbackUntilMs);
		if (targets.wideUntil !== undefined || targets.scoped.length === 0) {
			this.#markCredentialBlocked(providerKey, credentialIndex, targets.wideUntil ?? fallbackUntilMs);
		}
		for (const scoped of targets.scoped) {
			this.#markCredentialBlocked(providerKey, credentialIndex, scoped.untilMs, scoped.modelId);
		}
	}

	async #getUsageReport(
		provider: Provider,
		credential: OAuthCredential,
		options?: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal; credentialId?: number },
	): Promise<UsageReport | null> {
		if (!this.credentialMatchesProviderOrigin(provider, credential, options?.baseUrl)) return null;
		// Store-level hook (e.g. `RemoteAuthCredentialStore`) is authoritative
		// when present: the broker already aggregates usage from a less-throttled
		// IP, and falling back to the local per-credential fetch would defeat the
		// whole point of routing through it.
		// Cache-only mode must precede the store hook: a remote store's hook
		// fetches the broker's /v1/usage, which can probe upstream providers.
		if (this.#usageProbeMode === "cache-only")
			return this.#peekFreshUsageReport(provider, credential, options?.baseUrl, options?.credentialId);
		const storeHook = this.#store.getUsageReport?.bind(this.#store);
		if (storeHook) {
			const report = await storeHook(provider, credential, options?.signal);
			if (!report) return null;
			const request = this.#buildUsageRequestForOauth(provider, credential, options?.baseUrl);
			const credentialId =
				options?.credentialId ?? this.#findStoredCredentialIdForUsageCredential(provider, request.credential);
			if (!this.#withoutRefusedReport(request, report, credentialId)) return null;
			this.#clearUsageLimitBackoffForStoreUsageReport(provider, credential, report, options?.credentialId);
			return report;
		}
		return raceUsageWithSignal(
			this.#fetchUsageCached(
				this.#buildUsageRequestForOauth(provider, credential, options?.baseUrl, options?.credentialId),
				options?.timeoutMs ?? this.#usageRequestTimeoutMs,
			),
			options?.signal,
		);
	}

	/**
	 * Zero-network usage lookup for `cache-only` ranking. Remote (broker) stores
	 * keep reports in their presentation cache rather than the local usage map,
	 * so consult that first; accept only fresh entries either way.
	 */
	#peekFreshUsageReport(
		provider: Provider,
		credential: OAuthCredential,
		baseUrl?: string,
		storedCredentialId?: number,
	): UsageReport | null {
		const now = Date.now();
		const request = this.#buildUsageRequestForOauth(provider, credential, baseUrl, storedCredentialId);
		const credentialId =
			storedCredentialId ?? this.#findStoredCredentialIdForUsageCredential(provider, request.credential);
		if (credentialId !== undefined) {
			const storageProvider = resolveOAuthStorageProvider(provider);
			const presentation = this.#store.peekCachedUsagePresentation?.(storageProvider, credentialId);
			if (presentation && presentation.freshUntil > now && !this.getUsageAccessDenial(provider, credentialId))
				return presentation.usage;
		}
		const cached = this.#usageCache.get<UsageReport | null>(this.#buildUsageReportCacheKey(request));
		return cached && cached.expiresAt > now ? this.#withoutRefusedReport(request, cached.value, credentialId) : null;
	}

	async fetchUsageReports(options?: {
		provider?: Provider;
		baseUrlResolver?: (provider: Provider) => string | undefined;
		/** Caller’s cancel signal; only rejects this caller, never the shared upstream fetch. */
		signal?: AbortSignal;
		/** Disable provider/account/error logging for secret-safe control surfaces. */
		logDetails?: boolean;
		/**
		 * Enable identity correlation diagnostics. Values are one-way hashed and
		 * URLs are reduced to their origin; the default logs provider/type/count only.
		 */
		logIdentity?: boolean;
	}): Promise<UsageReport[] | null> {
		// Caller override > store-level hook > local per-credential fan-out.
		// `RemoteAuthCredentialStore` implements the store hook so a gateway
		// backed by a broker automatically routes usage to the broker without
		// needing the caller to wire it explicitly.
		const scopedStoreFetch = options?.provider
			? (this.#fetchUsageReportsForProviderOverride ?? this.#store.fetchUsageReportsForProvider?.bind(this.#store))
			: undefined;
		if (scopedStoreFetch && options?.provider) {
			const reports = this.#withoutRefusedReports(
				await raceUsageWithSignal(scopedStoreFetch(options.provider), options.signal),
			);
			this.#clearUsageLimitBackoffsForStoreUsageReports(options.provider, reports);
			return reports;
		}
		if (options?.provider && (this.#fetchUsageReportsOverride || this.#store.fetchUsageReports)) {
			throw new Error("Provider-scoped usage fetch is unavailable");
		}
		const override = this.#fetchUsageReportsOverride ?? this.#store.fetchUsageReports?.bind(this.#store);
		if (override) {
			// Reuse the in-flight map so concurrent callers (widget poll + format
			// dispatch + credential selection) coalesce into one upstream call.
			// Each caller's `signal` only cancels THAT caller's await; the
			// shared upstream fetch runs to completion so peers aren't punished.
			const OVERRIDE_KEY = "__override__";
			let shared = this.#usageReportsInFlight.get(OVERRIDE_KEY);
			if (!shared) {
				// Don't forward the caller signal into the shared fetch — first caller's
				// abort would otherwise cancel the upstream for every peer.
				shared = override().finally(() => {
					if (this.#usageReportsInFlight.get(OVERRIDE_KEY) === shared) {
						this.#usageReportsInFlight.delete(OVERRIDE_KEY);
					}
				});
				this.#usageReportsInFlight.set(OVERRIDE_KEY, shared);
			}
			const reports = this.#withoutRefusedReports(await raceUsageWithSignal(shared, options?.signal));
			this.#clearUsageLimitBackoffsForStoreUsageReports(undefined, reports);
			return reports;
		}
		if (!this.#usageProviderResolver) return null;

		const requests = this.#collectUsageRequests(options);
		if (requests.length === 0) return [];

		// Per-credential caching with jitter lives in #fetchUsageCached, so we
		// also retain the completed aggregate in the durable store. The aggregate
		// cache is what lets another process reuse this poll instead of starting a
		// second provider fan-out while the first process is still collecting rows.
		const cacheKey = this.#buildUsageReportsCacheKey(requests);
		const providerGenerations = this.#captureUsageProviderGenerations(requests);
		const inFlight = this.#usageReportsInFlight.get(cacheKey);
		if (inFlight) return this.#withoutRefusedReports(await raceUsageWithSignal(inFlight, options?.signal));

		const promise = (async () => {
			let leaseOwned = false;
			try {
				const initialLeaseClaim = this.#tryAcquireUsageFetchLease(cacheKey);
				const leaseSupported = initialLeaseClaim !== undefined;
				if (leaseSupported) {
					leaseOwned = initialLeaseClaim === true;
					if (!leaseOwned) {
						const shared = await this.#waitForAggregateUsagePoll(cacheKey);
						if (shared.cached !== undefined) return shared.cached;
						leaseOwned = shared.leaseAcquired || this.#tryAcquireUsageFetchLease(cacheKey) === true;
					}
				}

				if (options?.logDetails !== false) {
					this.#usageLogger?.debug("Usage fetch requested", {
						providers: [...new Set(requests.map(request => request.provider))].sort(),
						credentialTypes: [...new Set(requests.map(request => request.credential.type))].sort(),
						credentials: requests.length,
					});
					if (options?.logIdentity === true) {
						for (const request of requests) {
							this.#usageLogger?.debug("Usage fetch queued", {
								provider: request.provider,
								credentialType: request.credential.type,
								baseUrl: redactUsageDiagnosticUrl(request.baseUrl),
								accountId: hashUsageDiagnosticValue(request.credential.accountId),
								email: hashUsageDiagnosticValue(request.credential.email),
							});
						}
					}
				}

				const results = await Promise.all(
					requests.map(request =>
						this.#fetchUsageCached(request, this.#usageRequestTimeoutMs, options?.logDetails !== false),
					),
				);
				const reports = results.filter((report): report is UsageReport => report !== null);
				const resolved = this.#dedupeUsageReports(reports);
				if (this.#usageProviderGenerationsMatch(providerGenerations)) {
					// This is a lease-scoped handoff for concurrent processes, not a
					// long-lived aggregate cache: per-credential jitter remains active
					// on the next poll.
					this.#usageCache.set(cacheKey, { value: resolved, expiresAt: Date.now() + this.#usageFetchLeaseMs });
				}
				if (options?.logDetails !== false) {
					this.#usageLogger?.debug("Usage fetch resolved", {
						reports:
							options?.logIdentity === true
								? resolved.map(report => ({
										provider: report.provider,
										limits: report.limits.length,
										account: hashUsageDiagnosticValue(
											this.#getUsageReportMetadataValue(report, "email") ??
												this.#getUsageReportMetadataValue(report, "accountId") ??
												this.#getUsageReportMetadataValue(report, "account") ??
												this.#getUsageReportMetadataValue(report, "user") ??
												this.#getUsageReportMetadataValue(report, "username") ??
												this.#getUsageReportScopeAccountId(report),
										),
									}))
								: {
										count: resolved.length,
										providers: [...new Set(resolved.map(report => report.provider))].sort(),
									},
					});
				}
				return resolved;
			} finally {
				if (leaseOwned) this.#releaseUsageFetchLease(cacheKey);
			}
		})().finally(() => {
			if (this.#usageReportsInFlight.get(cacheKey) === promise) {
				this.#usageReportsInFlight.delete(cacheKey);
			}
		});

		this.#usageReportsInFlight.set(cacheKey, promise);
		return this.#withoutRefusedReports(await raceUsageWithSignal(promise, options?.signal));
	}

	/**
	 * Probe each stored credential against its provider's auth-verifying usage
	 * endpoint and report per-credential auth health.
	 *
	 * Surfaces the identity of failing credentials so callers running a
	 * multi-account pool (e.g. a broker-backed auth-gateway) can tell which
	 * row is producing 401s. The probe mirrors the per-credential fan-out
	 * inside {@link AuthStorage.fetchUsageReports} (OAuth refresh-on-expiry,
	 * then `UsageProvider.fetchUsage`) but does NOT swallow errors — every
	 * credential gets either `ok: true`, `ok: false` with `reason`, or
	 * `ok: null` when no probe is configured for the provider.
	 *
	 * Iterates sequentially to avoid synchronized N-account fan-out that
	 * upstream `/usage` rate limiters (per source IP) treat as a burst.
	 *
	 * Only inspects active rows from {@link AuthCredentialStore.listAuthCredentials};
	 * soft-disabled rows are already known-bad and don't need a network probe.
	 * Environment-variable API keys are not enumerated — the caller's intent
	 * here is "which of my stored credentials is broken".
	 */
	/** Return a safe cache-only usage observation. */
	getCachedUsageReport(provider: Provider, credentialId: number, baseUrl?: string): CachedUsageReport | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const presentation = this.#store.peekCachedUsagePresentation?.(storageProvider, credentialId);
		if (presentation) {
			const now = Date.now();
			if (presentation.retainUntil > now && !this.getUsageAccessDenial(provider, credentialId)) {
				return {
					report: presentation.usage,
					fetchedAt: presentation.fetchedAt,
					freshUntil: presentation.freshUntil,
					retainUntil: presentation.retainUntil,
					freshness: presentation.freshUntil > now ? "fresh" : "stale-last-good",
				};
			}
		}
		const entry = this.#getStoredCredentials(storageProvider).find(candidate => candidate.id === credentialId);
		if (!entry) return undefined;
		// checkCredentials caches reports for api_key rows under the same
		// provider-level key as OAuth rows; surface both for display instead
		// of silently dropping every API-key provider (for example z.ai).
		const request =
			entry.credential.type === "oauth"
				? this.#buildUsageRequestForOauth(storageProvider, entry.credential, baseUrl)
				: entry.credential.type === "api_key"
					? this.#buildUsageRequest(storageProvider, { type: "api_key", apiKey: entry.credential.key }, baseUrl)
					: undefined;
		if (!request) return undefined;
		const cached = this.#usageCache.getStale<UsageReport | null>(this.#buildUsageReportCacheKey(request));
		if (!cached || cached.value === null || cached.expiresAt + PRESENTATION_RETENTION_MS < Date.now())
			return undefined;
		if (!this.#withoutRefusedReport(request, cached.value, credentialId)) return undefined;
		return {
			report: safeUsageReport(cached.value),
			fetchedAt: cached.value.fetchedAt,
			freshUntil: cached.expiresAt,
			retainUntil: cached.expiresAt + PRESENTATION_RETENTION_MS,
			freshness: cached.expiresAt > Date.now() ? "fresh" : "stale-last-good",
		};
	}

	/** Cache-only health observation; unknown means no retained explicit check. */
	getCachedCredentialHealth(credentialId: number): CachedCredentialHealth {
		const health = this.#readCachedCredentialHealth(credentialId);
		if (health.status !== "failed") return health;
		// A check that failed on a refusal says nothing once that refusal no longer applies, such as after a new login.
		const provider = this.#store.listCredentialInventory?.().find(row => row.id === credentialId)
			?.provider as Provider;
		return provider &&
			health.reason === new UsageAccessDeniedError(provider).message &&
			!this.getUsageAccessDenial(provider, credentialId)
			? { status: "unknown", reason: null }
			: health;
	}

	#readCachedCredentialHealth(credentialId: number): CachedCredentialHealth {
		const inventory = this.#store.listCredentialInventory?.() ?? [];
		const row = inventory.find(candidate => candidate.id === credentialId);
		if (row?.disabled) return { status: "failed", reason: scrubHealthReason(row.disabledCause ?? "disabled") };
		const remote = row ? this.#store.peekCachedCredentialHealth?.(row.provider as Provider, credentialId) : undefined;
		if (remote) return remote;
		const raw = this.#store.getCache(`${HEALTH_CACHE_PREFIX}${credentialId}`);
		if (!raw) return { status: "unknown", reason: null };
		try {
			const value = JSON.parse(raw) as {
				status?: unknown;
				reason?: unknown;
				checkedAt?: unknown;
				retainUntil?: unknown;
			};
			if (typeof value.retainUntil !== "number" || value.retainUntil <= Date.now())
				return { status: "unknown", reason: null };
			const status =
				value.status === "ok" || value.status === "failed" || value.status === "unverifiable"
					? value.status
					: "unknown";
			return {
				status,
				reason: typeof value.reason === "string" ? value.reason : null,
				checkedAt: typeof value.checkedAt === "number" ? value.checkedAt : undefined,
				retainUntil: value.retainUntil,
			};
		} catch {
			return { status: "unknown", reason: null };
		}
	}

	peekCachedCredentialHealthForSource(provider: string, source: "env" | "config" | "runtime"): CachedCredentialHealth {
		const raw = this.#store.getCache(`${SOURCE_HEALTH_CACHE_PREFIX}${provider}:${source}`);
		if (!raw) return { status: "unknown", reason: null };
		try {
			const value = JSON.parse(raw) as CachedCredentialHealth;
			if (!value.retainUntil || value.retainUntil <= Date.now()) return { status: "unknown", reason: null };
			return {
				status:
					value.status === "ok" || value.status === "failed" || value.status === "unverifiable"
						? value.status
						: "unknown",
				reason: value.reason ? scrubHealthReason(value.reason) : null,
				checkedAt: value.checkedAt,
				retainUntil: value.retainUntil,
			};
		} catch {
			return { status: "unknown", reason: null };
		}
	}

	recordCredentialHealthForSource(
		provider: string,
		source: "env" | "config" | "runtime",
		health: CachedCredentialHealth,
	): void {
		if (health.status === "unknown" || !health.retainUntil) return;
		const retainUntil = health.retainUntil;
		const payload: CachedCredentialHealth = {
			status: health.status,
			reason: health.reason ? scrubHealthReason(health.reason) : null,
			checkedAt: health.checkedAt ?? Date.now(),
			retainUntil,
		};
		this.#store.setCache(
			`${SOURCE_HEALTH_CACHE_PREFIX}${resolveOAuthStorageProvider(provider)}:${source}`,
			JSON.stringify(payload),
			Math.floor(retainUntil / 1000),
		);
	}

	peekCachedUsageForSource(provider: string, source: "env" | "config" | "runtime"): CachedUsageReport | undefined {
		const raw = this.#store.getCache(`${SOURCE_USAGE_CACHE_PREFIX}${provider}:${source}`);
		if (!raw) return undefined;
		try {
			const parsed = JSON.parse(raw) as {
				report?: UsageReport;
				fetchedAt?: number;
				freshUntil?: number;
				retainUntil?: number;
			};
			const now = Date.now();
			if (!parsed.report || !parsed.retainUntil || parsed.retainUntil <= now) return undefined;
			const freshUntil = parsed.freshUntil ?? 0;
			return {
				report: parsed.report,
				fetchedAt: parsed.fetchedAt ?? parsed.report.fetchedAt ?? 0,
				freshUntil,
				retainUntil: parsed.retainUntil,
				freshness: freshUntil > now ? "fresh" : "stale-last-good",
			};
		} catch {
			return undefined;
		}
	}

	recordUsageForSource(provider: string, source: "env" | "config" | "runtime", report: UsageReport): void {
		const now = Date.now();
		const freshUntil = now + 15 * 60_000;
		const retainUntil = now + 24 * 60 * 60_000;
		const storedReport: UsageReport = {
			provider: report.provider,
			fetchedAt: report.fetchedAt ?? now,
			limits: report.limits,
			...(report.metadata ? { metadata: report.metadata } : {}),
		};
		this.#store.setCache(
			`${SOURCE_USAGE_CACHE_PREFIX}${resolveOAuthStorageProvider(provider)}:${source}`,
			JSON.stringify({ report: storedReport, fetchedAt: storedReport.fetchedAt, freshUntil, retainUntil }),
			Math.floor(retainUntil / 1000),
		);
	}

	/** Explicit usage probe for external credentialless CLI providers such as `agy`. */
	async checkExternalCliProviderUsage(
		provider: Provider,
		signal?: AbortSignal,
	): Promise<{ provider: string; ok: boolean | null; reason?: string; report?: UsageReport }> {
		const providerImpl = this.#usageProviderResolver?.(provider);
		if (!providerImpl) {
			return { provider, ok: null, reason: "External CLI usage provider is unavailable" };
		}
		try {
			const report = await providerImpl.fetchUsage(
				{ provider, credential: { type: "api_key", apiKey: "" }, signal },
				{ fetch: globalThis.fetch, logger: this.#usageLogger },
			);
			if (!report) {
				return { provider, ok: null, reason: "CLI usage unavailable" };
			}
			const sanitized: UsageReport = {
				provider: report.provider,
				fetchedAt: report.fetchedAt,
				limits: report.limits,
				...(report.metadata ? { metadata: report.metadata } : {}),
			};
			this.recordUsageForSource(provider, "runtime", sanitized);
			return { provider, ok: true, report: sanitized };
		} catch (error) {
			return {
				provider,
				ok: false,
				reason: scrubHealthReason(error instanceof Error ? error.message : String(error)),
			};
		}
	}

	#recordCredentialHealth(provider: Provider, credentialId: number, health: CachedCredentialHealth): void {
		if (health.status !== "unknown") this.#store.recordCredentialHealth?.(provider, credentialId, health);
		if (health.status === "unknown" || !health.retainUntil) return;
		const healthPayload = {
			v: 1,
			status: health.status,
			reason: health.reason ? scrubHealthReason(health.reason) : null,
			checkedAt: health.checkedAt ?? Date.now(),
			retainUntil: health.retainUntil,
		};
		this.#store.setCache(
			`${HEALTH_CACHE_PREFIX}${credentialId}`,
			JSON.stringify(healthPayload),
			Math.floor(healthPayload.retainUntil / 1000),
		);
	}
	/** Explicit API-key probe; key bytes are not retained in the returned result. */
	async checkApiKeyCredential(
		provider: Provider,
		apiKey: string,
		options: ApiKeyCredentialCheckOptions = {},
	): Promise<ApiKeyCredentialCheckResult> {
		const providerImpl = this.#usageProviderResolver?.(provider);
		const base: ApiKeyCredentialCheckResult = { provider, type: "api_key", ok: null };
		if (!providerImpl) {
			base.reason = `unsupported API-key probe for ${provider}`;
			return base;
		}
		const request = this.#buildUsageRequest(provider, { type: "api_key", apiKey }, options.baseUrl);
		if (providerImpl.supports && !providerImpl.supports(request)) {
			base.reason = `unsupported API-key probe for ${provider}`;
			return base;
		}
		options.signal?.throwIfAborted();
		const timeoutMs = options.timeoutMs ?? this.#usageRequestTimeoutMs;
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
		try {
			const report = await providerImpl.fetchUsage(
				{ ...request, signal, deadlineAt: Date.now() + timeoutMs },
				{
					fetch: this.#usageFetch,
					logger: this.#usageLogger,
				},
			);
			if (!report) {
				base.reason = "API-key probe returned no verifiable data";
				return base;
			}
			base.ok = true;
			base.report = safeUsageReport(report);
			return base;
		} catch (error) {
			base.ok = false;
			base.reason = scrubHealthReason(error, [apiKey]);
			return base;
		}
	}

	async checkCredentials(options?: CheckCredentialsOptions): Promise<CredentialHealthResult[]> {
		options?.signal?.throwIfAborted();
		const stored = this.#store.listAuthCredentials(options?.provider);
		const resolver = this.#usageProviderResolver;
		const timeoutMs = options?.timeoutMs ?? this.#usageRequestTimeoutMs;
		const ctx: UsageFetchContext = { fetch: this.#usageFetch, logger: this.#usageLogger };

		const results: CredentialHealthResult[] = [];
		for (const row of stored) {
			options?.signal?.throwIfAborted();
			const base: CredentialHealthResult = {
				id: row.id,
				provider: row.provider,
				type: row.credential.type,
				ok: null,
			};
			if (row.credential.type === "oauth") {
				if (row.credential.email) base.email = row.credential.email;
				if (row.credential.accountId) base.accountId = row.credential.accountId;
				if (row.credential.refresh === REMOTE_REFRESH_SENTINEL) base.remoteRefresh = true;
			}

			const providerImpl = resolver?.(row.provider as Provider);
			if (!providerImpl) {
				base.reason = `no usage probe configured for provider ${row.provider}`;
				results.push(base);
				continue;
			}

			const baseUrl = options?.baseUrlResolver?.(row.provider as Provider);
			const cred = row.credential;
			const initialRequest: UsageRequestDescriptor =
				cred.type === "api_key"
					? this.#buildUsageRequest(row.provider as Provider, { type: "api_key", apiKey: cred.key }, baseUrl)
					: this.#buildUsageRequestForOauth(row.provider as Provider, cred, baseUrl);
			if (
				!pinUsageDestination(
					providerImpl,
					cred,
					initialRequest,
					this.#originBoundProviders.has(resolveOAuthStorageProvider(row.provider)),
				)
			) {
				base.reason = "credential origin does not match the probe destination";
				results.push(base);
				continue;
			}

			if (providerImpl.supports && !providerImpl.supports(initialRequest)) {
				base.reason = `usage probe does not support ${cred.type} credentials for ${row.provider}`;
				results.push(base);
				continue;
			}

			const timeoutSignal = AbortSignal.timeout(timeoutMs);
			const probeSignal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
			let params: UsageFetchParams & { signal: AbortSignal } = {
				...initialRequest,
				signal: probeSignal,
				deadlineAt: Date.now() + timeoutMs,
			};

			// Refresh expired OAuth before probing — without this an expired access
			// token reports as `false` when the credential is actually healthy
			// (broker would happily refresh it on the next real request).
			if (
				cred.type === "oauth" &&
				initialRequest.credential.type === "oauth" &&
				initialRequest.credential.expiresAt !== undefined &&
				Date.now() >= initialRequest.credential.expiresAt
			) {
				const refreshable = this.#buildRefreshableOauthCredential(initialRequest.credential);
				if (refreshable) {
					try {
						const refreshed = await this.#refreshOAuthCredential(
							row.provider as Provider,
							refreshable,
							row.id,
							probeSignal,
						);
						const refreshedCredential = this.#mergeRefreshedUsageCredential(initialRequest.credential, refreshed);
						this.#persistRefreshedUsageCredential(
							row.provider as Provider,
							initialRequest.credential,
							refreshedCredential,
							!refreshed.persistedByLease,
						);
						params = { ...params, credential: refreshedCredential };
					} catch (error) {
						if (options?.signal?.aborted) options.signal.throwIfAborted();
						base.ok = false;
						base.reason = `oauth refresh failed: ${scrubHealthReason(error, [cred.access, cred.refresh])}`;
					}
				}
			}
			if (base.ok === false && base.reason?.startsWith("oauth refresh failed:")) {
				results.push(base);
				const healthPayload: CachedCredentialHealth = {
					status: "failed",
					reason: scrubHealthReason(base.reason),
					checkedAt: Date.now(),
					retainUntil: Date.now() + PRESENTATION_RETENTION_MS,
				};
				this.#recordCredentialHealth(row.provider as Provider, row.id, healthPayload);
				continue;
			}

			try {
				const { report, credential } = await this.#fetchUsageWithAuthRecovery(providerImpl, params, ctx, row.id);
				params = { ...params, credential };
				if (report === null) {
					base.reason = "usage probe returned no data for this credential";
				} else if (!this.#acceptUsageReport(params, report, row.id)) {
					const denied = this.getUsageAccessDenial(row.provider as Provider, row.id) !== undefined;
					base.ok = denied ? false : null;
					base.reason = denied
						? new UsageAccessDeniedError(row.provider).message
						: "usage response was older than a refusal that has since ended";
				} else {
					base.ok = true;
					this.#clearUsageLimitBackoffForUsageReport(row.provider as Provider, credential, report, row.id);
					const accountId = this.#getUsageReportMetadataValue(report, "accountId");
					const email = this.#getUsageReportMetadataValue(report, "email");
					if (accountId) base.accountId = accountId;
					if (email) base.email = email;
					const { raw: _raw, ...trimmed } = report;
					base.report = trimmed;
					this.#usageCache.set(this.#buildUsageReportCacheKey(params), {
						value: report,
						expiresAt: Date.now() + USAGE_REPORT_TTL_MS,
					});
					this.#store.recordCredentialUsage?.(row.provider as Provider, row.id, trimmed);
				}
			} catch (error) {
				if (options?.signal?.aborted) options.signal.throwIfAborted();
				base.ok = false;
				base.reason = scrubHealthReason(
					error,
					cred.type === "api_key"
						? [cred.key]
						: [
								cred.access,
								cred.refresh,
								params.credential.accessToken ?? "",
								params.credential.refreshToken ?? "",
							],
				);
			}

			results.push(base);
			const healthPayload: CachedCredentialHealth = {
				status: base.ok === true ? "ok" : base.ok === false ? "failed" : "unverifiable",
				reason: base.reason
					? scrubHealthReason(base.reason, row.credential.type === "api_key" ? [row.credential.key] : [])
					: null,
				checkedAt: Date.now(),
				retainUntil: Date.now() + PRESENTATION_RETENTION_MS,
			};
			this.#recordCredentialHealth(row.provider as Provider, row.id, healthPayload);
		}

		return results;
	}

	/**
	 * Marks the explicit stored row, or the session row captured at entry, as usage-limited.
	 * Re-finds that same row after the usage lookup; a vanished row marks nothing.
	 * Returns whether the row was marked and the IDs of remaining unblocked peers
	 * with the same credential type.
	 */
	async markUsageLimitReached(
		provider: string,
		sessionId: string | undefined,
		options?: {
			retryAfterMs?: number;
			baseUrl?: string;
			signal?: AbortSignal;
			owner?: object;
			rowId?: number;
			/** Scope the block to one model; other models keep using the credential. */
			modelId?: string;
			/** Recorded cause; defaults to a usage limit. */
			cause?: CredentialBackoffCause;
		},
	): Promise<UsageLimitMarkResult> {
		provider = resolveOAuthStorageProvider(provider);
		const ownerOverride = this.#configOverrideRegistration(provider, options?.owner);
		if (ownerOverride && !ownerOverride.envSourced) {
			return { state: "not-marked", remainingCredentialIds: [] };
		}
		const entries = this.#getStoredCredentials(provider);
		const sessionCredential = this.#getSessionCredential(provider, sessionId);
		const initial =
			options?.rowId !== undefined
				? entries.find(entry => entry.id === options.rowId)
				: sessionCredential
					? entries[sessionCredential.index]
					: undefined;
		if (!initial) return { state: "not-marked", remainingCredentialIds: [] };
		const failedRowId = initial.id;
		const credentialKind = initial.credential.type;
		const now = Date.now();
		let blockedUntil = now + (options?.retryAfterMs ?? AuthStorage.#defaultBackoffMs);

		// Model-scoped exhausted limits only constrain their own model; an
		// unscoped or shared limit raises the credential-wide backoff.
		let scopedBlocks: Array<{ modelId: string; untilMs: number }> = [];
		let reportHasWideLimit = false;
		if (initial.credential.type === "oauth" && this.#rankingStrategyResolver?.(provider)) {
			const report = await this.#getUsageReport(provider, initial.credential, {
				...options,
				credentialId: initial.id,
			});
			if (report) {
				const targets = this.#exhaustedLimitBlockTargets(report, Date.now(), blockedUntil);
				if (targets.wideUntil !== undefined) {
					reportHasWideLimit = true;
					if (targets.wideUntil > blockedUntil) blockedUntil = targets.wideUntil;
				}
				scopedBlocks = targets.scoped;
			}
		}

		// Never consult the possibly reassigned sticky pointer after the await.
		const current = this.#getStoredCredentials(provider);
		const targetIndex = current.findIndex(entry => entry.id === failedRowId);
		const target = current[targetIndex];
		const inventory = this.#store.listCredentialInventory?.(provider);
		const enabledIds = inventory ? new Set(inventory.filter(row => !row.disabled).map(row => row.id)) : undefined;
		const remainingCredentialIds = (): number[] => {
			return this.#getStoredCredentials(provider)
				.map((entry, index) => ({ entry, index }))
				.filter(
					candidate =>
						candidate.entry.credential.type === credentialKind &&
						candidate.entry.id !== failedRowId &&
						(!enabledIds || enabledIds.has(candidate.entry.id)) &&
						!this.#isCredentialBlocked(
							this.#getProviderTypeKey(provider, credentialKind),
							candidate.index,
							options?.modelId,
						),
				)
				.map(candidate => candidate.entry.id);
		};
		if (!target || target.credential.type !== credentialKind || (enabledIds && !enabledIds.has(failedRowId))) {
			return {
				state: "not-marked",
				failedRowId,
				credentialKind,
				remainingCredentialIds: remainingCredentialIds(),
			};
		}
		const providerKey = this.#getProviderTypeKey(provider, credentialKind);
		// An exhausted wide limit in the report takes the whole credential out of
		// rotation regardless of which model hit it. A report whose only exhausted
		// limits are model-scoped must not; those scopes carry the backoff instead.
		// Without report evidence the caller's retry-after applies to its model.
		if (reportHasWideLimit) {
			// The wide block came from the report's exhausted limit, not the caller's
			// trigger, so a later fresh report showing quota may clear it.
			this.#markCredentialBlocked(providerKey, targetIndex, blockedUntil, undefined, "usage_limit");
		} else if (scopedBlocks.length === 0) {
			this.#markCredentialBlocked(providerKey, targetIndex, blockedUntil, options?.modelId, options?.cause);
		}
		for (const scoped of scopedBlocks) {
			this.#markCredentialBlocked(providerKey, targetIndex, scoped.untilMs, scoped.modelId, "usage_limit");
		}
		return {
			state: "marked",
			failedRowId,
			credentialKind,
			remainingCredentialIds: remainingCredentialIds(),
		};
	}

	/**
	 * Opaque stored row IDs for credentials whose resolved key matches `apiKey`.
	 * Unlike the session's sticky row pointer, these remain tied to the actual key
	 * when concurrent requests share a credential session ID.
	 * A row that cannot be resolved is skipped so an unrelated resolver failure
	 * cannot prevent callers from using already-known credential identity.
	 */
	async getCredentialRowIdsMatchingApiKey(provider: string, apiKey: string): Promise<number[]> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const rowIds: number[] = [];
		for (const entry of this.#getStoredCredentials(storageProvider)) {
			try {
				if (await this.#credentialMatchesApiKey(storageProvider, entry.credential, apiKey)) rowIds.push(entry.id);
			} catch (error) {
				logger.warn("Failed to resolve stored API key while matching credential rows", {
					provider: storageProvider,
					credentialId: entry.id,
					errorType: error instanceof Error ? error.name : typeof error,
				});
			}
		}
		return rowIds;
	}

	/**
	 * Mark the stored credential whose key matches `apiKey` usage-limited for
	 * `retryAfterMs` (or the default backoff). Used when the caller knows
	 * exactly which leased credential failed (e.g. the auth-gateway leases a
	 * concrete row without a session binding) so bookkeeping cannot land on the
	 * wrong credential. The credential is never invalidated or marked suspect:
	 * the block is a bounded backoff only. `modelId` scopes the block to one
	 * model so the credential keeps serving other models; omit it for
	 * credential-wide failures such as quota or rate limits. Returns false when
	 * no stored credential matches the key.
	 */
	async markUsageLimitReachedMatching(
		provider: string,
		apiKey: string,
		options?: { retryAfterMs?: number; modelId?: string; cause?: CredentialBackoffCause },
	): Promise<boolean> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const stored = this.#getStoredCredentials(storageProvider);
		for (let index = 0; index < stored.length; index++) {
			const entry = stored[index];
			if (entry && (await this.#credentialMatchesApiKey(storageProvider, entry.credential, apiKey))) {
				this.#markCredentialBlocked(
					this.#getProviderTypeKey(storageProvider, entry.credential.type),
					index,
					Date.now() + (options?.retryAfterMs ?? AuthStorage.#defaultBackoffMs),
					options?.modelId,
					options?.cause,
				);
				return true;
			}
		}
		return false;
	}

	/**
	 * Earliest instant at which any currently blocked stored credential for this
	 * provider becomes usable again. Undefined when nothing is blocked.
	 * When `sessionId` is provided, only the session's active credential type is
	 * considered — API-key and OAuth backoff pools are independent.
	 * Informational only: callers must not treat this as authorization to wait.
	 */
	getEarliestUnblockAt(provider: string, sessionId?: string): number | undefined {
		provider = resolveOAuthStorageProvider(provider);
		const sessionType = this.#getSessionCredential(provider, sessionId)?.type;
		let earliest: number | undefined;
		for (const [index, credential] of this.#getCredentialsForProvider(provider).entries()) {
			if (sessionType !== undefined && credential.type !== sessionType) continue;
			const blockedUntil = this.#getCredentialBlockedUntil(
				this.#getProviderTypeKey(provider, credential.type),
				index,
			);
			if (blockedUntil === undefined || !Number.isFinite(blockedUntil)) continue;
			if (earliest === undefined || blockedUntil < earliest) earliest = blockedUntil;
		}
		return earliest;
	}

	#resolveWindowResetAt(window: UsageLimit["window"]): number | undefined {
		if (!window) return undefined;
		if (typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt)) {
			return window.resetsAt;
		}
		return undefined;
	}

	#normalizeUsageFraction(limit: UsageLimit | undefined): number {
		const usedFraction = limit?.amount.usedFraction;
		if (typeof usedFraction !== "number" || !Number.isFinite(usedFraction)) {
			return 0.5;
		}
		return Math.min(Math.max(usedFraction, 0), 1);
	}

	/** Computes `usedFraction / elapsedHours` — consumption rate per hour within the current window. Lower drain rate = less pressure = preferred. */
	#computeWindowDrainRate(limit: UsageLimit | undefined, nowMs: number, fallbackDurationMs: number): number {
		const usedFraction = this.#normalizeUsageFraction(limit);
		const durationMs = limit?.window?.durationMs ?? fallbackDurationMs;
		if (!Number.isFinite(durationMs) || durationMs <= 0) {
			return usedFraction;
		}
		const resetAt = this.#resolveWindowResetAt(limit?.window);
		if (!Number.isFinite(resetAt)) {
			return usedFraction;
		}
		const remainingWindowMs = (resetAt as number) - nowMs;
		const clampedRemainingWindowMs = Math.min(Math.max(remainingWindowMs, 0), durationMs);
		const elapsedMs = durationMs - clampedRemainingWindowMs;
		if (elapsedMs <= 0) {
			return usedFraction;
		}
		const elapsedHours = elapsedMs / (60 * 60 * 1000);
		if (!Number.isFinite(elapsedHours) || elapsedHours <= 0) {
			return usedFraction;
		}
		return usedFraction / elapsedHours;
	}

	async #rankOAuthSelections(args: {
		providerKey: string;
		provider: string;
		order: number[];
		credentials: OAuthCredentialSelection[];
		options?: AuthApiKeyOptions;
		strategy: CredentialRankingStrategy;
	}): Promise<
		Array<{
			selection: OAuthCredentialSelection;
			usage: UsageReport | null;
			usageChecked: boolean;
		}>
	> {
		const nowMs = Date.now();
		const { strategy } = args;
		const ranked: Array<{
			selection: OAuthCredentialSelection;
			usage: UsageReport | null;
			usageChecked: boolean;
			blocked: boolean;
			blockedUntil?: number;
			usageDenied: boolean;
			hasPriorityBoost: boolean;
			secondaryUsed: number;
			secondaryDrainRate: number;
			primaryUsed: number;
			primaryDrainRate: number;
			resetAtMs: number;
			orderPos: number;
		}> = [];
		// Pre-fetch usage reports in parallel for non-blocked credentials.
		// Wrap with a timeout so slow/429'd fetches don't indefinitely block
		// credential selection — better to pick a credential without usage data
		// than to hang the agent waiting for rate-limited usage endpoints.
		const usageTimeout = Math.max(5000, this.#usageRequestTimeoutMs * 1.5);
		const usagePromise = Promise.all(
			args.order.map(async idx => {
				const selection = args.credentials[idx];
				if (!selection) return null;
				const blockedUntil = this.#getCredentialBlockedUntil(
					args.providerKey,
					selection.index,
					args.options?.modelId,
				);
				if (blockedUntil !== undefined) return { selection, usage: null, usageChecked: false, blockedUntil };
				const usage = await this.#getUsageReport(args.provider, selection.credential, {
					baseUrl: args.options?.baseUrl,
					timeoutMs: this.#usageRequestTimeoutMs,
					credentialId: selection.id,
				});
				return { selection, usage, usageChecked: true, blockedUntil: undefined as number | undefined };
			}),
		);
		const timeoutSignal = Promise.withResolvers<null>();
		// `Bun.sleep` keeps the event loop alive even after Promise.race resolves,
		// which leaks a 7.5–15s timer per credential-selection call. Use an unref'd
		// timer so the timeout doesn't pin the process and clear it on the happy
		// path so memory drops immediately.
		const timer = setTimeout(() => timeoutSignal.resolve(null), usageTimeout);
		timer.unref?.();
		let resolvedUsageResults: Awaited<typeof usagePromise> | null;
		try {
			resolvedUsageResults = await raceUsageWithSignal(
				Promise.race([usagePromise, timeoutSignal.promise]),
				args.options?.signal,
			);
		} finally {
			clearTimeout(timer);
		}
		const usageResults =
			resolvedUsageResults ??
			args.order.map(idx => {
				const selection = args.credentials[idx];
				return selection ? { selection, usage: null, usageChecked: true, blockedUntil: undefined } : null;
			});

		for (let orderPos = 0; orderPos < usageResults.length; orderPos += 1) {
			const result = usageResults[orderPos];
			if (!result) continue;
			const { selection, usage, usageChecked } = result;
			let { blockedUntil } = result;
			let blocked = blockedUntil !== undefined;
			if (!blocked && usage && this.#isUsageLimitReached(usage, args.options?.modelId)) {
				const resetAtMs = this.#getUsageResetAtMs(usage, nowMs, args.options?.modelId);
				const fallbackUntilMs = Date.now() + AuthStorage.#defaultBackoffMs;
				blockedUntil = resetAtMs ?? fallbackUntilMs;
				this.#markExhaustedUsageBlocks(args.providerKey, selection.index, usage, nowMs, fallbackUntilMs);
				blocked = true;
			}
			// Rank on the windows that apply to the requested model so a limit scoped
			// to another model does not depress this credential's drain metrics.
			const scopedUsage =
				usage && args.options?.modelId
					? {
							...usage,
							limits: usage.limits.filter(limit =>
								this.#limitAppliesToModel(limit, args.options?.modelId, usage.limits),
							),
						}
					: usage;
			const windows = scopedUsage ? strategy.findWindowLimits(scopedUsage) : undefined;
			const primary = windows?.primary;
			const secondary = windows?.secondary;
			const secondaryTarget = secondary ?? primary;
			ranked.push({
				selection,
				usage,
				usageChecked,
				blocked,
				blockedUntil,
				usageDenied: usage === null && this.getUsageAccessDenial(args.provider, selection.id) !== undefined,
				hasPriorityBoost: strategy.hasPriorityBoost?.(primary) ?? false,
				secondaryUsed: this.#normalizeUsageFraction(secondaryTarget),
				secondaryDrainRate: this.#computeWindowDrainRate(
					secondaryTarget,
					nowMs,
					strategy.windowDefaults.secondaryMs,
				),
				primaryUsed: this.#normalizeUsageFraction(primary),
				primaryDrainRate: this.#computeWindowDrainRate(primary, nowMs, strategy.windowDefaults.primaryMs),
				resetAtMs:
					this.#resolveWindowResetAt(primary?.window) ??
					this.#resolveWindowResetAt(secondary?.window) ??
					Number.POSITIVE_INFINITY,
				orderPos,
			});
		}
		ranked.sort((left, right) => {
			if (left.blocked !== right.blocked) return left.blocked ? 1 : -1;
			if (left.blocked && right.blocked) {
				const leftBlockedUntil = left.blockedUntil ?? Number.POSITIVE_INFINITY;
				const rightBlockedUntil = right.blockedUntil ?? Number.POSITIVE_INFINITY;
				if (leftBlockedUntil !== rightBlockedUntil) return leftBlockedUntil - rightBlockedUntil;
				return left.orderPos - right.orderPos;
			}
			// Without a report a refused account would rank as half used and could win.
			// It stays a candidate: the refusal may cover usage data only.
			if (left.usageDenied !== right.usageDenied) return left.usageDenied ? 1 : -1;
			if (left.hasPriorityBoost !== right.hasPriorityBoost) return left.hasPriorityBoost ? -1 : 1;
			if (this.#credentialRankingMode === "earliest-reset" && left.resetAtMs !== right.resetAtMs) {
				// Earliest-expiry-first: drain the soonest-to-reset account before
				// its perishable tumbling-window quota is lost at reset.
				return left.resetAtMs - right.resetAtMs;
			}
			if (left.secondaryDrainRate !== right.secondaryDrainRate)
				return left.secondaryDrainRate - right.secondaryDrainRate;
			if (left.secondaryUsed !== right.secondaryUsed) return left.secondaryUsed - right.secondaryUsed;
			if (left.primaryDrainRate !== right.primaryDrainRate) return left.primaryDrainRate - right.primaryDrainRate;
			if (left.primaryUsed !== right.primaryUsed) return left.primaryUsed - right.primaryUsed;
			return left.orderPos - right.orderPos;
		});
		return ranked.map(candidate => ({
			selection: candidate.selection,
			usage: candidate.usage,
			usageChecked: candidate.usageChecked,
		}));
	}

	/**
	 * Resolves an OAuth credential, trying credentials in priority order.
	 * Skips blocked credentials and checks usage limits for providers with usage data.
	 * Falls back to earliest-unblocking credential if all are blocked.
	 *
	 * Returns both the API key bytes for outbound requests AND the refreshed
	 * {@link OAuthCredential} so callers needing identity metadata (account id,
	 * project id, etc.) do not have to dereference the snapshot themselves.
	 */
	async #resolveOAuthSelection(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
		reloadsUsed = 0,
	): Promise<OAuthResolutionResult | undefined> {
		const switchGeneration = this.getSessionCredentialSwitchGeneration(provider, sessionId);
		const unavailableSelector =
			sessionId && !options?.credentialSelector
				? this.#sessionCredentialUnavailable.get(sessionId)?.get(resolveOAuthStorageProvider(provider))
				: undefined;
		if (unavailableSelector) {
			throw new Error(
				`Selected credential for ${provider} (${this.#formatCredentialSelector(unavailableSelector)}) is unavailable`,
			);
		}
		if (reloadsUsed > MAX_OAUTH_RESOLUTION_RELOADS) {
			logger.warn("OAuth credential resolution exhausted its reload budget", {
				provider,
				reloadsUsed,
			});
			return undefined;
		}
		const selectedCredential = this.#resolveSelectedStoredCredential(provider, options, sessionId);
		const sessionSelector =
			sessionId && !options?.credentialSelector && selectedCredential?.credential.type === "oauth"
				? { kind: "id" as const, value: String(selectedCredential.id) }
				: undefined;
		const selectedOAuthCredential: OAuthCredentialSelection | undefined =
			selectedCredential?.credential.type === "oauth"
				? {
						id: selectedCredential.id,
						credential: selectedCredential.credential,
						index: selectedCredential.index,
						revision: selectedCredential.revision,
					}
				: undefined;
		if (selectedCredential && !selectedOAuthCredential) return undefined;
		const pool = selectedOAuthCredential
			? [selectedOAuthCredential]
			: this.#getStoredCredentials(provider)
					.filter(
						(entry): entry is StoredCredential & { credential: OAuthCredential } =>
							entry.credential.type === "oauth",
					)
					.map((entry, index) => ({
						id: entry.id,
						credential: entry.credential,
						index,
						revision: entry.revision,
					}));

		const credentials = pool.filter(entry =>
			this.credentialMatchesProviderOrigin(provider, entry.credential, options?.baseUrl),
		);
		if (credentials.length === 0) return undefined;

		const providerKey = this.#getProviderTypeKey(provider, "oauth");
		const order = selectedCredential ? [0] : this.#getCredentialOrder(providerKey, sessionId, credentials.length);
		const strategy = this.#rankingStrategyResolver?.(provider);
		const checkUsage = strategy !== undefined && (selectedCredential !== undefined || credentials.length > 1);
		const sessionCredential = this.#getSessionCredential(provider, sessionId);
		const sessionPreferredIndex = sessionCredential?.type === "oauth" ? sessionCredential.index : undefined;
		// Skip ranking only when the session already has a working preferred credential — re-ranking
		// mid-session causes account switches that cold-start the server-side prompt cache. New sessions
		// (no preference) and sessions whose preferred is blocked still rank, so we pick the account
		// with the most headroom proactively and fall back intelligently when rate-limited.
		const sessionPreferredIsAvailable =
			sessionPreferredIndex !== undefined &&
			!this.#isCredentialBlocked(providerKey, sessionPreferredIndex, options?.modelId);
		const shouldRank = !selectedCredential && checkUsage && !sessionPreferredIsAvailable;
		const candidates = shouldRank
			? await this.#rankOAuthSelections({ providerKey, provider, order, credentials, options, strategy: strategy! })
			: order
					.map(idx => credentials[idx])
					.filter((selection): selection is OAuthCredentialSelection => Boolean(selection))
					.map(selection => ({ selection, usage: null, usageChecked: false }));

		// Soft `--prefer-credential` preference: reorder the preferred row to the
		// front when it is usable, ahead of the session-stickiness reorder below so
		// a blocked preferred row falls through to whatever the session already
		// stuck to (its own quota-triggered fallback) instead of overriding it.
		if (!selectedCredential) {
			const preferredSelector = this.#getPreferredCredentialSelector(provider, options);
			if (preferredSelector) {
				this.#assertPreferredCredentialSelectorUsable(
					resolveOAuthStorageProvider(provider),
					preferredSelector,
					options?.owner,
				);
			}
			const preferredCandidate = preferredSelector
				? this.#findUsableOAuthCandidate(provider, providerKey, candidates, preferredSelector, options?.modelId)
				: -1;
			if (preferredCandidate >= 0) {
				if (preferredCandidate > 0) {
					const [preferred] = candidates.splice(preferredCandidate, 1);
					candidates.unshift(preferred);
				}
			} else if (!preferredSelector && !sessionPreferredIsAvailable) {
				// Configured preferences choose a credential; a session that already sticks to a usable one keeps it, so
				// the list (and any usage fetch its caps need) is consulted only at selection time.
				await this.#applyConfiguredCredentialPreferences(provider, providerKey, candidates, strategy, options);
			}
		}

		if (!selectedCredential && sessionPreferredIndex !== undefined) {
			const sessionPreferredCandidate = candidates.findIndex(
				candidate =>
					!this.#isCredentialBlocked(providerKey, candidate.selection.index, options?.modelId) &&
					candidate.selection.index === sessionPreferredIndex,
			);
			if (sessionPreferredCandidate > 0) {
				const [preferred] = candidates.splice(sessionPreferredCandidate, 1);
				candidates.unshift(preferred);
			}
		}
		await Promise.all(
			candidates.map(async candidate => {
				if (!this.#reconcileOAuthCredentialSelection(provider, candidate.selection)) return;
				if (!this.credentialMatchesProviderOrigin(provider, candidate.selection.credential, options?.baseUrl))
					return;
				if (Date.now() + OAUTH_REFRESH_SKEW_MS < candidate.selection.credential.expires) return;
				const latestCredential = candidate.selection.credential;
				if (latestCredential?.type === "oauth" && Date.now() + OAUTH_REFRESH_SKEW_MS < latestCredential.expires) {
					candidate.selection.credential = latestCredential;
					return;
				}
				try {
					const credentialId = candidate.selection.id;
					const refreshedCredentials = await this.#refreshOAuthCredential(
						provider,
						candidate.selection.credential,
						credentialId,
						options?.signal,
					);
					const updated: OAuthCredential = {
						...candidate.selection.credential,
						...refreshedCredentials,
						type: "oauth",
					};
					if (!this.#reconcileOAuthCredentialSelection(provider, candidate.selection)) return;
					candidate.selection.credential = this.#replaceCredentialAt(
						provider,
						candidate.selection.index,
						updated,
						!refreshedCredentials.persistedByLease,
						credentialId,
					);
				} catch (error) {
					if (isSqliteError(error)) throw error;
				}
			}),
		);

		const fallback = candidates[0];

		for (const candidate of candidates) {
			const resolved = await this.#tryOAuthCredential(
				provider,
				candidate.selection,
				providerKey,
				sessionId,
				options,
				{
					checkUsage,
					allowBlocked: false,
					prefetchedUsage: candidate.usage,
					usagePrechecked: candidate.usageChecked,
				},
				switchGeneration,
				reloadsUsed,
				sessionSelector,
			);
			if (resolved) return resolved;
		}

		if (fallback && this.#isCredentialBlocked(providerKey, fallback.selection.index, options?.modelId)) {
			return this.#tryOAuthCredential(
				provider,
				fallback.selection,
				providerKey,
				sessionId,
				options,
				{
					checkUsage,
					allowBlocked: true,
					prefetchedUsage: fallback.usage,
					usagePrechecked: fallback.usageChecked,
				},
				switchGeneration,
				reloadsUsed,
				sessionSelector,
			);
		}

		return undefined;
	}

	async #refreshOAuthCredential(
		provider: Provider,
		credential: OAuthCredential,
		credentialId: number | undefined,
		signal?: AbortSignal,
		force = false,
		mcpClient: MCPOAuthRefreshClient = {},
		expectedRevision?: number,
	): Promise<RefreshedOAuthCredentials> {
		if (credentialId !== undefined) {
			const existing = this.#oauthCredentialRefreshInFlight.get(credentialId);
			if (existing) {
				const result = await raceCredentialRefreshWithSignal(existing, signal);
				if (result.origin !== credential.origin) throw new Error("Credential origin changed during refresh");
				return result;
			}
		}
		if (!force && Date.now() + OAUTH_REFRESH_SKEW_MS < credential.expires) return credential;
		if (credentialId === undefined) {
			return this.#refreshOAuthCredentialUnshared(
				provider,
				credential,
				undefined,
				signal,
				force,
				mcpClient,
				expectedRevision,
			);
		}
		const promise = this.#refreshOAuthCredentialUnshared(
			provider,
			credential,
			credentialId,
			undefined,
			force,
			mcpClient,
			expectedRevision,
		).finally(() => {
			this.#oauthCredentialRefreshInFlight.delete(credentialId);
		});
		this.#oauthCredentialRefreshInFlight.set(credentialId, promise);
		return raceCredentialRefreshWithSignal(promise, signal);
	}

	async #refreshOAuthCredentialUnshared(
		provider: Provider,
		credential: OAuthCredential,
		credentialId: number | undefined,
		signal?: AbortSignal,
		force = false,
		mcpClient: MCPOAuthRefreshClient = {},
		expectedRevision?: number,
	): Promise<RefreshedOAuthCredentials> {
		let refreshPromise: Promise<OAuthCredentials>;
		let localDial = false;
		let refreshLease: OAuthRefreshLease | undefined;
		let refreshLeaseCompleted = false;
		const decrementRefreshLeaseHolder = (): void => {
			if (!refreshLease) return;
			const key = refreshLease.credentialId;
			const holders = this.#oauthRefreshLeaseHolders.get(key);
			if (holders === undefined || holders.count <= 1) {
				this.#oauthRefreshLeaseHolders.delete(key);
			} else {
				holders.count--;
			}
		};
		const releaseRefreshLease = (): void => {
			if (!refreshLease || refreshLeaseCompleted) return;
			refreshLeaseCompleted = true;
			const holders = this.#oauthRefreshLeaseHolders.get(refreshLease.credentialId)?.count ?? 1;
			decrementRefreshLeaseHolder();
			if (holders > 1) return;
			try {
				const releaseLease = this.#store.releaseOAuthRefreshLease?.bind(this.#store);
				releaseLease?.(refreshLease);
			} catch (error) {
				logger.warn("OAuth refresh lease release failed", {
					provider,
					credentialId: refreshLease.credentialId,
					error: scrubHealthReason(error, [credential.access, credential.refresh]),
				});
			}
		};

		// Caller override > store-level hook (if owned) > local per-provider refresh.
		// `RemoteAuthCredentialStore` exposes the hook so a broker-backed gateway
		// routes refresh through the broker without explicit wiring.
		// Hybrid stores use `ownsOAuthRefresh` to claim broker rows and decline local rows.
		const storeRefresh = this.#store.refreshOAuthCredential?.bind(this.#store);
		const storeOwnsRefresh =
			credentialId !== undefined ? (this.#store.ownsOAuthRefresh?.(credentialId) ?? !!storeRefresh) : false;
		const overrideRefresh = this.#refreshOAuthCredentialOverride ?? (storeOwnsRefresh ? storeRefresh : undefined);
		if (overrideRefresh && credentialId !== undefined) {
			refreshPromise = overrideRefresh(
				provider,
				credentialId,
				credential,
				signal,
				expectedRevision,
				this.#rejectedOAuthAccessTokens.get(credentialId),
			);
		} else {
			// Stale-snapshot guard: before replaying our in-memory refresh token
			// upstream, re-read the persisted row. With several gjc processes
			// sharing one store, a peer may have already rotated the token; the
			// post-failure recovery (catch in #tryOAuthCredential) reloads AFTER
			// the replay, but by then the damage is upstream — providers with
			// refresh-token rotation + reuse detection (Anthropic) treat a
			// replayed rotated token as theft and can revoke the whole grant
			// family, killing the peer's freshly rotated, still-valid tokens
			// mid-request (observed as live-session 401 "OAuth access token has
			// been revoked" plus all-day `invalid_grant` refresh floods). Adopt
			// the persisted credential instead: skip the upstream call entirely
			// when it is still fresh (unless the caller demanded a force refresh
			// against that same revision), otherwise refresh with the newest token.
			// snapshots never take this branch (their store exposes the refresh
			// hook above), so the redacted refresh sentinel cannot confuse the
			// comparison.
			if (credentialId !== undefined) {
				const claimLease = this.#store.claimOAuthRefreshLease?.bind(this.#store);
				if (claimLease) {
					const owner = this.#oauthRefreshLeaseOwner;

					const deadline = Date.now() + OAUTH_REFRESH_LEASE_MS;
					for (;;) {
						if (signal?.aborted) throw new Error("OAuth token refresh aborted by caller");
						let claim: OAuthRefreshLeaseClaim;
						try {
							claim = claimLease(
								credentialId,
								credential.refresh,
								force,
								owner,
								Date.now(),
								OAUTH_REFRESH_LEASE_MS,
								expectedRevision,
								this.#rejectedOAuthAccessTokens.get(credentialId),
							);
						} catch (error) {
							releaseRefreshLease();
							throw error;
						}
						if (claim.kind === "missing") throw new Error("OAuth refresh credential disappeared");

						if (claim.kind === "claimed") {
							refreshLease = claim.lease;
							const key = claim.lease.credentialId;
							const holders = this.#oauthRefreshLeaseHolders.get(key);
							if (holders) holders.count++;
							else this.#oauthRefreshLeaseHolders.set(key, { lease: claim.lease, count: 1, marked: false });
							if (claim.credential.origin !== credential.origin) {
								releaseRefreshLease();
								throw new Error("Credential origin changed during refresh");
							}
							credential = claim.credential;
							break;
						}
						if (claim.kind === "adopted") {
							if (claim.credential.origin !== credential.origin)
								throw new Error("Credential origin changed during refresh");
							return {
								origin: claim.credential.origin,
								access: claim.credential.access,
								refresh: claim.credential.refresh,
								expires: claim.credential.expires,
								accountId: claim.credential.accountId,
								email: claim.credential.email,
								projectId: claim.credential.projectId,
								enterpriseUrl: claim.credential.enterpriseUrl,
								profileArn: claim.credential.profileArn,
								organizationId: claim.credential.organizationId,
								organizationName: claim.credential.organizationName,
								mcpBinding: claim.credential.mcpBinding,
								dpopKey: claim.credential.dpopKey,
								dpopNonce: claim.credential.dpopNonce,
								persistedByLease: true,
							};
						}
						if (Date.now() >= deadline) {
							throw new Error("OAuth token refresh ownership remained ambiguous");
						}
						await Bun.sleep(Math.min(50, Math.max(1, claim.expiresAt - Date.now())));
					}
				} else {
					const persistedRow = this.#store
						.listAuthCredentials(resolveOAuthStorageProvider(provider))
						.find(row => row.id === credentialId);
					const persisted = persistedRow?.credential;
					if (persisted?.type === "oauth") {
						if (persisted.origin !== credential.origin)
							throw new Error("Credential origin changed during refresh");
						const fresh = Date.now() + OAUTH_REFRESH_SKEW_MS < persisted.expires;
						if (expectedRevision !== undefined && persistedRow?.revision !== expectedRevision && fresh) {
							return { ...persisted, persistedByLease: true };
						}
						if (persisted.refresh !== credential.refresh) {
							if (!force && fresh) return { ...persisted, persistedByLease: true };
							credential = persisted;
						}
					}
				}
			}
			// Replay guard: an attempt with this exact (id, token) pair failed
			// moments ago. The provider may have consumed the rotating token even
			// though we saw a failure (timeout, lost response), so replaying it
			// risks reuse-detection revocation. Surface the memoized failure
			// instead of dialing again; a peer's successful rotation changes the
			// token and therefore never hits this memo. Explicit force refreshes
			// bypass the check (a deliberate operator/broker retry must reach the
			// endpoint) but their failures are still recorded below.
			if (!force && credentialId !== undefined) {
				const memoKey = `${credentialId}:${credential.refresh}`;
				const memo = this.#recentOAuthRefreshFailures.get(memoKey);
				if (memo && memo.expiresAt > Date.now()) {
					releaseRefreshLease();
					throw memo.error;
				}
			}
			if (refreshLease && this.#rejectedOAuthAccessTokens.has(refreshLease.credentialId)) {
				try {
					this.#markActiveRejectedRefresh(refreshLease.credentialId);
				} catch (error) {
					releaseRefreshLease();
					throw error;
				}
			}
			localDial = true;
			// Re-check the binding AFTER adoption: a persisted row may have
			// acquired (or always had) an MCP binding the stale snapshot lacked,
			// and its refresh token must only ever be sent to the bound token
			// endpoint.
			if (credential.mcpBinding) {
				try {
					refreshPromise = refreshBoundMCPOAuthCredential(credential, mcpClient, signal);
				} catch (error) {
					releaseRefreshLease();
					throw error;
				}
			} else {
				const customProvider = getOAuthProvider(provider);
				if (customProvider) {
					if (!customProvider.refreshToken) {
						releaseRefreshLease();
						throw new Error(`OAuth provider "${provider}" does not support token refresh`);
					}
					try {
						refreshPromise = customProvider.refreshToken(credential);
					} catch (error) {
						releaseRefreshLease();
						throw error;
					}
				} else {
					try {
						refreshPromise = refreshOAuthToken(provider as OAuthProvider, credential);
					} catch (error) {
						releaseRefreshLease();
						throw error;
					}
				}
			}
		}
		// Bound the refresh so a slow/hanging token endpoint cannot stall credential selection.
		// Caller-driven abort jumps the gun on the timeout — the agent's ESC must
		// take priority over the floor timeout.
		let timeout: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;
		const cancellation = Promise.withResolvers<never>();
		timeout = setTimeout(
			() => cancellation.reject(new Error(`OAuth token refresh timed out for provider: ${provider}`)),
			DEFAULT_OAUTH_REFRESH_TIMEOUT_MS,
		);
		if (signal) {
			if (signal.aborted) {
				cancellation.reject(new Error("OAuth token refresh aborted by caller"));
			} else {
				onAbort = () => cancellation.reject(new Error("OAuth token refresh aborted by caller"));
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		try {
			const refreshed = await Promise.race([refreshPromise, cancellation.promise]);
			let effectiveRefreshed = refreshed;
			if (this.#refreshOAuthCredentialOverride && this.#store.refreshSnapshot) {
				await this.#store.refreshSnapshot();
				const accepted = this.#store.listAuthCredentials(provider).find(row => row.id === credentialId)?.credential;
				if (accepted?.type !== "oauth" || accepted.origin !== credential.origin) {
					throw new Error("Credential authority changed during refresh");
				}
				effectiveRefreshed = accepted;
			}
			// Return the FULL authority of the effective credential: rotated
			// tokens from upstream plus the identity metadata and MCP binding of
			// the (possibly guard-adopted) credential that was actually
			// refreshed. Callers persist from this shape; rebuilding it from
			// their stale snapshots would strip an adopted binding — sending the
			// next refresh token to the wrong endpoint — or relabel rotated
			// tokens with stale identity.
			const authority: RefreshedOAuthCredentials = {
				...effectiveRefreshed,
				origin: credential.origin,
				accountId: effectiveRefreshed.accountId ?? credential.accountId,
				email: effectiveRefreshed.email ?? credential.email,
				projectId: effectiveRefreshed.projectId ?? credential.projectId,
				enterpriseUrl: effectiveRefreshed.enterpriseUrl ?? credential.enterpriseUrl,
				profileArn: effectiveRefreshed.profileArn ?? credential.profileArn,
				organizationId: effectiveRefreshed.organizationId ?? credential.organizationId,
				organizationName: effectiveRefreshed.organizationName ?? credential.organizationName,
				mcpBinding: (effectiveRefreshed as RefreshedOAuthCredentials).mcpBinding ?? credential.mcpBinding,
			};
			if (refreshLease) {
				const completeLease = this.#store.completeOAuthRefreshLease?.bind(this.#store);
				const { persistedByLease: _persistedByLease, ...persistedCredentials } = authority;
				const persisted: OAuthCredential = { type: "oauth", ...persistedCredentials };
				if (!completeLease?.(refreshLease, persisted)) {
					throw new Error("OAuth token refresh ownership was lost before persistence");
				}
				refreshLeaseCompleted = true;
				decrementRefreshLeaseHolder();
				authority.persistedByLease = true;
			}
			return authority;
		} catch (error) {
			// A genuine caller cancellation (e.g. the agent's ESC) is not a refresh
			// failure. Rethrow before any failure classification so it never poisons
			// the replay guard (which would temp-block the credential on the next
			// request) or otherwise mutate its health state. But an INTERNAL deadline
			// is a real failure: an `AbortSignal.timeout(...)` from an internal probe
			// (`#checkCredentialHealth` / `#fetchUsageUncached`) may have cut short a
			// dial that already consumed the rotating refresh token upstream, so its
			// failure must still be memoized — otherwise the same (credential, token)
			// pair is immediately eligible for a second refresh, replaying the token
			// and tripping provider reuse detection. Skip the guard update only for a
			// caller-owned abort, never for an internal timeout.
			const callerAbort = signal?.aborted && !isTimeoutAbort(signal);
			const unknownProvider = error instanceof UnknownOAuthProviderError;
			const taggedError = callerAbort || unknownProvider ? error : tagRefreshAttempt(error, credential.refresh);
			if (!callerAbort && !unknownProvider && localDial && credentialId !== undefined) {
				for (const [key, entry] of this.#recentOAuthRefreshFailures) {
					if (entry.expiresAt <= Date.now()) this.#recentOAuthRefreshFailures.delete(key);
				}
				this.#recentOAuthRefreshFailures.set(`${credentialId}:${credential.refresh}`, {
					expiresAt: Date.now() + OAUTH_REFRESH_FAILURE_REPLAY_GUARD_MS,
					error: taggedError,
				});
			}
			releaseRefreshLease();
			throw taggedError;
		} finally {
			if (timeout) clearTimeout(timeout);
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		}
	}

	#reconcileOAuthCredentialSelection(provider: string, selection: OAuthCredentialSelection): boolean {
		const entries = this.#getStoredCredentials(provider);
		const index = entries.findIndex(entry => entry.id === selection.id);
		if (index === -1) return false;
		const current = entries[index];
		if (current?.credential.type !== "oauth") return false;
		selection.index = index;
		selection.credential = current.credential;
		selection.revision = current.revision;
		return true;
	}

	async #prepareOAuthCredentialForRequest(
		provider: string,
		selection: OAuthCredentialSelection,
		options: AuthApiKeyOptions | undefined,
	): Promise<boolean> {
		if (!this.#reconcileOAuthCredentialSelection(provider, selection)) return false;
		if (!this.credentialMatchesProviderOrigin(provider, selection.credential, options?.baseUrl)) return false;
		const prepare = this.#store.prepareForRequest?.bind(this.#store);
		if (!prepare) return true;
		const stored = this.#getStoredCredentials(provider);
		const selected = stored.find(entry => entry.id === selection.id);
		if (selected?.credential.type !== "oauth") return false;

		const prepared = await prepare(selected.id, { signal: options?.signal });
		if (!prepared) return true;
		const latestRows = this.#store.listAuthCredentials(provider);
		this.#setStoredCredentials(
			provider,
			latestRows.map(row => ({ id: row.id, credential: row.credential, revision: row.revision })),
		);
		const latestIndex = latestRows.findIndex(row => row.id === selection.id);
		if (latestIndex === -1) return false;
		const latest = latestRows[latestIndex];
		if (
			latest?.credential.type !== "oauth" ||
			!this.credentialMatchesProviderOrigin(provider, latest.credential, options?.baseUrl)
		)
			return false;
		selection.index = latestIndex;
		selection.credential = latest.credential;
		selection.revision = latest.revision;
		return true;
	}

	/** Attempts to use a single OAuth credential, checking usage and refreshing token. */
	async #tryOAuthCredential(
		provider: Provider,
		selection: OAuthCredentialSelection,
		providerKey: string,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
		usageOptions: {
			checkUsage: boolean;
			allowBlocked: boolean;
			prefetchedUsage?: UsageReport | null;
			usagePrechecked?: boolean;
		},
		switchGeneration: number,
		reloadsUsed = 0,
		sessionSelector?: AuthCredentialSelector,
	): Promise<OAuthResolutionResult | undefined> {
		const { checkUsage, allowBlocked, prefetchedUsage = null, usagePrechecked = false } = usageOptions;
		if (!this.#reconcileOAuthCredentialSelection(provider, selection)) return undefined;
		if (!allowBlocked && this.#isCredentialBlocked(providerKey, selection.index, options?.modelId)) {
			return undefined;
		}

		if (!(await this.#prepareOAuthCredentialForRequest(provider, selection, options))) {
			return undefined;
		}

		let usage: UsageReport | null = null;
		let usageChecked = false;

		if (checkUsage && !allowBlocked) {
			if (usagePrechecked) {
				usage = prefetchedUsage;
				usageChecked = true;
			} else {
				usage = await this.#getUsageReport(provider, selection.credential, {
					...options,
					timeoutMs: this.#usageRequestTimeoutMs,
					credentialId: selection.id,
				});
				usageChecked = true;
			}
			if (checkUsage && !allowBlocked && usage && this.#isUsageLimitReached(usage, options?.modelId)) {
				const nowMs = Date.now();
				this.#markExhaustedUsageBlocks(
					providerKey,
					selection.index,
					usage,
					nowMs,
					nowMs + AuthStorage.#defaultBackoffMs,
				);
				return undefined;
			}
		}

		try {
			if (!this.#reconcileOAuthCredentialSelection(provider, selection)) return undefined;
			if (!this.credentialMatchesProviderOrigin(provider, selection.credential, options?.baseUrl)) return undefined;
			const selectionCredentialId = selection.id;
			let result: { newCredentials: OAuthCredentials; apiKey: string } | null;
			// The refresh result carries the effective (possibly guard-adopted)
			// credential's binding; `updated` must persist it or the next refresh
			// of an MCP-bound row would dial the plain provider endpoint.
			let refreshedAuthority: RefreshedOAuthCredentials;
			// A provider rejected this exact access token before its local expiry:
			// invalidate only this request's snapshot so the refresh below dials
			// upstream. Lease adoption and the replay guard stay in effect, so a
			// peer that already rotated the row is adopted instead of re-refreshed.
			const rejectedAccess =
				selectionCredentialId === undefined
					? undefined
					: this.#rejectedOAuthAccessTokens.get(selectionCredentialId);
			const refreshInput =
				rejectedAccess !== undefined && rejectedAccess === selection.credential.access
					? { ...selection.credential, expires: 0 }
					: selection.credential;
			const customProvider = getOAuthProvider(provider);
			if (customProvider) {
				const refreshedCredentials = await this.#refreshOAuthCredential(
					provider,
					refreshInput,
					selectionCredentialId,
					options?.signal,
				);
				refreshedAuthority = refreshedCredentials;
				const apiKey = customProvider.getApiKey
					? customProvider.getApiKey(refreshedCredentials)
					: refreshedCredentials.access;
				result = { newCredentials: refreshedCredentials, apiKey };
			} else {
				// Refresh first through the broker-aware single-flighted machinery
				// so transient failures surface as network errors (5-min temp block)
				// instead of `getOAuthApiKey`'s "expired" precondition error, which
				// the definitive-failure regex below would otherwise classify as
				// auth failure and soft-disable a still-valid credential.
				const refreshedCredentials = await this.#refreshOAuthCredential(
					provider,
					refreshInput,
					selectionCredentialId,
					options?.signal,
				);
				refreshedAuthority = refreshedCredentials;
				const oauthCreds: Record<string, OAuthCredentials> = {
					[provider]: refreshedCredentials,
				};
				result = await getOAuthApiKey(provider as OAuthProvider, oauthCreds);
			}
			if (!result) return undefined;
			const refreshedCredential: OAuthCredential = {
				type: "oauth",
				access: result.newCredentials.access,
				refresh: result.newCredentials.refresh,
				expires: result.newCredentials.expires,
				accountId: result.newCredentials.accountId ?? selection.credential.accountId,
				email: result.newCredentials.email ?? selection.credential.email,
				projectId: result.newCredentials.projectId ?? selection.credential.projectId,
				enterpriseUrl: result.newCredentials.enterpriseUrl ?? selection.credential.enterpriseUrl,
				profileArn: result.newCredentials.profileArn ?? selection.credential.profileArn,
				organizationId: result.newCredentials.organizationId ?? selection.credential.organizationId,
				organizationName: result.newCredentials.organizationName ?? selection.credential.organizationName,
				mcpBinding: refreshedAuthority.mcpBinding,
				origin: refreshedAuthority.origin,
				dpopKey: refreshedAuthority.dpopKey ?? selection.credential.dpopKey,
				dpopNonce: refreshedAuthority.dpopNonce ?? selection.credential.dpopNonce,
			};
			const updated = this.#replaceCredentialAt(
				provider,
				selection.index,
				refreshedCredential,
				!refreshedAuthority.persistedByLease,
				selectionCredentialId,
			);

			if (checkUsage && !allowBlocked) {
				const sameAccount = selection.credential.accountId === updated.accountId;
				if (!usageChecked || !sameAccount) {
					usage = await this.#getUsageReport(provider, updated, {
						...options,
						timeoutMs: this.#usageRequestTimeoutMs,
						credentialId: selection.id,
					});
					usageChecked = true;
				}
				if (checkUsage && !allowBlocked && usage && this.#isUsageLimitReached(usage, options?.modelId)) {
					const nowMs = Date.now();
					this.#markExhaustedUsageBlocks(
						providerKey,
						selection.index,
						usage,
						nowMs,
						nowMs + AuthStorage.#defaultBackoffMs,
					);
					return undefined;
				}
			}
			if (!this.#reconcileOAuthCredentialSelection(provider, selection)) return undefined;
			if (
				!this.credentialMatchesProviderOrigin(provider, updated, options?.baseUrl) ||
				!authCredentialEquals(selection.credential, updated)
			) {
				return undefined;
			}
			// A peer may have rotated the row after this refresh's lease committed; `updated` is then the stored row
			// and the key must come from its tokens, not from this refresh's snapshot. A stored row that is already
			// expired, or whose key cannot be derived, is left to the next resolution, which refreshes it normally;
			// its errors must not reach the refresh-failure classification below.
			let apiKey = result.apiKey;
			if (updated.access !== refreshedCredential.access) {
				if (Date.now() >= updated.expires) return undefined;
				try {
					if (customProvider) {
						apiKey = customProvider.getApiKey ? customProvider.getApiKey(updated) : updated.access;
					} else {
						const current = await getOAuthApiKey(provider as OAuthProvider, { [provider]: updated });
						if (!current || current.newCredentials.access !== updated.access) return undefined;
						apiKey = current.apiKey;
					}
				} catch (error) {
					logger.warn("OAuth request could not derive a key from a credential a peer rotated", {
						provider,
						credentialId: selection.id,
						error: String(error),
					});
					return undefined;
				}
			}
			// A refresh may finish after /credential selected another account. Persist the
			// refreshed token, but never restore the old session selection over that choice.
			if (this.getSessionCredentialSwitchGeneration(provider, sessionId) === switchGeneration) {
				this.#recordSessionCredential(provider, sessionId, "oauth", selection.index);
			}
			return { apiKey, credential: updated, credentialRowId: selection.id };
		} catch (error) {
			if (options?.signal?.aborted) throw error;
			if (isSqliteError(error)) throw error;
			// Auth-broker errors retain the sanitized upstream body separately from
			// their transport message. Include that body for failure classification
			// (the broker's 500 envelope otherwise hides `invalid_grant`) while
			// preserving the original error object for callers and diagnostics.
			const brokerBody = readBrokerErrorBody(error);
			const errorMsg = [String(error), brokerBody].filter((part): part is string => Boolean(part)).join(" ");
			// Peer-rotation recovery runs before ANY failure classification: a
			// concurrent process may have rotated the refresh token, which
			// invalidates the snapshot token we just attempted. Re-read the row —
			// if the persisted refresh token changed, the peer's rotation succeeded
			// and we pick up the fresh credential instead of disabling (definitive
			// path) or temp-blocking (transient path) a row that is actually
			// healthy. This matters for providers whose invalid-grant response does
			// not match the definitive regex below (e.g. Kimi's 400 "The provided
			// authorization grant is invalid"): with short-lived access tokens and
			// multiple gjc processes sharing the store, the stale-snapshot failure
			// would otherwise be misclassified as transient and the credential
			// temp-blocked on every rotation race.
			// Compare against the refresh token that was ACTUALLY sent upstream.
			// The refresh helper may have adopted the persisted row's newer token
			// (stale-snapshot guard); comparing the row against our even-staler
			// selection snapshot would misread that adoption as a fresh peer
			// rotation and loop reload-retry instead of classifying the failure.
			const attemptedRefreshToken = getAttemptedRefreshToken(error) ?? selection.credential.refresh;
			const attemptedCredentialId = selection.id;
			if (attemptedCredentialId !== undefined) {
				const latestRow = this.#store.listAuthCredentials(provider).find(row => row.id === attemptedCredentialId);
				const latestCredential = latestRow?.credential;
				if (!latestRow) {
					// The row we just tried is no longer active: a peer disabled it after a
					// definitive refresh failure, the user removed it, or a re-login replaced
					// it with a new row. Our in-memory snapshot is stale, and the refresh
					// helper can only answer "credential disappeared" for it — an error that
					// classifies as transient and would temp-block a row that will never come
					// back. Long-lived processes (resumed sessions) would then keep replaying
					// the vanished credential until restart while a valid re-login row sits
					// unused in the store. Reload and re-resolve against the persisted truth.
					logger.debug("OAuth credential vanished from the store; reloading snapshot", {
						provider,
						index: selection.index,
						credentialId: attemptedCredentialId,
					});
					await this.reload();
					return this.#resolveOAuthSelection(provider, sessionId, options, reloadsUsed + 1);
				}
				if (latestCredential?.type === "oauth" && latestCredential.refresh !== attemptedRefreshToken) {
					logger.debug("OAuth refresh race detected; another process rotated token first", {
						provider,
						index: selection.index,
						credentialId: attemptedCredentialId,
					});
					await this.reload();
					return this.#resolveOAuthSelection(provider, sessionId, options, reloadsUsed + 1);
				}
			}
			// Only remove credentials for definitive auth failures
			// Keep credentials for transient errors (network, 5xx) and block temporarily
			const isDefinitiveFailure =
				/invalid_grant|grant is invalid|invalid_token|revoked|unauthorized|expired.*refresh|refresh.*expired/i.test(
					errorMsg,
				) ||
				(/\b(401|403)\b/.test(errorMsg) && !/timeout|network|fetch failed|ECONNREFUSED/i.test(errorMsg));

			logger.warn("OAuth token refresh failed", {
				provider,
				index: selection.index,
				error: scrubHealthReason(error, [selection.credential.access, selection.credential.refresh]),
				isDefinitiveFailure,
			});

			if (isDefinitiveFailure) {
				// Permanently disable invalid credentials with an explicit cause for inspection/debugging.
				// Use a CAS-style disable conditioned on the row still containing the stale credential
				// we tried to refresh, so a peer rotation that lands between the pre-check above and
				// this disable doesn't soft-delete the freshly-rotated row.
				let disabled: boolean;
				try {
					disabled = this.#tryDisableCredentialAtIfMatches(
						provider,
						selection.index,
						selection.credential,
						`oauth refresh failed: ${errorMsg}`,
						attemptedCredentialId,
					);
				} catch (disableError) {
					// A failed store write is not a lost CAS: the row is still active on disk,
					// so keep it in memory and surface the original authentication failure.
					logger.warn("OAuth refresh disable failed in the store", {
						provider,
						credentialId: attemptedCredentialId,
						error: String(disableError),
					});
					if (sessionSelector && sessionId) {
						this.markSessionCredentialUnavailable(sessionId, provider, sessionSelector);
					}
					// Keep other sessions in this process off the revoked credential until a
					// later disable succeeds.
					this.#markCredentialBlocked(
						providerKey,
						selection.index,
						Date.now() + 5 * 60 * 1000,
						undefined,
						"auth_failure",
					);
					throw error;
				}
				if (sessionSelector && sessionId) {
					this.markSessionCredentialUnavailable(sessionId, provider, sessionSelector);
				}
				if (!disabled) {
					// The CAS predicate compares the row's serialized `data`, so it also
					// misses when nothing was rotated: the row may have been replaced by
					// a peer (account switcher rewriting the provider's credentials, so
					// our snapshot's id no longer exists) or updated with unrelated
					// identity metadata. Reload-and-retry only makes progress in the
					// rotation case; otherwise the same revoked token is re-refreshed on
					// every request forever. When the row is still present with the very
					// refresh token we just tried, disabling by id is safe — there is no
					// peer rotation to clobber — so apply it directly instead of looping.
					const stillHoldsAttemptedToken =
						attemptedCredentialId !== undefined &&
						(this.#credentialRowHoldsRefreshToken(provider, attemptedCredentialId, attemptedRefreshToken) ||
							this.#credentialRowHoldsRefreshToken(
								provider,
								attemptedCredentialId,
								selection.credential.refresh,
							));
					if (stillHoldsAttemptedToken && attemptedCredentialId !== undefined) {
						logger.warn("OAuth refresh disable CAS mismatched an unrotated row; disabling by id", {
							provider,
							index: selection.index,
							credentialId: attemptedCredentialId,
						});
						const disabledCause = `oauth refresh failed: ${errorMsg}`;
						if (this.#store.disableAuthCredentialRemote) {
							try {
								const disabled = await this.#disableCredentialRemotely(
									provider,
									attemptedCredentialId,
									disabledCause,
									options?.signal,
									selection.revision,
								);
								if (!disabled) {
									await this.reload();
									return this.#resolveOAuthSelection(provider, sessionId, options, reloadsUsed + 1);
								}
							} catch (disableError) {
								// A failed broker mutation must not replace the provider's
								// original authentication failure. We also deliberately do
								// not remove the row locally: remote authority may still be
								// active and can only be changed by its broker.
								logger.warn("OAuth refresh remote disable failed", {
									provider,
									credentialId: attemptedCredentialId,
									error: String(disableError),
								});
								throw error;
							}
						} else {
							try {
								this.#disableCredentialById(provider, attemptedCredentialId, disabledCause);
							} catch (disableError) {
								// Same contract as the remote branch: the store write failed, the row
								// stays active and in memory, and the original failure is reported.
								logger.warn("OAuth refresh disable by id failed in the store", {
									provider,
									credentialId: attemptedCredentialId,
									error: String(disableError),
								});
								this.#markCredentialBlocked(
									providerKey,
									selection.index,
									Date.now() + 5 * 60 * 1000,
									undefined,
									"auth_failure",
								);
								throw error;
							}
						}
					} else {
						logger.debug("OAuth refresh disable lost CAS; reloading after peer rotation", {
							provider,
							index: selection.index,
						});
						await this.reload();
						return this.#resolveOAuthSelection(provider, sessionId, options, reloadsUsed + 1);
					}
				}
				if (
					!this.#getCredentialSelector(provider, options, sessionId) &&
					this.#getCredentialsForProvider(provider).some(credential => credential.type === "oauth")
				) {
					return this.#resolveOAuthSelection(provider, sessionId, options, reloadsUsed);
				}
			} else {
				// Block temporarily for transient failures (5 minutes)
				this.#markCredentialBlocked(
					providerKey,
					selection.index,
					Date.now() + 5 * 60 * 1000,
					undefined,
					"refresh_failure",
				);
			}
		}
		if (this.#getCredentialSelector(provider, options, sessionId)) {
			const selector = this.#getCredentialSelector(provider, options, sessionId);
			if (selector && sessionId && !options?.credentialSelector) {
				this.markSessionCredentialUnavailable(sessionId, provider, selector);
			}
			throw new Error(
				`Selected credential for ${provider} (${selector ? this.#formatCredentialSelector(selector) : "unknown"}) is unavailable`,
			);
		}

		return undefined;
	}

	async #resolveStoredApiKey(
		provider: string,
		credential: ApiKeyCredential,
		baseUrl?: string,
	): Promise<string | undefined> {
		if (!this.credentialMatchesProviderOrigin(provider, credential, baseUrl)) return undefined;
		const { key } = credential;
		const storageProvider = resolveOAuthStorageProvider(provider);
		const configurationGeneration = this.#getSharedProviderConfigurationGeneration(storageProvider);
		const resolutions =
			this.#storedApiKeyResolutionInFlight.get(storageProvider) ?? new Map<string, Promise<string | undefined>>();
		this.#storedApiKeyResolutionInFlight.set(storageProvider, resolutions);
		const existing = resolutions.get(key);
		if (existing) return existing;

		const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
		resolutions.set(key, promise);
		const publish = (value: string | undefined): boolean => {
			if (
				configurationGeneration !== this.#getSharedProviderConfigurationGeneration(storageProvider) ||
				this.#storedApiKeyResolutionInFlight.get(storageProvider) !== resolutions ||
				resolutions.get(key) !== promise
			) {
				return false;
			}
			const values =
				this.#resolvedStoredApiKeyValues.get(storageProvider) ??
				new Map<string, { fingerprint: string; usable: boolean }>();
			const wasUsable = !values.has(key) || values.get(key)?.usable === true;
			const isUsable = (value?.length ?? 0) > 0;
			values.set(key, {
				fingerprint: value ? crypto.createHash("sha256").update(value).digest("hex") : "",
				usable: isUsable,
			});
			this.#resolvedStoredApiKeyValues.set(storageProvider, values);
			if (key.startsWith("!") && wasUsable !== isUsable) {
				this.#bumpGeneration("stored-api-key-usability", storageProvider);
			}
			return true;
		};
		void (async () => {
			try {
				const resolved = await this.#configValueResolver(key, String(configurationGeneration), storageProvider);
				const value =
					resolved !== undefined &&
					resolved.trim().length > 0 &&
					isHeaderCompatibleStoredApiKey(storageProvider, resolved)
						? resolved
						: undefined;
				const published = publish(value);
				if (published && value !== undefined && (key.startsWith("!") || value !== key)) {
					this.#rememberResolvedStoredApiKeySecrets(storageProvider, key, value);
				}
				// A retired generation must not return a value it could no longer publish.
				resolve(published ? value : undefined);
			} catch (error) {
				if (publish(undefined)) reject(error);
				else resolve(undefined);
			} finally {
				if (
					this.#storedApiKeyResolutionInFlight.get(storageProvider) === resolutions &&
					resolutions.get(key) === promise
				) {
					resolutions.delete(key);
					if (resolutions.size === 0) this.#storedApiKeyResolutionInFlight.delete(storageProvider);
				}
			}
		})();
		return promise;
	}
	#storedApiKeyUsability(provider: string, key: string): boolean | undefined {
		if (key.startsWith("!")) {
			return this.#resolvedStoredApiKeyValues.get(resolveOAuthStorageProvider(provider))?.get(key)?.usable;
		}
		const effective = process.env[key] || key;
		return effective.trim().length > 0 && isHeaderCompatibleStoredApiKey(provider, effective);
	}

	#hasUsableResolvedStoredApiKey(provider: string, key: string): boolean {
		return this.#storedApiKeyUsability(provider, key) === true;
	}

	/**
	 * Peek at API key for a provider without refreshing OAuth tokens.
	 * Used for model discovery where we only need to know if credentials exist
	 * and get a best-effort token. For GitHub Copilot we preserve enterprise
	 * routing metadata so discovery can hit the correct host.
	 */
	async peekApiKey(
		provider: string,
		options?: AuthApiKeyOptions & { sessionId?: string },
	): Promise<string | undefined> {
		provider = resolveOAuthStorageProvider(provider);
		if (this.#persistedCredentialsRequired) {
			this.assertPersistedCredentialContext(provider, options?.sessionId, options?.owner);
			if (
				(options?.credentialSelector || options?.preferredCredentialSelector) &&
				!this.#inheritedRuntimeAuthProviders.has(provider)
			)
				throw new Error("Hosted children require persisted auth without runtime selectors.");
		}
		const runtimeKey = this.#runtimeOverrides.get(provider);
		if (runtimeKey) return runtimeKey;

		const configOverride = this.#configOverrideRegistration(provider, options?.owner);
		const configKey = configOverride?.apiKey;
		if (configKey && !configOverride?.envSourced) return configKey;
		if (options?.sessionId && this.hasSessionCredentialUnavailable(provider, options.sessionId)) return undefined;

		const selectedCredential = this.#resolveSelectedStoredCredential(provider, options, options?.sessionId);
		if (configKey) {
			// Env-sourced (`apiKeyEnv`) override: same precedence as getApiKey —
			// a stored api_key credential from `auth login` wins, stored OAuth
			// still yields to the indirection.
			const storedApiKey = await this.#resolveStoredApiKeyOverEnvConfig(provider, selectedCredential, options);
			return storedApiKey ?? configKey;
		}
		if (selectedCredential?.credential.type === "api_key") {
			return this.#resolveStoredApiKey(provider, selectedCredential.credential, options?.baseUrl);
		}

		// Return current OAuth access token only if it is not already expired.
		if (selectedCredential?.credential.type === "oauth") {
			if (!this.credentialMatchesProviderOrigin(provider, selectedCredential.credential, options?.baseUrl))
				return undefined;
			const expiresAt = selectedCredential.credential.expires;
			if (Number.isFinite(expiresAt) && expiresAt > Date.now()) {
				if (provider === "kiro") {
					return JSON.stringify({
						token: selectedCredential.credential.access,
						profileArn: selectedCredential.credential.profileArn,
					});
				}
				if (provider === "github-copilot") {
					return JSON.stringify({
						token: selectedCredential.credential.access,
						enterpriseUrl: selectedCredential.credential.enterpriseUrl,
					});
				}
				return selectedCredential.credential.access;
			}
			return undefined;
		}
		// A hard selector is an identity boundary. If its selected row cannot
		// provide a current token, discovery must not continue into the shared
		// credential pool and silently query another account's catalog.
		if (this.#getCredentialSelector(provider, options, options?.sessionId)) return undefined;

		const attemptedApiKeyIndices = new Set<number>();
		for (;;) {
			const apiKeySelection = this.#selectApiKeyCredential(
				provider,
				undefined,
				attemptedApiKeyIndices,
				options?.modelId,
			);
			if (!apiKeySelection) break;
			attemptedApiKeyIndices.add(apiKeySelection.index);
			const resolved = await this.#resolveStoredApiKey(provider, apiKeySelection.credential, options?.baseUrl);
			if (resolved) return resolved;
		}

		const oauthSelection = this.#selectCredentialByType(provider, "oauth", undefined, credential =>
			this.credentialMatchesProviderOrigin(provider, credential, options?.baseUrl),
		);
		if (oauthSelection) {
			const expiresAt = oauthSelection.credential.expires;
			if (Number.isFinite(expiresAt) && expiresAt > Date.now()) {
				if (provider === "kiro") {
					return JSON.stringify({
						token: oauthSelection.credential.access,
						profileArn: oauthSelection.credential.profileArn,
					});
				}
				if (provider === "github-copilot") {
					return JSON.stringify({
						token: oauthSelection.credential.access,
						enterpriseUrl: oauthSelection.credential.enterpriseUrl,
					});
				}
				return oauthSelection.credential.access;
			}
		}

		return this.#persistedCredentialsRequired
			? undefined
			: getEnvApiKey(provider) || this.#resolveFallback(provider, options?.owner);
	}

	/**
	 * Get API key for a provider.
	 * Priority:
	 * 1. Runtime override (CLI --api-key)
	 * 2. Config override (models.yml `providers.<name>.apiKey` literal pin)
	 * 3. Stored api_key credential from `auth login`, when the config override
	 *    is only an `apiKeyEnv` indirection
	 * 4. Config override sourced from models.yml `providers.<name>.apiKeyEnv`
	 * 5. Session-selected OAuth credential, when present
	 * 6. Usable or unresolved API key from storage
	 * 7. OAuth token from storage (auto-refreshed)
	 * 8. Previously unusable command-backed API key retry
	 * 9. Environment variable
	 * 10. Fallback resolver (models.yml custom providers, last-resort)
	 */
	async getApiKey(provider: string, sessionId?: string, options?: AuthApiKeyOptions): Promise<string | undefined> {
		return this.#resolveApiKey(provider, sessionId, options);
	}

	/** Capture only OAuth resolutions belonging to this dispatch's async call chain. */
	async captureOAuthCredential<T>(resolve: () => Promise<T>): Promise<{
		result: T;
		credential: ResolvedOAuthCredential | undefined;
	}> {
		const capture: { credential?: ResolvedOAuthCredential } = {};
		const result = await this.#oauthResolutionCapture.run(capture, resolve);
		return { result, credential: capture.credential };
	}

	#captureOAuthResolution(provider: string, resolved: OAuthResolutionResult): void {
		const capture = this.#oauthResolutionCapture.getStore();
		if (capture) {
			capture.credential = {
				provider,
				apiKey: resolved.apiKey,
				id: resolved.credentialRowId,
				access: resolved.credential.access,
			};
		}
	}

	/**
	 * Resolve an API key and retain the selected stored row identity across token refreshes
	 * and concurrent changes to the session's sticky credential pointer.
	 */
	async getApiKeyWithCredentialRowId(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<{ apiKey: string | undefined; credentialRowId: number | undefined }> {
		let credentialRowId: number | undefined;
		const apiKey = await this.#resolveApiKey(provider, sessionId, options, rowId => {
			credentialRowId = rowId;
		});
		return { apiKey, credentialRowId };
	}

	async #resolveApiKey(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
		onCredentialRowResolved?: (rowId: number) => void,
	): Promise<string | undefined> {
		provider = resolveOAuthStorageProvider(provider);
		if (this.#persistedCredentialsRequired) {
			this.assertPersistedCredentialContext(provider, sessionId, options?.owner);
			if (
				(options?.credentialSelector || options?.preferredCredentialSelector) &&
				!this.#inheritedRuntimeAuthProviders.has(provider)
			)
				throw new Error("Hosted children require persisted auth without runtime selectors.");
		}
		const selectedCredential = this.#resolveSelectedStoredCredential(provider, options, sessionId);
		const switchGeneration = this.getSessionCredentialSwitchGeneration(provider, sessionId);
		const recordResolution = (rowId: number | undefined): void =>
			this.#recordSessionApiKeyResolution(provider, sessionId, rowId, options, switchGeneration);
		const recordResolved = (rowId: number): void => {
			recordResolution(rowId);
			onCredentialRowResolved?.(rowId);
		};

		// Runtime override takes highest priority after selector validation.
		const runtimeKey = this.#runtimeOverrides.get(provider);
		if (runtimeKey) {
			recordResolution(undefined);
			return runtimeKey;
		}

		// Config override: explicit apiKey pinned in models.yml beats the broker's
		// OAuth credentials. The user redirected a provider at a custom baseUrl
		// (e.g. an auth-gateway) and supplied the bearer for that endpoint —
		// honor it instead of forwarding an upstream OAuth token that the proxy
		// won't accept.
		const configOverride = this.#configOverrideRegistration(provider, options?.owner);
		const configKey = configOverride?.apiKey;
		if (configKey) {
			if (!configOverride?.envSourced) {
				recordResolution(undefined);
				return configKey;
			}
			// The override is an `apiKeyEnv` indirection, not a pinned value. A
			// stored api_key credential from `auth login` is actively managed
			// (validated at login, rotated on 401), while the pointed-to env
			// value can go stale with no recovery path — prefer the stored
			// credential. Stored OAuth credentials still yield to the override.
			// An unavailable hard pin blocks the provider before the stored pool is
			// consulted, as peekApiKey already does: picking another stored api_key
			// row here would retarget the pin to a different account. Only a runtime
			// or literal config key (both returned above) outranks the marker.
			this.#assertSessionCredentialAvailable(provider, sessionId, options);
			let storedRowId: number | undefined;
			const storedApiKey = await this.#resolveStoredApiKeyOverEnvConfig(
				provider,
				selectedCredential,
				options,
				sessionId,
				rowId => {
					storedRowId = rowId;
					onCredentialRowResolved?.(rowId);
				},
			);
			if (storedApiKey) {
				recordResolution(storedRowId);
				return storedApiKey;
			}
			recordResolution(undefined);
			return configKey;
		}
		this.#assertSessionCredentialAvailable(provider, sessionId, options);

		if (selectedCredential?.credential.type === "api_key") {
			if (!this.credentialMatchesProviderOrigin(provider, selectedCredential.credential, options?.baseUrl))
				return undefined;
			this.#recordSessionCredential(provider, sessionId, "api_key", selectedCredential.index);
			const apiKey = await this.#resolveStoredApiKey(provider, selectedCredential.credential, options?.baseUrl);
			if (apiKey) recordResolved(selectedCredential.id);
			return apiKey;
		}

		let oauthAttempted = false;
		if (!selectedCredential && this.#getSessionCredential(provider, sessionId)?.type === "oauth") {
			const oauthResolved = await this.#resolveOAuthSelection(provider, sessionId, options);
			oauthAttempted = true;
			if (oauthResolved) {
				this.#captureOAuthResolution(provider, oauthResolved);
				recordResolved(oauthResolved.credentialRowId);
				return oauthResolved.apiKey;
			}
		}

		const attemptedApiKeyIndices = new Set<number>();
		if (!selectedCredential) {
			for (;;) {
				const apiKeySelection = this.#selectApiKeyCredential(
					provider,
					sessionId,
					attemptedApiKeyIndices,
					options?.modelId,
				);
				if (!apiKeySelection) break;
				attemptedApiKeyIndices.add(apiKeySelection.index);
				const resolved = await this.#resolveStoredApiKey(provider, apiKeySelection.credential, options?.baseUrl);
				if (resolved) {
					this.#recordSessionCredential(provider, sessionId, "api_key", apiKeySelection.index);
					recordResolved(apiKeySelection.id);
					return resolved;
				}
			}
		}

		if (!oauthAttempted) {
			const oauthResolved = await this.#resolveOAuthSelection(provider, sessionId, options);
			if (oauthResolved) {
				this.#captureOAuthResolution(provider, oauthResolved);
				recordResolved(oauthResolved.credentialRowId);
				return oauthResolved.apiKey;
			}
		}

		if (!selectedCredential) {
			for (;;) {
				const apiKeySelection = this.#selectApiKeyCredential(
					provider,
					sessionId,
					attemptedApiKeyIndices,
					options?.modelId,
					true,
				);
				if (!apiKeySelection) break;
				attemptedApiKeyIndices.add(apiKeySelection.index);
				const resolved = await this.#resolveStoredApiKey(provider, apiKeySelection.credential, options?.baseUrl);
				if (resolved) {
					this.#recordSessionCredential(provider, sessionId, "api_key", apiKeySelection.index);
					recordResolved(apiKeySelection.id);
					return resolved;
				}
			}
		}

		// Fall back to environment variable or custom resolver. If we reach here after
		// an OAuth miss, the session sticky (if any) is stale — the request will
		// authenticate via env/fallback, not OAuth, so clear the sticky now so that
		// getOAuthAccountId() correctly suppresses account_uuid for this session.
		if (sessionId) this.#sessionLastCredential.get(provider)?.delete(sessionId);
		if (this.#persistedCredentialsRequired) return undefined;
		const envKey = getEnvApiKey(provider);
		if (envKey) {
			recordResolution(undefined);
			return envKey;
		}
		const fallback = this.#resolveFallback(provider, options?.owner);
		if (fallback) {
			recordResolution(undefined);
			return fallback;
		}
		return undefined;
	}

	/** Fail closed when this scope's hard pin was marked unavailable and no explicit selector replaces it. */
	#assertSessionCredentialAvailable(provider: string, sessionId?: string, options?: AuthApiKeyOptions): void {
		if (!sessionId || options?.credentialSelector) return;
		const unavailableSelector = this.#sessionCredentialUnavailable.get(sessionId)?.get(provider);
		if (!unavailableSelector) return;
		throw new Error(
			`Selected credential for ${provider} (${this.#formatCredentialSelector(unavailableSelector)}) is unavailable`,
		);
	}

	/**
	 * Resolve a stored api_key credential that outranks an env-sourced config
	 * override (`apiKeyEnv`). Mirrors the api_key branches of {@link getApiKey}:
	 * a selected credential must resolve or fail closed; unpinned resolution then
	 * tries the round-robin/session pool. Returns undefined when no unpinned
	 * stored api_key credential resolves, leaving the env-sourced override in
	 * effect.
	 */
	async #resolveStoredApiKeyOverEnvConfig(
		provider: string,
		selectedCredential: ({ index: number } & StoredCredential) | undefined,
		options?: Pick<AuthApiKeyOptions, "baseUrl" | "modelId">,
		sessionId?: string,
		onCredentialRowResolved?: (rowId: number) => void,
	): Promise<string | undefined> {
		if (selectedCredential?.credential.type === "api_key") {
			const resolved = await this.#resolveStoredApiKey(provider, selectedCredential.credential, options?.baseUrl);
			if (resolved) {
				this.#recordSessionCredential(provider, sessionId, "api_key", selectedCredential.index);
				onCredentialRowResolved?.(selectedCredential.id);
				return resolved;
			}
			throw new Error(`Selected credential for ${provider} (id:${selectedCredential.id}) is unavailable`);
		}
		const attemptedApiKeyIndices = new Set<number>();
		for (;;) {
			const apiKeySelection = this.#selectApiKeyCredential(
				provider,
				sessionId,
				attemptedApiKeyIndices,
				options?.modelId,
			);
			if (!apiKeySelection) return undefined;
			attemptedApiKeyIndices.add(apiKeySelection.index);
			const resolved = await this.#resolveStoredApiKey(provider, apiKeySelection.credential, options?.baseUrl);
			if (resolved) {
				this.#recordSessionCredential(provider, sessionId, "api_key", apiKeySelection.index);
				onCredentialRowResolved?.(apiKeySelection.id);
				return resolved;
			}
		}
	}

	/**
	 * Resolve the OAuth credential for `provider`, refreshing through the same
	 * pipeline as {@link AuthStorage.getApiKey} but returning the refreshed
	 * {@link OAuthAccess} (raw access token + identity metadata) instead of
	 * the API-key bytes.
	 *
	 * Use this when the caller needs to inject identity headers alongside the
	 * bearer (OpenAI code backend `chatgpt-account-id`, Google `project`, GitHub
	 * `enterpriseUrl`). For pure "give me the bytes for `Authorization`"
	 * scenarios, prefer {@link AuthStorage.getApiKey}.
	 *
	 * Returns `undefined` when no OAuth credential is available, the
	 * credential fails to refresh, or runtime/config overrides have replaced
	 * OAuth with an explicit API key.
	 */
	async getOAuthAccess(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<OAuthAccess | undefined> {
		provider = resolveOAuthStorageProvider(provider);
		if (this.#persistedCredentialsRequired) {
			this.assertPersistedCredentialContext(provider, sessionId, options?.owner);
			if (
				(options?.credentialSelector || options?.preferredCredentialSelector) &&
				!this.#inheritedRuntimeAuthProviders.has(provider)
			)
				throw new Error("Hosted children require persisted auth without runtime selectors.");
		}
		// Runtime / config overrides intentionally short-circuit OAuth: when the
		// user has pinned an API key, they expect the OAuth identity to be
		// suppressed (same contract as `getOAuthAccountId`).
		if (this.#runtimeOverrides.has(provider) || this.#hasConfigOverride(provider, options?.owner)) {
			return undefined;
		}
		const resolved = await this.#resolveOAuthSelection(provider, sessionId, options);
		if (!resolved) return undefined;
		const { credential } = resolved;
		return {
			accessToken: credential.access,
			accountId: credential.accountId,
			email: credential.email,
			projectId: credential.projectId,
			enterpriseUrl: credential.enterpriseUrl,
			profileArn: credential.profileArn,
		};
	}

	#extractStructuredApiKeyToken(apiKey: string): string | undefined {
		return extractStructuredApiKeyToken(apiKey);
	}

	async #credentialMatchesApiKey(provider: string, credential: AuthCredential, apiKey: string): Promise<boolean> {
		if (credential.type === "api_key") {
			// Row matching has no destination. Only compare a bound literal, never resolve indirections.
			if (credential.origin !== undefined) {
				return (
					!credential.key.startsWith("!") && process.env[credential.key] === undefined && credential.key === apiKey
				);
			}
			const generation = this.#getSharedProviderConfigurationGeneration(provider);
			const resolved = await this.#configValueResolver(credential.key, String(generation), provider);
			return generation === this.#getSharedProviderConfigurationGeneration(provider) && resolved === apiKey;
		}
		if (credential.access === apiKey) return true;
		return this.#extractStructuredApiKeyToken(apiKey) === credential.access;
	}

	async invalidateCredentialMatching(
		provider: string,
		apiKey: string,
		options?: InvalidateCredentialMatchingOptions,
	): Promise<boolean>;
	async invalidateCredentialMatching(provider: string, apiKey: string, signal?: AbortSignal): Promise<boolean>;
	async invalidateCredentialMatching(
		provider: string,
		apiKey: string,
		optionsOrSignal?: InvalidateCredentialMatchingOptions | AbortSignal,
	): Promise<boolean> {
		const signal = isAbortSignalOption(optionsOrSignal) ? optionsOrSignal : optionsOrSignal?.signal;
		const sessionId = isAbortSignalOption(optionsOrSignal) ? undefined : optionsOrSignal?.sessionId;
		const storageProvider = resolveOAuthStorageProvider(provider);
		const owner = isAbortSignalOption(optionsOrSignal) ? undefined : optionsOrSignal?.owner;
		const ownerOverride = this.#configOverrideRegistration(storageProvider, owner);
		if (ownerOverride && !ownerOverride.envSourced && ownerOverride.apiKey === apiKey) return false;
		const stored = this.#getStoredCredentials(storageProvider);
		let matched: { id: number; type: AuthCredential["type"]; index: number } | undefined;
		for (let index = 0; index < stored.length; index++) {
			const entry = stored[index];
			if (entry && (await this.#credentialMatchesApiKey(storageProvider, entry.credential, apiKey))) {
				matched = { id: entry.id, type: entry.credential.type, index };
				break;
			}
		}

		if (!matched) {
			await this.reload();
			return false;
		}

		this.#clearSessionCredential(storageProvider, sessionId);
		this.#markCredentialBlocked(
			this.#getProviderTypeKey(storageProvider, matched.type),
			matched.index,
			Date.now() + AuthStorage.#defaultBackoffMs,
			undefined,
			"auth_failure",
		);

		const markSuspect = this.#store.markCredentialSuspect?.bind(this.#store);
		if (markSuspect) {
			await markSuspect(matched.id, { signal });
		} else {
			await this.reload();
		}

		const latestRows = this.#store.listAuthCredentials(storageProvider);
		this.#setStoredCredentials(
			storageProvider,
			latestRows.map(row => ({ id: row.id, credential: row.credential, revision: row.revision })),
		);
		return true;
	}

	/**
	 * Refresh the stored OAuth row whose access token a provider just rejected as
	 * expired or invalid (HTTP 401) even though its recorded expiry is still in the
	 * future. Expiry-driven refresh never fires for such a token, so without this
	 * the same rejected token is resent until its local expiry passes.
	 *
	 * The refresh runs through the normal selection path for this session: the row
	 * lease, peer-rotation adoption, and the replay guard all apply, and a
	 * definitive refresh failure (`invalid_grant`, revoked grant) disables the row
	 * exactly as an expiry-driven refresh failure would. Transient failures only
	 * temp-block it.
	 *
	 * When `options.rejectedCredentialId` is provided, uses that row identity directly,
	 * bypassing apiKey matching. This avoids mismatches with provider-adapted OAuth
	 * request keys that do not reverse-match their stored raw access token. The refresh
	 * proceeds only if the stored row still holds the same access token snapshot.
	 *
	 * Returns `true` when the matched row now holds a different access token.
	 * API-key rows and keys that match no stored OAuth row return `false` without
	 * touching any state.
	 */
	async refreshRejectedOAuthCredential(
		provider: string,
		apiKey: string,
		options: RefreshRejectedOAuthCredentialOptions = {},
	): Promise<boolean> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		let rejected: { id: number; access: string; refresh: string } | undefined;

		// Use the provided credential identity and snapshot if available, avoiding
		// apiKey matching for custom OAuth credentials with provider-adapted keys.
		if (options.rejectedCredentialId) {
			const { id, access } = options.rejectedCredentialId;
			const stored = this.#getStoredCredentials(storageProvider).find(entry => entry.id === id);
			if (stored?.credential.type === "oauth" && stored.credential.access === access) {
				rejected = { id, access, refresh: stored.credential.refresh };
			}
		} else {
			// Fall back to apiKey matching for callers that don't provide credential identity.
			for (const entry of this.#getStoredCredentials(storageProvider)) {
				if (entry.credential.type !== "oauth") continue;
				if (await this.#credentialMatchesApiKey(storageProvider, entry.credential, apiKey)) {
					rejected = { id: entry.id, access: entry.credential.access, refresh: entry.credential.refresh };
					break;
				}
			}
		}
		if (!rejected) return false;

		const { sessionId, ...apiKeyOptions } = options;
		this.#rejectedOAuthAccessTokens.set(rejected.id, rejected.access);
		try {
			this.#markActiveRejectedRefresh(rejected.id);
			await this.#resolveOAuthSelection(storageProvider, sessionId, {
				...apiKeyOptions,
				credentialSelector: { kind: "id", value: String(rejected.id) },
			});
		} catch (error) {
			if (options.signal?.aborted) throw error;
			if (isSqliteError(error)) throw error;
			// Log transient refresh failures at warn level to surface issues above debug.
			// Definitive failures (invalid_grant, revoked) are surfaced through the
			// existing disable event.
			logger.warn("Refresh of a rejected OAuth access token failed", {
				provider: storageProvider,
				credentialId: rejected.id,
				error: scrubHealthReason(error, [
					rejected.access,
					rejected.refresh,
					getAttemptedRefreshToken(error) ?? rejected.refresh,
				]),
			});
		} finally {
			if (this.#rejectedOAuthAccessTokens.get(rejected.id) === rejected.access) {
				this.#rejectedOAuthAccessTokens.delete(rejected.id);
			}
		}
		const current = this.#getStoredCredentials(storageProvider).find(entry => entry.id === rejected.id);
		return current?.credential.type === "oauth" && current.credential.access !== rejected.access;
	}

	// ─── Auth Broker integration ────────────────────────────────────────────

	/**
	 * Build a redacted snapshot of all loaded credentials for the auth-broker
	 * wire. OAuth refresh tokens are replaced with {@link REMOTE_REFRESH_SENTINEL}
	 * so clients never see the actual refresh token.
	 *
	 * Callers must {@link AuthStorage.reload} first when serving a stale snapshot
	 * (the broker server's HTTP handler does this).
	 */
	exportSnapshot(): AuthCredentialSnapshot {
		const entries: AuthCredentialSnapshotEntry[] = [];
		for (const [provider, stored] of this.#data) {
			for (const entry of stored) {
				const credential = entry.credential;
				const redacted = toSnapshotCredential(credential);
				entries.push({
					id: entry.id,
					provider,
					credential: redacted,
					identityKey: resolveCredentialIdentityKey(provider, credential),
					...(entry.revision === undefined ? {} : { revision: entry.revision }),
				});
			}
		}
		return { generation: this.#generation, generatedAt: Date.now(), credentials: entries };
	}

	/**
	 * Refresh the OAuth credential with the given id through a per-credential
	 * single-flight. Concurrent callers for the same row await the same upstream
	 * refresh attempt, which is required for providers that rotate refresh tokens
	 * on every successful refresh. An optional `expectedRevision` allows a
	 * broker request to adopt a fresh row that changed after its snapshot.
	 */
	async refreshCredentialById(
		id: number,
		signal?: AbortSignal,
		mcpClient: MCPOAuthRefreshClient = {},
		expectedRevision?: number,
		rejectedAccessToken?: string,
	): Promise<AuthCredentialSnapshotEntry> {
		const existing = this.#oauthRefreshInFlight.get(id);
		if (existing) {
			if (rejectedAccessToken !== undefined) {
				// The owner may already be dialing, or still waiting for its lease.
				// Keep the intent until the owner settles even if this waiter aborts.
				this.#rejectedOAuthAccessTokens.set(id, rejectedAccessToken);
				this.#markActiveRejectedRefresh(id);
			}
			return raceCredentialRefreshWithSignal(existing, signal);
		}

		const promise = (async () => {
			this.#bumpGeneration("credential-refresh-start");
			if (rejectedAccessToken !== undefined) this.#rejectedOAuthAccessTokens.set(id, rejectedAccessToken);
			try {
				return await this.#forceRefreshCredentialByIdUnshared(id, signal, mcpClient, expectedRevision);
			} catch (error) {
				this.#bumpGeneration("credential-refresh-failure");
				throw error;
			} finally {
				this.#rejectedOAuthAccessTokens.delete(id);
				this.#oauthRefreshInFlight.delete(id);
			}
		})();
		this.#oauthRefreshInFlight.set(id, promise);
		return raceCredentialRefreshWithSignal(promise, signal);
	}

	/**
	 * Force-refresh the OAuth credential with the given id, bypassing the
	 * not-yet-expired guard unless the supplied snapshot revision is stale and
	 * the current row is still fresh. Used by the auth-broker server to honour
	 * `POST /v1/credential/:id/refresh`.
	 *
	 * Returns the redacted snapshot entry for the refreshed row.
	 * Throws when no OAuth credential with that id is loaded.
	 */
	async forceRefreshCredentialById(id: number, signal?: AbortSignal): Promise<AuthCredentialSnapshotEntry> {
		return this.refreshCredentialById(id, signal);
	}

	/** Force-refresh the first OAuth credential stored for a provider. */
	async forceRefreshOAuthCredential(
		provider: string,
		expected: OAuthCredential,
		client: MCPOAuthRefreshClient = {},
		signal?: AbortSignal,
	): Promise<OAuthCredential> {
		const storageProvider = resolveOAuthStorageProvider(provider);
		const target = this.#getStoredCredentials(storageProvider).find(
			entry => entry.credential === expected || authCredentialEquals(entry.credential, expected),
		);
		if (target?.credential.type !== "oauth") {
			throw new Error(`No OAuth credential found for provider=${storageProvider}`);
		}
		const entry = await this.refreshCredentialById(target.id, signal, client);
		if (entry.credential.type !== "oauth") {
			throw new Error(`Credential ${target.id} is not OAuth`);
		}
		return entry.credential;
	}

	async #forceRefreshCredentialByIdUnshared(
		id: number,
		signal?: AbortSignal,
		mcpClient: MCPOAuthRefreshClient = {},
		expectedRevision?: number,
	): Promise<AuthCredentialSnapshotEntry> {
		for (const [provider, entries] of this.#data) {
			const index = entries.findIndex(entry => entry.id === id);
			if (index === -1) continue;
			const target = entries[index];
			if (target.credential.type !== "oauth") {
				throw new Error(`Credential ${id} is not OAuth (provider=${provider}, type=${target.credential.type})`);
			}
			// Pass a clone with expires=0 plus explicit force intent so neither
			// the cached not-yet-expired short-circuit in #refreshOAuthCredential
			// nor the stale-snapshot guard's fresh-row adoption suppresses the
			// requested refresh. A version-preconditioned recovery can still adopt
			// a fresh row that changed after the remote client's snapshot.
			const stale: OAuthCredential = { ...target.credential, expires: 0 };
			let refreshed: RefreshedOAuthCredentials;
			const remoteRefresh = this.#store.refreshMCPOAuthCredential?.bind(this.#store);
			// P4: Gate forced MCP refresh by store ownership, not just method presence.
			// Hybrid stores use ownsOAuthRefresh to claim broker rows and decline local rows.
			// A local MCP-bound credential should reach its local token endpoint, not retain expired tokens.
			const storeOwnsMCPRefresh = remoteRefresh && (this.#store.ownsOAuthRefresh?.(id) ?? !!remoteRefresh);
			if (target.credential.mcpBinding && storeOwnsMCPRefresh) {
				// Remote (broker) stores refresh MCP-bound rows server-side; the
				// server runs the guarded local path against its own row.
				assertMCPOAuthBindingTransportAdmitted(target.credential.mcpBinding);
				const refreshedCredential = await remoteRefresh(id, stale, mcpClient, signal);
				if (
					refreshedCredential.mcpBinding?.resourceOrigin !== target.credential.mcpBinding.resourceOrigin ||
					refreshedCredential.mcpBinding.tokenEndpoint !== target.credential.mcpBinding.tokenEndpoint
				) {
					throw new Error("Refreshed MCP OAuth credential binding mismatch");
				}
				refreshed = refreshedCredential;
			} else if (target.credential.mcpBinding) {
				// Local forced refresh of a bound row dials the unshared path
				// DIRECTLY so the caller's cancellation signal reaches the bound
				// token fetch (documented contract) — while still running the
				// stale-snapshot guard, memo recording, and failure provenance.
				// The outer #oauthRefreshInFlight map already single-flights
				// concurrent public force callers per row.
				assertMCPOAuthBindingTransportAdmitted(target.credential.mcpBinding);
				refreshed = await this.#refreshOAuthCredentialUnshared(
					provider as Provider,
					stale,
					id,
					signal,
					true,
					mcpClient,
				);
			} else {
				// Plain local force refresh routes through the guarded, memoized,
				// single-flighted path: the stale-snapshot guard adopts a
				// peer-rotated row (tokens AND binding) before dispatch, so a
				// forced refresh never replays a rotated token or dials a stale
				// endpoint. The returned authority carries the effective binding.
				refreshed = await this.#refreshOAuthCredential(
					provider as Provider,
					stale,
					id,
					signal,
					true,
					mcpClient,
					expectedRevision,
				);
			}
			const updated: OAuthCredential = {
				type: "oauth",
				access: refreshed.access,
				refresh: refreshed.refresh,
				expires: refreshed.expires,
				accountId: refreshed.accountId ?? target.credential.accountId,
				email: refreshed.email ?? target.credential.email,
				projectId: refreshed.projectId ?? target.credential.projectId,
				enterpriseUrl: refreshed.enterpriseUrl ?? target.credential.enterpriseUrl,
				profileArn: refreshed.profileArn ?? target.credential.profileArn,
				organizationId: refreshed.organizationId ?? target.credential.organizationId,
				organizationName: refreshed.organizationName ?? target.credential.organizationName,
				mcpBinding: refreshed.mcpBinding,
				origin: target.credential.origin,
				dpopKey: refreshed.dpopKey ?? target.credential.dpopKey,
				dpopNonce: refreshed.dpopNonce ?? target.credential.dpopNonce,
			};
			const stored = this.#replaceCredentialAt(provider, index, updated, !refreshed.persistedByLease, id);
			const persisted = this.#store.listAuthCredentials(provider).find(entry => entry.id === id);
			return {
				id,
				provider,
				credential: toSnapshotCredential(stored),
				identityKey: resolveCredentialIdentityKey(provider, stored),
				...(persisted?.revision === undefined ? {} : { revision: persisted.revision }),
			};
		}
		throw new Error(`No credential with id=${id}`);
	}

	/**
	 * Disable the credential with the given id and emit a
	 * {@link CredentialDisabledEvent}. Used by the auth-broker server to honour
	 * `POST /v1/credential/:id/disable`. Returns `false` when no such row exists.
	 * Throws when the store write fails; memory, selectors, and listeners are
	 * updated only after it succeeds. A row a peer already disabled on disk is
	 * left as the peer wrote it and is dropped from memory (returns `true`).
	 */
	disableCredentialById(id: number, disabledCause: string): boolean {
		const cause = normalizeDisabledCause(disabledCause);
		for (const [provider, entries] of this.#data) {
			const index = entries.findIndex(entry => entry.id === id);
			if (index === -1) continue;
			this.#store.deleteAuthCredential(id, cause);
			const next = entries.filter((_value, idx) => idx !== index);
			this.#setStoredCredentials(provider, next);
			this.#clearSelectorsForRemovedCredential(provider, new Set([id]), entries);
			this.#resetProviderAssignments(provider);
			this.#emitCredentialDisabled({ provider, disabledCause: cause });
			return true;
		}
		return false;
	}

	/**
	 * Upsert a credential into the underlying store, refresh the in-memory
	 * snapshot, and return the redacted snapshot entries for the provider.
	 *
	 * Used by the auth-broker server to honour `POST /v1/credential`. The
	 * persistence layer (`SqliteAuthCredentialStore.upsertAuthCredentialForProvider`)
	 * does identity-key matching, so re-uploading the same email/account replaces
	 * the existing row instead of inserting a duplicate.
	 */
	upsertCredential(provider: string, credential: AuthCredential): AuthCredentialSnapshotEntry[] {
		const stored = this.#store.upsertAuthCredentialForProvider(provider, credential);
		this.#setStoredCredentials(
			provider,
			stored.map(entry => ({ id: entry.id, credential: entry.credential, revision: entry.revision })),
		);
		this.#resetProviderAssignments(provider);
		return this.#toSnapshotEntries(provider, stored);
	}

	/**
	 * Describe where the active credential for a provider came from.
	 *
	 * Surfaces four layers, highest precedence first:
	 *   1. Runtime override (`--api-key`).
	 *   2. Config override (`models.yml` `providers.<name>.apiKey` literal pin,
	 *      or an `apiKeyEnv` indirection when no stored api_key credential
	 *      outranks it).
	 *   3. Stored credential (the one this session is currently sticky to, or the
	 *      one round-robin would pick next when no session id is supplied).
	 *   4. Env var / fallback resolver — when no stored credential exists.
	 *
	 * The string is purely informational; consumers must not parse it.
	 */
	describeCredentialSource(
		provider: string,
		sessionId?: string,
		options?: Pick<AuthApiKeyOptions, "owner">,
	): string | undefined {
		provider = resolveOAuthStorageProvider(provider);
		if (this.#runtimeOverrides.has(provider)) {
			return "runtime override (--api-key)";
		}
		const configOverride = this.#configOverrideRegistration(provider, options?.owner);
		if (configOverride) {
			// An `apiKeyEnv` indirection loses to a stored api_key credential
			// (see getApiKey); describe the credential that actually wins.
			const shadowed = this.#getStoredCredentials(provider).some(entry => entry.credential.type === "api_key");
			if (!configOverride.envSourced || !shadowed) {
				return "config override (models.yml)";
			}
		}

		const baseLabel = this.#sourceLabel ?? "local store";
		const stored = this.#getStoredCredentials(provider);
		if (stored.length === 0) {
			if (getEnvApiKey(provider)) return `env ${baseLabel ? `(fallback over ${baseLabel})` : ""}`.trim();
			if (this.#resolveFallback(provider, options?.owner) !== undefined) return `fallback resolver`;
			return undefined;
		}

		const session = sessionId ? this.#sessionLastCredential.get(provider)?.get(sessionId) : undefined;
		// Same selection logic as #selectCredentialByType for "no session" lookups: prefer
		// the type with stored credentials, lean OAuth before api_key. We don't run the
		// full round-robin here because describing the source shouldn't advance the index.
		const preferredType: AuthCredential["type"] =
			session?.type ?? (stored.some(entry => entry.credential.type === "oauth") ? "oauth" : "api_key");
		const typed = stored
			.map((entry, index) => ({ entry, index }))
			.filter(({ entry }) => entry.credential.type === preferredType);
		if (typed.length === 0) return baseLabel;
		const index = session?.index ?? typed[0].index;
		const chosen = stored[index] ?? typed[0].entry;
		const credential = chosen.credential;
		const identity =
			credential.type === "oauth"
				? (formatOAuthIdentityLabel(credential) ?? `cred ${chosen.id}`)
				: `cred ${chosen.id}`;
		return `${baseLabel} · ${preferredType} #${chosen.id} (${identity})`;
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// SqliteAuthCredentialStore
// ─────────────────────────────────────────────────────────────────────────────

/** Row shape for auth_credentials table queries */
type AuthRow = {
	id: number;
	provider: string;
	credential_type: string;
	data: string;
	disabled_cause: string | null;
	identity_key: string | null;
	revision: number;
};

type SerializedCredentialRecord = {
	credentialType: AuthCredential["type"];
	data: string;
	identityKey: string | null;
};

const AUTH_SCHEMA_VERSION = 10;
const SQLITE_NOW_EPOCH = "CAST(strftime('%s','now') AS INTEGER)";
const AUTH_CREDENTIALS_TABLE = "auth_credentials";
const BROKER_LOCAL_CREDENTIALS_TABLE = "auth_broker_local_credentials";
const BROKER_LOCAL_CREDENTIAL_ID_BASE = 1_000_000_000_000;
/** Reserved durable cache slot keeping the broker incarnation for stores without a dedicated allocator. */
const BROKER_INCARNATION_CACHE_KEY = "auth-broker:incarnation";
/**
 * Lifetime of the fallback incarnation slot. A cleared slot allocates a new incarnation, which
 * clients already treat as a replaced broker database, so it can drop stale pins but never apply one.
 */
const BROKER_INCARNATION_TTL_S = 10 * 365 * 24 * 60 * 60;

interface SqliteAuthCredentialStoreOptions {
	/** Isolate broker-unserved fallback credentials from rows a base broker enumerates. */
	credentialTable?: typeof AUTH_CREDENTIALS_TABLE | typeof BROKER_LOCAL_CREDENTIALS_TABLE;
	/** Shared internal view over the owning store's database connection. */
	ownsConnection?: boolean;
	skipSchemaInitialization?: boolean;
}

function normalizeStoredAccountId(accountId: string | null | undefined): string | null {
	const normalized = accountId?.trim();
	return normalized && normalized.length > 0 ? normalized : null;
}

function normalizeStoredEmail(email: string | null | undefined): string | null {
	const normalized = email?.trim().toLowerCase();
	return normalized && normalized.length > 0 ? normalized : null;
}

function normalizeStoredIdentityKey(identityKey: string | null | undefined): string | null {
	const normalized = identityKey?.trim();
	return normalized && normalized.length > 0 ? normalized : null;
}

function serializeCredential(provider: string, credential: AuthCredential): SerializedCredentialRecord | null {
	if (credential.type === "api_key") {
		return {
			credentialType: "api_key",
			data: JSON.stringify({ key: credential.key, origin: credential.origin }),
			identityKey: null,
		};
	}
	if (credential.type === "oauth") {
		const { type: _type, ...rest } = credential;
		return {
			credentialType: "oauth",
			data: JSON.stringify(rest),
			identityKey: resolveCredentialIdentityKey(provider, credential),
		};
	}
	return null;
}

function deserializeCredential(row: AuthRow): AuthCredential | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.data);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	if (row.credential_type === "api_key") {
		const data = parsed as Record<string, unknown>;
		if (typeof data.key === "string") {
			if (data.origin !== undefined && typeof data.origin !== "string") return null;
			return { type: "api_key", key: data.key, ...(data.origin !== undefined && { origin: data.origin }) };
		}
	}
	if (row.credential_type === "oauth") {
		return { type: "oauth", ...(parsed as Record<string, unknown>) } as AuthCredential;
	}
	return null;
}

function normalizeDisabledCause(disabledCause: string): string {
	const normalized = disabledCause
		.replace(/bearer\s+[^\s,;]+/gi, "Bearer [redacted]")
		.replace(/(api[_-]?key|token|secret|authorization)[=:]\s*[^\s,;]+/gi, "$1=[redacted]")
		.replace(/https?:\/\/[^\s?#]+\?[^\s]+/gi, value => value.split("?")[0] ?? "[redacted URL]")
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 240);
	return normalized.length > 0 ? normalized : "disabled";
}

function toStoredAuthCredential(row: AuthRow, credential: AuthCredential): StoredAuthCredential {
	return { id: row.id, provider: row.provider, credential, disabledCause: row.disabled_cause, revision: row.revision };
}

function resolveProviderCredentialIdentityKey(provider: string, identifiers: string[]): string | null {
	const emailIdentifier = identifiers.find(identifier => identifier.startsWith("email:"));
	if ((provider === "openai-codex" || provider === "anthropic") && emailIdentifier) return emailIdentifier;
	const accountIdentifier = identifiers.find(identifier => identifier.startsWith("account:"));
	if (accountIdentifier) return accountIdentifier;
	if (emailIdentifier) return emailIdentifier;
	return null;
}

function resolveCredentialIdentityKey(provider: string, credential: AuthCredential): string | null {
	if (credential.type === "api_key") return null;
	return withOrganizationIdentity(
		resolveProviderCredentialIdentityKey(provider, extractOAuthCredentialIdentifiers(credential)),
		credential,
	);
}

/**
 * Scope an account identity key to the credential's organization. One account
 * (same email) can sign in to several organizations, and each login yields an
 * independent credential with its own plan and limits, so they must not
 * replace or dedupe each other.
 */
function withOrganizationIdentity(identityKey: string | null, credential: OAuthCredential): string | null {
	const organizationId = credential.organizationId?.trim();
	if (!identityKey || !organizationId) return identityKey;
	return `${identityKey}|org:${organizationId}`;
}

function resolveRowCredentialIdentityKey(provider: string, row: AuthRow): string | null {
	const identityKey = normalizeStoredIdentityKey(row.identity_key);
	if (identityKey) return identityKey;
	const credential = deserializeCredential(row);
	return credential?.type === "oauth" ? resolveCredentialIdentityKey(provider, credential) : null;
}

function matchesReplacementCredential(
	provider: string,
	existing: AuthCredential | null,
	existingIdentityKey: string | null,
	incoming: AuthCredential,
): boolean {
	if (!existing || existing.type !== incoming.type) return false;
	if (incoming.type === "api_key") {
		return existing.type === "api_key" && existing.key === incoming.key;
	}
	const incomingIdentityKey = resolveCredentialIdentityKey(provider, incoming);
	return incomingIdentityKey !== null && incomingIdentityKey === existingIdentityKey;
}

function extractOAuthCredentialIdentifiers(credential: OAuthCredential): string[] {
	const identifiers = new Set<string>();
	const accountId = normalizeStoredAccountId(credential.accountId);
	if (accountId) identifiers.add(`account:${accountId}`);
	const email = normalizeStoredEmail(credential.email);
	if (email) identifiers.add(`email:${email}`);
	const profileArn = credential.profileArn?.trim();
	if (profileArn) identifiers.add(`profile:${profileArn}`);
	const accessIdentifiers = extractOAuthTokenIdentifiers(credential.access) ?? [];
	for (const identifier of accessIdentifiers) {
		identifiers.add(identifier);
	}
	const refreshIdentifiers = extractOAuthTokenIdentifiers(credential.refresh) ?? [];
	for (const identifier of refreshIdentifiers) {
		identifiers.add(identifier);
	}
	return [...identifiers];
}

function extractOAuthTokenIdentifiers(token: string | undefined): string[] | undefined {
	if (!token) return undefined;
	const parts = token.split(".");
	if (parts.length !== 3) return undefined;
	try {
		const payload = JSON.parse(
			new TextDecoder("utf-8").decode(Uint8Array.fromBase64(parts[1], { alphabet: "base64url" })),
		) as Record<string, unknown>;
		const identifiers = new Set<string>();
		const directEmail = normalizeStoredEmail(typeof payload.email === "string" ? payload.email : undefined);
		if (directEmail) identifiers.add(`email:${directEmail}`);
		const openAiProfile = payload["https://api.openai.com/profile"];
		if (typeof openAiProfile === "object" && openAiProfile !== null && !Array.isArray(openAiProfile)) {
			const claimEmail = normalizeStoredEmail(
				(openAiProfile as Record<string, unknown>).email as string | undefined,
			);
			if (claimEmail) identifiers.add(`email:${claimEmail}`);
		}
		const openAiAuth = payload["https://api.openai.com/auth"];
		const authClaims =
			typeof openAiAuth === "object" && openAiAuth !== null && !Array.isArray(openAiAuth)
				? (openAiAuth as Record<string, unknown>)
				: undefined;
		const accountId = normalizeStoredAccountId(
			typeof payload.account_id === "string"
				? payload.account_id
				: typeof payload.accountId === "string"
					? payload.accountId
					: typeof payload.user_id === "string"
						? payload.user_id
						: typeof payload.sub === "string"
							? payload.sub
							: typeof authClaims?.chatgpt_account_id === "string"
								? authClaims.chatgpt_account_id
								: undefined,
		);
		if (accountId) identifiers.add(`account:${accountId}`);
		return identifiers.size > 0 ? [...identifiers] : undefined;
	} catch {
		return undefined;
	}
}
/**
 * Default SQLite-backed implementation of {@link AuthCredentialStore}.
 *
 * Used by the pi-ai CLI and as the default store for `AuthStorage.create()`.
 * Also exposes convenience methods (`saveOAuth`, `getOAuth`, `saveApiKey`,
 * `getApiKey`, `listProviders`, `deleteProvider`) that callers can use directly
 * without going through `AuthStorage`.
 */
export interface BrokerLocalRecoveryStateInspection {
	dbExists: boolean;
	hasRecoveryState: boolean;
}

const BROKER_RECOVERY_TABLES = [
	"auth_broker_local_providers",
	"auth_broker_pending_revocations",
	"auth_broker_fallback_intents",
] as const;

/**
 * Read broker fallback/recovery state without creating, opening writable, or
 * otherwise mutating the local SQLite database. A WAL-mode database is inspected
 * through an in-memory copy of its checkpointed main file; uncheckpointed WAL or
 * rollback journals cannot be ruled out safely and fail closed.
 */
export async function inspectBrokerLocalRecoveryState(dbPath: string): Promise<BrokerLocalRecoveryStateInspection> {
	let stat: Awaited<ReturnType<typeof fs.lstat>>;
	try {
		stat = await fs.lstat(dbPath);
	} catch (error) {
		if (isEnoent(error)) return { dbExists: false, hasRecoveryState: false };
		throw error;
	}
	if (!stat.isFile()) {
		throw new Error(`Local auth database path is not a regular file: ${dbPath}`);
	}
	const statSidecar = async (suffix: string): Promise<number> => {
		try {
			return (await fs.stat(`${dbPath}${suffix}`)).size;
		} catch (error) {
			if (isEnoent(error)) return 0;
			throw error;
		}
	};
	const journalBytes = await statSidecar("-journal");
	if (journalBytes > 0) {
		throw new Error(
			"Local auth database has an uncheckpointed journal file; refusing to guess broker recovery state",
		);
	}
	const inspectDb = (db: Database): BrokerLocalRecoveryStateInspection => {
		const tables = new Set(
			db
				.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
				.all()
				.map(row => row.name),
		);
		for (const table of BROKER_RECOVERY_TABLES) {
			if (!tables.has(table)) continue;
			const present = db.query(`SELECT 1 AS present FROM "${table}" LIMIT 1`).get();
			if (present) return { dbExists: true, hasRecoveryState: true };
		}
		return { dbExists: true, hasRecoveryState: false };
	};
	const walBytes = await statSidecar("-wal");
	if (walBytes > 0) {
		// A live writer keeps committed frames in WAL. Read them through a read-only
		// connection only when the existing shared-memory index is present; otherwise
		// opening would mutate the directory or cannot safely prove the state.
		const shmBytes = await statSidecar("-shm");
		if (shmBytes === 0) {
			throw new Error(
				"Local auth database has WAL frames without shared-memory state; cannot safely inspect broker recovery state",
			);
		}
		let db: Database;
		try {
			db = new Database(dbPath, { readonly: true });
		} catch (error) {
			throw new Error(`Cannot inspect local auth database read-only: ${dbPath}`, { cause: error });
		}
		try {
			return inspectDb(db);
		} finally {
			db.close();
		}
	}
	const bytes = await fs.readFile(dbPath);
	if (bytes.length === 0) return { dbExists: true, hasRecoveryState: false };
	if (bytes.length < 100 || bytes.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000") {
		throw new Error(`Local auth database is not a valid SQLite database: ${dbPath}`);
	}
	const copy = Buffer.from(bytes);
	// WAL-mode main files can be deserialized as an immutable rollback-format image
	// once no WAL frames remain; normalize the read/write version bytes in memory.
	if (copy[18] === 2) copy[18] = 1;
	if (copy[19] === 2) copy[19] = 1;
	let db: Database;
	try {
		db = Database.deserialize(copy, { readonly: true });
	} catch (error) {
		throw new Error(`Cannot inspect local auth database read-only: ${dbPath}`, { cause: error });
	}
	try {
		return inspectDb(db);
	} finally {
		db.close();
	}
}

export class SqliteAuthCredentialStore implements AuthCredentialStore {
	#db: Database;
	#credentialTable: typeof AUTH_CREDENTIALS_TABLE | typeof BROKER_LOCAL_CREDENTIALS_TABLE;
	#ownsConnection: boolean;
	#brokerLocalView?: SqliteAuthCredentialStore;
	#ownedStatements: Statement[] = [];
	#listActiveStmt: Statement;
	#listActiveByProviderStmt: Statement;
	#listAllStmt: Statement;
	#listAllByProviderStmt: Statement;
	#listDisabledByProviderStmt: Statement;
	#insertStmt: Statement;
	#updateStmt: Statement;
	#deleteStmt: Statement;
	#deleteIfMatchesStmt: Statement;
	#deleteIfRevisionStmt: Statement;
	#deleteByProviderStmt: Statement;
	#hardDeleteStmt: Statement;
	#getCacheStmt: Statement;
	#getCacheIncludingExpiredStmt: Statement;
	#upsertCacheStmt: Statement;
	#claimUsageFetchLeaseStmt: Statement;
	#releaseUsageFetchLeaseStmt: Statement;
	#deleteCachePrefixStmt: Statement;
	#deleteExpiredCacheStmt: Statement;
	#closed = false;

	constructor(db: Database, options: SqliteAuthCredentialStoreOptions = {}) {
		this.#db = db;
		this.#credentialTable = options.credentialTable ?? AUTH_CREDENTIALS_TABLE;
		this.#ownsConnection = options.ownsConnection ?? true;
		if (!options.skipSchemaInitialization) this.#initializeSchema();
		const table = this.#credentialTable;
		this.#listActiveStmt = this.#prepareOwnedStatement(
			`SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM ${table} WHERE disabled_cause IS NULL ORDER BY id ASC`,
		);
		this.#listActiveByProviderStmt = this.#prepareOwnedStatement(
			`SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM ${table} WHERE provider = ? AND disabled_cause IS NULL ORDER BY id ASC`,
		);
		this.#listAllStmt = this.#prepareOwnedStatement(
			`SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM ${table} ORDER BY id ASC`,
		);
		this.#listAllByProviderStmt = this.#prepareOwnedStatement(
			`SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM ${table} WHERE provider = ? ORDER BY id ASC`,
		);
		this.#listDisabledByProviderStmt = this.#prepareOwnedStatement(
			`SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM ${table} WHERE provider = ? AND disabled_cause IS NOT NULL ORDER BY id ASC`,
		);
		this.#insertStmt = this.#prepareOwnedStatement(
			`INSERT INTO ${table} (provider, credential_type, data, identity_key, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ${SQLITE_NOW_EPOCH}, ${SQLITE_NOW_EPOCH}) RETURNING id`,
		);
		this.#updateStmt = this.#prepareOwnedStatement(
			`UPDATE ${table} SET credential_type = ?, data = ?, identity_key = ?, revision = revision + 1, updated_at = ${SQLITE_NOW_EPOCH} WHERE id = ?`,
		);
		this.#deleteStmt = this.#prepareOwnedStatement(
			`UPDATE ${table} SET disabled_cause = ?, revision = revision + 1, updated_at = ${SQLITE_NOW_EPOCH} WHERE id = ? AND disabled_cause IS NULL`,
		);
		this.#deleteIfMatchesStmt = this.#prepareOwnedStatement(
			`UPDATE ${table} SET disabled_cause = ?, revision = revision + 1, updated_at = ${SQLITE_NOW_EPOCH} WHERE id = ? AND data = ? AND disabled_cause IS NULL`,
		);
		this.#deleteIfRevisionStmt = this.#prepareOwnedStatement(
			`UPDATE ${table} SET disabled_cause = ?, revision = revision + 1, updated_at = ${SQLITE_NOW_EPOCH} WHERE id = ? AND revision = ? AND disabled_cause IS NULL`,
		);
		this.#deleteByProviderStmt = this.#prepareOwnedStatement(
			`UPDATE ${table} SET disabled_cause = ?, revision = revision + 1, updated_at = ${SQLITE_NOW_EPOCH} WHERE provider = ? AND disabled_cause IS NULL`,
		);
		this.#hardDeleteStmt = this.#prepareOwnedStatement(`DELETE FROM ${table} WHERE id = ?`);
		this.#getCacheStmt = this.#prepareOwnedStatement(
			`SELECT value FROM cache WHERE key = ? AND expires_at > ${SQLITE_NOW_EPOCH}`,
		);
		this.#getCacheIncludingExpiredStmt = this.#prepareOwnedStatement("SELECT value FROM cache WHERE key = ?");
		this.#upsertCacheStmt = this.#prepareOwnedStatement(
			"INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at",
		);
		this.#claimUsageFetchLeaseStmt = this.#prepareOwnedStatement(
			"INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at WHERE cache.expires_at <= ?",
		);
		this.#releaseUsageFetchLeaseStmt = this.#prepareOwnedStatement("DELETE FROM cache WHERE key = ? AND value = ?");
		this.#deleteCachePrefixStmt = this.#prepareOwnedStatement("DELETE FROM cache WHERE substr(key, 1, ?) = ?");
		this.#deleteExpiredCacheStmt = this.#prepareOwnedStatement(
			`DELETE FROM cache WHERE expires_at <= ${SQLITE_NOW_EPOCH}`,
		);
	}

	#brokerLocalStore(): SqliteAuthCredentialStore {
		if (this.#credentialTable === BROKER_LOCAL_CREDENTIALS_TABLE) return this;
		if (!this.#brokerLocalView) {
			this.#brokerLocalView = new SqliteAuthCredentialStore(this.#db, {
				credentialTable: BROKER_LOCAL_CREDENTIALS_TABLE,
				ownsConnection: false,
				skipSchemaInitialization: true,
			});
		}
		return this.#brokerLocalView;
	}

	/** Only persisted broker-local markers reserve qualified provider names; arbitrary custom IDs keep their colon. */
	#isBrokerQualifiedProvider(provider: string): boolean {
		if (!provider.includes(":")) return false;
		return this.#withStatement(
			`SELECT 1 AS present FROM auth_broker_local_providers WHERE broker_authority || ':' || provider = ?1
			 UNION ALL
			 SELECT 1 AS present FROM auth_broker_local_provider_scopes WHERE broker_authority || ':' || provider = ?1
			 LIMIT 1`,
			statement => statement.get(provider) !== null,
		);
	}

	#routeProviderStore(provider: string): SqliteAuthCredentialStore {
		if (this.#credentialTable !== AUTH_CREDENTIALS_TABLE) return this;
		return this.#isBrokerQualifiedProvider(provider) ? this.#brokerLocalStore() : this;
	}

	#routeIdStore(id: number): SqliteAuthCredentialStore {
		if (this.#credentialTable !== AUTH_CREDENTIALS_TABLE) return this;
		const local = this.#brokerLocalStore();
		const exists = this.#withStatement(
			`SELECT 1 AS present FROM ${BROKER_LOCAL_CREDENTIALS_TABLE} WHERE id = ? LIMIT 1`,
			statement => statement.get(id) !== null,
		);
		return exists ? local : this;
	}

	#credentialTableForProvider(provider: string): string {
		if (this.#credentialTable !== AUTH_CREDENTIALS_TABLE) return this.#credentialTable;
		return this.#isBrokerQualifiedProvider(provider) ? BROKER_LOCAL_CREDENTIALS_TABLE : AUTH_CREDENTIALS_TABLE;
	}

	#prepareOwnedStatement(sql: string): Statement {
		const statement = this.#db.prepare(sql);
		this.#ownedStatements.push(statement);
		return statement;
	}

	#withStatement<T>(sql: string, use: (statement: Statement) => T): T {
		const statement = this.#db.prepare(sql);
		let result!: T;
		let operationFailed = false;
		let operationError: unknown;
		try {
			result = use(statement);
		} catch (error) {
			operationFailed = true;
			operationError = error;
		}

		try {
			statement.finalize();
		} catch (finalizeError) {
			if (operationFailed) {
				throw new AggregateError(
					[operationError, finalizeError],
					"SQLite statement operation and finalization failed",
					{ cause: operationError },
				);
			}
			throw finalizeError;
		}
		if (operationFailed) throw operationError;
		return result;
	}

	static async open(dbPath: string = getAgentDbPath()): Promise<SqliteAuthCredentialStore> {
		const dir = path.dirname(dbPath);
		const dirExists = await fs
			.stat(dir)
			.then(s => s.isDirectory())
			.catch(() => false);
		if (!dirExists) {
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		}

		const db = new Database(dbPath);
		try {
			await fs.chmod(dbPath, 0o600);
		} catch {
			// Ignore chmod failures (e.g., Windows)
		}

		try {
			return new SqliteAuthCredentialStore(db);
		} catch (error) {
			// Schema setup failed (e.g. a read-only database): release the handle so the
			// file is not left open for the rest of the process.
			db.close();
			throw error;
		}
	}

	#isSchemaCurrent(): boolean {
		const objects = this.#withStatement(
			"SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')",
			statement => statement.all() as Array<{ type: string; name: string }>,
		);
		const present = new Set<string>();
		for (const row of objects) {
			present.add(`${row.type}:${row.name}`);
		}
		const requiredObjects = [
			"table:auth_schema_version",
			"table:cache",
			"table:oauth_refresh_leases",
			"table:auth_broker_local_providers",
			"table:auth_broker_local_provider_scopes",
			"table:auth_broker_incarnation",
			"table:auth_broker_local_credentials",
			"table:auth_broker_pending_revocations",
			"table:auth_broker_fallback_intents",
			"table:auth_broker_fallback_pin_reconciliations",
			"table:oauth_rejected_refresh_attempts",
			"table:auth_credentials",
			"index:idx_cache_expires",
			"index:idx_oauth_refresh_leases_expires",
			"index:idx_auth_broker_local_credentials_provider",
			"index:idx_auth_broker_local_credentials_identity",
			"index:idx_auth_broker_pending_revocations_authority",
			"index:idx_auth_broker_fallback_intents_authority",
			"index:idx_auth_broker_fallback_pin_reconciliations_authority",
			"index:idx_auth_provider",
			"index:idx_auth_provider_identity",
			"trigger:reject_indeterminate_oauth_lease_insert",
			"trigger:reject_indeterminate_oauth_lease_update",
			"trigger:retire_oauth_rejected_refresh_attempt_on_complete",
			"trigger:retire_oauth_rejected_refresh_attempt_on_complete_local",
		];
		for (const required of requiredObjects) {
			if (!present.has(required)) return false;
		}
		if (this.#readAuthSchemaVersion() !== AUTH_SCHEMA_VERSION) return false;
		const localSeq = this.#withStatement(
			`SELECT seq FROM sqlite_sequence WHERE name = '${BROKER_LOCAL_CREDENTIALS_TABLE}'`,
			statement => {
				const row = statement.get() as { seq?: number } | undefined;
				return typeof row?.seq === "number" ? row.seq : null;
			},
		);
		if (localSeq === null || localSeq < BROKER_LOCAL_CREDENTIAL_ID_BASE) return false;
		const missingIdentityKey = this.#withStatement(
			"SELECT 1 AS present FROM auth_credentials WHERE identity_key IS NULL LIMIT 1",
			statement => (statement.get() as { present?: number } | undefined)?.present === 1,
		);
		if (missingIdentityKey) return false;
		const missingBrokerScope = this.#withStatement(
			`SELECT 1 AS present FROM auth_broker_local_providers p
			 WHERE NOT EXISTS (
				SELECT 1 FROM auth_broker_local_provider_scopes s
				WHERE s.broker_authority = p.broker_authority AND s.provider = p.provider
			 )
			 LIMIT 1`,
			statement => (statement.get() as { present?: number } | undefined)?.present === 1,
		);
		return !missingBrokerScope;
	}

	#initializeSchema(): void {
		// Apply busy_timeout FIRST: `PRAGMA journal_mode=WAL` needs a brief
		// exclusive lock, and without an active busy_timeout a concurrent writer
		// makes it fail immediately with SQLITE_BUSY (deterministic on Windows,
		// where file locks are mandatory).
		this.#db.run("PRAGMA busy_timeout=5000");
		this.#db.run("PRAGMA journal_mode=WAL");
		this.#db.run("PRAGMA synchronous=NORMAL");

		if (this.#isSchemaCurrent()) {
			// Verify the database file itself is writable before returning early so
			// read-only database files fail closed on open with SQLITE_READONLY.
			this.#db.run("UPDATE auth_schema_version SET version = version WHERE id = 1");
			return;
		}

		// Wrap all schema DDL, migrations, seeds, and backfills in a single
		// IMMEDIATE transaction so initialization/migration performs one fsync
		// instead of one per statement and serializes concurrent openers.
		const initializeInTransaction = this.#db.transaction(() => {
			this.#db.run(`
				CREATE TABLE IF NOT EXISTS auth_schema_version (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					version INTEGER NOT NULL
				);
				CREATE TABLE IF NOT EXISTS cache (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL,
					expires_at INTEGER NOT NULL
				);
				CREATE INDEX IF NOT EXISTS idx_cache_expires ON cache(expires_at);
				CREATE TABLE IF NOT EXISTS oauth_refresh_leases (
					credential_id INTEGER PRIMARY KEY,
					owner TEXT NOT NULL,
					token_fingerprint TEXT NOT NULL,
					expires_at INTEGER NOT NULL
				);
				CREATE INDEX IF NOT EXISTS idx_oauth_refresh_leases_expires ON oauth_refresh_leases(expires_at);
				CREATE TABLE IF NOT EXISTS auth_broker_local_providers (
					broker_authority TEXT NOT NULL,
					provider TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					PRIMARY KEY (broker_authority, provider)
				);
				CREATE TABLE IF NOT EXISTS auth_broker_local_provider_scopes (
					broker_authority TEXT NOT NULL,
					provider TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					PRIMARY KEY (broker_authority, provider)
				);
				CREATE TABLE IF NOT EXISTS auth_broker_incarnation (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					incarnation TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
				CREATE TABLE IF NOT EXISTS auth_broker_local_credentials (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					provider TEXT NOT NULL,
					credential_type TEXT NOT NULL,
					data TEXT NOT NULL,
					disabled_cause TEXT DEFAULT NULL,
					identity_key TEXT DEFAULT NULL,
					revision INTEGER NOT NULL DEFAULT 1,
					created_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH}),
					updated_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
				);
				CREATE INDEX IF NOT EXISTS idx_auth_broker_local_credentials_provider ON auth_broker_local_credentials(provider);
				CREATE INDEX IF NOT EXISTS idx_auth_broker_local_credentials_identity ON auth_broker_local_credentials(provider, identity_key) WHERE identity_key IS NOT NULL;
				CREATE TABLE IF NOT EXISTS auth_broker_pending_revocations (
					broker_authority TEXT NOT NULL,
					provider TEXT NOT NULL,
					broker_credential_id INTEGER NOT NULL,
					created_at INTEGER NOT NULL,
					PRIMARY KEY (broker_authority, provider, broker_credential_id)
				);
				CREATE INDEX IF NOT EXISTS idx_auth_broker_pending_revocations_authority ON auth_broker_pending_revocations(broker_authority);
				CREATE TABLE IF NOT EXISTS auth_broker_fallback_intents (
					broker_authority TEXT NOT NULL,
					provider TEXT NOT NULL,
					owner TEXT,
					mode TEXT NOT NULL CHECK (mode IN ('upsert', 'replace')),
					credentials_json TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					PRIMARY KEY (broker_authority, provider)
				);
				CREATE INDEX IF NOT EXISTS idx_auth_broker_fallback_intents_authority ON auth_broker_fallback_intents(broker_authority);
				CREATE TABLE IF NOT EXISTS auth_broker_fallback_pin_reconciliations (
					broker_authority TEXT NOT NULL,
					provider TEXT NOT NULL,
					broker_credential_id INTEGER NOT NULL,
					broker_incarnation TEXT NOT NULL,
					selector_kind TEXT NOT NULL CHECK (selector_kind IN ('email', 'account', 'org')),
					selector_value TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					PRIMARY KEY (broker_authority, provider, broker_credential_id, broker_incarnation)
				);
				CREATE INDEX IF NOT EXISTS idx_auth_broker_fallback_pin_reconciliations_authority ON auth_broker_fallback_pin_reconciliations(broker_authority);
				CREATE TABLE IF NOT EXISTS oauth_rejected_refresh_attempts (
					credential_id INTEGER PRIMARY KEY,
					token_fingerprint TEXT NOT NULL
				);
				-- Enforce the fence for already-running base-version SQLite claimers,
				-- which do not read the marker. Known-outcome completion needs no lease write.
				CREATE TRIGGER IF NOT EXISTS reject_indeterminate_oauth_lease_insert
				BEFORE INSERT ON oauth_refresh_leases
				WHEN EXISTS (SELECT 1 FROM oauth_rejected_refresh_attempts
					WHERE credential_id = NEW.credential_id AND token_fingerprint = NEW.token_fingerprint)
				BEGIN
					SELECT RAISE(ABORT, 'OAuth refresh outcome is indeterminate; sign in again before reusing this credential');
				END;
				CREATE TRIGGER IF NOT EXISTS reject_indeterminate_oauth_lease_update
				BEFORE UPDATE ON oauth_refresh_leases
				WHEN (NEW.expires_at > OLD.expires_at OR NEW.owner != OLD.owner OR NEW.token_fingerprint != OLD.token_fingerprint)
				AND EXISTS (SELECT 1 FROM oauth_rejected_refresh_attempts
					WHERE credential_id = NEW.credential_id AND token_fingerprint = NEW.token_fingerprint)
				BEGIN
					SELECT RAISE(ABORT, 'OAuth refresh outcome is indeterminate; sign in again before reusing this credential');
				END;
			`);
			this.#seedBrokerLocalCredentialSequence();

			if (!this.#authCredentialsTableExists()) {
				this.#createAuthCredentialsTable();
				this.#createOAuthRefreshCompletionTrigger();
				this.#writeAuthSchemaVersion(AUTH_SCHEMA_VERSION);
				// No key here can predate origins, so an originless one is never a legacy row.
				this.#db.run("INSERT OR REPLACE INTO cache(key, value, expires_at) VALUES (?, '1', ?)", [
					LEGACY_ORIGIN_MIGRATION_CACHE_KEY,
					Math.floor(Date.now() / 1000) + ORIGIN_QUARANTINE_TTL_SECONDS,
				]);
				return;
			}

			const schemaVersion = this.#readAuthSchemaVersion() ?? this.#inferAuthSchemaVersion();
			const shouldWriteSchemaVersion = schemaVersion <= AUTH_SCHEMA_VERSION;
			if (schemaVersion > AUTH_SCHEMA_VERSION) {
				logger.warn("SqliteAuthCredentialStore schema version mismatch", {
					current: schemaVersion,
					expected: AUTH_SCHEMA_VERSION,
				});
			} else if (schemaVersion < AUTH_SCHEMA_VERSION) {
				this.#migrateAuthSchema(schemaVersion);
			}

			this.#createAuthCredentialIndexes();
			this.#createOAuthRefreshCompletionTrigger();
			this.#backfillCredentialIdentityKeys();
			this.#backfillBrokerLocalProviderScopes();
			if (shouldWriteSchemaVersion) {
				this.#writeAuthSchemaVersion(AUTH_SCHEMA_VERSION);
			}
		});
		initializeInTransaction.immediate();
	}

	#authCredentialsTableExists(): boolean {
		return this.#withStatement(
			"SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'auth_credentials'",
			statement => {
				const row = statement.get() as { present?: number } | undefined;
				return row?.present === 1;
			},
		);
	}

	#readAuthSchemaVersion(): number | null {
		return this.#withStatement("SELECT version FROM auth_schema_version WHERE id = 1", statement => {
			const row = statement.get() as { version?: number } | undefined;
			return typeof row?.version === "number" ? row.version : null;
		});
	}

	#writeAuthSchemaVersion(version: number): void {
		this.#withStatement("INSERT OR REPLACE INTO auth_schema_version(id, version) VALUES (1, ?)", statement => {
			statement.run(version);
		});
	}

	#inferAuthSchemaVersion(): number {
		return this.#withStatement("PRAGMA table_info(auth_credentials)", statement => {
			const cols = statement.all() as Array<{ name?: string }>;
			const hasDisabledCause = cols.some(column => column.name === "disabled_cause");
			const hasIdentityKey = cols.some(column => column.name === "identity_key");
			const hasAccountId = cols.some(column => column.name === "account_id");
			const hasEmail = cols.some(column => column.name === "email");
			if (hasIdentityKey) return 3;
			if (hasAccountId || hasEmail) return 2;
			if (hasDisabledCause) return 1;
			return 0;
		});
	}

	#createAuthCredentialsTable(): void {
		this.#db.run(`
			CREATE TABLE IF NOT EXISTS auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				revision INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH}),
				updated_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
			);
		`);
		this.#createAuthCredentialIndexes();
	}

	#createOAuthRefreshCompletionTrigger(): void {
		// Base-version owners complete a refresh by updating auth_credentials and
		// deleting their lease in one transaction. That update is a known success,
		// so retire the matching marker even when the refresh token is unchanged.
		// Uncertain releases only delete the lease and keep the marker for the fence.
		for (const [tableName, triggerSuffix] of [
			[AUTH_CREDENTIALS_TABLE, ""],
			[BROKER_LOCAL_CREDENTIALS_TABLE, "_local"],
		] as const) {
			this.#db.run(`
				CREATE TRIGGER IF NOT EXISTS retire_oauth_rejected_refresh_attempt_on_complete${triggerSuffix}
				AFTER UPDATE OF data ON ${tableName}
				WHEN NEW.credential_type = 'oauth'
					AND EXISTS (
						SELECT 1 FROM oauth_refresh_leases l
						JOIN oauth_rejected_refresh_attempts m
							ON m.credential_id = l.credential_id
							AND m.token_fingerprint = l.token_fingerprint
						WHERE l.credential_id = NEW.id
					)
					AND CASE
						WHEN json_valid(OLD.data) AND json_valid(NEW.data) THEN (
							json_extract(OLD.data, '$.access') IS NOT json_extract(NEW.data, '$.access')
							OR json_extract(OLD.data, '$.refresh') IS NOT json_extract(NEW.data, '$.refresh')
							OR json_extract(OLD.data, '$.expires') IS NOT json_extract(NEW.data, '$.expires')
						)
						ELSE 0
					END
				BEGIN
					DELETE FROM oauth_rejected_refresh_attempts
					WHERE credential_id = NEW.id
						AND token_fingerprint = (
							SELECT token_fingerprint FROM oauth_refresh_leases WHERE credential_id = NEW.id
						);
				END;
			`);
		}
	}

	#createAuthCredentialIndexes(): void {
		this.#db.run(`
			CREATE INDEX IF NOT EXISTS idx_auth_provider ON auth_credentials(provider);
			CREATE INDEX IF NOT EXISTS idx_auth_provider_identity ON auth_credentials(provider, identity_key) WHERE identity_key IS NOT NULL;
		`);
	}

	#migrateAuthSchema(fromVersion: number): void {
		if (fromVersion < 1) {
			this.#migrateAuthSchemaV0ToV1();
		}
		if (fromVersion < 3) {
			this.#migrateAuthSchemaV1OrV2ToV3();
		}
		if (fromVersion < 4) {
			this.#migrateAuthSchemaV3ToV4();
		}
		if (fromVersion < 5) {
			this.#migrateAuthSchemaV4ToV5();
		}
		if (fromVersion < 6) {
			this.#migrateAuthSchemaV5ToV6();
		}
		if (fromVersion < 7) {
			this.#migrateAuthSchemaV6ToV7();
		}
		if (fromVersion < 8) {
			this.withWriteLock(() => {
				const columns = this.#db
					.query<{ name: string }, []>("PRAGMA table_info(auth_broker_fallback_intents)")
					.all();
				if (!columns.some(column => column.name === "owner")) {
					this.#db.run("ALTER TABLE auth_broker_fallback_intents ADD COLUMN owner TEXT");
				}
			});
		}
		if (fromVersion < 9) {
			this.#migrateAuthSchemaV8ToV9();
		}
		if (fromVersion < 10) {
			this.#migrateAuthSchemaV9ToV10();
		}
	}

	#seedBrokerLocalCredentialSequence(): void {
		this.#db.run(
			`INSERT OR IGNORE INTO sqlite_sequence (name, seq) SELECT '${BROKER_LOCAL_CREDENTIALS_TABLE}', ${BROKER_LOCAL_CREDENTIAL_ID_BASE} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = '${BROKER_LOCAL_CREDENTIALS_TABLE}')`,
		);
		this.#db.run(
			`UPDATE sqlite_sequence SET seq = MAX(seq, ${BROKER_LOCAL_CREDENTIAL_ID_BASE}) WHERE name = '${BROKER_LOCAL_CREDENTIALS_TABLE}'`,
		);
	}

	/** Move broker-local fallback credential rows out of the shared auth_credentials table. */
	#migrateAuthSchemaV9ToV10(): void {
		const migrate = this.#db.transaction(() => {
			const rows = this.#db
				.query<AuthRow & { created_at: number; updated_at: number }, []>(
					`SELECT c.id, c.provider, c.credential_type, c.data, c.disabled_cause, c.identity_key, c.revision, c.created_at, c.updated_at
					 FROM auth_credentials c
					 WHERE EXISTS (SELECT 1 FROM auth_broker_local_provider_scopes s WHERE s.broker_authority || ':' || s.provider = c.provider)
					    OR EXISTS (SELECT 1 FROM auth_broker_local_providers p WHERE p.broker_authority || ':' || p.provider = c.provider)`,
				)
				.all();
			for (const row of rows) {
				this.#db
					.query(
						`INSERT OR REPLACE INTO auth_broker_local_credentials
						 (id, provider, credential_type, data, disabled_cause, identity_key, revision, created_at, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						row.id,
						row.provider,
						row.credential_type,
						row.data,
						row.disabled_cause,
						row.identity_key,
						row.revision,
						row.created_at,
						row.updated_at,
					);
				this.#db.query("DELETE FROM auth_credentials WHERE id = ?").run(row.id);
			}
		});
		migrate.immediate();
		this.#seedBrokerLocalCredentialSequence();
	}

	#migrateAuthSchemaV8ToV9(): void {
		this.#db
			.transaction(() => {
				const tableExists = this.#withStatement(
					"SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'auth_broker_fallback_pin_reconciliations'",
					statement => statement.get() as { present?: number } | undefined,
				);
				if (!tableExists) return;
				const columns = this.#withStatement(
					"PRAGMA table_info(auth_broker_fallback_pin_reconciliations)",
					statement => statement.all() as Array<{ name?: string }>,
				);
				if (columns.some(column => column.name === "broker_incarnation")) return;
				this.#db.run(
					"ALTER TABLE auth_broker_fallback_pin_reconciliations RENAME TO auth_broker_fallback_pin_reconciliations_v8",
				);
				this.#db.run(`
				CREATE TABLE auth_broker_fallback_pin_reconciliations (
					broker_authority TEXT NOT NULL,
					provider TEXT NOT NULL,
					broker_credential_id INTEGER NOT NULL,
					broker_incarnation TEXT NOT NULL,
					selector_kind TEXT NOT NULL CHECK (selector_kind IN ('email', 'account', 'org')),
					selector_value TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					PRIMARY KEY (broker_authority, provider, broker_credential_id, broker_incarnation)
				);
			`);
				// Legacy mappings have no durable broker-incarnation provenance; fail closed.
				this.#db.run("DROP TABLE auth_broker_fallback_pin_reconciliations_v8");
				this.#db.run(
					"CREATE INDEX IF NOT EXISTS idx_auth_broker_fallback_pin_reconciliations_authority ON auth_broker_fallback_pin_reconciliations(broker_authority)",
				);
			})
			.immediate();
	}

	#backfillBrokerLocalProviderScopes(): void {
		this.#db.run(`
			INSERT OR IGNORE INTO auth_broker_local_provider_scopes (broker_authority, provider, created_at)
			SELECT broker_authority, provider, created_at FROM auth_broker_local_providers
		`);
	}

	#migrateAuthSchemaV0ToV1(): void {
		const migrate = this.#db.transaction(() => {
			const v0Cols = this.#withStatement(
				"PRAGMA table_info(auth_credentials)",
				statement => statement.all() as Array<{ name?: string }>,
			);
			const hasDisabled = v0Cols.some(col => col.name === "disabled");

			this.#db.run("ALTER TABLE auth_credentials RENAME TO auth_credentials_v0");
			this.#db.run(`
				CREATE TABLE auth_credentials (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					provider TEXT NOT NULL,
					credential_type TEXT NOT NULL,
					data TEXT NOT NULL,
					disabled_cause TEXT DEFAULT NULL,
					created_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH}),
					updated_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
				);
			`);
			this.#db.run(`
				INSERT INTO auth_credentials (id, provider, credential_type, data, disabled_cause, created_at, updated_at)
				SELECT
					id,
					provider,
					credential_type,
					data,
					${hasDisabled ? "CASE WHEN disabled = 1 THEN 'disabled' ELSE NULL END" : "NULL"},
					created_at,
					updated_at
				FROM auth_credentials_v0
			`);
			this.#db.run("DROP TABLE auth_credentials_v0");
		});
		migrate.immediate();
	}

	#migrateAuthSchemaV1OrV2ToV3(): void {
		const migrate = this.#db.transaction(() => {
			this.#db.run("ALTER TABLE auth_credentials RENAME TO auth_credentials_legacy");
			this.#createAuthCredentialsTable();
			this.#db.run(`
				INSERT INTO auth_credentials (id, provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at)
				SELECT
					id,
					provider,
					credential_type,
					data,
					disabled_cause,
					NULL,
					created_at,
					updated_at
				FROM auth_credentials_legacy
			`);
			this.#db.run("DROP TABLE auth_credentials_legacy");
		});
		migrate.immediate();
	}

	#migrateAuthSchemaV3ToV4(): void {
		const migrate = this.#db.transaction(() => {
			this.#db.run("ALTER TABLE auth_credentials RENAME TO auth_credentials_v3");
			this.#createAuthCredentialsTable();
			this.#db.run(`
				INSERT INTO auth_credentials (id, provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at)
				SELECT
					id,
					provider,
					credential_type,
					data,
					disabled_cause,
					identity_key,
					created_at,
					updated_at
				FROM auth_credentials_v3
			`);
			this.#db.run("DROP TABLE auth_credentials_v3");
		});
		migrate.immediate();
	}
	#migrateAuthSchemaV4ToV5(): void {
		const columns = this.#withStatement(
			"PRAGMA table_info(auth_credentials)",
			statement => statement.all() as Array<{ name?: string }>,
		);
		if (columns.some(column => column.name === "revision")) return;
		this.#db.run("ALTER TABLE auth_credentials ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
	}

	#migrateAuthSchemaV5ToV6(): void {
		try {
			const migrate = this.#db.transaction(() => {
				// Check if auth_broker_local_providers exists
				const tableExists = this.#withStatement(
					"SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_broker_local_providers'",
					statement => statement.get() as { [key: string]: number } | undefined,
				);

				if (!tableExists) {
					// Table doesn't exist yet, nothing to migrate
					return;
				}

				// Check if the table has the new schema (with broker_authority column)
				const columns = this.#withStatement(
					"PRAGMA table_info(auth_broker_local_providers)",
					statement => statement.all() as Array<{ name?: string }>,
				);
				const hasBrokerAuthority = columns.some(col => col.name === "broker_authority");

				if (hasBrokerAuthority) {
					// Schema is already up to date
					return;
				}

				// Schema is old (provider PK without broker_authority), need to migrate
				// Rename old table and create new one with correct schema
				this.#db.run("ALTER TABLE auth_broker_local_providers RENAME TO auth_broker_local_providers_v5");
				this.#db.run(`
				CREATE TABLE auth_broker_local_providers (
					broker_authority TEXT NOT NULL,
					provider TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					PRIMARY KEY (broker_authority, provider)
				)
			`);

				// Migrate old markers with a legacy authority value that hybrid stores can recognize
				const legacyAuthority = "legacy-default";
				this.#db.run(`
				INSERT INTO auth_broker_local_providers (broker_authority, provider, created_at)
				SELECT '${legacyAuthority}', provider, created_at FROM auth_broker_local_providers_v5
				WHERE TRUE
				ON CONFLICT DO NOTHING
			`);

				// Drop the old table now that migration is complete
				this.#db.run("DROP TABLE auth_broker_local_providers_v5");

				// Also check if auth_broker_pending_revocations needs migration
				const pendingRevTableExists = this.#withStatement(
					"SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_broker_pending_revocations'",
					statement => statement.get() as { [key: string]: number } | undefined,
				);

				if (!pendingRevTableExists) {
					// Create the new pending revocations table with correct schema
					this.#db.run(`
					CREATE TABLE auth_broker_pending_revocations (
						broker_authority TEXT NOT NULL,
						provider TEXT NOT NULL,
						broker_credential_id INTEGER NOT NULL,
						created_at INTEGER NOT NULL,
						PRIMARY KEY (broker_authority, provider, broker_credential_id)
					)
				`);
					this.#db.run(
						"CREATE INDEX IF NOT EXISTS idx_auth_broker_pending_revocations_authority ON auth_broker_pending_revocations(broker_authority)",
					);
				}
			});
			migrate.immediate();
		} catch (error) {
			logger.error("Failed to migrate auth schema v5 to v6", { error: String(error) });
			throw error;
		}
	}

	#migrateAuthSchemaV6ToV7(): void {
		try {
			const migrate = this.#db.transaction(() => {
				// Check if auth_broker_fallback_intents already exists
				const tableExists = this.#withStatement(
					"SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_broker_fallback_intents'",
					statement => statement.get() as { [key: string]: number } | undefined,
				);

				if (!tableExists) {
					// Create the fallback intents table
					this.#db.run(`
						CREATE TABLE auth_broker_fallback_intents (
							broker_authority TEXT NOT NULL,
							provider TEXT NOT NULL,
							mode TEXT NOT NULL CHECK (mode IN ('upsert', 'replace')),
							credentials_json TEXT NOT NULL,
							created_at INTEGER NOT NULL,
							PRIMARY KEY (broker_authority, provider)
						)
					`);
					this.#db.run(
						"CREATE INDEX IF NOT EXISTS idx_auth_broker_fallback_intents_authority ON auth_broker_fallback_intents(broker_authority)",
					);
				}
			});
			migrate.immediate();
		} catch (error) {
			logger.error("Failed to migrate auth schema v6 to v7", { error: String(error) });
			throw error;
		}
	}

	#backfillCredentialIdentityKeys(): void {
		const rows = this.#withStatement(
			"SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM auth_credentials WHERE identity_key IS NULL ORDER BY id ASC",
			statement => statement.all() as AuthRow[],
		);
		if (rows.length === 0) return;

		this.#withStatement("UPDATE auth_credentials SET identity_key = ? WHERE id = ?", updateIdentity => {
			for (const row of rows) {
				const identityKey = resolveRowCredentialIdentityKey(row.provider, row);
				updateIdentity.run(identityKey, row.id);
			}
		});
	}

	// ─── AuthCredentialStore interface ──────────────────────────────────────

	#listAuthCredentialsFromTable(provider?: string): StoredAuthCredential[] {
		const rows =
			(provider
				? (this.#listActiveByProviderStmt.all(provider) as AuthRow[])
				: (this.#listActiveStmt.all() as AuthRow[])) ?? [];

		const results: StoredAuthCredential[] = [];
		for (const row of rows) {
			const credential = deserializeCredential(row);
			if (!credential) continue;
			results.push(toStoredAuthCredential(row, credential));
		}
		return results;
	}

	listAuthCredentials(provider?: string): StoredAuthCredential[] {
		if (
			this.#credentialTable === AUTH_CREDENTIALS_TABLE &&
			provider !== undefined &&
			this.#isBrokerQualifiedProvider(provider)
		) {
			return this.#brokerLocalStore().listAuthCredentials(provider);
		}
		return this.#listAuthCredentialsFromTable(provider);
	}

	listCredentialInventory(provider?: string, options?: CredentialInventoryOptions): CredentialInventoryRecord[] {
		// Keep credentials, leases and rejection markers on one SQLite snapshot.
		if (
			this.#credentialTable === AUTH_CREDENTIALS_TABLE &&
			provider !== undefined &&
			this.#isBrokerQualifiedProvider(provider)
		) {
			return this.#brokerLocalStore().listCredentialInventory(provider, options);
		}
		if (options?.includeLoginState) {
			return this.#db.transaction(() => this.#readInventory(provider, true)).deferred();
		}
		return this.#readInventory(provider, false);
	}

	#readInventory(provider: string | undefined, includeLoginState: boolean): CredentialInventoryRecord[] {
		const rows =
			provider === undefined
				? (this.#listAllStmt.all() as AuthRow[])
				: (this.#listAllByProviderStmt.all(provider) as AuthRow[]);
		const results: CredentialInventoryRecord[] = [];
		const now = Date.now();
		for (const row of rows) {
			const credential = deserializeCredential(row);
			if (!credential) continue;
			const identityLabel = credential.type === "oauth" ? formatOAuthIdentityLabel(credential) : null;
			let requiresReauth = false;
			if (
				includeLoginState &&
				row.disabled_cause === null &&
				credential.type === "oauth" &&
				typeof credential.refresh === "string"
			) {
				const fingerprint = crypto.createHash("sha256").update(credential.refresh).digest("hex");
				const { blocked, hasMarker } = this.#readOAuthRefreshState(row.id, fingerprint, now);
				// A 401 can precede expiry. A stale lease alone does not invalidate a fresh access token.
				requiresReauth = blocked && (hasMarker || credential.expires <= now + OAUTH_REFRESH_SKEW_MS);
			}
			results.push({
				id: row.id,
				provider: row.provider,
				credentialKind: credential.type,
				identityLabel,
				...(requiresReauth && { requiresReauth }),
				...(includeLoginState &&
					row.disabled_cause !== null &&
					credential.type === "oauth" && {
						disabledTarget: { id: row.id, provider: row.provider, expectedRevision: row.revision },
					}),
				...(credential.type === "oauth" && credential.accountId ? { accountId: credential.accountId } : {}),
				...(credential.type === "oauth" && credential.email ? { email: credential.email } : {}),
				...(credential.type === "oauth" && credential.projectId ? { projectId: credential.projectId } : {}),
				...(credential.type === "oauth" && credential.organizationId
					? { organizationId: credential.organizationId }
					: {}),
				...(credential.type === "oauth" && credential.organizationName
					? { organizationName: credential.organizationName }
					: {}),
				disabled: row.disabled_cause !== null,
				disabledCause: row.disabled_cause,
			});
		}
		return results;
	}

	#listCredentialRemovalTargetsFromTable(provider?: string): CredentialRemovalTarget[] {
		const rows =
			provider === undefined
				? (this.#listAllStmt.all() as AuthRow[])
				: (this.#listAllByProviderStmt.all(provider) as AuthRow[]);
		return rows.map(row => ({ id: row.id, provider: row.provider, expectedRevision: row.revision }));
	}

	listCredentialRemovalTargets(provider?: string): CredentialRemovalTarget[] {
		if (
			this.#credentialTable === AUTH_CREDENTIALS_TABLE &&
			provider !== undefined &&
			this.#isBrokerQualifiedProvider(provider)
		) {
			return this.#brokerLocalStore().listCredentialRemovalTargets(provider);
		}
		return this.#listCredentialRemovalTargetsFromTable(provider);
	}
	removeAuthCredentialsHard(
		provider: string,
		targets: readonly CredentialRemovalTarget[],
	): AuthCredentialHardRemovalResult {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.removeAuthCredentialsHard(provider, targets);
		const unique = [...new Map(targets.map(target => [target.id, target])).values()];
		const remove = this.#db.transaction((): AuthCredentialHardRemovalResult => {
			const currentIds: number[] = [];
			for (const target of unique) {
				const row = this.#withStatement(
					`SELECT id, provider, credential_type, revision FROM ${this.#credentialTable} WHERE id = ?`,
					statement =>
						statement.get(target.id) as
							| { id?: number; provider?: string; credential_type?: string; revision?: number }
							| undefined,
				);
				if (!row || row.provider !== provider || row.revision !== target.expectedRevision) {
					currentIds.push(row?.id ?? target.id);
				}
			}
			if (currentIds.length > 0) return { kind: "conflict", currentIds };
			for (const target of unique) {
				this.#hardDeleteStmt.run(target.id);
				this.#withStatement("DELETE FROM oauth_refresh_leases WHERE credential_id = ?", statement => {
					statement.run(target.id);
				});
				this.#withStatement("DELETE FROM oauth_rejected_refresh_attempts WHERE credential_id = ?", statement => {
					statement.run(target.id);
				});
				this.#withStatement("DELETE FROM cache WHERE key = ?", statement => {
					statement.run(`${HEALTH_CACHE_PREFIX}${target.id}`);
				});
			}
			this.#withStatement("DELETE FROM cache WHERE substr(key, 1, ?) = ?", statement => {
				statement.run(`usage_cache:report:${provider}:`.length, `usage_cache:report:${provider}:`);
			});
			return { kind: "removed", ids: unique.map(target => target.id) };
		});
		return remove.immediate();
	}

	#readOAuthRefreshState(credentialId: number, tokenFingerprint: string, now: number, owner?: string) {
		const active = this.#withStatement(
			"SELECT owner, expires_at, token_fingerprint FROM oauth_refresh_leases WHERE credential_id = ?",
			statement =>
				statement.get(credentialId) as { owner: string; expires_at: number; token_fingerprint: string } | undefined,
		);
		const indeterminate = this.#withStatement(
			"SELECT token_fingerprint FROM oauth_rejected_refresh_attempts WHERE credential_id = ?",
			statement => statement.get(credentialId) as { token_fingerprint: string } | undefined,
		);
		// A live peer can still commit a known outcome. Legacy owners left only
		// the lease after interruption; expiry does not make replay safe.
		const livePeer = active && active.owner !== owner && active.expires_at > now;
		const hasMarker = indeterminate?.token_fingerprint === tokenFingerprint;
		const blocked =
			(active?.token_fingerprint === tokenFingerprint && active.expires_at <= now) || (hasMarker && !livePeer);
		return { active, blocked, hasMarker };
	}

	claimOAuthRefreshLease(
		credentialId: number,
		expectedRefresh: string,
		force: boolean,
		owner: string,
		nowMs: number,
		leaseMs: number,
		expectedRevision?: number,
		rejectedAccessToken?: string,
	): OAuthRefreshLeaseClaim {
		const routed = this.#routeIdStore(credentialId);
		if (routed !== this) {
			return routed.claimOAuthRefreshLease(
				credentialId,
				expectedRefresh,
				force,
				owner,
				nowMs,
				leaseMs,
				expectedRevision,
				rejectedAccessToken,
			);
		}
		const enteredAtMs = Date.now();
		const claim = this.#db.transaction((): OAuthRefreshLeaseClaim | null => {
			const effectiveNowMs = nowMs + Math.max(0, Date.now() - enteredAtMs);
			const row = this.#withStatement(
				`SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM ${this.#credentialTable} WHERE id = ? AND disabled_cause IS NULL`,
				statement => statement.get(credentialId) as AuthRow | undefined,
			);
			const credential = row ? deserializeCredential(row) : null;
			if (credential?.type !== "oauth") return { kind: "missing" };
			const tokenFingerprint = crypto.createHash("sha256").update(credential.refresh).digest("hex");
			const fresh = effectiveNowMs + OAUTH_REFRESH_SKEW_MS < credential.expires;
			const rejectedAccessChanged = rejectedAccessToken !== undefined && credential.access !== rejectedAccessToken;
			if (fresh && rejectedAccessChanged) {
				// A peer already rotated the rejected token (possibly without rotating
				// the refresh token). Clear waiter intent recorded for this token now
				// that the row holds a different fresh access token.
				this.#clearRejectedOAuthRefreshAttempt(credentialId, tokenFingerprint);
				return { kind: "adopted", credential };
			}
			const canAdoptRejected = rejectedAccessToken === undefined || rejectedAccessChanged;
			if (fresh && expectedRevision !== undefined && row?.revision !== expectedRevision && canAdoptRejected) {
				return { kind: "adopted", credential };
			}
			if (fresh && !force && credential.refresh !== expectedRefresh && canAdoptRejected) {
				return { kind: "adopted", credential };
			}
			const { active, blocked } = this.#readOAuthRefreshState(credentialId, tokenFingerprint, effectiveNowMs, owner);
			if (blocked) {
				// Commit the marker before surfacing the rejection so a base-version
				// claimer cannot delete this lease and replay the token by inserting a
				// new one without a matching marker.
				this.#persistRejectedOAuthRefreshAttempt(credentialId, tokenFingerprint);
				return null;
			}
			if (typeof active?.expires_at === "number" && active.expires_at > effectiveNowMs) {
				if (active.owner === owner) {
					this.#withStatement(
						"UPDATE oauth_refresh_leases SET expires_at = ? WHERE credential_id = ? AND owner = ?",
						statement => statement.run(effectiveNowMs + leaseMs, credentialId, owner),
					);
					return {
						kind: "claimed",
						credential,
						lease: { credentialId, owner, tokenFingerprint },
					};
				}
				if (rejectedAccessToken !== undefined && active.token_fingerprint === tokenFingerprint) {
					// Persist rejected-refresh intent atomically with observing the peer
					// lease, before yielding. If the owner later releases without a
					// known successful outcome, the next claim sees this marker and
					// refuses to replay the same refresh token. A peer lease for a
					// different token cannot have attempted this replacement token, so
					// wait for it to settle without fencing the replacement.
					this.#persistRejectedOAuthRefreshAttempt(credentialId, tokenFingerprint);
				}
				return { kind: "busy", expiresAt: active.expires_at };
			}

			this.#withStatement("DELETE FROM oauth_refresh_leases WHERE credential_id = ?", statement => {
				statement.run(credentialId);
			});
			this.#withStatement(
				"INSERT INTO oauth_refresh_leases (credential_id, owner, token_fingerprint, expires_at) VALUES (?, ?, ?, ?)",
				statement => statement.run(credentialId, owner, tokenFingerprint, effectiveNowMs + leaseMs),
			);
			return { kind: "claimed", credential, lease: { credentialId, owner, tokenFingerprint } };
		});
		const result = claim.immediate();
		if (result === null) {
			throw new Error("OAuth refresh outcome is indeterminate; sign in again before reusing this credential");
		}
		return result;
	}

	#persistRejectedOAuthRefreshAttempt(credentialId: number, tokenFingerprint: string): void {
		const existing = this.#withStatement(
			"SELECT token_fingerprint FROM oauth_rejected_refresh_attempts WHERE credential_id = ?",
			statement => statement.get(credentialId) as { token_fingerprint: string } | undefined,
		);
		if (existing?.token_fingerprint === tokenFingerprint) return;
		this.#withStatement(
			`INSERT INTO oauth_rejected_refresh_attempts (credential_id, token_fingerprint)
			 VALUES (?, ?)
			 ON CONFLICT(credential_id) DO UPDATE SET token_fingerprint = excluded.token_fingerprint`,
			statement => statement.run(credentialId, tokenFingerprint),
		);
	}

	#clearRejectedOAuthRefreshAttempt(credentialId: number, tokenFingerprint: string): void {
		this.#withStatement(
			"DELETE FROM oauth_rejected_refresh_attempts WHERE credential_id = ? AND token_fingerprint = ?",
			statement => {
				statement.run(credentialId, tokenFingerprint);
			},
		);
	}

	markRejectedOAuthRefreshAttempt(lease: OAuthRefreshLease): void {
		const routed = this.#routeIdStore(lease.credentialId);
		if (routed !== this) {
			routed.markRejectedOAuthRefreshAttempt(lease);
			return;
		}
		const mark = this.#db.transaction(() => {
			const leaseRow = this.#withStatement(
				"SELECT token_fingerprint FROM oauth_refresh_leases WHERE credential_id = ? AND owner = ? AND token_fingerprint = ?",
				statement =>
					statement.get(lease.credentialId, lease.owner, lease.tokenFingerprint) as
						| { token_fingerprint: string }
						| undefined,
			);
			if (leaseRow?.token_fingerprint !== lease.tokenFingerprint) {
				throw new Error("OAuth refresh outcome is indeterminate; sign in again before reusing this credential");
			}
			this.#persistRejectedOAuthRefreshAttempt(lease.credentialId, lease.tokenFingerprint);
		});
		mark.immediate();
	}

	completeOAuthRefreshLease(lease: OAuthRefreshLease, credential: OAuthCredential): boolean {
		const routed = this.#routeIdStore(lease.credentialId);
		if (routed !== this) return routed.completeOAuthRefreshLease(lease, credential);
		const complete = this.#db.transaction(() => {
			const leaseRow = this.#withStatement(
				"SELECT owner, token_fingerprint FROM oauth_refresh_leases WHERE credential_id = ?",
				statement =>
					statement.get(lease.credentialId) as { owner?: string; token_fingerprint?: string } | undefined,
			);
			if (leaseRow?.owner !== lease.owner || leaseRow.token_fingerprint !== lease.tokenFingerprint) return false;
			const row = this.#withStatement(
				`SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM ${this.#credentialTable} WHERE id = ? AND disabled_cause IS NULL`,
				statement => statement.get(lease.credentialId) as AuthRow | undefined,
			);
			if (!row) return false;
			// Re-signing in can change the approved destination without rotating the refresh token.
			const current = deserializeCredential(row);
			if (current?.type !== "oauth" || current.origin !== credential.origin) return false;
			if (typeof current.refresh !== "string") return false;
			if (crypto.createHash("sha256").update(current.refresh).digest("hex") !== lease.tokenFingerprint) return false;
			const serialized = this.#serializeCredential(row.provider, credential);
			if (!serialized) return false;
			this.#updateStmt.run(serialized.credentialType, serialized.data, serialized.identityKey, lease.credentialId);
			this.#withStatement("DELETE FROM oauth_rejected_refresh_attempts WHERE credential_id = ?", statement => {
				statement.run(lease.credentialId);
			});
			this.#withStatement("DELETE FROM oauth_refresh_leases WHERE credential_id = ? AND owner = ?", statement => {
				statement.run(lease.credentialId, lease.owner);
			});
			return true;
		});
		return complete.immediate();
	}

	releaseOAuthRefreshLease(lease: OAuthRefreshLease): void {
		const routed = this.#routeIdStore(lease.credentialId);
		if (routed !== this) {
			routed.releaseOAuthRefreshLease(lease);
			return;
		}
		this.#withStatement("DELETE FROM oauth_refresh_leases WHERE credential_id = ? AND owner = ?", statement => {
			statement.run(lease.credentialId, lease.owner);
		});
	}

	replaceAuthCredentialsForProvider(provider: string, credentials: AuthCredential[]): StoredAuthCredential[] {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.replaceAuthCredentialsForProvider(provider, credentials);
		const replace = this.#db.transaction((providerName: string, items: AuthCredential[]) =>
			this.#replaceRows(providerName, items),
		);
		const result = replace.immediate(provider, credentials);
		this.#purgeSupersededDisabledRows(provider, result);
		return result;
	}

	/**
	 * Replace the provider's credentials with one API key unless it has an active non-API-key
	 * credential (a sign-in). The check and the replacement share one immediate transaction, so a
	 * sign-in another writer commits first turns this into `{ replaced: false }` and nothing changes.
	 */
	withWriteLock<T>(fn: () => T): T {
		return this.#db.transaction(fn).immediate();
	}

	bindUnboundCredentialsToOrigin(
		provider: string,
		baseUrl: string,
		options?: BindUnboundCredentialsToOriginOptions,
	): number {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.bindUnboundCredentialsToOrigin(provider, baseUrl, options);
		const origin = requireCredentialOrigin(baseUrl);
		const excludeBrokerRestricted = options?.excludeBrokerRestrictedLocalInference === true;
		const bind = this.#db.transaction((providerName: string, canonicalOrigin: string) => {
			const rows = this.#listActiveByProviderStmt.all(providerName) as AuthRow[];
			let changed = 0;
			for (const row of rows) {
				const credential = deserializeCredential(row);
				if (!credential || credential.origin !== undefined) continue;
				if (options?.apiKeysOnly && credential.type !== "api_key") continue;
				if (excludeBrokerRestricted && isBrokerRestrictedLocalInferenceCredential(providerName, credential))
					continue;
				const serialized = serializeCredential(providerName, { ...credential, origin: canonicalOrigin });
				if (!serialized) continue;
				this.#updateStmt.run(serialized.credentialType, serialized.data, serialized.identityKey, row.id);
				changed += 1;
			}
			return changed;
		});
		return bind.immediate(provider, origin);
	}

	replaceApiKeysIfNoSignIn(provider: string, credential: ApiKeyCredential): ConditionalApiKeyReplaceResult {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.replaceApiKeysIfNoSignIn(provider, credential);
		const replace = this.#db.transaction((providerName: string, item: ApiKeyCredential) => {
			const active = this.#listActiveByProviderStmt.all(providerName) as AuthRow[];
			if (active.some(row => row.credential_type !== "api_key")) return undefined;
			return this.#replaceRows(providerName, [item]);
		});
		const result = replace.immediate(provider, credential);
		if (!result) return { replaced: false };
		this.#purgeSupersededDisabledRows(provider, result);
		return { replaced: true, entries: result };
	}

	/** Replace-all body shared by the immediate transactions above; must run inside one. */
	#replaceRows(providerName: string, items: AuthCredential[]): StoredAuthCredential[] {
		const existingRows = this.#listActiveByProviderStmt.all(providerName) as AuthRow[];
		const existing = existingRows.map(row => ({
			id: row.id,
			credential: deserializeCredential(row),
			identityKey: this.#rowIdentityKey(providerName, row),
			revision: row.revision,
		}));

		const result: StoredAuthCredential[] = [];
		const matchedExistingIds = new Set<number>();

		for (const credential of items) {
			const serialized = this.#serializeCredential(providerName, credential);
			if (!serialized) continue;
			const match = existing.find(
				entry =>
					!matchedExistingIds.has(entry.id) &&
					matchesReplacementCredential(
						this.#identityProvider(providerName),
						entry.credential,
						entry.identityKey,
						credential,
					),
			);
			if (match) {
				if (match.credential?.origin !== undefined && credential.origin === undefined) {
					throw new Error("Replacing a bound credential requires an approved API base URL");
				}
				matchedExistingIds.add(match.id);
				this.#updateStmt.run(serialized.credentialType, serialized.data, serialized.identityKey, match.id);
				result.push({
					id: match.id,
					provider: providerName,
					credential,
					disabledCause: null,
					revision: match.revision + 1,
				});
			} else {
				const row = this.#insertStmt.get(
					providerName,
					serialized.credentialType,
					serialized.data,
					serialized.identityKey,
				) as { id?: number } | undefined;
				if (row?.id) {
					result.push({ id: row.id, provider: providerName, credential, disabledCause: null, revision: 1 });
				}
			}
		}

		for (const row of existing) {
			if (!matchedExistingIds.has(row.id)) {
				this.#deleteStmt.run("replaced by newer credential", row.id);
			}
		}

		return result;
	}

	upsertAuthCredentialForProvider(provider: string, credential: AuthCredential): StoredAuthCredential[] {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.upsertAuthCredentialForProvider(provider, credential);
		const upsert = this.#db.transaction((providerName: string, item: AuthCredential) => {
			const serialized = this.#serializeCredential(providerName, item);
			if (!serialized) return this.listAuthCredentials(providerName);
			const existingRows = this.#listActiveByProviderStmt.all(providerName) as AuthRow[];
			const existing = existingRows.map(row => ({
				id: row.id,
				credential: deserializeCredential(row),
				identityKey: this.#rowIdentityKey(providerName, row),
			}));

			let targetId: number | null = null;
			for (const row of existing) {
				if (
					!matchesReplacementCredential(
						this.#identityProvider(providerName),
						row.credential,
						row.identityKey,
						item,
					)
				)
					continue;
				if (row.credential?.origin !== undefined && item.origin === undefined) {
					throw new Error("Replacing a bound credential requires an approved API base URL");
				}
				if (targetId === null) {
					targetId = row.id;
					this.#updateStmt.run(serialized.credentialType, serialized.data, serialized.identityKey, row.id);
					continue;
				}
				this.#deleteStmt.run("replaced by newer credential", row.id);
			}

			if (targetId === null) {
				const row = this.#insertStmt.get(
					providerName,
					serialized.credentialType,
					serialized.data,
					serialized.identityKey,
				) as { id?: number } | undefined;
				targetId = row?.id ?? null;
			}

			const activeRows = this.#listActiveByProviderStmt.all(providerName) as AuthRow[];
			const result: StoredAuthCredential[] = [];
			for (const row of activeRows) {
				const activeCredential = deserializeCredential(row);
				if (!activeCredential) continue;
				result.push(toStoredAuthCredential(row, activeCredential));
			}
			return result;
		});

		const result = upsert.immediate(provider, credential);
		this.#purgeSupersededDisabledRows(provider, result);
		return result;
	}

	upsertAuthCredentialForProviderIfAbsent(provider: string, credential: AuthCredential): AuthCredentialIfAbsentResult {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.upsertAuthCredentialForProviderIfAbsent(provider, credential);
		let serialized: SerializedCredentialRecord | null;
		try {
			serialized = this.#serializeCredential(provider, credential);
		} catch {
			serialized = null;
		}
		if (!serialized) {
			return {
				inserted: false,
				reason: "skipped-invalid",
				provider,
				entries: this.listAuthCredentials(provider),
			};
		}

		const writeIfAbsent = this.#db.transaction(
			(
				providerName: string,
				item: AuthCredential,
				record: SerializedCredentialRecord,
			): AuthCredentialIfAbsentResult => {
				const existingRows = this.#listActiveByProviderStmt.all(providerName) as AuthRow[];
				const existing: Array<{
					id: number;
					credential: AuthCredential;
					identityKey: string | null;
					revision: number;
				}> = [];
				for (const row of existingRows) {
					const activeCredential = deserializeCredential(row);
					if (!activeCredential) continue;
					existing.push({
						id: row.id,
						credential: activeCredential,
						identityKey: this.#rowIdentityKey(providerName, row),
						revision: row.revision,
					});
				}
				if (existing.length > 0) {
					let targetId: number | null = null;
					for (const row of existing) {
						if (
							!matchesReplacementCredential(
								this.#identityProvider(providerName),
								row.credential,
								row.identityKey,
								item,
							)
						)
							continue;
						// Duplicate imports cannot remove or redirect an existing approval.
						if (row.credential.origin !== undefined && row.credential.origin !== item.origin) continue;
						if (targetId === null) {
							targetId = row.id;
							this.#updateStmt.run(record.credentialType, record.data, record.identityKey, row.id);
						} else {
							this.#deleteStmt.run("replaced by newer credential", row.id);
						}
					}

					if (targetId !== null) {
						return {
							inserted: true,
							reason: "updated-existing",
							provider: providerName,
							entries: this.listAuthCredentials(providerName),
						};
					}

					return {
						inserted: false,
						reason: "skipped-existing",
						provider: providerName,
						entries: existing.map(row => ({
							id: row.id,
							provider: providerName,
							credential: row.credential,
							disabledCause: null,
							revision: row.revision,
						})),
					};
				}

				this.#insertStmt.get(providerName, record.credentialType, record.data, record.identityKey);
				return {
					inserted: true,
					reason: "inserted",
					provider: providerName,
					entries: this.listAuthCredentials(providerName),
				};
			},
		);

		const result = writeIfAbsent.immediate(provider, credential, serialized);
		if (result.inserted) this.#purgeSupersededDisabledRows(provider, result.entries);
		return result;
	}

	/**
	 * Insert only when the provider has no credential row at all, disabled rows included.
	 * The check and the insert share one immediate transaction, so a row another writer
	 * commits first turns this into `skipped-existing`; an existing row is never updated.
	 */
	insertAuthCredentialIfProviderEmpty(provider: string, credential: AuthCredential): AuthCredentialIfAbsentResult {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.insertAuthCredentialIfProviderEmpty(provider, credential);
		let serialized: SerializedCredentialRecord | null;
		try {
			serialized = this.#serializeCredential(provider, credential);
		} catch {
			serialized = null;
		}
		if (!serialized) {
			return { inserted: false, reason: "skipped-invalid", provider, entries: this.listAuthCredentials(provider) };
		}
		const insertIfEmpty = this.#db.transaction(
			(providerName: string, record: SerializedCredentialRecord): AuthCredentialIfAbsentResult => {
				if ((this.#listAllByProviderStmt.all(providerName) as AuthRow[]).length > 0) {
					return {
						inserted: false,
						reason: "skipped-existing",
						provider: providerName,
						entries: this.listAuthCredentials(providerName),
					};
				}
				this.#insertStmt.get(providerName, record.credentialType, record.data, record.identityKey);
				return {
					inserted: true,
					reason: "inserted",
					provider: providerName,
					entries: this.listAuthCredentials(providerName),
				};
			},
		);
		return insertIfEmpty.immediate(provider, serialized);
	}

	/**
	 * Hard-deletes disabled rows for a provider when an active row with the same identity exists.
	 * This prevents unbounded accumulation of soft-deleted credentials while preserving
	 * disabled rows that have no active replacement (safety net for recovery).
	 */
	#purgeSupersededDisabledRows(provider: string, activeRows: StoredAuthCredential[]): void {
		try {
			const activeIdentityKeys = new Set<string>();
			for (const row of activeRows) {
				const identityKey = resolveCredentialIdentityKey(this.#identityProvider(provider), row.credential);
				if (identityKey) activeIdentityKeys.add(identityKey);
			}
			if (activeIdentityKeys.size === 0) return;

			const disabledRows = this.#listDisabledByProviderStmt.all(provider) as AuthRow[];
			for (const row of disabledRows) {
				const identityKey = this.#rowIdentityKey(provider, row);
				if (identityKey && activeIdentityKeys.has(identityKey)) {
					this.#hardDeleteStmt.run(row.id);
				}
			}
		} catch {
			// Best-effort cleanup; don't let it break the main operation
		}
	}

	updateAuthCredential(id: number, credential: AuthCredential): void {
		const routed = this.#routeIdStore(id);
		if (routed !== this) {
			routed.updateAuthCredential(id, credential);
			return;
		}
		const providerRow = this.#withStatement(
			`SELECT provider FROM ${this.#credentialTable} WHERE id = ?`,
			statement => statement.get(id) as { provider?: string } | undefined,
		);
		const provider = providerRow?.provider ?? "";
		const serialized = this.#serializeCredential(provider, credential);
		if (!serialized) return;
		this.#updateStmt.run(serialized.credentialType, serialized.data, serialized.identityKey, id);
		if (provider) {
			this.#purgeSupersededDisabledRows(provider, this.listAuthCredentials(provider));
		}
	}

	setOAuthOrganizationNameIfUnset(
		id: number,
		organizationId: string,
		organizationName: string,
	): AuthCredential | undefined {
		const routed = this.#routeIdStore(id);
		if (routed !== this) return routed.setOAuthOrganizationNameIfUnset(id, organizationId, organizationName);
		const update = this.#db.transaction(() => {
			const row = this.#withStatement(
				`SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM ${this.#credentialTable} WHERE id = ? AND disabled_cause IS NULL`,
				statement => statement.get(id) as AuthRow | undefined,
			);
			if (!row) return undefined;
			const credential = deserializeCredential(row);
			if (
				credential?.type !== "oauth" ||
				credential.organizationId !== organizationId ||
				credential.organizationName?.trim()
			) {
				return undefined;
			}
			const named: AuthCredential = { ...credential, organizationName };
			const serialized = this.#serializeCredential(row.provider, named);
			if (!serialized) return undefined;
			this.#updateStmt.run(serialized.credentialType, serialized.data, serialized.identityKey, id);
			return named;
		});
		return update.immediate();
	}

	/**
	 * Soft-deletes one row. Throws when the write fails, so no caller treats a row
	 * that is still active on disk as disabled. A row that is already disabled is
	 * left unchanged (it keeps its first `disabled_cause` and revision), and the
	 * call still succeeds because the row is not active.
	 */
	deleteAuthCredential(id: number, disabledCause: string): void {
		const routed = this.#routeIdStore(id);
		if (routed !== this) {
			routed.deleteAuthCredential(id, disabledCause);
			return;
		}
		this.#deleteStmt.run(normalizeDisabledCause(disabledCause), id);
	}

	/**
	 * CAS-style disable: only soft-deletes the row when its `data` column still
	 * matches `expectedData` and the row has not already been disabled. Used by
	 * the OAuth refresh-failure path to avoid clobbering a peer that rotated the
	 * row between our pre-check and the disable. Returns `false` only when no row
	 * matched the predicate; a failed write throws.
	 */
	tryDisableAuthCredentialIfMatches(id: number, expectedData: string, disabledCause: string): boolean {
		const routed = this.#routeIdStore(id);
		if (routed !== this) return routed.tryDisableAuthCredentialIfMatches(id, expectedData, disabledCause);
		const result = this.#deleteIfMatchesStmt.run(normalizeDisabledCause(disabledCause), id, expectedData) as {
			changes: number;
		};
		return result.changes === 1;
	}

	/** Revision-checked disable. Returns `false` only when no row matched; a failed write throws. */
	tryDisableAuthCredentialIfRevision(id: number, expectedRevision: number, disabledCause: string): boolean {
		const routed = this.#routeIdStore(id);
		if (routed !== this) return routed.tryDisableAuthCredentialIfRevision(id, expectedRevision, disabledCause);
		const result = this.#deleteIfRevisionStmt.run(normalizeDisabledCause(disabledCause), id, expectedRevision) as {
			changes: number;
		};
		return result.changes === 1;
	}

	/** Soft-deletes every active row of a provider. Throws when the write fails. */
	deleteAuthCredentialsForProvider(provider: string, disabledCause: string): void {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) {
			routed.deleteAuthCredentialsForProvider(provider, disabledCause);
			return;
		}
		this.#deleteByProviderStmt.run(normalizeDisabledCause(disabledCause), provider);
	}

	getCache(key: string, options?: { includeExpired?: boolean }): string | null {
		try {
			const stmt = options?.includeExpired === true ? this.#getCacheIncludingExpiredStmt : this.#getCacheStmt;
			const row = stmt.get(key) as { value?: string } | undefined;
			return row?.value ?? null;
		} catch {
			return null;
		}
	}

	setCache(key: string, value: string, expiresAtSec: number): void {
		try {
			this.#upsertCacheStmt.run(key, value, expiresAtSec);
		} catch {
			// Ignore cache set failures
		}
	}

	/**
	 * List providers that the broker stores but does not serve (and thus are kept
	 * locally in agent.db) for a specific broker authority.
	 * Maintained by {@link markBrokerLocalProvider} and {@link unmarkBrokerLocalProvider}.
	 */
	listBrokerLocalProviders(brokerAuthority?: string): string[] {
		if (!brokerAuthority) return [];
		// Try new schema first (with broker_authority column)
		try {
			const rows = this.#db
				.query<{ provider: string }, [string]>(
					"SELECT provider FROM auth_broker_local_providers WHERE broker_authority = ?",
				)
				.all(brokerAuthority);
			return rows.map(row => row.provider);
		} catch (error) {
			// If the query fails (old schema), try to query the old schema (provider PK only)
			if (error instanceof Error && error.message.includes("no such column: broker_authority")) {
				try {
					// Fall back to querying old schema for the given authority
					// This is a temporary compatibility path for pre-migration databases
					if (brokerAuthority === "legacy-default" || brokerAuthority === "") {
						const rows = this.#db
							.query<{ provider: string }, []>("SELECT provider FROM auth_broker_local_providers")
							.all();
						return rows.map(row => row.provider);
					}
				} catch {
					// If both queries fail, return empty list
					return [];
				}
			}
			throw error;
		}
	}

	/** Storage scoping must not change the provider's OAuth identity rules. */
	#identityProvider(provider: string): string {
		if (!provider.includes(":")) return provider;
		return (
			this.#db
				.query<{ provider: string }, [string]>(
					"SELECT provider FROM auth_broker_local_providers WHERE broker_authority || ':' || provider = ?",
				)
				.get(provider)?.provider ?? provider
		);
	}

	#serializeCredential(provider: string, credential: AuthCredential): SerializedCredentialRecord | null {
		return serializeCredential(this.#identityProvider(provider), credential);
	}

	#rowIdentityKey(provider: string, row: AuthRow): string | null {
		const canonical = this.#identityProvider(provider);
		// Older fallback rows may have persisted an account-first identity under the scoped name.
		if (canonical !== provider) {
			const credential = deserializeCredential(row);
			return credential ? resolveCredentialIdentityKey(canonical, credential) : null;
		}
		return resolveRowCredentialIdentityKey(provider, row);
	}

	/** Record `provider` in {@link listBrokerLocalProviders} for a specific broker authority; a no-op when already listed. */
	markBrokerLocalProvider(brokerAuthority: string, provider: string): void {
		const now = Math.floor(Date.now() / 1000);
		this.#db
			.transaction(() => {
				this.#db
					.query(
						"INSERT OR IGNORE INTO auth_broker_local_providers (broker_authority, provider, created_at) VALUES (?, ?, ?)",
					)
					.run(brokerAuthority, provider, now);
				this.#db
					.query(
						"INSERT OR IGNORE INTO auth_broker_local_provider_scopes (broker_authority, provider, created_at) VALUES (?, ?, ?)",
					)
					.run(brokerAuthority, provider, now);
			})
			.immediate();
	}

	/** Persistent marker keeping broker-local fallback rows out of broker-side enumeration. */
	isBrokerLocalOnlyProvider(provider: string): boolean {
		return (
			this.#db
				.query<{ present: number }, [string]>(
					"SELECT 1 AS present FROM auth_broker_local_provider_scopes WHERE broker_authority || ':' || provider = ? LIMIT 1",
				)
				.get(provider) !== null
		);
	}

	/** Durable identity for this broker database, created once and stable across restarts. */
	getOrCreateBrokerIncarnation(): string {
		return this.#db
			.transaction(() => {
				const existing = this.#db
					.query<{ incarnation: string }, []>("SELECT incarnation FROM auth_broker_incarnation WHERE id = 1")
					.get();
				if (existing?.incarnation) return existing.incarnation;
				const incarnation = crypto.randomUUID();
				this.#db
					.query("INSERT INTO auth_broker_incarnation (id, incarnation, created_at) VALUES (1, ?, ?)")
					.run(incarnation, Math.floor(Date.now() / 1000));
				return incarnation;
			})
			.immediate();
	}

	/** Drop `provider` from {@link listBrokerLocalProviders} for a specific broker authority, so its next login tries the broker again. */
	unmarkBrokerLocalProvider(brokerAuthority: string, provider: string): void {
		this.#db
			.query("DELETE FROM auth_broker_local_providers WHERE broker_authority = ? AND provider = ?")
			.run(brokerAuthority, provider);
		this.#db
			.query("DELETE FROM auth_broker_fallback_pin_reconciliations WHERE broker_authority = ? AND provider = ?")
			.run(brokerAuthority, provider);
	}

	/** Drop `provider` marker only if it has no remaining credentials, atomically in one transaction. Returns false if marker was deleted, true if rows remain. */
	unmarkBrokerLocalProviderIfEmpty(brokerAuthority: string, provider: string, credentialProvider: string): boolean {
		// P2-5: Check and delete in one atomic transaction to prevent race condition where
		// a concurrent upsert could commit after the check but before the delete, leaving
		// an orphaned marker without any credentials.
		const performDelete = this.#db.transaction(() => {
			const stillHasRows =
				this.#db
					.query<{ count: number }, [string]>(
						`SELECT COUNT(*) as count FROM ${this.#credentialTableForProvider(credentialProvider)} WHERE provider = ? AND disabled_cause IS NULL`,
					)
					.get(credentialProvider)?.count ?? 0;
			if (stillHasRows > 0) return false;
			this.#db
				.query("DELETE FROM auth_broker_local_providers WHERE broker_authority = ? AND provider = ?")
				.run(brokerAuthority, provider);
			this.#db
				.query("DELETE FROM auth_broker_fallback_pin_reconciliations WHERE broker_authority = ? AND provider = ?")
				.run(brokerAuthority, provider);
			return true;
		});
		const markerWasDeleted = performDelete.immediate();
		return !markerWasDeleted; // Return true if rows remain, false if marker was deleted
	}

	/**
	/** Record a proved broker-id to portable-selector translation for a local fallback row. */
	writeFallbackPinReconciliation(
		brokerAuthority: string,
		provider: string,
		brokerCredentialId: number,
		selector: AuthCredentialSelector,
		brokerIncarnation: string,
	): void {
		if (selector.kind !== "email" && selector.kind !== "account" && selector.kind !== "org") return;
		if (!brokerIncarnation.trim()) return;
		const now = Math.floor(Date.now() / 1000);
		this.#db
			.query(
				"INSERT OR REPLACE INTO auth_broker_fallback_pin_reconciliations (broker_authority, provider, broker_credential_id, broker_incarnation, selector_kind, selector_value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(brokerAuthority, provider, brokerCredentialId, brokerIncarnation, selector.kind, selector.value, now);
	}

	resolveFallbackPinReconciliation(
		brokerAuthority: string,
		provider: string,
		brokerCredentialId: number,
		brokerIncarnation: string,
	): AuthCredentialSelector | undefined {
		if (!brokerIncarnation.trim()) return undefined;
		const row = this.#db
			.query<{ selector_kind: string; selector_value: string }, [string, string, number, string]>(
				"SELECT selector_kind, selector_value FROM auth_broker_fallback_pin_reconciliations WHERE broker_authority = ? AND provider = ? AND broker_credential_id = ? AND broker_incarnation = ?",
			)
			.get(brokerAuthority, provider, brokerCredentialId, brokerIncarnation);
		if (row?.selector_kind === "email" || row?.selector_kind === "account" || row?.selector_kind === "org") {
			return { kind: row.selector_kind, value: row.selector_value };
		}
		return undefined;
	}

	/** Record unresolved cleanup, not authority to disable this ID. The protocol supplies no
	 * store incarnation or original-row provenance; ID reuse makes automatic replay unsafe.
	 */
	writePendingRevocation(brokerAuthority: string, provider: string, brokerCredentialId: number): void {
		const now = Math.floor(Date.now() / 1000);
		this.#db
			.query(
				"INSERT OR IGNORE INTO auth_broker_pending_revocations (broker_authority, provider, broker_credential_id, created_at) VALUES (?, ?, ?, ?)",
			)
			.run(brokerAuthority, provider, brokerCredentialId, now);
	}

	/** Remove only after independently verified original-target cleanup, never an ID-only response. */
	deletePendingRevocation(brokerAuthority: string, provider: string, brokerCredentialId: number): void {
		this.#db
			.query(
				"DELETE FROM auth_broker_pending_revocations WHERE broker_authority = ? AND provider = ? AND broker_credential_id = ?",
			)
			.run(brokerAuthority, provider, brokerCredentialId);
	}

	/** List all pending revocations for a broker authority. */
	listPendingRevocations(brokerAuthority: string): Array<{ provider: string; brokerCredentialId: number }> {
		const rows = this.#db
			.query<{ provider: string; broker_credential_id: number }, [string]>(
				"SELECT provider, broker_credential_id FROM auth_broker_pending_revocations WHERE broker_authority = ?",
			)
			.all(brokerAuthority);
		return rows.map(row => ({
			provider: row.provider,
			brokerCredentialId: row.broker_credential_id,
		}));
	}

	/** Record exclusive, metadata-only intent custody; recovery cannot reconstruct credentials. */
	writeFallbackIntent(brokerAuthority: string, provider: string, mode: "upsert" | "replace"): string {
		const now = Math.floor(Date.now() / 1000);
		const owner = crypto.randomUUID();
		// Keep the existing NOT NULL column inert. Never read or rewrite legacy payloads:
		// they remain unresolved, and rewriting would not erase historical DB/WAL copies.
		this.#db
			.query(
				"INSERT INTO auth_broker_fallback_intents (broker_authority, provider, mode, credentials_json, created_at, owner) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(brokerAuthority, provider, mode, "[]", now, owner);
		return owner;
	}

	/** Remove a fallback intent after successful recovery or broker serving. */
	deleteFallbackIntent(brokerAuthority: string, provider: string, owner: string): void {
		this.#db
			.query("DELETE FROM auth_broker_fallback_intents WHERE broker_authority = ? AND provider = ? AND owner = ?")
			.run(brokerAuthority, provider, owner);
	}

	/** List all fallback intents for a broker authority. */
	listFallbackIntents(brokerAuthority: string): Array<{ provider: string; mode: "upsert" | "replace" }> {
		const rows = this.#db
			.query<{ provider: string; mode: string }, [string]>(
				"SELECT provider, mode FROM auth_broker_fallback_intents WHERE broker_authority = ?",
			)
			.all(brokerAuthority);
		return rows.map(row => ({
			provider: row.provider,
			mode: row.mode as "upsert" | "replace",
		}));
	}

	tryAcquireUsageFetchLease(key: string, owner: string, nowMs: number, leaseMs: number): boolean | undefined {
		try {
			const enteredAtMs = Date.now();
			const claim = this.#db.transaction(() => {
				const effectiveNowMs = nowMs + Math.max(0, Date.now() - enteredAtMs);
				const nowSec = Math.floor(effectiveNowMs / 1000);
				const expiresAtSec = Math.ceil((effectiveNowMs + leaseMs) / 1000);
				const result = this.#claimUsageFetchLeaseStmt.run(
					`usage_fetch_lease:${key}`,
					owner,
					expiresAtSec,
					nowSec,
				) as {
					changes: number;
				};
				return result.changes === 1;
			});
			return claim.immediate();
		} catch {
			return undefined;
		}
	}

	releaseUsageFetchLease(key: string, owner: string): void {
		try {
			this.#releaseUsageFetchLeaseStmt.run(`usage_fetch_lease:${key}`, owner);
		} catch {
			// Ignore cache lease cleanup failures; the bounded expiry recovers it.
		}
	}

	allocateMonotonicSequence(key: string, expiresAtSec: number): number {
		const allocate = this.#db.transaction(() => {
			const row = this.#getCacheIncludingExpiredStmt.get(key) as { value?: string } | undefined;
			const current = Number(row?.value);
			const next = Number.isSafeInteger(current) && current >= 0 ? current + 1 : 1;
			this.#upsertCacheStmt.run(key, String(next), expiresAtSec);
			return next;
		});
		return allocate.immediate();
	}

	deleteCachePrefix(prefix: string): void {
		if (prefix.length === 0) return;
		try {
			this.#deleteCachePrefixStmt.run(prefix.length, prefix);
		} catch {}
	}

	cleanExpiredCache(): void {
		try {
			this.#deleteExpiredCacheStmt.run();
		} catch {
			// Ignore cleanup errors
		}
	}

	// ─── Convenience methods for CLI ────────────────────────────────────────

	/**
	 * Save OAuth credentials for a provider.
	 * Preserves unrelated identities and replaces only the matching credential.
	 */
	saveOAuth(provider: string, credentials: OAuthCredentials): void {
		const credential: AuthCredential = { type: "oauth", ...credentials };
		this.upsertAuthCredentialForProvider(provider, credential);
	}

	/**
	 * Get OAuth credentials for a provider.
	 */
	getOAuth(provider: string, baseUrl?: string): OAuthCredentials | null {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.getOAuth(provider, baseUrl);
		const rows = this.#listActiveByProviderStmt.all(provider) as AuthRow[];
		for (const row of rows) {
			const credential = deserializeCredential(row);
			if (credential?.type === "oauth" && credentialMatchesOrigin(credential, baseUrl)) {
				const { type: _type, ...oauth } = credential;
				return oauth as OAuthCredentials;
			}
		}
		return null;
	}

	/**
	 * Save API key for a provider (replaces existing).
	 */
	saveApiKey(provider: string, apiKey: string): void {
		const credential: AuthCredential = { type: "api_key", key: apiKey };
		this.replaceAuthCredentialsForProvider(provider, [credential]);
	}

	/**
	 * Get API key for a provider.
	 */
	getApiKey(provider: string, baseUrl?: string): string | null {
		const routed = this.#routeProviderStore(provider);
		if (routed !== this) return routed.getApiKey(provider, baseUrl);
		const rows = this.#listActiveByProviderStmt.all(provider) as AuthRow[];
		for (const row of rows) {
			const credential = deserializeCredential(row);
			if (credential?.type === "api_key" && credentialMatchesOrigin(credential, baseUrl)) {
				return credential.key;
			}
		}
		return null;
	}

	/**
	 * List all providers with credentials.
	 */
	listProviders(): string[] {
		const providers = new Set<string>();
		for (const row of this.#listActiveStmt.all() as AuthRow[]) {
			providers.add(row.provider);
		}
		return Array.from(providers);
	}

	/**
	 * Delete all credentials for a provider.
	 */
	deleteProvider(provider: string): void {
		this.deleteAuthCredentialsForProvider(provider, "deleted by user");
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		const errors: unknown[] = [];
		if (this.#ownsConnection && this.#brokerLocalView) {
			try {
				this.#brokerLocalView.close();
			} catch (error) {
				errors.push(error);
			}
		}
		for (const statement of this.#ownedStatements) {
			try {
				statement.finalize();
			} catch (error) {
				errors.push(error);
			}
		}
		this.#ownedStatements.length = 0;
		if (this.#ownsConnection) {
			try {
				this.#db.close(true);
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) {
			throw new AggregateError(errors, "Failed to close SQLite auth credential store", { cause: errors[0] });
		}
	}
}
