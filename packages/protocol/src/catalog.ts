import type { FileRef } from "./files";
import type { OriginRef } from "./origin";
import type { ReactionAction, ReactionRef } from "./reactions";

/**
 * Typed verb + event catalogs for profile v0.1. Catalogs grow additively per
 * phase inside the fixed generic envelope (ARCH-006). The gateway action
 * registry must cover every entry here — enforced by sdk-coverage-inventory.
 *
 * P1 additions: non-loopback chat origins, engagement metadata, ledger-backed
 * delivery settlement verbs, and redelivery labeling on chat.message.
 */

/**
 * Allowlisted classification of a failed delivery attempt. Adapter failure
 * reasons are free text (platform bodies, credentials); only this code is kept.
 */
export type DeliveryErrorCode =
	| "rate_limited"
	| "timeout"
	| "network"
	| "not_found"
	| "forbidden"
	| "invalid_request"
	| "other";

export type FunctionalReadinessCategory = "session_create" | "turn" | "delivery" | "monitor_delivery";

export interface FunctionalReadinessFailure {
	readonly category: FunctionalReadinessCategory;
	readonly code: string;
	readonly detail: string;
	readonly at: string;
	readonly origin?: string;
	readonly consecutiveFailures: number;
}

export interface GatewayReadinessResult {
	readonly ready: boolean;
	readonly state: "ready" | "degraded";
	readonly windowMs: number;
	readonly failureThreshold: number;
	readonly reason: string | null;
	readonly failure: FunctionalReadinessFailure | null;
}

/**
 * `gateway.adapterOwners` (#862 finding 3): an authenticated adapter's live
 * replacement for the owner set it announced on hello. Sent only by the
 * adapter that reported those owners; the gateway keeps it per connection.
 */
export interface AdapterOwnersParams {
	/** Platform the ids belong to; must match the connection's declared platform. */
	readonly platform: string;
	/** The replacement owner ids. Omitted (or empty) clears the set: revocation fails closed. */
	readonly ownerIds?: readonly string[];
}

export interface AdapterOwnersResult {
	readonly recorded: true;
	/** The set the gateway now holds: the filtered ids, or undefined when cleared. */
	readonly ownerIds?: readonly string[];
}

export interface GatewayStatusResult {
	readonly profileVersion: string;
	readonly capabilities: readonly string[];
	readonly pid: number;
	readonly startedAt: string;
	readonly schemaVersion: number;
	/** Functional health when reported; older gateways may omit this additive field. */
	readonly readiness?: GatewayReadinessResult;
	/** Session census (grows in later phases). */
	readonly sessions: { readonly active: number };
	/** Delivery ledger health (P1+). */
	readonly delivery?: {
		readonly pending: number;
		readonly oldestPendingAgeMs: number | null;
		readonly expired: number;
		readonly recentExpired: readonly {
			readonly deliveryId: string;
			readonly originKey: string;
			readonly attempts: number;
			readonly expiredAt: string;
			readonly lastError: DeliveryErrorCode | null;
		}[];
		/** The five oldest unsettled rows with their retry diagnostics (metadata only). */
		readonly recentPending: readonly {
			readonly deliveryId: string;
			readonly originKey: string;
			readonly state: "pending" | "inflight" | "failed_ambiguous";
			readonly attempts: number;
			readonly lastError: DeliveryErrorCode | null;
			readonly nextRetryAt: string | null;
			readonly createdAt: string;
		}[];
	};
	/** Aggregate-only conversation diff health; never includes message bodies. */
	readonly contextDiff?: ConversationContextDiagnostics;
	/**
	 * Operator counters for the bot-audience guard: addressed messages declined by
	 * the consecutive-turn budget, and admissions stopped by the runaway rate limit.
	 */
	readonly engagement?: { readonly botAudienceDeclines: number; readonly botAudienceRateLimited: number };
	/**
	 * Connected clients with their process generation. `staleGeneration` marks a
	 * client whose process predates this gateway process: the adapter survived a
	 * gateway-only restart and is serving the previous generation.
	 */
	readonly clients?: readonly {
		readonly name: string;
		readonly startedAt?: string;
		readonly connectedAt: string;
		readonly staleGeneration: boolean;
	}[];
}

export interface ConversationContextDiagnostics {
	readonly unread: number;
	readonly expired: number;
	readonly truncated: number;
	readonly omittedOldestAt: string | null;
	readonly omittedNewestAt: string | null;
	/** Durable reset floor for a specific origin; null on aggregate projections. */
	readonly floorAt: string | null;
}

/**
 * The message an inbound message replies to, when the platform reports one.
 *
 * A reply is the only signal that says *which* of the many messages in a busy
 * room is being answered, so it is carried as metadata rather than folded into
 * engagement decisions. Every field except `messageId` is optional on purpose:
 * platforms hand out the reference id eagerly but the referenced author and
 * text only when they are already resolved, and an adapter must never delay
 * inbound handling on an extra API fetch to fill this in. Absent beats guessed.
 */
export interface ReplyContext {
	/** Platform-scoped id of the referenced message. Always known when a reply exists. */
	readonly messageId: string;
	/** Platform-scoped author id of the referenced message, when it is already resolved. */
	readonly authorId?: string;
	/** Display name of the referenced author, resolved with the same precedence as `authorName`. */
	readonly authorName?: string;
	/**
	 * True when the referenced message was authored by our own agent account,
	 * false when it was authored by somebody else. Absent means the referenced
	 * author is unknown, so ownership could not be decided — never assume false.
	 */
	readonly fromSelf?: boolean;
	/** Short single-line excerpt of the referenced text, when the platform included it. */
	readonly excerpt?: string;
}

/** Inbound engagement metadata supplied by adapters for group-capable origins. */
export interface EngagementContext {
	/** True when channel-policy admission considers the message addressed; open channels may set this for all messages. */
	readonly mentioned: boolean;
	/** True only for a literal @mention; unlike `mentioned`, this excludes open-channel admission and replies. */
	readonly explicitMention?: boolean;
	/**
	 * The message must be recorded but must never open a turn. Set by an adapter
	 * that backfills a message it knows the room has already moved past - e.g. a
	 * catch-up after an outage where the message is old and the persona has since
	 * answered in that conversation. Without it, a recovery pass answers hours-old
	 * messages as if they were new (live, 2026-09-17: a 16:21 mention re-answered
	 * at 18:29 after a gateway restart). Overrides every other gate.
	 */
	readonly contextOnly?: boolean;
	/** True when the origin is a group surface (channel/thread/topic), false for DMs. */
	readonly group: boolean;
	/** Platform-scoped author id of the inbound message. */
	readonly authorId: string;
	/** True when the platform marks the author as a bot/automation account. */
	readonly authorIsBot?: boolean;
	/**
	 * Name to address the author by: the per-surface display name a reader in the
	 * room actually sees, not the account handle. On Discord that is the guild
	 * nickname, then the global display name, then the handle.
	 */
	readonly authorName?: string;
	/**
	 * Raw platform handle, kept separately for identification and logs. Prefer
	 * `authorName` when speaking to or about the author.
	 */
	readonly authorHandle?: string;
	/**
	 * Server/clan tag the author wears next to their name, when the platform has
	 * such a badge and the author enabled it. On Discord this is the primary
	 * guild tag (`User#primaryGuild.tag`), which is exactly what a reader in the
	 * room sees and what tells them which server that account belongs to — the
	 * persona was blind to it while every human could read it.
	 */
	readonly authorServerTag?: string;
	/** Human-readable conversation label (channel/group name) when available. */
	readonly channelLabel?: string;
	/** Human-readable server/guild/workspace label when the platform has one above the channel. */
	readonly serverLabel?: string;
	/**
	 * The message this one replies to, when the platform reports a reply. Absent
	 * for every message that is not a reply, so existing payloads are unchanged.
	 * A platform adapter may treat `fromSelf` as an addressed signal alongside a
	 * real mention; the gateway still applies the configured mode and audience.
	 */
	readonly replyTo?: ReplyContext;
}

export interface PromptImage {
	readonly data: string;
	readonly mimeType: "image/jpeg";
}

export interface ChatSendParams {
	readonly origin: OriginRef;
	readonly text: string;
	/** Prepared, bounded JPEG images attached to the prompt. */
	readonly images?: readonly PromptImage[];
	/** Stable platform message id for idempotent live/backfill ingestion. */
	readonly messageId?: string;
	/** Platform event time, when available; ordering and age policy use this value. */
	readonly receivedAt?: string;
	/** Required for non-loopback origins; the gateway applies engagement policy. */
	readonly engagement?: EngagementContext;
}

/**
 * A platform message the gateway already ingested was edited. The edit is not
 * a new message: the gateway streams it into the same session as an update of
 * a `[MESSAGE POINTER: <messageId>]`, steered into the running turn or sent
 * as the next one. An edit of a message the gateway never saw is ignored.
 */
export interface ChatEditParams {
	readonly origin: OriginRef;
	/** Platform id of the message that was edited (the original `chat.send` messageId). */
	readonly messageId: string;
	/** The full new body. */
	readonly text: string;
	/** Platform edit time, when available. */
	readonly receivedAt?: string;
	/** Required for non-loopback origins; the gateway applies engagement policy. */
	readonly engagement?: EngagementContext;
}

export interface ChatEditResult {
	/** Gateway-assigned turn id for the update, or null when it was declined or the message is unknown. */
	readonly turnId: string | null;
	readonly engaged: boolean;
}

/**
 * What a working turn is doing right now, for the presence hint. `tool` names
 * the tool being run (with the model's stated intent or a short argument
 * summary as `detail`); `thinking` is the model reading a tool result;
 * `writing` is assistant text being produced. Labels are bounded, single-line
 * and control-character free: they are rendered verbatim into chat.
 */
export interface ChatProgressActivity {
	readonly kind: "tool" | "thinking" | "writing";
	readonly label: string;
	readonly detail?: string;
}

/** Periodic liveness for a long-running turn: the persona is working, not gone. */
export interface ChatProgressPayload {
	readonly turnId: string;
	readonly origin: OriginRef;
	/** Wall-clock milliseconds since the turn was accepted. */
	readonly elapsedMs: number;
	/** Tool executions the turn has started so far. */
	readonly toolCalls: number;
	/** Output tokens produced so far (exact per completed message, estimated between). */
	readonly outputTokens: number;
	/** The current activity, when the tail has reported one. Absent before the first tool/text frame. */
	readonly activity?: ChatProgressActivity;
	/**
	 * True on the last progress event of a turn, including a turn that ends with a
	 * silence token and therefore delivers nothing.
	 *
	 * Adapters render progress as a temporary message and clear it when the reply
	 * lands. A suppressed turn has no delivery, so without this flag the "working"
	 * message is orphaned in the channel forever - which is exactly what happened
	 * in every `open` channel where the persona chose to stay silent.
	 */
	readonly final?: boolean;
}

export interface ChatSendResult {
	/**
	 * Gateway-assigned turn id, or null when engagement policy declined the
	 * message (not mentioned in a mention-gated group). Declined messages are
	 * still context, never commands.
	 */
	readonly turnId: string | null;
	readonly engaged: boolean;
}

export interface ChatMessagePayload {
	readonly turnId: string;
	readonly origin: OriginRef;
	readonly role: "assistant";
	readonly text: string;
	/**
	 * True when this is the final message of the turn. Mid-work speech and
	 * reactions are `false`: the turn is still running, so adapters keep its
	 * working status (typing, presence) up. A reply that already streamed
	 * mid-turn is not re-sent, so the final progress tick is the authoritative
	 * end-of-turn signal.
	 */
	readonly final: boolean;
	/**
	 * Ledger delivery id when this message requires platform delivery
	 * settlement (non-loopback origins). Adapters MUST settle it via
	 * delivery.confirm / delivery.fail.
	 */
	readonly deliveryId?: string;
	/** Platform message id this message replies to (reply-threading), when the persona chose one. */
	readonly replyToMessageId?: string;
	/** True when re-emitted from the ledger after a restart. */
	readonly redelivered?: boolean;
	/**
	 * True when the original send was mid-flight at crash time: the platform
	 * may already have the message, so adapters must deliver with a visible
	 * duplicate label (honest at-least-once, spec fact 14).
	 */
	readonly duplicateWarning?: boolean;
	/**
	 * When present this delivery is a REACTION, not a message: the adapter must
	 * react to `reaction.targetMessageId` and post nothing. `text` still carries
	 * the bare unicode emoji so an adapter without reaction support degrades to a
	 * visible acknowledgement instead of a lost delivery.
	 */
	readonly reaction?: ReactionRef;
	/**
	 * When present this delivery is a FILE UPLOAD: the adapter uploads `file.path`
	 * into the conversation (inside `replyToMessageId`'s thread when set) and posts
	 * no other message. `text` carries a short "📎 name" line so an adapter without
	 * upload support degrades to a visible mention instead of a lost delivery.
	 */
	readonly file?: FileRef;
	/**
	 * When present the adapter must ALSO post this text as a spoken voice
	 * message, in addition to delivering `text` normally.
	 *
	 * Set when the turn was triggered by a voice message: the owner asked for a
	 * voice reply to be paired with its text automatically, decided by the
	 * inbound modality rather than by anything the persona has to remember.
	 * The two cannot share one platform message — Discord requires empty content
	 * on a voice message — so the adapter sends text first, then the audio.
	 *
	 * Absent on redelivery after a restart: the modality lives with the in-flight
	 * turn, not in the delivery ledger, so a recovered delivery degrades to
	 * text-only. Text is the deliverable and voice is the courtesy, so that is
	 * the safe direction to lose.
	 */
	readonly voiceText?: string;
	/**
	 * When present, this delivery is an interactive panel for asking the user to
	 * select from predefined options (e.g., buttons). Adapters render this as an
	 * interactive UI element with a plain-text fallback if interactivity is unavailable.
	 * The panel expires after `expiresAt` and becomes read-only.
	 */
	readonly askUserPanel?: {
		/** Unique identifier for this panel instance. */
		panelId: string;
		/** Question to display to the user. */
		question: string;
		/** ISO-8601 timestamp when this panel expires and becomes non-interactive. */
		expiresAt: string;
		/** Selectable options the user can choose from. */
		options: readonly {
			/** Unique identifier for this option. */
			id: string;
			/** Display label for this option. */
			label: string;
		}[];
	};
	/**
	 * When present, this delivery is an interactive approval panel for permission decisions.
	 * Adapters render the offered options as interactive buttons with a plain-text fallback if
	 * interactivity is unavailable. The panel expires after `expiresAt` and becomes read-only.
	 */
	readonly approvalPanel?: {
		/** Unique identifier for this panel instance. */
		panelId: string;
		/** Message describing what requires approval. */
		message: string;
		/** ISO-8601 timestamp when this panel expires and becomes non-interactive. */
		expiresAt: string;
		/** Offered permission options; empty if not a permission request. */
		options?: readonly {
			/** Unique identifier for this option. */
			optionId: string;
			/** Display name for this option. */
			name: string;
			/** Option kind (e.g., 'allow_once', 'reject_once'). */
			kind: string;
		}[];
	};
	/**
	 * When present, monitors with changeOnlyPolicy=true can track this delivery for
	 * deduplication across separate monitor fires. Adapters must pass this to
	 * delivery.confirm so the gateway can update its last-delivered revision state.
	 * See issue #930.
	 */
	readonly changeOnlyMetadata?: {
		readonly factKey: string;
		readonly revision: string;
		readonly monitorId: string;
	};
}

export interface DeliveryConfirmParams {
	readonly deliveryId: string;
}

export interface DeliveryFailParams {
	readonly deliveryId: string;
	readonly reason: string;
	/** True when the send may have reached the platform (ambiguous outcome). */
	readonly ambiguous?: boolean;
}

export interface OpsRedeliverParams {
	readonly deliveryId?: string;
	readonly since?: string;
}

/**
 * Cross-session recall (P2, spec fact 10): on-demand, bounded, source-cited.
 * Never returns raw transcripts; snippets are working-memory digests and every
 * snippet names its source origin.
 */
export interface SessionRecallParams {
	/** Free-text relevance query; empty returns most-recent snippets. */
	readonly query?: string;
	/** Max snippets returned; server clamps to its own ceiling. */
	readonly limit?: number;
	/** Origin the request is made on behalf of; excluded from results. */
	readonly requestingOrigin?: OriginRef;
}

export interface RecallSnippet {
	/** Source origin citation — always present (spec fact 10). */
	readonly origin: OriginRef;
	/** Bounded digest text, never raw transcript. */
	readonly text: string;
	readonly at: string;
}

export interface SessionRecallResult {
	readonly snippets: readonly RecallSnippet[];
}

export interface SessionListResult {
	readonly sessions: readonly {
		readonly origin: OriginRef;
		readonly createdAt: string;
		readonly lastActivityAt: string | null;
		readonly epoch: number;
		readonly bootstrap: SessionBootstrapProjection;
	}[];
}

/**
 * `/model set` choices (session.modelChoices): preset names from the gjc
 * profile's `models.yml` `profiles:` map plus the configured gateway selector,
 * then the `provider/model` ids gjc lists (`gjc --list-models`). Fails soft: an
 * unreadable catalog yields fewer (or no) choices, never an error. Preset names
 * are private to the owner: the result is empty unless `authorId` is the
 * configured owner (`ownerTarget.origin.peerId`) or an owner the Discord
 * adapter resolved from the application (`adapter.ownerIds`, issue #862).
 */
export interface SessionModelChoicesParams {
	/** Platform user id of whoever is typing the `/model set` choice. */
	readonly authorId?: string;
	/**
	 * Platform the typing user speaks on, when the caller is an adapter
	 * (#862). Adapter-reported application owners are authority only for this
	 * platform; omitting it still matches the configured `ownerTarget`.
	 */
	readonly originPlatform?: "discord";
}

export interface SessionModelChoicesResult {
	readonly choices: readonly string[];
}

export interface SessionBootstrapProjection {
	readonly epoch: number;
	readonly pending: boolean;
	readonly appliedAt: string | null;
	readonly includedSections: readonly string[];
	readonly byteCount: number;
	readonly truncated: boolean;
	readonly diagnostics: readonly string[];
}

/**
 * Memory system surface (P3, spec fact 8): filesystem-first Markdown memory.
 * memory.audit runs the structural validator; memory.autolink commits canonical
 * crosslinks; memory.search is map-then-BM25 retrieval over the canonical tree.
 * Audit and autolink return an operation ID immediately and expose the outcome
 * through memory.status, so client request timeouts do not imply operation failure.
 */
export interface MemoryOperationAccepted {
	readonly opRef: string;
}

export interface MemoryAuditResult {
	readonly ok: boolean;
	readonly issues: readonly {
		readonly code: string;
		readonly path: string;
		readonly message: string;
	}[];
}

export interface MemoryAutolinkResult {
	readonly filesChanged: number;
	readonly linksAdded: number;
	readonly aliases: number;
	readonly commitSha: string | null;
	readonly elapsedMs: number;
}

export interface MemoryOperationStatusResult {
	readonly status: "pending" | "completed" | "failed";
	readonly elapsedMs: number;
	readonly result?: MemoryAuditResult | MemoryAutolinkResult;
	readonly error?: string;
}

export interface MemorySearchParams {
	readonly query: string;
	readonly limit?: number;
}

export interface MemorySearchResult {
	readonly hits: readonly {
		readonly path: string;
		readonly score: number;
		readonly excerpt: string;
	}[];
}

/**
 * Monitor surface (P4, spec facts 7/11/12/19): unified Monitor abstraction.
 * A cron is a Monitor with a periodic static trigger. Event types are declared
 * at creation, never inferred; unknown types route to the catch-all session.
 */
export type TriggerSpec =
	| { readonly kind: "cron"; readonly schedule: string; readonly timezone?: string }
	| { readonly kind: "webhook"; readonly route: string }
	| { readonly kind: "watcher"; readonly root: string; readonly debounceMs?: number }
	| { readonly kind: "script"; readonly command: readonly string[]; readonly intervalMs: number };

export type BurstPolicyKind = "coalesce" | "dedupe" | "serialize" | "drop";
export type MonitorOverlapPolicy = "queue" | "skip";
export type MonitorModelSelection = string | { readonly preset: string };
export type MonitorServiceTier =
	| "none"
	| "auto"
	| "default"
	| "flex"
	| "scale"
	| "priority"
	| "openai-only"
	| "claude-only";

/**
 * Where a monitor's authored output goes. Destination and mentions are typed
 * fields so they are never encoded into an event type or recovered from
 * instruction prose (issue #180).
 */
export interface MonitorChannelTarget {
	readonly origin: OriginRef;
	/**
	 * Platform user ids pinged at the start of every delivered note, as `<@id>`.
	 * Discord and Slack targets only.
	 */
	readonly mentionUserIds?: readonly string[];
}

export interface MonitorSpec {
	readonly name: string;
	readonly trigger: TriggerSpec;
	/** Declared event types this monitor may emit (spec fact 19). */
	readonly eventTypes: readonly string[];
	/** Burst policy; coalesce when unspecified (spec fact 12). */
	readonly burstPolicy?: BurstPolicyKind;
	/**
	 * What a new fire does while an earlier event of the same monitor is still
	 * awaiting authoring (admitted, batched, dispatched or failed-and-retrying).
	 * `queue` (default) admits it behind the predecessor; `skip` records it as
	 * the terminal stage `skipped` and never authors it, so a monitor slower
	 * than its own cadence cannot stack stale reports (issue #83).
	 */
	readonly overlap?: MonitorOverlapPolicy;
	/** Channel target for authored output: at most one (spec fact 7). */
	readonly channelTarget?: MonitorChannelTarget | null;
	/**
	 * Per-monitor execution instruction handed to the authoring turn. Without it
	 * a monitor's session only learns that an event fired, so it can do nothing
	 * but write a receipt note. Free text, bounded length; the JSON-array
	 * response contract is unaffected.
	 */
	readonly instruction?: string;
	/**
	 * Procedure/doctrine files this monitor follows, relative to the session
	 * workspace (`memory/...` reaches the memory corpus). They are re-read on
	 * EVERY firing and their current content is handed to the authoring turn, so
	 * an edit reaches a long-lived event-type session on the very next firing.
	 */
	readonly procedureFiles?: readonly string[];
	/** Absent means inherit the gateway default; present overrides this monitor's authoring session. */
	readonly model?: MonitorModelSelection;
	/** Absent means inherit the gateway default; present overrides this monitor's request tier. */
	readonly serviceTier?: MonitorServiceTier;
	/**
	 * After an answered authoring turn at or above this session context size in
	 * tokens, arm a roll. The next fresh dispatch starts a new session epoch
	 * seeded with the monitor digest. Unset means never roll on context size.
	 */
	readonly contextRollTokens?: number;
	/** Inject each reportable authored result as an internal report into this conversation session. */
	readonly reportTo?: OriginRef | null;
	/**
	 * When true, suppress delivery of authored notes with duplicate fact key and revision.
	 * The authoring turn should provide structured `factKey` and `revision` fields in each
	 * JSON response entry when this is enabled. Each unique revision is published once per
	 * authorized audience; re-delivery of an identical revision is recorded in the audit
	 * but suppressed from public output. See issue #930.
	 */
	readonly changeOnlyPolicy?: boolean;
	readonly enabled?: boolean;
}

export interface MonitorRecord extends MonitorSpec {
	readonly monitorId: string;
	readonly createdAt: string;
	readonly burstPolicy: BurstPolicyKind;
	readonly overlap: MonitorOverlapPolicy;
	readonly enabled: boolean;
}

export interface MonitorUpdateParams extends Partial<Omit<MonitorSpec, "trigger" | "contextRollTokens">> {
	readonly monitorId: string;
	/** Null clears the observed-usage roll threshold on update. */
	readonly contextRollTokens?: number | null;
	/** Replace the trigger spec; use schedule to change only a cron schedule. */
	readonly trigger?: TriggerSpec;
	/** Change the schedule while retaining the monitor's existing cron trigger. */
	readonly schedule?: string;
}
export interface MonitorScheduleProjection {
	readonly effectiveTimezone: string | null;
	readonly nextFireAt: { readonly local: string; readonly utc: string } | null;
}

export const PROTOCOL_FAILURE_REASONS = [
	"protocol_response_not_array",
	"protocol_entry_missing_field",
	"protocol_unknown_event",
	"protocol_duplicate_event",
	"protocol_omitted_event",
	"protocol_unparseable_json",
	"protocol_off_contract",
] as const;
export type ProtocolFailureReason = (typeof PROTOCOL_FAILURE_REASONS)[number];

export interface MonitorProtocolFailureRecord {
	readonly reason: ProtocolFailureReason;
	readonly failedAt: string;
	readonly responseByteLength: number;
	/** Null when the invalid response could not be parsed as an array. */
	readonly responseEntryCount: number | null;
}

export interface MonitorEventRecovery {
	readonly protocolFailures: readonly MonitorProtocolFailureRecord[];
	readonly firstFailedAt: string;
	readonly deliveredAt: string | null;
	readonly recoveryLatencyMs: number | null;
	readonly dispatchAttempts: number;
}

export interface MonitorTestParams {
	readonly monitorId: string;
	readonly eventType?: string;
	readonly payload?: unknown;
}

/** Cron slots refused by catch-up policy after downtime; never silently dropped (issue #157). */
export interface MonitorCatchUpDiagnostic {
	readonly skippedTotal: number;
	readonly lastSkip: {
		readonly count: number;
		readonly oldest: string;
		readonly newest: string;
		readonly recordedAt: string;
	};
}
export interface MonitorEventRecord {
	readonly eventId: string;
	readonly monitorId: string;
	readonly eventType: string;
	readonly firedAt: string;
	readonly stage: string;
	/** For a `skipped` event: the in-flight predecessor that held the monitor's slot (issue #83). */
	readonly skippedBy?: string;
	/** Historical authority hold; stage remains the recorded historical stage. */
	readonly quarantined?: boolean;
	readonly reason?: string;
	/** Procedure file versions the authoring turn was given; present once authored with declared procedure files. */
	readonly procedure?: readonly MonitorProcedureVersion[];
	readonly recovery?: MonitorEventRecovery;
}

/** Result of an operator action on one monitor event. */
export interface MonitorEventOperatorResult {
	readonly eventId: string;
	readonly done: boolean;
	readonly previousStage?: string;
	readonly reason?: string;
}

/** Version of one declared procedure file as read for one firing. */
export interface MonitorProcedureVersion {
	readonly path: string;
	readonly status: "ok" | "truncated" | "missing" | "unreadable" | "too_large" | "outside_root";
	/** sha256 of the full file bytes, when the file was read. */
	readonly sha256?: string;
	readonly mtime?: string;
}

/** Authenticated SDK refusal codes; some can refer to already-admitted logical work. */
export const WORK_REFUSAL_CODES: ReadonlySet<string> = new Set([
	"busy",
	"steer_refused",
	"invalid_params",
	"not_running",
	"no_active_turn",
	"client_ref_conflict",
	"session_not_found",
]);

/** Safe diagnostics include the redacted fallback, which is not itself proof of refusal. */
export function isWorkRefusalCause(value: unknown): value is string {
	return typeof value === "string" && (value === "sdk_refused" || WORK_REFUSAL_CODES.has(value));
}

/** A worker gjc session run: an isolated coding-register session doing delegated work. */
export interface WorkRunParams {
	/** Stable worker name; the same name resumes the same gjc session. */
	readonly name: string;
	readonly text: string;
	/** Working directory for the worker session (e.g. a repo checkout). */
	readonly cwd?: string;
	/** Absolute local Git repository path or Git URL used for the worktree and its push remote (issue #480). */
	readonly repo?: string;
	/** Base branch or ref for worktree creation when repo is specified (issue #480). */
	readonly base?: string;
	/**
	 * Explicit operator acknowledgement that lets a new attempt start while
	 * the durable job is awaiting_operator (issue #10 hold semantics).
	 */
	readonly resume?: boolean;
	/**
	 * Explicit operator-authorized successor in a distinct checkout; valid only
	 * for work.start, with repo and an immutable full SHA base, and without cwd
	 * or resume. The original unresolved execution is NOT stopped. The operator
	 * must review and isolate external effects before authorizing this recovery.
	 * A response-only predecessor retains its null report route; its captured
	 * authorization owner is checked independently of the delivery destination.
	 */
	readonly successorOf?: {
		readonly name: string;
		readonly opRef: string;
		readonly sessionId: string;
		readonly acknowledgeUnresolved: true;
	};
	/** Startup model: an explicit model id or a model profile preset; applied at session create and on every send. */
	readonly model?: string | { readonly preset: string };
	/** Untrusted routing hint linking this request to the calling GJC session. */
	readonly callerSessionId?: string;
}

/** Asynchronous starts and synchronous runs share the same caller metadata. */
export type WorkStartParams = WorkRunParams;

export type WorkStartResult =
	| {
			readonly started: true;
			readonly jobId: string;
			readonly opRef: string;
			readonly sessionKey: string;
			readonly sessionId: string;
			/** Exact task/model successor retry: the original accepted operation, never a new send. */
			readonly alreadyStarted?: true;
	  }
	| {
			readonly started: false;
			readonly held: true;
			readonly jobId: string;
			readonly state: string;
			readonly reason: string;
	  };

/** Public structural projection; protocol must not depend on subsession. */
export interface PromptStatusBody {
	readonly status: "accepted" | "in_flight" | "terminal_ok" | "failed" | "unknown";
	readonly commandId?: string;
	readonly turnId?: string;
	readonly clientRef?: string;
	readonly acceptedAt?: number;
	readonly startedAt?: number;
	readonly terminalAt?: number;
	readonly receiptState?: "absent" | "present" | "missing" | "unknown";
	readonly outcome?: {
		readonly kind?: string;
		readonly reason?: string;
		readonly provenance?: string;
		readonly code?: string;
		readonly providerCode?: string;
		readonly phase?: string;
		readonly category?: string;
		readonly failureCauseDiagnostic?: string;
	};
	/** Gateway-filtered safe failure codes/messages, never raw SDK exceptions. */
	readonly error?: { readonly code?: string; readonly message?: string };
}

export interface WorkStatusParams {
	readonly name: string;
}

/** Read-only durable snapshot plus a matching-binding live operation query. */
export interface WorkStatusResult {
	readonly jobId: string;
	readonly state: string;
	readonly sessionId: string;
	readonly lastActivityAt: string | null;
	readonly attempt: {
		readonly opRef: string;
		readonly startedAt: string;
		readonly endedAt?: string;
		readonly endState?: string;
	} | null;
	readonly op: PromptStatusBody | null;
	/** Linked recovery remains inspectable when its live operation query is unavailable. */
	readonly opUnavailable?: true;
	readonly recoveryHold?: "execution_end_unproven";
	/** Original lane provenance, retained across later check-repair attempts and session replacement. */
	readonly successorOf?: {
		readonly name: string;
		readonly opRef: string;
		readonly sessionId: string;
		readonly baseSha: string;
		readonly authorizedAt: string;
	};
	readonly successor?: {
		readonly name: string;
		readonly opRef: string;
		readonly sessionId: string;
	};
	/**
	 * A fresh lane whose start is still being admitted (clone, worktree, bind,
	 * send) has no durable record yet: state `admitting`. If that admission
	 * failed, state `admission_failed` carries the bounded reason until the next
	 * start of the name (#707).
	 */
	readonly admission?: {
		readonly startedAt: string;
		readonly failedAt?: string;
		readonly reason?: string;
	};
	/** Repository binding information (issue #480) */
	readonly repository?: {
		/** Repository identity: a Git URL or the absolute local path supplied to work.start. */
		readonly url: string;
		readonly branch: string;
		readonly base?: string;
	};
}

/**
 * Standing operator directives (#604): constraints added mid-conversation that
 * every matching lane must follow. A directive added from a persona session
 * applies to the lanes that conversation started; one added outside any
 * conversation (the host operator) applies to every lane.
 */
export interface WorkDirectiveParams {
	readonly action: "add" | "list" | "remove";
	/** The directive text (add). */
	readonly text?: string;
	/** The directive to remove (remove). */
	readonly id?: string;
	readonly callerSessionId?: string;
}

export interface WorkDirective {
	readonly id: string;
	/** `owner` for every lane, otherwise the persona origin key whose lanes it binds. */
	readonly scope: string;
	readonly text: string;
	readonly createdAt: string;
}

export interface WorkDirectiveResult {
	/** Directives visible to the caller after the action. */
	readonly directives: readonly WorkDirective[];
	/** Add only: the open lanes the new directive was steered into. */
	readonly propagated?: readonly { readonly name: string; readonly steered: boolean; readonly reason?: string }[];
}

export interface WorkSteerParams {
	readonly name: string;
	readonly text: string;
}

export type WorkSteerResult =
	| { readonly steered: true; readonly clientRef: string }
	| { readonly steered: false; readonly reason: string };

export interface WorkRetireParams {
	readonly name?: string;
	readonly force?: boolean;
	readonly allDead?: boolean;
}

/**
 * Retirement closes the worker's gjc session and clears the gateway binding,
 * so the next `work.run` for that name creates a fresh session. A lane with an
 * open attempt is never retired from under its turn.
 *
 * When `force` is true, skip attempt-state checks and apply one of two paths:
 * 1. Broker liveness proof the session is dead or disowned: close as `host_lost` and rebind the epoch.
 * 2. Live session with idle foreground activity, unknown broker op status, no running background jobs,
 *    and an open attempt: settle the attempt as `operator_abandoned` and close the session. This abandonment
 *    path may fail if close() errors and the session remains live (binding is preserved).
 * `allDead` retires all dead lanes at once (implies force with path 1).
 */
export type WorkRetireResult =
	| {
			readonly retired: true;
			readonly sessionKey: string;
			readonly sessionId: string;
			readonly closed: boolean;
			readonly forced?: boolean;
	  }
	| { readonly retired: false; readonly sessionKey: string; readonly reason: string };

/** Structured detail carried by a `lane_capacity` error. */
export interface LaneCapacityDetail {
	readonly maxLanes: number;
	readonly active: number;
	/**
	 * Retirement candidates, idlest first, so the caller can free a slot
	 * deliberately. `idleMs` is -1 when the lane has no recorded activity.
	 * A candidate may still refuse retirement (open attempt, unproven end).
	 */
	readonly candidates: ReadonlyArray<{ readonly name: string; readonly idleMs: number; readonly state: string }>;
}

/**
 * Either a held outcome (the durable job is awaiting_operator after a crash /
 * restart and nothing ran) or a completed attempt carrying its durable job and
 * op identities.
 */
export type WorkRunResult =
	| { readonly held: true; readonly jobId: string; readonly state: string; readonly reason: string }
	| {
			readonly held: false;
			readonly text: string;
			readonly sessionKey: string;
			readonly jobId: string;
			readonly opRef: string;
	  };

/**
 * One page of `work.jobs`, newest `updated_at` first. Paged because a home
 * accumulates lane jobs without bound and the full projection outgrows the
 * 1 MiB frame.
 */
export interface WorkJobsParams {
	/** 1..WORK_JOBS_MAX_LIMIT; defaults to WORK_JOBS_DEFAULT_LIMIT. */
	readonly limit?: number;
	/** Rows to skip; defaults to 0. */
	readonly offset?: number;
}
export const WORK_JOBS_DEFAULT_LIMIT = 100;
export const WORK_JOBS_MAX_LIMIT = 500;

/** Operator projection over durable lane jobs (issue #10). */
export interface WorkJobsResult {
	/** Every lane job in the home, not just this page. */
	readonly total: number;
	readonly offset: number;
	readonly jobs: Array<{
		readonly job_id: string;
		readonly lane_key: string;
		readonly state: string;
		/** Historical authority hold; state remains the recorded historical state. */
		readonly quarantined?: boolean;
		readonly reason?: string;
		readonly branch: string;
		readonly worktree_path: string;
		readonly session_id: string;
		readonly last_activity_at: string | null;
		readonly updated_at: string;
		/** Worktree HEAD (issue #67): progress evidence that survives an op dying; null when unreadable. */
		readonly last_commit: { readonly sha: string; readonly subject: string; readonly committed_at: string } | null;
		/** When the job was accepted; absent on a corrupt record. */
		readonly accepted_at?: string;
		/** The current attempt, a detail of the job; absent on a corrupt record. */
		readonly attempt?: { readonly op_ref: string; readonly started_at: string; readonly ended_at?: string } | null;
		readonly reports?: {
			readonly pending: number;
			readonly claimed: number;
			readonly held: number;
			readonly undeliverable: number;
		};
	}>;
}

/**
 * Live config reload. `changed` are the reloadable fields actually applied,
 * `restartRequired` names edited fields only a restart can apply, and `ignored`
 * names edited fields no code reads at all — so the caller is never told a field
 * took effect when it did not.
 */
export type ConfigReloadResult =
	| {
			readonly ok: true;
			readonly changed: readonly string[];
			readonly restartRequired: readonly string[];
			readonly ignored: readonly string[];
	  }
	| {
			readonly ok: false;
			readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
	  };

/**
 * Outbound reaction (chat.react): react to ONE specific message in ONE specific
 * origin. The target message id is required — "react to the last message" is not
 * expressible, because "last" changes under you. `emoji` accepts any allowlisted
 * Outbound reaction (chat.react): react to ONE specific message in ONE specific
 * spelling (`👍`, `thumbsup`, `:thumbsup:`) and is canonicalized by the gateway.
 *
 * Allowlisted is not the same as deliverable: a platform may accept only part of
 * the allowlist (Telegram publishes a fixed reaction set), and the gateway
 * refuses an emoji that origin cannot express rather than queueing a delivery
 * that can only fail. `reactionAllowlistFor(platform)` is what a caller should
 * offer.
 *
 * `action` defaults to "add"; removal is only allowed for reactions the persona
 * itself added (tracked by the gateway). Removal frees budget entries.
 */
export interface ChatReactParams {
	readonly origin: OriginRef;
	readonly targetMessageId: string;
	readonly emoji: string;
	readonly action?: ReactionAction;
}

export interface ChatReactResult {
	/** Ledger delivery id: adapters settle a reaction exactly like a message. */
	readonly deliveryId: string;
	/** Canonical unicode the gateway resolved the requested emoji to. */
	readonly emoji: string;
}

/**
 * Inbound reaction (engagement.reaction): someone reacted to a message, or took
 * their reaction back. This is engagement metadata and NEVER a turn: it is
 * recorded as conversation context for the next engaged turn to read, and it does
 * not wake the persona. `engaged` is therefore always false.
 */
export interface EngagementReactionParams {
	readonly origin: OriginRef;
	/** Platform id of the message that was reacted to. */
	readonly targetMessageId: string;
	/** Raw platform emoji as the reactor sent it; custom emoji without Unicode use `custom:<name>`. */
	readonly emoji: string;
	readonly action: ReactionAction;
	readonly engagement: EngagementContext;
}

export interface EngagementReactionResult {
	readonly recorded: boolean;
	/** Always false: a reaction is metadata, never a turn. */
	readonly engaged: false;
}

/**
 * Inbound panel response (engagement.panel_response): user answered an interactive
 * ask-user or approval panel question via Slack block actions.
 */
export interface EngagementPanelResponseParams {
	readonly origin: OriginRef;
	/** Unique identifier of the panel that was answered. */
	readonly panelId: string;
	/** Kind of panel response: option selection or approval decision. */
	readonly responseKind: "option_selected" | "approved" | "denied";
	/** Selected option id (for ask-user panels). */
	readonly selectedOptionId?: string;
	/** Slack user id who responded. */
	readonly responderId: string;
	/** Engagement metadata. */
	readonly engagement: EngagementContext;
}

export interface EngagementPanelResponseResult {
	readonly recorded: boolean;
	readonly engaged: false;
}

/**
 * Operator runtime-cycle projection (ops.cycle): a read-only, snapshot view of
 * where every runtime cycle currently stands — durable inbound dispatch,
 * delivery settlement, memory closure, monitor settlement — plus per-session
 * identity with epoch/provenance. Derived, never authoritative: the durable
 * SQLite rows and the delivery ledger remain the source of truth, and this
 * projection adds no writer of its own.
 */
export type CyclePhase = "idle" | "dispatching" | "delivering" | "draining" | "degraded";

/**
 * Fail-closed reason a phase cannot be reported as healthy. The projection
 * must never guess an optimistic phase over missing evidence.
 */
export type CycleGateReason =
	| "stale_session_identity"
	| "delivery_settlement_unknown"
	| "memory_closure_blocked"
	| "memory_git_index_locked"
	| "monitor_settlement_failed"
	| "monitor_settlement_stuck"
	| "monitor_authoring_lost"
	| "lane_capacity_exhausted"
	| "inbound_starved"
	| "agent_disk_headroom"
	| "gjc_unverified_version"
	| "monitor_dispatch_failing"
	| "broker_respawn_churn"
	| "broker_index_lock_blocked"
	| "broker_agent_unprovisioned"
	| "origin_silent";

/**
 * Why an unanswered origin is not moving, derived from durable state only:
 * `send_not_attempted` (bound, prompt never sent), `session_busy_wait` (the host
 * refused the prompt as busy), `operation_state_unknown` (sent, acceptance
 * unconfirmed), `turn_running` (accepted, not finished), `dispatch_pending`
 * (nothing bound: waiting on bind, host capacity or dispatch retry).
 */
export type OriginHoldReason =
	| "send_not_attempted"
	| "session_busy_wait"
	| "operation_state_unknown"
	| "turn_running"
	| "dispatch_pending";

/** An origin whose user messages have gone unanswered past the silence threshold (#688). */
export interface SilentOriginView {
	readonly originKey: string;
	/** Oldest unanswered platform message on the origin. */
	readonly oldestMessageId: string;
	readonly oldestPendingAgeMs: number;
	/** Unanswered platform messages older than the threshold. */
	readonly unanswered: number;
	/** Pending lane report backlog (internal diagnostic messages, not user messages). */
	readonly pendingLaneReports?: number;
	/** Oldest pending lane report when the backlog exceeds the threshold (#766). */
	readonly oldestLaneReportAgeMs?: number;
	/** The nonterminal trigger that owns the origin's current epoch; null when none is bound. */
	readonly blockingOpRef: string | null;
	readonly holdReason: OriginHoldReason;
}

/**
 * Free space on the filesystem holding the broker-bound GJC agent directory.
 * GJC owns and never reaps that directory (sessions, recovery snapshots), so
 * the gateway only observes headroom; null bytes mean the probe failed.
 */
export interface AgentDiskView {
	readonly path: string;
	readonly freeBytes: number | null;
	readonly totalBytes: number | null;
}

export interface CycleSessionView {
	/** Canonical, opaque origin key (protocol originKey; never reparsed). */
	readonly originKey: string;
	/** Validated origin ref for display provenance. */
	readonly origin: OriginRef;
	readonly epoch: number;
	/**
	 * Bound gjc session id. Empty string means the origin is mid-rebind:
	 * epoch was bumped (or the session was never created), so identity is
	 * stale by construction and turns rebind on dispatch.
	 */
	readonly sessionId: string;
	readonly createdAt: string;
	readonly lastActivityAt: string | null;
	/** Durable inbound messages still awaiting their turn for this origin. */
	readonly pendingInbound: number;
	/** Ledger deliveries not yet confirmed/expired for this origin. */
	readonly unsettledDeliveries: number;
	/** Oldest unsettled delivery age in ms, null when none are unsettled. */
	readonly oldestUnsettledAgeMs: number | null;
	/** Per-origin unread/omission diagnostics; never includes message bodies. */
	readonly contextDiff: ConversationContextDiagnostics;
	/** Durable metadata-only bootstrap projection; source bodies are never exposed. */
	readonly bootstrap: SessionBootstrapProjection;
}
export type SloDayStatus = "ok" | "failed" | "insufficient" | "pending";

export interface SloDayResult {
	readonly date: string;
	readonly status: SloDayStatus;
	readonly complete: boolean;
	readonly aliveMs: number;
	readonly maxUncoveredGapMs: number;
	readonly broker_unavailable: number;
	readonly persona_bind_failed: number;
	readonly excluded: number;
}

export interface OpsSloWindow {
	readonly id: string;
	readonly trigger: string;
	readonly state: string;
	readonly requestedAt: string;
	readonly finishedAt: string | null;
	readonly verified: boolean;
	readonly eligibleStart: string | null;
	readonly eligibleEnd: string | null;
	readonly overCapMs: number;
}

export interface OpsSloResult {
	readonly days: readonly SloDayResult[];
	readonly windows: readonly OpsSloWindow[];
	readonly ok: boolean;
}

/** Bounded, sanitized diagnosis for a recent monitor dispatch failure. */
export interface MonitorFailureDiagnostic {
	readonly eventId: string;
	readonly monitorId: string;
	readonly eventType: string;
	readonly stage: string;
	readonly failedAt: string;
	readonly code: string;
	readonly detail: string;
}

export interface OpsSloParams {
	readonly days?: number;
}

/**
 * One bounded page of per-session cycle details; cycle gates cover every session.
 * A parameterless legacy request errors rather than returning a partial session list.
 */
export interface OpsCycleParams {
	/** 1..OPS_CYCLE_MAX_LIMIT; defaults to OPS_CYCLE_DEFAULT_LIMIT. */
	readonly limit?: number;
	/** Rows to skip; defaults to 0. */
	readonly offset?: number;
}
export const OPS_CYCLE_DEFAULT_LIMIT = 100;
export const OPS_CYCLE_MAX_LIMIT = 500;

export interface OpsCycleResult {
	/** Aggregate runtime phase; "degraded" is emitted whenever gates is non-empty. */
	readonly phase: CyclePhase;
	/**
	 * Fail-closed gate reasons. Empty iff the cycle is healthy. Unknown
	 * settlement states surface as gates, never as healthy silence.
	 */
	readonly gates: readonly CycleGateReason[];
	readonly generatedAt: string;
	/** Gateway instance id that produced this snapshot (provenance). */
	readonly instanceId: string;
	/** True when a memory-closure drain is in flight at snapshot time. */
	readonly memoryClosing: boolean;
	/** Number of session rows in the home, independent of the requested page. */
	readonly sessionsTotal: number;
	/** Requested offset into the session rows; defaults to 0. */
	readonly sessionsOffset: number;
	readonly sessions: readonly CycleSessionView[];
	/** Settlement census of durable memory intents. */
	readonly memoryIntents: {
		readonly queued: number;
		readonly written: number;
		readonly committed: number;
		readonly receipted: number;
		readonly quarantined: number;
	};
	/** Observation-only memory git lock path and age; null when no lock is present. */
	readonly memoryGitIndexLock: { readonly path: string; readonly ageMs: number } | null;
	/** Monitor events not yet terminally settled, by stage. */
	readonly monitorEvents: { readonly stage: string; readonly count: number }[];
	/** Most recent monitor dispatch failure records, including their sanitized cause details. */
	readonly monitorFailures: readonly MonitorFailureDiagnostic[];
	/**
	 * Event types whose most recent terminal events (last 24h) exhausted retries
	 * with no authored output: `consecutive` lost slots, newest at `lastFiredAt`.
	 */
	readonly monitorAuthoringLost: readonly {
		readonly eventType: string;
		readonly consecutive: number;
		readonly lastFiredAt: string;
	}[];
	/** Origins with user messages unanswered past the silence threshold; non-empty raises `origin_silent`. */
	readonly silentOrigins: readonly SilentOriginView[];
	/** Delivery ledger census across all states. */
	readonly deliveries: {
		readonly pending: number;
		readonly inflight: number;
		readonly confirmed: number;
		readonly failedAmbiguous: number;
		readonly expired: number;
	};
	/** Durable inbound messages claimed but not completed right now. */
	readonly inFlightInbound: number;
	/** Durable inbound messages still awaiting their turn, across ALL origins. */
	readonly pendingInbound: number;
	/** Aggregate unread/omission diagnostics across origins. */
	readonly contextDiff: ConversationContextDiagnostics;
	/** Worker-lane census against the configured admission cap. */
	readonly lanes: { readonly active: number; readonly max: number };
	/** Agent-directory disk headroom; null when no broker agent directory is bound. */
	readonly agentDisk: AgentDiskView | null;
	/** Broker-owned copy of the operator's allowlisted GJC agent inputs. */
	readonly brokerAgent: {
		readonly status: "provisioned" | "unprovisioned" | "interrupted";
		readonly provisionedAt: string | null;
		readonly genId: string | null;
		readonly source: string | null;
		readonly entries: readonly {
			readonly name: string;
			readonly kind: string;
			readonly state:
				| "in_sync"
				| "source_changed"
				| "copy_changed"
				| "diverged"
				| "missing_source"
				| "missing_copy"
				| "absent";
		}[];
	} | null;
	/** Durable seven-day broker/persona SLO projection from meta evidence. */
	readonly slo: OpsSloResult;
}

export interface OpsDeliveryRow {
	readonly deliveryId: string;
	readonly turnId: string;
	readonly originKey: string;
	readonly conversationId: string;
	readonly state: string;
	readonly createdAt: string;
	readonly lastError: DeliveryErrorCode | null;
	readonly textPrefix: string;
}

export interface OpsDeliveriesParams {
	readonly since?: string;
	readonly state?: string;
	readonly limit?: number;
}

export interface OpsDeliveriesResult {
	readonly rows: readonly OpsDeliveryRow[];
}

/** Verb catalog: verb name -> { params, result } (documentation-level typing). */
export interface VerbCatalogV01 {
	"gateway.status": { params: undefined; result: GatewayStatusResult };
	"gateway.shutdown": { params: undefined; result: { readonly stopping: true } };
	"gateway.restart.prepare": {
		params: { readonly restartId: string; readonly waitMs?: number };
		result: { readonly ready: true; readonly drained: boolean };
	};
	"gateway.restart.cancel": {
		params: { readonly restartId: string };
		result: { readonly cancelled: boolean; readonly transferred?: boolean };
	};
	/**
	 * An authenticated adapter replaces the application-owner set it reported on
	 * its hello (#862 finding 3). Same authority rules as `hello.adapter`: the
	 * platform must match the connection's declared platform, an explicit
	 * `ownerTarget` still supersedes the set, and omitting `ownerIds` clears it
	 * (revocation; lookup failures resolve undefined, never a stale set).
	 */
	"gateway.adapterOwners": { params: AdapterOwnersParams; result: AdapterOwnersResult };
	"gateway.reloadConfig": { params: undefined; result: ConfigReloadResult };
	"chat.send": { params: ChatSendParams; result: ChatSendResult };
	"chat.edit": { params: ChatEditParams; result: ChatEditResult };
	"delivery.confirm": { params: DeliveryConfirmParams; result: { readonly settled: true } };
	"delivery.fail": { params: DeliveryFailParams; result: { readonly recorded: true } };
	"session.recall": { params: SessionRecallParams; result: SessionRecallResult };
	"session.list": { params: undefined; result: SessionListResult };
	"session.modelChoices": { params: SessionModelChoicesParams; result: SessionModelChoicesResult };
	"memory.audit": { params: undefined; result: MemoryOperationAccepted };
	"memory.autolink": { params: undefined; result: MemoryOperationAccepted };
	"memory.status": { params: { readonly opRef: string }; result: MemoryOperationStatusResult };
	"memory.search": { params: MemorySearchParams; result: MemorySearchResult };
	"monitor.add": { params: MonitorSpec; result: { readonly monitorId: string } };
	"monitor.update": { params: MonitorUpdateParams; result: { readonly monitorId: string } };
	"monitor.list": {
		params: undefined;
		result: {
			readonly monitors: readonly MonitorRecord[];
			readonly schedules: Readonly<Record<string, MonitorScheduleProjection>>;
		};
	};
	"monitor.inspect": {
		params: { readonly monitorId: string };
		result: {
			readonly monitor: MonitorRecord;
			readonly schedule: MonitorScheduleProjection;
			readonly recentEvents: readonly MonitorEventRecord[];
			/** Present once a cron catch-up sweep has refused slots under its age/count policy. */
			readonly catchUp?: MonitorCatchUpDiagnostic;
		};
	};
	"monitor.test": { params: MonitorTestParams; result: { readonly eventId: string } };
	"monitor.settle": {
		params: { readonly eventId: string };
		result: MonitorEventOperatorResult;
	};
	"monitor.retry": {
		params: { readonly eventId: string };
		result: MonitorEventOperatorResult;
	};
	"monitor.remove": { params: { readonly monitorId: string }; result: { readonly removed: true } };
	"ops.backup": {
		params: { readonly path: string };
		result: { readonly path: string; readonly bytes: number };
	};
	"ops.redeliver": { params: OpsRedeliverParams; result: { readonly requeued: readonly string[] } };
	"ops.integrity": { params: undefined; result: { readonly ok: boolean; readonly detail: string } };
	"ops.deliveries": { params: OpsDeliveriesParams; result: OpsDeliveriesResult };
	"work.run": { params: WorkRunParams; result: WorkRunResult };

	"work.start": { params: WorkStartParams; result: WorkStartResult };
	"work.status": { params: WorkStatusParams; result: WorkStatusResult };
	"work.steer": { params: WorkSteerParams; result: WorkSteerResult };
	"work.jobs": { params: WorkJobsParams | undefined; result: WorkJobsResult };
	"work.retire": { params: WorkRetireParams; result: WorkRetireResult };
	"work.directive": { params: WorkDirectiveParams; result: WorkDirectiveResult };
	"chat.react": { params: ChatReactParams; result: ChatReactResult };
	"engagement.reaction": { params: EngagementReactionParams; result: EngagementReactionResult };
	"engagement.panel_response": { params: EngagementPanelResponseParams; result: EngagementPanelResponseResult };
	"ops.slo": { params: OpsSloParams; result: OpsSloResult };

	"ops.cycle": { params: OpsCycleParams | undefined; result: OpsCycleResult };
}

/** Event catalog: event name -> payload. */
export interface EventCatalogV01 {
	"chat.message": ChatMessagePayload;
	"chat.progress": ChatProgressPayload;
	"gateway.stopping": { readonly reason: string };
	"gateway.restart.superseded": { readonly restartId: string; readonly ownerRestartId: string };
	"monitor.event": MonitorEventRecord;
}

export const VERBS_V01 = [
	"gateway.status",
	"gateway.shutdown",
	"gateway.restart.prepare",
	"gateway.restart.cancel",
	"gateway.adapterOwners",
	"chat.send",
	"chat.edit",
	"delivery.confirm",
	"delivery.fail",
	"session.recall",
	"session.list",
	"session.modelChoices",
	"memory.audit",
	"memory.autolink",
	"memory.search",
	"memory.status",
	"monitor.add",
	"monitor.update",
	"monitor.list",
	"monitor.inspect",
	"monitor.test",
	"monitor.settle",
	"monitor.retry",
	"monitor.remove",
	"ops.backup",
	"ops.redeliver",
	"ops.integrity",
	"ops.deliveries",
	"work.run",
	"work.start",
	"work.status",
	"work.steer",
	"work.jobs",
	"work.retire",
	"work.directive",
	"chat.react",
	"engagement.reaction",
	"engagement.panel_response",
	"gateway.reloadConfig",
	"ops.slo",
	"ops.cycle",
] as const;
export const EVENTS_V01 = [
	"chat.message",
	"chat.progress",
	"gateway.restart.superseded",
	"gateway.stopping",
	"monitor.event",
] as const;

export type VerbName = keyof VerbCatalogV01;
export type EventName = keyof EventCatalogV01;

/**
 * Silence tokens (spec fact 22, Hermes pattern): when a turn's final reply is
 * exactly one of these (after trim), the gateway suppresses outbound delivery
 * while keeping the turn in the session transcript.
 *
 * Matching is bracket-insensitive. `[SILENT]` was the only bracketed spelling
 * in the original list, so an owner or persona writing the equally natural
 * `[NO_REPLY]` produced a literal message in the room instead of silence.
 * Brackets are decoration, not meaning: strip one optional surrounding pair
 * before comparing.
 */
export const SILENCE_TOKENS = ["[SILENT]", "SILENT", "NO_REPLY", "NO REPLY"] as const;

export function isSilenceToken(text: string): boolean {
	const normalized = unbracket(text.trim()).toUpperCase();
	return (SILENCE_TOKENS as readonly string[]).some((t) => unbracket(t).toUpperCase() === normalized);
}

/**
 * Markdown code: closed fenced blocks, then inline spans of any backtick run
 * length. Text inside code is quoted, never a directive.
 */
const MARKDOWN_CODE = /```[\s\S]*?```|(`+)[^\n]*?\1/g;

/**
 * Embedded marker grammar; inspect original content before clipping.
 *
 * Models routinely wrap the control token in a reasoning preamble instead of
 * emitting it alone ("...nothing to add.\n\n[SILENT]", "Nothing to report.
 * [SILENT]"; #260, #338). Such a part is a decision not to speak, so it is
 * silent when the marker CLOSES it: `[SILENT]` / `[silent]` is the last thing
 * on the last non-empty line. A part made only of bracketed control tokens
 * ("[SILENT][REACT:🔥]") carries no prose either and is silent as well, so a
 * misplaced control token never reaches the room verbatim (live leak,
 * 2026-09-02).
 *
 * A marker anywhere else is a mention, not a directive:
 *
 *   - inside markdown code: a reply explaining the protocol
 *     ("`[SILENT]`(답하지 않기) 같은 표시를 해석해요") is a real answer. Counting
 *     it silenced two fully written Discord replies whole (live pilot,
 *     2026-09-29);
 *   - inside a sentence, or followed by more prose: a persona that explained
 *     its own rules ("...reply with exactly [SILENT] when the message is not for
 *     you...") lost a 1,590-character answer as {"none":"silent"} (live,
 *     2026-10-12) while any occurrence counted. A marker on its own line with
 *     prose after it is the same shape (the reply went on, so the marker was
 *     not the decision to stop) and is likewise delivered.
 */
const SILENCE_MARKER = /\[(?:SILENT|silent)\]/;
const CLOSING_SILENCE_MARKER = /\[(?:SILENT|silent)\]\s*$/;
const CONTROL_TOKENS_ONLY = /^(?:\s*\[[^[\]\n]*\])+\s*$/;

export function containsSilenceToken(text: string): boolean {
	const prose = text.replace(MARKDOWN_CODE, "");
	return CLOSING_SILENCE_MARKER.test(prose) || (CONTROL_TOKENS_ONLY.test(prose) && SILENCE_MARKER.test(prose));
}

/**
 * Unified silence check: a note is silent if it is EITHER an exact match to
 * a silence token OR closes with an embedded [SILENT] marker (issue #338).
 * Use this in all delivery and recovery paths to prevent silent content from
 * leaking into deliveries while preserving authored notes in records.
 */
export function isSilentOutput(text: string): boolean {
	return isSilenceToken(text) || containsSilenceToken(text);
}

/**
 * Thread mute token (issue #625): when a turn's final reply contains this,
 * the thread is muted for this bot, suppressing LLM turns for unmentioned follow-ups
 * until the next mention or reply to the bot. The token must be alone in the final
 * reply to trigger muting (like [SILENT]).
 */
export const SHUTUP_TOKENS = ["[SHUTUP]", "SHUTUP"] as const;

export function isShutupToken(text: string): boolean {
	const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
	const compactLine = firstLine.replace(/\s/g, "");
	if (!compactLine) return false;
	const controls = firstLine.match(/\[[^[\]\n]*\]|SHUTUP/gi);
	if (!controls || controls.join("").replace(/\s/g, "") !== compactLine) return false;
	return controls.some((control) => unbracket(control).toUpperCase() === "SHUTUP");
}

function unbracket(text: string): string {
	return text.startsWith("[") && text.endsWith("]") && text.length > 2 ? text.slice(1, -1).trim() : text;
}
