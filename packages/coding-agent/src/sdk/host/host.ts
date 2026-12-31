import { logger } from "@gajae-code/utils";
import { AUTOROUTING_INACTIVE_WARNING } from "../../config/autorouting-contract";
import { isFileLockAcquireTimeout } from "../../config/file-lock";
import { findOperatorMessage } from "../../session/operator-error-message";
import type { ParentCapabilityAnswer, ParentCapabilityChallenge } from "../broker/parent-capability";
import {
	INHERITED_CONTEXT_INSTALL_V2,
	INHERITED_PROJECT_PLUGIN_POLICY,
	type InheritedContextGate,
	SCOPED_SEED_ABORT_OPERATION,
} from "../inherited-context";
import {
	EXECUTION_APPROVAL_PROOF_FIELD,
	markVerifiedExecutionApproval,
	SecureLocalGrantReplayFence,
	secureLocalFrameOperation,
	verifyExecutionApprovalFrame,
	verifySecureLocalFrame,
} from "../secure-local-controls";
import { redactBrokerRuntimeCapabilities, redactObservedRequestContent } from "./control/runtime-gate";
import { clearSessionOutboundRedact, type EventFrame, type EventReplayGap, SessionEventStream } from "./events";
import { isAutoroutingInactive } from "./internal-autorouting-state";
import { RESPONSE_CEILING_BYTES } from "./query/handlers";
import { awaitHostRegistrationTestHold } from "./registration-test-hold";
import {
	type ProviderDefinitionRegistration,
	type ProviderLease,
	ReverseLeaseError,
	ReverseLeaseRuntime,
} from "./reverse-leases";
import type { BrokerIndexWriter, HostEndpointAdapters, SdkFrame } from "./types";

export type SdkRequestObserver = (kind: "control" | "query", connectionId: string, frame: SdkFrame) => void;

/**
 * When a session publishes its replayable readiness signal.
 *
 * `immediate` is the stock contract: `start()` publishes `session_ready` at
 * once, so a chat daemon that attaches (or replays late) surfaces the session
 * and creates its stock root. `deferred` prepares the session instead: the
 * session id, endpoint, and broker registration become discoverable authority,
 * but no readiness exists for any consumer to act on until `activate()` runs.
 * That ordering is what lets an operator adopt an existing chat root before the
 * daemon would otherwise have published one of its own.
 */
export type SessionReadinessMode = "immediate" | "deferred";

/**
 * Replayable signal that a deferred session is fully initialized and holding
 * endpoint authority while its readiness stays withheld.
 *
 * It is deliberately not `session_ready`: a broker lifecycle wait can
 * authenticate it as the child's semantic completion receipt, while every
 * readiness consumer — chat daemons above all — keeps ignoring it and publishes
 * no root until the session is explicitly activated.
 */
export const SESSION_PREPARED_EVENT = "session_prepared";

/** Every terminal answer an activation attempt can produce. */
export type SessionActivationOutcome =
	| "activated"
	| "already"
	| "not_prepared"
	| "generation_changed"
	| "not_authorized"
	| "authority_unavailable";

/** Proves that a prepared session may publish readiness at this exact generation. */
export type SessionActivationGate = (input: { sessionId: string; generation: number }) => boolean | Promise<boolean>;

export interface SessionSdkHostOptions extends HostEndpointAdapters {
	/** SDK-owned user-local authority, never endpoint discovery credentials or client claims. */
	secureLocalAuthority?: string;
	control?: (connectionId: string, frame: SdkFrame) => unknown | Promise<unknown>;
	query?: (connectionId: string, frame: SdkFrame) => unknown | Promise<unknown>;
	/** Supplies the durable transcript revision stamped on ordinary emitted events. */
	eventRevision?: () => number | undefined;
	/** Test/lifecycle seam invoked synchronously before fire-and-forget dispatch. */
	onFrameAdmitted?: (connectionId: string, frame: SdkFrame) => void;
	/** Synchronously rejects external input while a runtime is being replaced. */
	onFrameAdmission?: (connectionId: string, frame: SdkFrame) => SdkFrame | undefined;
	/** Distinct broker-only admission path; never dispatch through administrative close. */
	releaseIdle?: (frame: SdkFrame) => Promise<SdkFrame>;
	/** Best-effort diagnostic observation of accepted control/query frames. */
	onRequest?: SdkRequestObserver;
	/** Runs before a control response is sent; identity transitions use sendTerminal. */
	beforeControlResponse?: (
		connectionId: string,
		request: SdkFrame,
		response: SdkFrame,
		sendTerminal: () => Promise<unknown>,
	) => void | Promise<void>;
	/** Runs after delivery. An accepted close runs even on a failed write, so teardown is inevitable. */
	afterControlResponse?: (connectionId: string, request: SdkFrame, response: SdkFrame) => void | Promise<void>;
	/**
	 * Classifies the awaited control-response write exactly once: `written`
	 * (sent), `rejected` (the write threw), or `dropped` (the send adapter
	 * deliberately skipped delivery). Except for accepted session.close,
	 * `afterControlResponse` runs only on `written`.
	 */
	onControlResponseDelivery?: (
		connectionId: string,
		request: SdkFrame,
		response: SdkFrame,
		outcome: "written" | "rejected" | "dropped",
	) => void | Promise<void>;
	installProviderDefinitions?: (
		capability: string,
		definitions: unknown,
		registration: ProviderDefinitionRegistration,
	) => void | Promise<void>;
	onProviderDefinitionsRemoved?: (capability: string) => void | Promise<void>;
	onReverseCancel?: (requestId: string, reason: "provider_disconnected" | "lease_released") => void;
	/** Best-effort capabilities mirrored from the native transport for out-of-band consumers. */
	connectionCapabilities?: (connectionId: string) => ReadonlySet<string> | undefined;
	/** Replay-delivery gate for connections whose host-local notification consent is revoked. */
	connectionEventBlocked?: (connectionId: string, kind: string) => boolean;
	/**
	 * Post-handler directed query-response gate. Re-checked after an admitted
	 * query resolves so a notification adapter whose consent is revoked in flight
	 * receives a rejection instead of the stale result.
	 */
	connectionQueryResponseBlocked?: (connectionId: string) => boolean;
	/** Readiness publication mode; defaults to the stock immediate contract. */
	readiness?: SessionReadinessMode;
	/**
	 * Cross-process authority for each started event generation. Every host
	 * process starts a fresh event stream, so a resumed session must not reuse an
	 * earlier host's `(generation, seq)` namespace: notification publication ids
	 * and replay cursors are keyed by it, and the session index prefers the
	 * highest endpoint generation. The result must be at least `floor` and
	 * strictly above every generation previously issued for the session by any
	 * host. Without an authority the generation only advances within this host's
	 * own stream, which suits hosts that never publish to a shared session index.
	 */
	allocateEventGeneration?: (sessionId: string, floor: number) => Promise<number>;

	/**
	 * Authorization for a deferred activation. It is consulted on every attempt
	 * that would publish readiness and never on an idempotent replay, and a gate
	 * that fails is never read as authorization.
	 */
	activationGate?: SessionActivationGate;
	/** Called after each broker registration with the registered session id and endpoint generation. */
	onBrokerRegistered?: (sessionId: string, endpointGeneration: number) => void;
	/** Private one-shot master-capability verification; never durable or public SDK surface. */
	masterCapabilityVerify?: (frame: { nonce: unknown; attestationEpoch: unknown; capability: unknown }) => {
		ok: boolean;
		nonce: string;
		attestationEpoch: string;
	};
	/** Trusted parent enrollment only; private frames never enter request observers or replay. */
	parentCapabilityVerify?: (frame: ParentCapabilityChallenge) => Promise<ParentCapabilityAnswer>;
	inheritedContext?: InheritedContextGate;
	/** Session-owned atomic compare-and-cancel seam; not exposed through public control dispatch. */
	abortInheritedSeed?: (expectedSdkRunToken: string) => boolean;
}

/** Shared by the replay filter and transport live broadcasts: a connection
 *  must see the same capability-gated event kinds on both legs, or live and
 *  replay delivery diverge for the same subscriber. */
export const TOOL_ACTIVITY_CAPABILITY = "tool_activity_v2";
export const AWAITING_INPUT_CAPABILITY = "awaiting_input_v1";
/**
 * Capability for non-replayable streamed turn content, including turns owned by
 * another invocation or by the host itself. It does not change liveness demand.
 */
export const TURN_STREAM_CAPABILITY = "turn_stream";
/**
 * Opt-in capability for delta-oriented streaming clients (such as ACP): intermediate
 * `message_update` frames carry a minimal message shell (`{ role, content: [], id?, timestamp? }`)
 * without cumulative `message.content` or `assistantMessageEvent.partial` snapshots, while
 * terminal `done`/`error` payloads, `message_end`, and tool events remain intact.
 */
export const TURN_STREAM_COMPACT_CAPABILITY = "turn_stream_compact_v1";
/**
 * Capability used by notification adapters that observe a host without owning its
 * work: the connection does not count as demand for the host's lifetime.
 */
export const SESSION_HOST_OBSERVER_CAPABILITY = "session_host_observer_v1";
/**
 * Capability required by SDK clients that can answer workflow gates (autoresearch asks,
 * ralplan approvals, etc.). Passive clients that only poll `turn.result` or similar
 * query endpoints must not negotiate this capability.
 */
export const GATE_RESPONDER_CAPABILITY = "gate_responder_v1";
export const EXECUTION_APPROVAL_RESPONDER_CAPABILITY = "execution_approval_responder_v1";
/**
 * Opts notification adapters into positioned-only delivery for matching live
 * effects: the host excludes a negotiating connection from the raw native leg
 * of every frame its positioned envelope already reached.
 */
export const POSITIONED_NOTIFICATION_EFFECTS_CAPABILITY = "positioned_notification_effects_v1";
/**
 * Explicit notification-adapter role that must honor opt-out consent. A host
 * withholds live and replayed session frames from this connection while its
 * local opt-out is revoked, independently of a stale persisted index row.
 */
export const NOTIFICATION_ROUTER_CAPABILITY = "notification_router_v1";
export const CLIENT_PING_PONG_CAPABILITY = "client_ping_pong";
/**
 * Explicit notification-adapter markers that classify a connection on their
 * own: the current router role, the notification-specific positioned-effects
 * capability, and a provider-attested legacy adapter (which sends
 * `provider_human_reply_attestation` before any v3 request). Shared feature
 * capabilities negotiable by ordinary SDK clients (tool activity, ping/pong,
 * ask controls, ephemeral turns, turn streaming) never classify a client as a
 * notification adapter on their own.
 */
export const NOTIFICATION_ADAPTER_CAPABILITIES: readonly string[] = [
	NOTIFICATION_ROUTER_CAPABILITY,
	POSITIONED_NOTIFICATION_EFFECTS_CAPABILITY,
];
/**
 * Shared observer and turn-stream pair negotiated by both legacy notification
 * daemons and legacy hosted-subsession routers. It is ambiguous by itself: a
 * base-version parent router connecting to a new opted-out child must remain
 * admitted, while a legacy notification adapter is recognized separately by
 * its provider attestation or its explicit notification marker.
 */
export const LEGACY_NOTIFICATION_ADAPTER_CAPABILITIES: readonly string[] = [
	SESSION_HOST_OBSERVER_CAPABILITY,
	TURN_STREAM_CAPABILITY,
];
/**
 * Explicit role for the internal parent-side subsession router. It shares the
 * non-demanding observer and turn-stream capabilities with legacy notification
 * daemons, so it must be excluded from the ambiguous legacy signature to keep
 * hosted child control/query RPCs admitted on an opted-out host.
 */
export const SUBSESSION_ROUTER_CAPABILITY = "subsession_router_v1";

/** True when negotiated capabilities identify a notification-adapter connection. */
export function isNotificationAdapterCapabilities(capabilities: ReadonlySet<string> | undefined): boolean {
	if (capabilities === undefined) return false;
	return NOTIFICATION_ADAPTER_CAPABILITIES.some(capability => capabilities.has(capability));
}

/** True when capabilities match the shared legacy pair and nothing explicitly resolves the role. */
export function isAmbiguousLegacyNotificationAdapterCapabilities(
	capabilities: ReadonlySet<string> | undefined,
): boolean {
	if (capabilities === undefined) return false;
	if (NOTIFICATION_ADAPTER_CAPABILITIES.some(capability => capabilities.has(capability))) return false;
	if (capabilities.has(SUBSESSION_ROUTER_CAPABILITY)) return false;
	return LEGACY_NOTIFICATION_ADAPTER_CAPABILITIES.every(capability => capabilities.has(capability));
}
export const CAP_GATED_FRAME_KINDS: ReadonlyMap<string, string> = new Map([
	["tool_activity", TOOL_ACTIVITY_CAPABILITY],
	["reasoning_summary", TOOL_ACTIVITY_CAPABILITY],
	["awaiting_input", AWAITING_INPUT_CAPABILITY],
]);
const EMPTY_CAPABILITIES: ReadonlySet<string> = new Set();
/** Tracks active started hosts per sessionId so stopping one host clears shared redaction state only when no peer remains. */
const activeHostsBySession = new Map<string, Set<SessionSdkHost>>();

/** Keep live delivery and replay on one capability gate. */
export function canDeliverSdkEvent(kind: string, capabilities: ReadonlySet<string> | undefined): boolean {
	const requiredCapability = CAP_GATED_FRAME_KINDS.get(kind);
	return requiredCapability === undefined || capabilities?.has(requiredCapability) === true;
}

interface EventReplayResult extends SdkFrame {
	type: "event_replay_result";
	id: string;
	ok: true;
	events: EventFrame[];
	gap?: EventReplayGap;
	generation: number;
	lastSeq: number;
}

/**
 * Fit one `event_replay_result` under the directed-frame ceiling of the
 * transport that will carry it. Retention is bounded by event count, not bytes,
 * so a few large retained events (an `agent_end` carries up to an eighth of the
 * 1 MiB native ceiling in UTF-16 units of final text, several times that in
 * UTF-8 bytes) can push the result over it; the native `sendTo` then rejects the
 * whole result as `oversized_frame` and the client never completes its replay.
 * Concede the oldest events the way count retention already does: a
 * `sequence_gap` from the requested position through the last dropped event, or
 * the generation reset the result already carries, which already mandates a
 * resync. A transport that declares no ceiling never calls this and keeps every
 * event.
 */
function boundEventReplayResult(
	result: EventReplayResult,
	sinceSeq: number,
	resyncQueries: readonly string[],
	ceilingBytes: number,
): EventReplayResult {
	const { events } = result;
	let eventBytes: number[] | undefined;
	const concede = (start: number): EventReplayResult => {
		if (start === 0) return result;
		const gap: EventReplayGap =
			result.gap?.kind === "generation_reset"
				? result.gap
				: {
						kind: "sequence_gap",
						fromSeq: result.gap?.fromSeq ?? sinceSeq + 1,
						toSeq: events[start - 1]!.seq,
						resyncQueries: [...(result.gap?.resyncQueries ?? resyncQueries)],
					};
		return { ...result, events: events.slice(start), gap };
	};
	for (let start = 0; ; ) {
		const candidate = concede(start);
		let excess = Buffer.byteLength(JSON.stringify(candidate)) - ceilingBytes;
		if (excess <= 0 || start === events.length) return candidate;
		eventBytes ??= events.map(event => Buffer.byteLength(JSON.stringify(event)) + 1);
		while (excess > 0 && start < events.length) excess -= eventBytes[start++]!;
	}
}

/** Safe, identifier-free explanations for every refused activation status. */
const ACTIVATION_MESSAGES: Record<
	Exclude<SessionActivationOutcome, "activated" | "already"> | "session_mismatch",
	string
> = {
	not_prepared: "The session is not prepared for activation.",
	generation_changed: "The session endpoint generation changed before activation.",
	not_authorized: "Session activation is not authorized at this endpoint generation.",
	authority_unavailable: "Session activation authority could not be read.",
	session_mismatch: "The activation request addresses a different session.",
};

/** SDK hosting is independent of notification configuration. Only root sessions host an endpoint. */
export function shouldHostSdk(_settings: unknown, isTopLevel: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
	return isTopLevel && env.GJC_SDK_DISABLE !== "1";
}

function errorFrame(connectionId: string, frame: SdkFrame, error: unknown): SdkFrame {
	const candidate = error as { code?: unknown; message?: unknown };
	const code =
		error instanceof ReverseLeaseError
			? error.code
			: typeof candidate?.code === "string"
				? candidate.code
				: "internal";
	const message =
		findOperatorMessage(error) ??
		(typeof candidate?.message === "string" ? candidate.message : "SDK host operation failed.");
	if (frame.type === "control_request") {
		return {
			type: "control_response",
			id: typeof frame.id === "string" ? frame.id : "",
			ok: false,
			error: { code, message },
		};
	}
	return {
		type: "reverse_response",
		id: typeof frame.id === "string" ? frame.id : "",
		connectionId,
		leaseId: typeof frame.leaseId === "string" ? frame.leaseId : "",
		ok: false,
		error: { code, message },
	};
}

function leaseState(id: unknown, lease: ProviderLease, active = lease.active): SdkFrame {
	return {
		type: "lease_state",
		id: typeof id === "string" ? id : "",
		connectionId: lease.connectionId,
		capability: lease.capability,
		leaseId: lease.leaseId,
		leaseExpiresAt: new Date(lease.expiresAt).toISOString(),
		active,
	};
}

function registeredNames(definitions: unknown): string[] {
	const entries = Array.isArray(definitions)
		? definitions
		: definitions && typeof definitions === "object"
			? Object.values(definitions as Record<string, unknown>).flatMap(value => (Array.isArray(value) ? value : []))
			: [];
	return entries.flatMap(entry =>
		entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).name === "string"
			? [(entry as Record<string, string>).name]
			: [],
	);
}

function invalidFrame(message: string): Error {
	return Object.assign(new Error(message), { code: "invalid_reverse_frame" });
}
function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
function requiredString(frame: SdkFrame, field: string): string {
	const value = frame[field];
	if (typeof value !== "string") throw invalidFrame(`${field} must be a string.`);
	return value;
}
function optionalString(frame: SdkFrame, field: string): string | undefined {
	const value = frame[field];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw invalidFrame(`${field} must be a string.`);
	return value;
}
function requireConnection(connectionId: string, frame: SdkFrame): void {
	if (requiredString(frame, "connectionId") !== connectionId)
		throw invalidFrame("connectionId does not match the transport connection.");
}
function has(frame: SdkFrame, field: string): boolean {
	return Object.hasOwn(frame, field);
}

/** Adapter-based session host; bus wiring owns NotificationServer creation and transport framing. */
export class SessionSdkHost {
	readonly events: SessionEventStream;
	readonly reverse: ReverseLeaseRuntime;
	readonly #options: SessionSdkHostOptions;
	readonly #secureLocalGrants = new SecureLocalGrantReplayFence();
	readonly #executionApprovalGrants = new SecureLocalGrantReplayFence();
	#started = false;
	#stopping = false;
	#dispatches = 0;
	#releasing = false;
	#stopPromise?: Promise<"stopped">;
	#unsubscribe?: () => void;
	#registration?: { writer: BrokerIndexWriter; generation: number };
	#reportedActivityState?: "active" | "idle";
	/** Serializes durable activity transitions so a later state cannot be lost. */
	#activityReportTail: Promise<void> = Promise.resolve();
	/** The generation whose readiness signal has already been published. */
	#readyGeneration?: number;
	/** Serializes activation attempts so a concurrent pair cannot both publish. */
	#activation: Promise<SessionActivationOutcome> = Promise.resolve("not_prepared");
	/** In-flight start, which may be awaiting its event-generation allocation. */
	#startPromise?: Promise<"started">;
	/** Whether the authority issued the current generation (or there is no authority). */
	#generationReserved = true;

	constructor(options: SessionSdkHostOptions) {
		const ceilingBytes = options.directedFrameCeilingBytes;
		if (ceilingBytes != null && !(Number.isSafeInteger(ceilingBytes) && ceilingBytes > 0))
			throw new TypeError("directedFrameCeilingBytes must be a positive safe integer.");
		this.#options = options;
		this.events = new SessionEventStream({ revisionProvider: options.eventRevision });
		this.reverse = new ReverseLeaseRuntime({
			sendFrame: options.sendFrame,
			installDefinitions: options.installProviderDefinitions,
			onDefinitionsRemoved: options.onProviderDefinitionsRemoved,
			onCancel: options.onReverseCancel,
		});
	}

	get started(): boolean {
		return this.#started;
	}
	get generation(): number {
		return this.events.generation;
	}
	/** The endpoint generation that was last registered with the broker, if any. */
	get registeredEndpointGeneration(): number | undefined {
		return this.#registration?.generation;
	}
	/** Non-SDK ingress must observe the same synchronous fence as SDK dispatch. */
	get releasingIdle(): boolean {
		return this.#releasing;
	}

	get supportsIdleRelease(): boolean {
		return !!this.#options.releaseIdle && !!this.#options.afterControlResponse;
	}

	/** True while the session holds endpoint authority but has published no readiness. */
	get prepared(): boolean {
		return this.#started && this.#readyGeneration !== this.events.generation;
	}
	/** True once readiness for the current generation has been published. */
	get ready(): boolean {
		return this.#started && this.#readyGeneration === this.events.generation;
	}
	/** Current installed definitions for a live provider capability. */
	getProviderDefinitions(capability: string): unknown | undefined {
		return this.reverse.getInstalledDefinitions(capability);
	}
	/** Release reverse leases after the transport reports a WebSocket disconnect. */
	handleDisconnect(connectionId: string): void | Promise<void> {
		return this.reverse.disconnect(connectionId);
	}
	/** Route malformed transport bytes through the host's structured protocol-error seam. */
	handleMalformedFrame(connectionId: string, message: string): void {
		void this.#sendBestEffort(connectionId, {
			type: "protocol_error",
			ok: false,
			error: { code: "invalid_frame", message },
		});
	}

	/** Adds an event to the resumable event ring. Transport delivery is owned by bus wiring. */
	emitEvent(frame: SdkFrame): EventFrame {
		return this.events.emit(frame);
	}

	emitAutoroutingInactiveNotice(): EventFrame {
		return this.emitEvent({
			kind: "notice",
			payload: {
				type: "notice",
				level: "warning",
				message: AUTOROUTING_INACTIVE_WARNING,
				source: "autorouting",
			},
		});
	}

	async start(): Promise<"started" | "already"> {
		if (this.#started) return "already";
		const pending = this.#startPromise;
		if (pending) {
			await pending;
			return "already";
		}
		const startPromise = this.#startHost();
		this.#startPromise = startPromise;
		try {
			return await startPromise;
		} finally {
			if (this.#startPromise === startPromise) this.#startPromise = undefined;
		}
	}

	async #startHost(): Promise<"started"> {
		// Track ownership before the first await so a concurrent stop on an earlier host for
		// the same session cannot clear the session redaction policy while this replacement
		// is allocating its generation.
		this.#trackActiveHost();
		try {
			// Allocate before emitting; an unavailable authority leaves the local
			// generation unreserved until registration can reserve it exactly.
			const floor = await this.#allocateGeneration();
			this.#reportedActivityState = undefined;
			this.events.restart(floor);
			if (isAutoroutingInactive(this)) this.emitAutoroutingInactiveNotice();
			if (this.#options.readiness !== "deferred") this.#publishReadiness();
			else
				this.emitEvent({
					name: SESSION_PREPARED_EVENT,
					sessionId: this.#options.sessionId,
					generation: this.events.generation,
				});
			this.#started = true;
			const disposer = this.#options.onFrame((connectionId, frame) => {
				if (!this.#started || this.#stopping) return;
				if (
					!secureLocalFrameOperation(frame) &&
					frame.type !== "parent_capability_verify" &&
					frame.type !== "inherited_context_install"
				)
					this.#options.onFrameAdmitted?.(connectionId, frame);
				this.#dispatches++;
				void this.#onFrame(connectionId, frame).finally(() => {
					this.#dispatches--;
				});
			});
			this.#unsubscribe = typeof disposer === "function" ? disposer : undefined;
			if (this.#registration) await this.#publishRegistration(this.#registration.writer);
			void this.reportActivity("idle").catch(error =>
				logger.warn(`sdk: initial idle activity checkpoint failed: ${String(error)}`),
			);
			return "started";
		} catch (error) {
			this.#unsubscribe?.();
			this.#unsubscribe = undefined;
			this.#started = false;
			this.events.latchOutboundRedact();
			this.#releaseActiveHost();
			throw error;
		}
	}

	/**
	 * Take this start's generation from the authority. A host whose authority is
	 * unavailable (an unusable agent dir) still serves its local endpoint under a
	 * wall-clock generation, but that generation stays unreserved: it is never
	 * published to a session index until {@link #publishRegistration} reserves it.
	 */
	async #allocateGeneration(): Promise<number> {
		const allocate = this.#options.allocateEventGeneration;
		this.#generationReserved = allocate === undefined;
		if (!allocate) return 0;
		const floor = Math.max(Date.now(), this.events.generation + 1);
		if (!Number.isSafeInteger(floor)) throw new Error("SDK event generation is exhausted.");
		try {
			const generation = await allocate(this.#options.sessionId, floor);
			if (!Number.isSafeInteger(generation) || generation < floor)
				throw new Error("SDK event generation authority returned an invalid generation.");
			this.#generationReserved = true;
			return generation;
		} catch (error) {
			logger.warn("sdk: event generation authority unavailable; host stays unpublished until it is reserved", {
				error: String(error),
			});
			return floor;
		}
	}

	/**
	 * Register the current generation with the session index. An unreserved
	 * generation is reserved first, and only when the authority can still issue
	 * exactly that generation: one it already issued to another host, or issued
	 * below, would collide with or rank behind that host in the index.
	 */
	async #publishRegistration(writer: BrokerIndexWriter): Promise<void> {
		const generation = this.events.generation;
		if (!this.#generationReserved) {
			const reserved = await this.#options.allocateEventGeneration!(this.#options.sessionId, generation);
			// A stop during the reservation leaves nothing to publish, and a restart
			// published its own generation.
			if (!this.#started || this.events.generation !== generation) return;
			if (reserved !== generation)
				throw new Error(
					`SDK event generation ${generation} was superseded by ${reserved}; restart the host to publish it.`,
				);
			this.#generationReserved = true;
		}
		await writer.register({
			sessionId: this.#options.sessionId,
			stateRoot: this.#options.stateRoot,
			endpointGeneration: generation,
		});
		this.#options.onBrokerRegistered?.(this.#options.sessionId, generation);
	}

	#publishReadiness(): void {
		this.emitEvent({ name: "session_ready", sessionId: this.#options.sessionId, generation: this.events.generation });
		this.#readyGeneration = this.events.generation;
	}

	/**
	 * Publish the readiness signal a prepared session withheld.
	 *
	 * The attempt is refused unless the session is still started at exactly
	 * `expectedGeneration` (when supplied) and the activation gate authorizes it
	 * at that same generation. Authority is re-proved after the gate resolves,
	 * because a stop or an endpoint roll can land while it is in flight, and an
	 * exact retry after a successful activation is answered `already` instead of
	 * publishing a second readiness signal.
	 */
	activate(expectedGeneration?: number): Promise<SessionActivationOutcome> {
		const attempt = this.#activation.then(
			() => this.#activateOnce(expectedGeneration),
			() => this.#activateOnce(expectedGeneration),
		);
		this.#activation = attempt.then(
			outcome => outcome,
			() => "authority_unavailable" as const,
		);
		return attempt;
	}

	async #activateOnce(expectedGeneration?: number): Promise<SessionActivationOutcome> {
		if (!this.#started) return "not_prepared";
		const generation = this.events.generation;
		if (expectedGeneration !== undefined && expectedGeneration !== generation) return "generation_changed";
		if (this.#readyGeneration === generation) return "already";
		const gate = this.#options.activationGate;
		if (gate) {
			let authorized: boolean;
			try {
				authorized = await gate({ sessionId: this.#options.sessionId, generation });
			} catch {
				// An unreadable authority is never an authorization.
				return "authority_unavailable";
			}
			if (!authorized) return "not_authorized";
			// The gate is asynchronous, so the session may have stopped or rolled
			// while it ran; nothing published below may rest on the earlier proof.
			// `#started` stays true across the unregister await inside stop(), so an
			// activation gate that resolves during shutdown would otherwise pass this
			// re-check and publish readiness after teardown began.
			if (!this.#started || this.#stopping) return "not_prepared";
			if (this.events.generation !== generation) return "generation_changed";
			if (this.#readyGeneration === generation) return "already";
		}
		if (!this.#started || this.#stopping) return "not_prepared";
		if (this.events.generation !== generation) return "generation_changed";
		this.#publishReadiness();
		return "activated";
	}

	async stop(
		options: { allowLockContention?: boolean; unregisterReason?: "detached_idle" } = {},
	): Promise<"stopped" | "already"> {
		if (this.#stopPromise) return this.#stopPromise;
		// A stop issued while a start is still allocating its generation applies to
		// that start instead of observing a not-yet-started host and returning.
		if (this.#startPromise) await this.#startPromise.catch(() => undefined);
		if (this.#stopPromise) return this.#stopPromise;
		if (!this.#started) return "already";
		const stopPromise = this.#stopStartedHost(options);
		this.#stopPromise = stopPromise;
		try {
			return await stopPromise;
		} finally {
			if (this.#stopPromise === stopPromise) this.#stopPromise = undefined;
		}
	}

	async #stopStartedHost(options: {
		allowLockContention?: boolean;
		unregisterReason?: "detached_idle";
	}): Promise<"stopped"> {
		// Fence before the first await: everything after this point is teardown,
		// and no in-flight activation or retained frame callback may run across it.
		this.#stopping = true;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.events.latchOutboundRedact();
		this.#releaseActiveHost();
		if (this.#registration?.writer.unregister) {
			try {
				await this.#registration.writer.unregister({
					sessionId: this.#options.sessionId,
					stateRoot: this.#options.stateRoot,
					endpointGeneration: this.events.generation,
					...(options.unregisterReason === undefined ? {} : { reason: options.unregisterReason }),
				});
			} catch (error) {
				// A live broker may hold the shared session-index lock beyond the
				// bounded acquisition budget. Unregistration is best effort: leaving
				// the durable row in place is fail-closed because peers still fence
				// authority on process liveness and incarnation, while propagating the
				// contention error turns ordinary shutdown into an uncaught failure.
				if (!options.allowLockContention || !isFileLockAcquireTimeout(error)) throw error;
				logger.warn("sdk broker unregister deferred because the session index is busy", {
					holder: error.holder,
					lockPath: error.lockPath,
				});
			}
		}
		this.#started = false;
		this.#stopping = false;
		return "stopped";
	}

	#trackActiveHost(): void {
		const sessionId = this.#options.sessionId;
		let hosts = activeHostsBySession.get(sessionId);
		if (!hosts) {
			hosts = new Set();
			activeHostsBySession.set(sessionId, hosts);
		}
		hosts.add(this);
	}

	#releaseActiveHost(): void {
		const sessionId = this.#options.sessionId;
		const hosts = activeHostsBySession.get(sessionId);
		if (!hosts?.delete(this)) return;
		if (hosts.size === 0) {
			activeHostsBySession.delete(sessionId);
			clearSessionOutboundRedact(sessionId);
		}
	}

	async registerWithBroker(writer: BrokerIndexWriter): Promise<void> {
		// Test-only and inert (nothing awaited) unless the operator's environment sets it. A host
		// stopped during the hold has `#started` false, so it publishes nothing below.
		const testHold = awaitHostRegistrationTestHold(this.#options.sessionId);
		if (testHold) await testHold;
		this.#registration = { writer, generation: this.events.generation };
		if (this.#started) await this.#publishRegistration(writer);
		if (this.#started)
			void this.reportActivity("idle").catch(error =>
				logger.warn(`sdk: initial idle activity checkpoint failed: ${String(error)}`),
			);
	}

	/** Persist the host's observable activity for broker/session-list consumers. */
	async reportActivity(state: "active" | "idle", at = Date.now()): Promise<void> {
		const registration = this.#registration;
		if (!this.#started || this.#stopping || !registration?.writer.heartbeat) return;
		if (!Number.isFinite(at)) at = Date.now();
		const write = async (): Promise<void> => {
			if (this.#reportedActivityState === state) return;
			await registration.writer.heartbeat!({
				sessionId: this.#options.sessionId,
				stateRoot: this.#options.stateRoot,
				endpointGeneration: this.events.generation,
				activity: { state, at },
			});
			this.#reportedActivityState = state;
		};
		const report = this.#activityReportTail.then(write, write);
		this.#activityReportTail = report.catch(() => undefined);
		await report;
	}

	async #send(connectionId: string, frame: SdkFrame): Promise<"written" | "dropped"> {
		return await this.#options.sendFrame(connectionId, frame);
	}

	/**
	 * Best-effort delivery for structured error frames. When the original failure
	 * was already a disconnected/dead connection, a second send must not escape
	 * the fire-and-forget `#onFrame` callback as an unhandled rejection.
	 */
	async #sendBestEffort(connectionId: string, frame: SdkFrame): Promise<void> {
		try {
			await this.#send(connectionId, frame);
		} catch {
			// Per-connection delivery only; never rethrow into fire-and-forget handlers.
		}
	}

	async #releaseIdle(frame: SdkFrame): Promise<SdkFrame> {
		const id = requiredString(frame, "id");
		if (!this.#options.releaseIdle)
			return { id, ok: false, error: { code: "operation_prohibited", message: "Idle release unsupported." } };
		// Count even preflight and response writes. No await between observing exclusive
		// dispatch and barring new ingress while the durable checks run.
		if (this.#dispatches !== 1)
			return { id, ok: false, error: { code: "busy", message: "Host dispatch in progress." } };
		this.#releasing = true;
		try {
			const response = await this.#options.releaseIdle(frame);
			if (response.ok !== true) this.#releasing = false;
			return response;
		} catch {
			this.#releasing = false;
			return { id, ok: false, error: { code: "terminal_uncertain", message: "Idle release not confirmed." } };
		}
	}

	async #onFrame(connectionId: string, frame: SdkFrame): Promise<void> {
		if (!this.#started || this.#stopping) return;
		try {
			if (frame.type === "query_request" && Object.hasOwn(frame, "operation")) {
				await this.#send(connectionId, {
					type: "query_response",
					id: frame.id,
					ok: false,
					error: { code: "invalid_input", message: "Ambiguous query routing fields." },
				});
				return;
			}
			const sensitive = secureLocalFrameOperation(frame) !== undefined;
			if (sensitive) {
				const grant =
					typeof connectionId === "string" &&
					connectionId.length > 0 &&
					frame.connectionId === connectionId &&
					this.#options.secureLocalAuthority &&
					verifySecureLocalFrame(this.#options.secureLocalAuthority, this.#options.token, frame)
						? this.#secureLocalGrants.consume(frame)
						: "rejected";
				if (grant !== "accepted") {
					await this.#send(connectionId, {
						type: frame.type === "query_request" ? "query_response" : "control_response",
						id: typeof frame.id === "string" ? frame.id : "",
						ok: false,
						error:
							grant === "capacity"
								? { code: "unavailable", message: "Too many recent secure-local SDK requests; retry later." }
								: {
										code: "operation_prohibited",
										message: "This operation requires an exact secure-local SDK grant.",
									},
					});
					return;
				}
			}
			const scopedSeedAbort = frame.type === "control_request" && frame.operation === SCOPED_SEED_ABORT_OPERATION;
			if (Object.hasOwn(frame, EXECUTION_APPROVAL_PROOF_FIELD)) {
				const grant =
					typeof connectionId === "string" &&
					connectionId.length > 0 &&
					frame.connectionId === connectionId &&
					this.#options.secureLocalAuthority &&
					verifyExecutionApprovalFrame(this.#options.secureLocalAuthority, this.#options.token, frame)
						? this.#executionApprovalGrants.consume(frame, EXECUTION_APPROVAL_PROOF_FIELD)
						: "rejected";
				if (grant !== "accepted") {
					await this.#send(connectionId, {
						type: "control_response",
						id: typeof frame.id === "string" ? frame.id : "",
						ok: false,
						error: {
							code: "operation_prohibited",
							message: "Execution approval requires an exact authenticated grant.",
						},
					});
					return;
				}
				if (frame.type === "control_request") markVerifiedExecutionApproval(frame as Record<string, unknown>);
			}
			const admissionFrame =
				frame.type === "parent_capability_verify" || frame.type === "inherited_context_install"
					? { type: frame.type, id: frame.id }
					: sensitive || scopedSeedAbort
						? { type: frame.type, id: frame.id, operation: frame.operation, query: frame.query }
						: frame;
			if (this.#releasing) {
				const error = { code: "busy", message: "Idle release in progress; retry after resolving the endpoint." };
				await this.#send(
					connectionId,
					frame.type === "control_request" || frame.type === "query_request"
						? {
								type: frame.type === "control_request" ? "control_response" : "query_response",
								id: frame.id,
								ok: false,
								error,
							}
						: { type: "transport_error", ...error },
				);
				return;
			}
			const admissionRejection = this.#options.onFrameAdmission?.(connectionId, admissionFrame);
			if (admissionRejection !== undefined) {
				await this.#send(connectionId, admissionRejection);
				return;
			}
			switch (frame.type) {
				case "inherited_context_install": {
					const ok = this.#options.inheritedContext?.install(frame) ?? false;
					await this.#sendBestEffort(connectionId, {
						type: "inherited_context_install_result",
						id: typeof frame.id === "string" ? frame.id : "",
						ok,
					});
					break;
				}
				case "parent_capability_verify": {
					const capabilities = this.#options.connectionCapabilities?.(connectionId);
					const contextVersion = capabilities?.has(INHERITED_CONTEXT_INSTALL_V2) ? 2 : 1;
					let result: ParentCapabilityAnswer = { ok: false, nonce: "", epoch: "" };
					try {
						result =
							(await this.#options.parentCapabilityVerify?.({
								nonce: frame.nonce,
								ownerSessionId: frame.ownerSessionId,
								epoch: frame.epoch,
								capability: frame.capability,
								cwd: frame.cwd,
								contextRequired: frame.contextRequired,
								contextVersion,
							})) ?? result;
					} catch {
						// Verification failures never expose callback or credential payloads.
					}
					// Never strip a parent restriction to fit a legacy broker's strict context schema.
					const unsupported =
						result.context?.disableProjectPlugins && !capabilities?.has(INHERITED_PROJECT_PLUGIN_POLICY);
					if (unsupported) result = { ok: false, nonce: "", epoch: "" };
					await this.#sendBestEffort(connectionId, {
						type: "parent_capability_verify_result",
						...(unsupported ? { error: "unsupported_project_plugin_policy" } : {}),
						id: typeof frame.id === "string" ? frame.id : "",
						ok: result.ok,
						nonce: result.nonce,
						epoch: result.epoch,
						...(result.context ? { context: result.context } : {}),
					});
					break;
				}
				case "master_capability_verify": {
					const result = this.#options.masterCapabilityVerify?.({
						nonce: frame.nonce,
						attestationEpoch: frame.attestationEpoch,
						capability: frame.capability,
					}) ?? { ok: false, nonce: "", attestationEpoch: "" };
					await this.#send(connectionId, {
						type: "master_capability_verify_result",
						id: typeof frame.id === "string" ? frame.id : "",
						ok: result.ok,
						nonce: result.nonce,
						attestationEpoch: result.attestationEpoch,
					});
					break;
				}
				case "control_request": {
					if (scopedSeedAbort) {
						const token = this.#options.inheritedContext?.seedAbortRun(frame.input);
						const available = this.#options.abortInheritedSeed;
						await this.#sendBestEffort(connectionId, {
							type: "control_response",
							id: requiredString(frame, "id"),
							...(token && available
								? { ok: true, result: { status: available(token) ? "cancelled" : "stale_turn" } }
								: {
										ok: false,
										error: {
											code: "not_owned",
											message: "Scoped seed abort authority is unavailable or invalid.",
										},
									}),
						});
						break;
					}
					if (
						this.#options.inheritedContext &&
						!this.#options.inheritedContext.installed &&
						frame.operation !== "session.close"
					) {
						await this.#sendBestEffort(connectionId, {
							type: "control_response",
							id: requiredString(frame, "id"),
							ok: false,
							error: {
								code: "operation_prohibited",
								message: "Inherited context must be installed before accepting controls.",
							},
						});
						break;
					}
					if (!sensitive) this.#observeRequest("control", connectionId, frame);
					// Deferred readiness withholds `session_ready`, but the control
					// dispatcher was still reachable, so the pre-activation interval made
					// activation optional for input admission. `session_activate` is a
					// separate frame type and is unaffected by this gate.
					if (this.prepared) {
						await this.#send(connectionId, {
							type: "control_response",
							id: requiredString(frame, "id"),
							ok: false,
							error: {
								code: "not_activated",
								message: "The session is prepared and must be activated before it accepts controls.",
							},
						});
						break;
					}
					const release = frame.operation === "session.release_idle";
					const result = release
						? await this.#releaseIdle(frame)
						: await this.#options.control?.(connectionId, frame);
					if (result !== undefined) {
						const response = { type: "control_response", ...(result as SdkFrame) };
						const acceptedClose =
							(release || frame.operation === "session.close") && (result as { ok?: unknown }).ok === true;
						let terminalSent = false;
						let sendOutcome: "written" | "rejected" | "dropped" = "dropped";
						const sendTerminal = async (): Promise<"written" | "rejected" | "dropped"> => {
							// Repeat calls (early hook send + fallback) return the FIRST,
							// actual outcome — never a false dropped for an already
							// written response (early-identity-rotation pattern).
							if (terminalSent) return sendOutcome;
							terminalSent = true;
							try {
								const outcome = await this.#send(connectionId, response);
								sendOutcome = outcome === "written" ? "written" : "dropped";
							} catch {
								sendOutcome = "rejected";
							}
							return sendOutcome;
						};
						try {
							if (!sensitive)
								await this.#options.beforeControlResponse?.(connectionId, frame, response, sendTerminal);
							// Fallback: if the before hook did not send early (identity
							// rotation), the response is always sent here.
							if (!terminalSent) sendOutcome = await sendTerminal();
						} finally {
							// Classify exactly once, immediately after the send attempt and
							// BEFORE the optional post-write hook, so a rejected/dropped
							// write (or an afterControlResponse throw) never mislabels it.
							try {
								if (!sensitive)
									await this.#options.onControlResponseDelivery?.(connectionId, frame, response, sendOutcome);
							} catch (error) {
								// Contain observer persistence failures: the response was already
								// sent (or classified) and its delivery state recorded; rethrowing
								// would escape into the outer #onFrame catch and send a SECOND
								// control_response for the same request id (review thread P2).
								logger.warn("sdk control delivery observer failed", {
									error: error instanceof Error ? error.message : String(error),
								});
							}
							// Close acceptance has already fenced admission. Neither a lost
							// response nor a failing pre-response hook may strand that host.
							if (acceptedClose) await this.#options.afterControlResponse?.(connectionId, frame, response);
						}
						if (!sensitive && !acceptedClose && sendOutcome === "written") {
							await this.#options.afterControlResponse?.(connectionId, frame, response);
						}
					}
					break;
				}
				case "session_activate": {
					const id = requiredString(frame, "id");
					const requestedSession = optionalString(frame, "sessionId");
					const requestedGeneration = frame.endpointGeneration;
					if (
						requestedGeneration !== undefined &&
						(typeof requestedGeneration !== "number" ||
							!Number.isSafeInteger(requestedGeneration) ||
							requestedGeneration <= 0)
					)
						throw invalidFrame("endpointGeneration must be a positive integer.");
					// A request addressed to another session is refused before any
					// activation authority is consulted.
					const status: SessionActivationOutcome | "session_mismatch" =
						requestedSession !== undefined && requestedSession !== this.#options.sessionId
							? "session_mismatch"
							: await this.activate(requestedGeneration as number | undefined);
					const ok = status === "activated" || status === "already";
					await this.#send(connectionId, {
						type: "session_activate_result",
						id,
						ok,
						status,
						sessionId: this.#options.sessionId,
						generation: this.events.generation,
						...(ok ? {} : { error: { code: status, message: ACTIVATION_MESSAGES[status] } }),
					});
					break;
				}
				case "event_replay": {
					const id = requiredString(frame, "id");
					const rawGeneration =
						frame.sinceGeneration === undefined ? this.events.generation : frame.sinceGeneration;
					const rawSeq = frame.sinceSeq === undefined ? 0 : frame.sinceSeq;
					if (typeof rawGeneration !== "number" || !Number.isSafeInteger(rawGeneration) || rawGeneration < 0)
						throw invalidFrame("sinceGeneration must be a non-negative integer.");
					if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq) || rawSeq < 0)
						throw invalidFrame("sinceSeq must be a non-negative integer.");
					const sinceGeneration = rawGeneration;
					const sinceSeq = rawSeq;
					const replay = this.events.replay(sinceSeq, sinceGeneration);
					const capabilities = this.#options.connectionCapabilities?.(connectionId) ?? EMPTY_CAPABILITIES;
					const events = replay.events.filter(
						event =>
							canDeliverSdkEvent(String(event.kind), capabilities) &&
							this.#options.connectionEventBlocked?.(connectionId, String(event.kind)) !== true,
					);
					const result: EventReplayResult = {
						type: "event_replay_result",
						id,
						ok: true,
						...replay,
						events,
						generation: this.events.generation,
						lastSeq: this.events.sequence,
					};
					const ceilingBytes = this.#options.directedFrameCeilingBytes;
					await this.#send(
						connectionId,
						ceilingBytes === null
							? result
							: boundEventReplayResult(
									result,
									sinceSeq,
									this.events.resyncQueries,
									ceilingBytes ?? RESPONSE_CEILING_BYTES,
								),
					);
					break;
				}
				case "query_request": {
					if (!sensitive) this.#observeRequest("query", connectionId, frame);
					const result = await this.#options.query?.(connectionId, frame);
					if (result !== undefined) {
						if (this.#options.connectionQueryResponseBlocked?.(connectionId) === true) {
							await this.#send(connectionId, {
								type: "query_response",
								id: typeof frame.id === "string" ? frame.id : "",
								ok: false,
								error: {
									code: "operation_prohibited",
									message: "Notification adapters cannot receive query results after consent revocation.",
								},
							});
						} else {
							await this.#send(connectionId, { type: "query_response", ...(result as SdkFrame) });
						}
					}
					break;
				}
				case "register_provider": {
					requiredString(frame, "id");
					requireConnection(connectionId, frame);
					const capability = requiredString(frame, "capability");
					if (!has(frame, "definitions")) throw invalidFrame("definitions is required.");
					const lease = await this.reverse.registerProvider(
						connectionId,
						capability,
						frame.definitions,
						optionalString(frame, "expectedLeaseId"),
						optionalString(frame, "idempotencyKey"),
					);
					await this.#send(connectionId, {
						id: frame.id,
						type: "register_provider_result",
						leaseId: lease.leaseId,
						leaseExpiresAt: new Date(lease.expiresAt).toISOString(),
						registeredNames: registeredNames(frame.definitions),
					});
					break;
				}
				case "provider_heartbeat": {
					requireConnection(connectionId, frame);
					const lease = this.reverse.heartbeat(connectionId, requiredString(frame, "leaseId"));
					await this.#send(connectionId, leaseState(undefined, lease));
					break;
				}
				case "lease_release": {
					requireConnection(connectionId, frame);
					const handoffTo = optionalString(frame, "handoffTo");
					const lease = await this.reverse.release(connectionId, requiredString(frame, "leaseId"), handoffTo);
					await this.#send(connectionId, leaseState(undefined, lease));
					break;
				}
				case "reverse_update": {
					const id = requiredString(frame, "id");
					requireConnection(connectionId, frame);
					const leaseId = requiredString(frame, "leaseId");
					if (!has(frame, "update")) throw invalidFrame("update is required.");
					this.reverse.update(connectionId, id, leaseId, frame.update);
					break;
				}
				case "reverse_response": {
					const id = requiredString(frame, "id");
					requireConnection(connectionId, frame);
					const leaseId = requiredString(frame, "leaseId");
					if (typeof frame.ok !== "boolean") throw invalidFrame("ok must be a boolean.");
					const responseError = record(frame.error);
					if (frame.ok) {
						if (!has(frame, "result") || has(frame, "error"))
							throw invalidFrame("Successful reverse responses require result and no error.");
						this.reverse.respond(connectionId, id, leaseId, frame.result);
					} else {
						if (
							has(frame, "result") ||
							!responseError ||
							typeof responseError.code !== "string" ||
							typeof responseError.message !== "string"
						)
							throw invalidFrame("Failed reverse responses require a structured error and no result.");
						this.reverse.respond(connectionId, id, leaseId, undefined, {
							code: responseError.code,
							message: responseError.message,
						});
					}
					break;
				}
				case "ping": {
					if (typeof frame.nonce !== "string") {
						this.handleMalformedFrame(connectionId, "ping nonce must be a string.");
						break;
					}
					await this.#sendBestEffort(connectionId, { type: "pong", nonce: frame.nonce });
					break;
				}
				default:
					// Unknown/future frame types are tolerated silently per the v3
					// forward-compatibility contract; only malformed frames of KNOWN
					// types produce structured errors (thrown above).
					return;
			}
		} catch (error) {
			// Structured error delivery is best-effort: if the client already
			// disconnected, do not escalate a second send failure process-wide.
			await this.#sendBestEffort(connectionId, errorFrame(connectionId, frame, error));
		}
	}
	#observeRequest(kind: "control" | "query", connectionId: string, frame: SdkFrame): void {
		try {
			this.#options.onRequest?.(
				kind,
				connectionId,
				redactObservedRequestContent(redactBrokerRuntimeCapabilities(frame)),
			);
		} catch {
			// Diagnostic observers must not change request handling.
		}
	}
}
