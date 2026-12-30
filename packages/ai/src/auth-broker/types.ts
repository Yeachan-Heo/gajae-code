/**
 * Wire types shared between the auth-broker server and clients.
 *
 * The broker holds OAuth refresh tokens and exposes a redacted snapshot;
 * clients use `access` tokens directly and call back to the broker when a
 * credential expires or a 401 surfaces on a supposedly-fresh credential.
 */

import type {
	AuthCredential,
	AuthCredentialIfAbsentReason,
	AuthCredentialSnapshot,
	AuthCredentialSnapshotEntry,
	MCPOAuthRefreshClient,
	UsageAccessDenialEntry,
} from "../auth-storage";
import type { UsageReport } from "../usage";

/** Minimum rejected-token refresh capability, advertised by GET /v1/healthz. */
export const AUTH_BROKER_REJECTED_TOKEN_REFRESH_HEADER = "X-GJC-Auth-Broker-Rejected-Token-Refresh";
export const AUTH_BROKER_REJECTED_TOKEN_REFRESH_VERSION = "1";

/** Requests receipt-bearing replacement acknowledgments; legacy clients receive `{ok:true}`. */
export const AUTH_BROKER_REPLACE_RECEIPT_HEADER = "X-GJC-Auth-Broker-Replace-Receipt";
export const AUTH_BROKER_REPLACE_RECEIPT_VERSION = "1";

/** Requests the broker-process epoch on mutation acknowledgments so clients can bind readback. */
export const AUTH_BROKER_MUTATION_EPOCH_HEADER = "X-GJC-Auth-Broker-Mutation-Epoch";
export const AUTH_BROKER_MUTATION_EPOCH_VERSION = "1";
/** Sent by clients that accept `denied` in usage responses; older clients reject unknown response fields. */
export const AUTH_BROKER_USAGE_DENIALS_HEADER = "X-GJC-Auth-Broker-Usage-Denials";
export const AUTH_BROKER_USAGE_DENIALS_VERSION = "1";

/** Requests the durable broker-database incarnation on snapshots; base clients receive the old shape. */
export const AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER = "X-GJC-Auth-Broker-Snapshot-Incarnation";
export const AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION = "1";

/**
 * Local-inference credential isolation capability advertised on `/v1/healthz` and
 * snapshot/stream responses. A broker without this capability may still export
 * loopback-bound or unbound vLLM/SGLang keys in snapshots.
 */
export const AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER = "X-GJC-Auth-Broker-Local-Inference-Isolation";
export const AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION = "1";

/** A single credential metadata projection; secret-bearing fields are intentionally absent. */
export interface CredentialMetadataRecord {
	id: number;
	provider: string;
	type: "oauth" | "api_key";
	identity: string | null;
	disabledCause: string | null;
}

/** GET /v1/credentials/metadata response body. */
export interface CredentialMetadataResponse {
	epoch?: string;
	generation: number;
	generatedAt: number;
	credentials: CredentialMetadataRecord[];
}

/** GET /v1/healthz response body. */
export interface HealthzResponse {
	ok: boolean;
	version?: string;
}

export interface RefresherSchedule {
	enabled: boolean;
	intervalMs: number;
	skewMs: number;
	nextSweepInMs: number;
}

export type SnapshotEntry = AuthCredentialSnapshotEntry & {
	rotatesInMs: number | null;
};

/** GET /v1/snapshot response body. */
export interface SnapshotResponse extends Omit<AuthCredentialSnapshot, "credentials"> {
	/** Stable for one broker process; changes when the broker restarts. */
	epoch?: string;
	/** Durable broker database identity; stable across restarts, changes when the database is replaced. */
	incarnation?: string;
	serverNowMs: number;
	refresher: RefresherSchedule;
	credentials: SnapshotEntry[];
}

/** GET /v1/usage response body — matches the local `AuthStorage.fetchUsageReports` shape. */
export interface UsageResponse {
	generatedAt: number;
	reports: UsageReport[];
	/** Accounts whose usage request the provider refused; absent when the broker does not report refusals. */
	denied?: UsageAccessDenialEntry[];
}

/** POST /v1/credential/:id/refresh response body. */
export interface CredentialRefreshResponse {
	entry: AuthCredentialSnapshotEntry;
}

/** Optional MCP metadata and client snapshot revision for conditional refresh. */
export type CredentialRefreshRequest = MCPOAuthRefreshClient & {
	expectedRevision?: number;
	rejectedAccessToken?: string;
};

/** POST /v1/credential/:id/disable request body. */
export interface CredentialDisableRequest {
	cause: string;
	expectedRevision?: number;
}

/** POST /v1/credential/:id/disable response body. */
export interface CredentialDisableResponse {
	ok: boolean;
}

/**
 * POST /v1/credential request body. The OAuth `refresh` must be the *real*
 * refresh token (not the sentinel) — the broker is the canonical writer.
 */
export interface CredentialUploadRequest {
	provider: string;
	credential: AuthCredential;
}

/** POST /v1/credential response body — redacted snapshot of the provider's rows after upsert. */
export interface CredentialUploadResponse {
	entries: AuthCredentialSnapshotEntry[];
	/** Present only when the client requested mutation-epoch binding. */
	epoch?: string;
}

/**
 * POST /v1/credential/replace response body. Legacy brokers acknowledged the commit
 * with `{ok:true}` before the receipt route existed.
 */
export type CredentialReplaceResponse = CredentialUploadResponse | { ok: true };

export interface CredentialIfAbsentUploadResponse {
	inserted: boolean;
	reason: AuthCredentialIfAbsentReason;
	entries: AuthCredentialSnapshotEntry[];
	/** Present only when the client requested mutation-epoch binding. */
	epoch?: string;
}

export type CredentialReadbackStatus = "provider_unserved" | "served" | "unresolved";

/** POST /v1/credential/readback request body. */
export interface CredentialReadbackRequest {
	provider: string;
	credentialIds: number[];
}

/**
 * POST /v1/credential/readback response body. `provider_unserved` is the
 * authoritative broker statement that the provider is intentionally hidden
 * from snapshots; `served` and `unresolved` never authorize local fallback.
 */
export interface CredentialReadbackResponse {
	status: CredentialReadbackStatus;
	/** Present only when the client requested mutation-epoch binding. */
	epoch?: string;
}

/** POST /v1/credential/bind-origin request body. */
export interface CredentialBindOriginRequest {
	provider: string;
	baseUrl: string;
	/** Hold a provider credential-write guard across an endpoint commit; returned as `guard`. */
	hold?: boolean;
}

/** POST /v1/credential/bind-origin response body. */
export interface CredentialBindOriginResponse {
	bound: number;
	/** Opaque guard token when the request asked to hold the provider write guard. */
	guard?: string;
}

/** POST /v1/credential/bind-origin/check request body. */
export interface CredentialOriginGuardCheckRequest {
	provider: string;
	baseUrl: string;
	guard: string;
}

/** POST /v1/credential/bind-origin/check response body. */
export interface CredentialOriginGuardCheckResponse {
	bound: number;
}

/** POST /v1/credential/bind-origin/release request body. */
export interface CredentialOriginGuardReleaseRequest {
	provider: string;
	guard: string;
}

/** POST /v1/credential/bind-origin/release response body. */
export interface CredentialOriginGuardReleaseResponse {
	ok: true;
}

/**
 * SSE event kinds emitted on `GET /v1/snapshot/stream`. The same value is set
 * as the SSE `event:` name (load-bearing for clients) **and** embedded as a
 * `kind` field inside the JSON body so a Zod discriminated union can validate
 * the payload without consulting the line metadata.
 */
export type SnapshotStreamEventKind = "snapshot" | "entry" | "removed";

/** Initial frame emitted on connect — the full {@link SnapshotResponse}. */
export interface SnapshotStreamSnapshotEvent extends SnapshotResponse {
	kind: "snapshot";
}

/** Single credential added/changed (upsert or refresh). */
export interface SnapshotStreamEntryEvent {
	kind: "entry";
	epoch?: string;
	generation: number;
	serverNowMs: number;
	refresher: RefresherSchedule;
	entry: SnapshotEntry;
}

/** Single credential disabled/deleted. */
export interface SnapshotStreamRemovedEvent {
	kind: "removed";
	epoch?: string;
	generation: number;
	serverNowMs: number;
	refresher: RefresherSchedule;
	id: number;
}

/** Discriminated union of every event the snapshot stream emits. */
export type SnapshotStreamEvent = SnapshotStreamSnapshotEvent | SnapshotStreamEntryEvent | SnapshotStreamRemovedEvent;

/**
 * Default bearer-protected route prefix. The broker exposes `/v1/healthz`
 * unauthenticated for liveness probes; everything else requires a bearer.
 */
export const AUTH_BROKER_API_PREFIX = "/v1";

/** Default port when none is configured. Loopback-only, no external exposure. */
export const DEFAULT_AUTH_BROKER_BIND = "127.0.0.1:8765";

/** Default broker→provider refresh skew. Refresh credentials this close to expiry. */
export const DEFAULT_REFRESH_SKEW_MS = 5 * 60_000;

/** Default broker refresh-loop cadence. */
export const DEFAULT_REFRESH_INTERVAL_MS = 60_000;

/** Keepalive cadence for `GET /v1/snapshot/stream` SSE comments. */
export const DEFAULT_STREAM_KEEPALIVE_MS = 20_000;

/**
 * Bun.serve `idleTimeout` (seconds) used by the broker. Default Bun idle
 * timeout (10s) would close long-lived SSE connections between keepalives.
 */
export const DEFAULT_SERVER_IDLE_TIMEOUT_S = 255;
