/**
 * Zod schemas for the auth-broker wire protocol.
 *
 * Shared between the server (validates inbound request bodies) and the client
 * (validates responses from the broker). Schemas mirror the TypeScript types
 * in `./types.ts` 1:1; the types remain the source of truth for static typing,
 * and `z.infer<typeof Schema>` is asserted-compatible with them where possible.
 *
 * Schemas use `.strict()` on objects with a closed set of fields so unknown
 * keys are rejected — the previous implementation used a hand-rolled
 * `hasOnlyFields` allowlist for the same effect.
 */
import * as z from "zod/v4";
import {
	isCanonicalMCPOAuthBinding,
	isMCPOAuthBindingTransportAdmitted,
	REMOTE_REFRESH_SENTINEL,
	resolveMCPOAuthResourceOrigin,
} from "../auth-storage";
import { usageReportSchema } from "../usage";

// ─── Credential payloads ───────────────────────────────────────────────────

/**
 * Persisted wire shape of an MCP OAuth binding. This accepts a legacy
 * non-loopback HTTP token endpoint so a single stale row cannot fail the whole
 * snapshot; transport admission (`isMCPOAuthBindingTransportAdmitted`) is
 * enforced where the binding is written and where its credentials are used.
 */
export const mcpOAuthBindingSchema = z
	.object({
		resourceOrigin: z.string().min(1),
		tokenEndpoint: z.string().min(1),
	})
	.strict()
	.refine(isCanonicalMCPOAuthBinding, { message: "MCP OAuth binding must use canonical HTTP(S) URLs" });

const credentialOriginSchema = z.string().refine(origin => resolveMCPOAuthResourceOrigin(origin) === origin);

/** Real OAuth credential (broker-side) — refresh token is the actual upstream value. */
export const oauthCredentialSchema = z
	.object({
		type: z.literal("oauth"),
		origin: credentialOriginSchema.optional(),
		refresh: z
			.string()
			.min(1)
			// Reject the sentinel literal on writes: if a client somehow round-trips
			// a snapshot back into POST /v1/credential, accepting the sentinel as a
			// real refresh token would silently break that credential's refresh
			// forever (the broker would store `"__remote__"` and try to use it as
			// the upstream refresh token).
			.refine(value => value !== REMOTE_REFRESH_SENTINEL, {
				message: `refresh token must not equal the remote sentinel (${REMOTE_REFRESH_SENTINEL})`,
			}),
		access: z.string().min(1),
		expires: z.number(),
		enterpriseUrl: z.string().optional(),
		projectId: z.string().optional(),
		email: z.string().optional(),
		accountId: z.string().optional(),
		organizationId: z.string().optional(),
		organizationName: z.string().optional(),
		mcpBinding: mcpOAuthBindingSchema.optional(),
		/** P-256 private JWK of a DPoP-bound login (Google AI Ultra); accepted on writes only. */
		dpopKey: z
			.object({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string(), y: z.string(), d: z.string() })
			.strict()
			.optional(),
		dpopNonce: z.string().optional(),
	})
	.strict();

/** OAuth credential as it appears in broker snapshots — refresh replaced with sentinel, DPoP state withheld. */
export const remoteOauthCredentialSchema = oauthCredentialSchema.omit({ dpopKey: true, dpopNonce: true }).extend({
	refresh: z.literal(REMOTE_REFRESH_SENTINEL),
});

export const apiKeyCredentialSchema = z
	.object({
		type: z.literal("api_key"),
		origin: credentialOriginSchema.optional(),
		key: z.string().min(1),
	})
	.strict();

/**
 * Discriminated union accepted on POST /v1/credential (writes). Writes are an
 * admission boundary: a new binding must carry the cleartext policy, so only
 * rows persisted before the policy existed can be insecure on read.
 */
export const writableAuthCredentialSchema = z
	.discriminatedUnion("type", [oauthCredentialSchema, apiKeyCredentialSchema])
	.refine(
		credential =>
			credential.type !== "oauth" ||
			!credential.mcpBinding ||
			isMCPOAuthBindingTransportAdmitted(credential.mcpBinding),
		{
			message: "MCP OAuth token endpoint must use HTTPS unless the host is loopback",
		},
	);

/** Discriminated union returned in snapshots (refresh is sentinel for OAuth). */
export const snapshotCredentialSchema = z.discriminatedUnion("type", [
	remoteOauthCredentialSchema,
	apiKeyCredentialSchema,
]);

// ─── Snapshot ──────────────────────────────────────────────────────────────

export const credentialSnapshotEntrySchema = z
	.object({
		id: z.number().int().positive(),
		provider: z.string().min(1),
		credential: snapshotCredentialSchema,
		identityKey: z.string().nullable(),
		revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
	})
	.strict();

export const snapshotEntrySchema = credentialSnapshotEntrySchema
	.extend({
		rotatesInMs: z.number().nullable(),
	})
	.strict();

export const refresherScheduleSchema = z
	.object({
		enabled: z.boolean(),
		intervalMs: z.number(),
		skewMs: z.number(),
		nextSweepInMs: z.number(),
	})
	.strict();

export const snapshotResponseSchema = z
	.object({
		epoch: z.string().min(1).optional(),
		incarnation: z.string().min(1).optional(),
		generation: z.number().int(),
		generatedAt: z.number(),
		serverNowMs: z.number(),
		refresher: refresherScheduleSchema,
		credentials: z.array(snapshotEntrySchema),
	})
	.strict();

// ─── Credential metadata ───────────────────────────────────────────────────

/** Closed redacted projection: no token, key, identity object, or extension fields. */
export const credentialMetadataRecordSchema = z
	.object({
		id: z.number().int(),
		provider: z.string().min(1),
		type: z.enum(["oauth", "api_key"]),
		identity: z.string().nullable(),
		disabledCause: z.string().nullable(),
	})
	.strict();

export const credentialMetadataResponseSchema = z
	.object({
		epoch: z.string().min(1).optional(),
		generation: z.number().int().nonnegative(),
		generatedAt: z.number().finite().nonnegative(),
		credentials: z.array(credentialMetadataRecordSchema),
	})
	.strict();

// ─── Snapshot stream (SSE) ────────────────────────────────────────────────

/** First frame on connect — full snapshot embedded inline with a `kind` tag. */
export const snapshotStreamSnapshotEventSchema = snapshotResponseSchema
	.extend({
		kind: z.literal("snapshot"),
	})
	.strict();

/** Per-credential upsert/refresh delta. */
export const snapshotStreamEntryEventSchema = z
	.object({
		kind: z.literal("entry"),
		epoch: z.string().min(1).optional(),
		generation: z.number().int(),
		serverNowMs: z.number(),
		refresher: refresherScheduleSchema,
		entry: snapshotEntrySchema,
	})
	.strict();

/** Per-credential delete delta. */
export const snapshotStreamRemovedEventSchema = z
	.object({
		kind: z.literal("removed"),
		epoch: z.string().min(1).optional(),
		generation: z.number().int(),
		serverNowMs: z.number(),
		refresher: refresherScheduleSchema,
		id: z.number().int(),
	})
	.strict();

/** Discriminated union over every event frame the snapshot stream emits. */
export const snapshotStreamEventSchema = z.discriminatedUnion("kind", [
	snapshotStreamSnapshotEventSchema,
	snapshotStreamEntryEventSchema,
	snapshotStreamRemovedEventSchema,
]);

// ─── Healthz ────────────────────────────────────────────────────────────────

export const healthzResponseSchema = z
	.object({
		ok: z.boolean(),
		version: z.string().optional(),
	})
	.strict();

// ─── Usage ─────────────────────────────────────────────────────────────────

/**
 * Broker `/v1/usage` response. Reports are full {@link UsageReport}s minus the
 * heavy provider-specific `raw` field (the server strips it before send) — we
 * keep `raw` optional in the underlying schema so a misconfigured broker that
 * forgot to strip still validates.
 */
export const usageResponseSchema = z
	.object({
		generatedAt: z.number(),
		reports: z.array(usageReportSchema),
		denied: z
			.array(
				z
					.object({ credentialId: z.number().int().positive(), deniedAt: z.number().finite(), token: z.string() })
					.strict(),
			)
			.optional(),
	})
	.strict();

// ─── Refresh ───────────────────────────────────────────────────────────────

export const credentialRefreshRequestSchema = z
	.object({
		clientId: z.string().optional(),
		clientSecret: z.string().optional(),
		expectedRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
		rejectedAccessToken: z.string().optional(),
	})
	.strict();

export const credentialRefreshResponseSchema = z
	.object({
		entry: credentialSnapshotEntrySchema,
	})
	.strict();

// ─── Disable ───────────────────────────────────────────────────────────────

export const credentialDisableRequestSchema = z
	.object({
		cause: z.string().optional(),
		expectedRevision: z.number().int().positive().optional(),
	})
	.strict();

export const credentialDisableResponseSchema = z
	.object({
		ok: z.boolean(),
	})
	.strict();

// ─── Upload ────────────────────────────────────────────────────────────────
const credentialIfAbsentReasonSchema = z.enum([
	"inserted",
	"updated-existing",
	"skipped-existing",
	"skipped-existing-runtime",
	"skipped-existing-config",
	"skipped-existing-env",
	"skipped-existing-fallback",
	"skipped-invalid",
]);

export const credentialReplaceRequestSchema = z
	.object({
		provider: z.string().min(1),
		credentials: z.array(writableAuthCredentialSchema),
	})
	.strict();

export const credentialBindOriginRequestSchema = z
	.object({
		provider: z.string().min(1),
		baseUrl: z
			.string()
			.min(1)
			.refine(value => resolveMCPOAuthResourceOrigin(value) !== undefined, {
				message: "baseUrl must be a canonical HTTP(S) URL",
			}),
		hold: z.boolean().optional(),
	})
	.strict();

export const credentialBindOriginResponseSchema = z
	.object({ bound: z.number().int().min(0), guard: z.string().min(1).optional() })
	.strict();

export const credentialOriginGuardCheckRequestSchema = z
	.object({
		provider: z.string().min(1),
		baseUrl: z
			.string()
			.min(1)
			.refine(value => resolveMCPOAuthResourceOrigin(value) !== undefined, {
				message: "baseUrl must be a canonical HTTP(S) URL",
			}),
		guard: z.string().min(1),
	})
	.strict();

export const credentialOriginGuardCheckResponseSchema = z.object({ bound: z.number().int().min(0) }).strict();

export const credentialOriginGuardReleaseRequestSchema = z
	.object({ provider: z.string().min(1), guard: z.string().min(1) })
	.strict();

export const credentialOriginGuardReleaseResponseSchema = z.object({ ok: z.literal(true) }).strict();

export const credentialUploadRequestSchema = z
	.object({
		provider: z.string().min(1),
		credential: writableAuthCredentialSchema,
	})
	.strict();

export const credentialUploadResponseSchema = z
	.object({
		entries: z.array(credentialSnapshotEntrySchema),
		epoch: z.string().min(1).optional(),
	})
	.strict();

/** Legacy brokers returned `{ok:true}`; current brokers return the replacement receipt. */
export const credentialReplaceResponseSchema = z.union([
	credentialUploadResponseSchema,
	z.object({ ok: z.literal(true) }).strict(),
]);

export const credentialIfAbsentUploadResponseSchema = z
	.object({
		inserted: z.boolean(),
		reason: credentialIfAbsentReasonSchema,
		entries: z.array(credentialSnapshotEntrySchema),
		epoch: z.string().min(1).optional(),
	})
	.strict();

export const credentialReadbackRequestSchema = z
	.object({
		provider: z.string().min(1),
		credentialIds: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1),
	})
	.strict();

export const credentialReadbackResponseSchema = z
	.object({
		status: z.enum(["provider_unserved", "served", "unresolved"]),
		epoch: z.string().min(1).optional(),
	})
	.strict();
