import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import { readSdkSessionEndpoint, SdkClient } from "../sdk/client";
import { SdkClientError, SdkPreparedDispatchError } from "../sdk/client/client";
import { classifyEndpoint } from "../sdk/client/liveness";
import { PROMPT_CLIENT_REF_MAX_LENGTH, TURN_PROMPT_CORRELATION_CAPABILITY } from "../sdk/prompt-status";
import { isHarnessLoopbackEndpointUrl } from "./harness-endpoint-url";
import {
	type AgentStartResult,
	type HarnessSessionTransport,
	type PromptDispatchAck,
	PromptNotAdmittedError,
	type PromptReconciliationOutcome,
	type PromptReconciliationResult,
	type SendPromptOptions,
	type SessionStateSnapshot,
} from "./session-transport";

const DISCOVERY_TIMEOUT_MS = 10_000;
const DISCOVERY_POLL_MS = 50;
const TERM_GRACE_MS = 2_000;
const KILL_VERIFY_MS = 1_000;

export class HarnessSdkTransportError extends Error {
	constructor(
		readonly code: "endpoint_unavailable" | "invalid_response" | "unsupported_host",
		message: string,
		readonly cause?: unknown,
		readonly admitted?: false,
	) {
		super(message);
		this.name = "HarnessSdkTransportError";
	}
}

function preSendTransportError(
	code: "invalid_response" | "unsupported_host",
	message: string,
): HarnessSdkTransportError {
	return new HarnessSdkTransportError(code, message, undefined, false);
}

export interface SpawnedHarnessSession {
	stop(): Promise<void>;
}

export interface CreateSdkSessionTransportOptions {
	repo: string;
	sessionId: string;
	/** Starts the normal GJC session before discovery. Test callers may provide a deterministic SDK host. */
	spawn?: () => SpawnedHarnessSession | Promise<SpawnedHarnessSession>;
	discoveryTimeoutMs?: number;
	/** Test seam: inject SDK client/endpoint resolution to avoid a process-global module mock. */
	connect?: typeof SdkClient.connect;
	readEndpoint?: (
		repo: string,
		sessionId: string,
	) => Promise<{ url: string; token: string; pid?: number; stale?: boolean; sessionId?: string } | null>;
}

type DiscoveredHarnessEndpoint = {
	url: string;
	token: string;
	pid?: number;
	stale?: boolean;
	sessionId?: string;
};

/**
 * A discovery record may replace spawning only when it is a loopback origin for this
 * session. A recorded pid, when present, must be live. A record that omits pid is the
 * shape discovery already writes and still attaches. A parsed record that fails the
 * check is ignored so the owner starts the real session when spawn exists. An error
 * from the first discovery read is propagated and does not spawn.
 */
function isOwnedHarnessDiscoveryEndpoint(endpoint: DiscoveredHarnessEndpoint, sessionId: string): boolean {
	if (typeof endpoint.url !== "string" || typeof endpoint.token !== "string" || endpoint.token.length === 0)
		return false;
	if (endpoint.stale === true) return false;
	if (endpoint.sessionId !== undefined && endpoint.sessionId !== sessionId) return false;
	if (!isHarnessLoopbackEndpointUrl(endpoint.url)) return false;
	// No pid: same attach as base. A present pid must classify live (dead, stale, or unknown does not).
	if (typeof endpoint.pid !== "number") return true;
	return (
		classifyEndpoint({
			sessionId,
			url: endpoint.url,
			token: endpoint.token,
			path: "",
			pid: endpoint.pid,
			...(typeof endpoint.stale === "boolean" ? { stale: endpoint.stale } : {}),
		}) === "live"
	);
}

function invalidResponse(detail: string): never {
	throw new HarnessSdkTransportError("invalid_response", detail);
}

function record(value: unknown, detail = "SDK returned a non-object response."): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalidResponse(detail);
	return value as Record<string, unknown>;
}

function stringAt(value: Record<string, unknown>, key: string, detail: string): string {
	const candidate = value[key];
	if (typeof candidate !== "string" || candidate.length === 0) invalidResponse(detail);
	return candidate;
}

function nonNegativeIntegerAt(value: Record<string, unknown>, key: string, detail: string): number {
	const candidate = value[key];
	if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < 0) invalidResponse(detail);
	return candidate;
}

function queryItem(value: unknown, query: string): Record<string, unknown> {
	const response = record(value, `SDK ${query} response was not an object.`);
	if (response.type !== "query_response" || response.ok !== true || typeof response.id !== "string")
		invalidResponse(`SDK ${query} response had an invalid envelope.`);
	const page = record(response.page, `SDK ${query} response was missing a page.`);
	if (page.complete !== true || typeof page.revision !== "string")
		invalidResponse(`SDK ${query} response had an invalid page.`);
	const items = page.items;
	if (!Array.isArray(items) || items.length !== 1)
		invalidResponse(`SDK ${query} response did not contain exactly one item.`);
	return record(items[0], `SDK ${query} response item was not an object.`);
}

function metadataItem(value: unknown): void {
	const metadata = queryItem(value, "session.metadata");
	for (const key of ["sessionId", "name", "cwd", "kind"])
		stringAt(metadata, key, "SDK session.metadata response was missing required fields.");
}

function contextItem(value: unknown): SessionStateSnapshot {
	const context = queryItem(value, "context.get");
	if (typeof context.isStreaming !== "boolean") invalidResponse("SDK context.get response was missing isStreaming.");
	return {
		isStreaming: context.isStreaming,
		steeringQueueDepth: nonNegativeIntegerAt(
			context,
			"steeringQueueDepth",
			"SDK context.get response had an invalid steeringQueueDepth.",
		),
		followupQueueDepth: nonNegativeIntegerAt(
			context,
			"followupQueueDepth",
			"SDK context.get response had an invalid followupQueueDepth.",
		),
	};
}

interface ReplayHistory {
	generation: number;
	lastSeq: number;
	gap: Record<string, unknown> | null | undefined;
	events: Record<string, unknown>[];
}

function replayEvents(value: unknown): ReplayHistory {
	const response = record(value, "SDK event replay response was not an object.");
	if (response.type !== "event_replay_result" || response.ok !== true || typeof response.id !== "string")
		invalidResponse("SDK event replay response had an invalid envelope.");
	const generation = nonNegativeIntegerAt(
		response,
		"generation",
		"SDK event replay response had an invalid generation.",
	);
	const lastSeq = nonNegativeIntegerAt(response, "lastSeq", "SDK event replay response had an invalid lastSeq.");
	if (!Array.isArray(response.events)) invalidResponse("SDK event replay response was missing events.");
	return {
		generation,
		lastSeq,
		gap: response.gap as Record<string, unknown> | null | undefined,
		events: response.events.map(event => record(event, "SDK event replay response contained a malformed event.")),
	};
}

// The legacy owner discarded command identity and normalized even cancellations
// to completed. Only an intact SDK history can independently establish success.
function soleCompletedCommand(replay: ReplayHistory, sessionId: string): string | undefined {
	const { generation, gap, events, lastSeq } = replay;
	if (events.length !== lastSeq) return undefined;
	// The initial query starts at generation zero; a real host allocates a
	// positive generation. A reset alone does not establish a complete ring.
	if (generation === 0) {
		if (gap != null) return undefined;
	} else if (gap?.kind !== "generation_reset" || gap.fromGeneration !== 0 || gap.toGeneration !== generation) {
		return undefined;
	}
	let ready = generation === 0;
	let commandId: string | undefined;
	let turnId: string | undefined;
	let completed = false;
	for (const [index, frame] of events.entries()) {
		if (frame.type !== "event" || frame.generation !== generation || frame.seq !== index + 1) return undefined;
		if (frame.sessionId !== undefined && frame.sessionId !== sessionId) return undefined;
		if (frame.name === "session_ready" || frame.name === "session_prepared") {
			if (commandId || frame.sessionId !== sessionId) return undefined;
			ready = true;
		}
		const event = frame.payload as Record<string, unknown> | undefined;
		if (event?.sessionId !== undefined && event.sessionId !== sessionId) return undefined;
		if (event?.type !== undefined && event.type !== frame.kind) return undefined;
		if (event?.kind !== undefined && event.type === undefined && event.kind !== frame.kind) return undefined;
		switch (frame.kind) {
			case "agent_start":
				if (!ready || commandId || !event || event.type !== frame.kind || event.sessionId !== sessionId)
					return undefined;
				if (typeof event.commandId !== "string" || !event.commandId.trim()) return undefined;
				if (typeof event.turnId !== "string" || !event.turnId.trim()) return undefined;
				commandId = event.commandId;
				turnId = event.turnId;
				break;
			case "turn_start":
			case "turn_end":
				// These uncorrelated frames can precede the asynchronously published agent_start.
				// The run still needs exactly one correlated start and matching successful end.
				if (!ready || completed || !event || event.type !== frame.kind || event.sessionId !== sessionId)
					return undefined;
				break;
			case "agent_failed":
				return undefined;
			case "agent_end": {
				if (!commandId || completed || !event || event.type !== frame.kind || event.sessionId !== sessionId)
					return undefined;
				if (event.commandId !== commandId || event.turnId !== turnId) return undefined;
				const outcome = event.outcome as Record<string, unknown> | undefined;
				if (outcome?.kind !== "stopped" || outcome.reason !== "end_turn" || outcome.provenance !== "agent")
					return undefined;
				completed = true;
				break;
			}
		}
		if (event?.commandId !== undefined && event.commandId !== commandId) return undefined;
		if (event?.turnId !== undefined && event.turnId !== turnId) return undefined;
	}
	return completed ? commandId : undefined;
}

function acceptedPrompt(value: unknown, expectedClientRef: string): { commandId: string; turnId?: string } {
	const response = record(value, "SDK control response was not an object.");
	if (response.type !== "control_response" || response.ok !== true || typeof response.id !== "string")
		invalidResponse("SDK control response had an invalid envelope.");
	const result = record(response.result, "SDK control response was missing a result.");
	// Only a literal accepted:true acknowledges the prompt; false, missing, or
	// any non-boolean value is a contract violation, never a silent acceptance.
	if (result.accepted !== true) invalidResponse("SDK control response did not accept the prompt.");
	const commandId = stringAt(result, "commandId", "SDK control response was missing commandId.");
	if (result.clientRef !== expectedClientRef)
		invalidResponse("SDK control response did not echo the submitted clientRef.");
	const turnId =
		result.turnId === undefined
			? undefined
			: stringAt(result, "turnId", "SDK control response had an invalid turnId.");
	return { commandId, ...(turnId === undefined ? {} : { turnId }) };
}

function promptReconciliationOutcome(value: unknown): PromptReconciliationOutcome | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const source = value as Record<string, unknown>;
	const outcome: PromptReconciliationOutcome = {};
	if (typeof source.kind === "string") outcome.kind = source.kind;
	if (typeof source.reason === "string") outcome.reason = source.reason;
	if (typeof source.code === "string") outcome.code = source.code;
	if (typeof source.provenance === "string") outcome.provenance = source.provenance;
	if (source.admitted === false) outcome.admitted = false;
	return Object.keys(outcome).length === 0 ? undefined : outcome;
}

function promptReconciliation(value: unknown, expectedClientRef: string): PromptReconciliationResult {
	const response = record(value, "SDK turn.result response was not an object.");
	if (response.type !== "query_response" || response.ok !== true || typeof response.id !== "string")
		invalidResponse("SDK turn.result response had an invalid envelope.");
	const result = record(response.result, "SDK turn.result response was missing a result.");
	if (result.status === "unknown") return { status: "unknown" };
	if (
		result.status !== "admitted" &&
		result.status !== "accepted" &&
		result.status !== "in_flight" &&
		result.status !== "terminal_ok" &&
		result.status !== "failed"
	)
		invalidResponse("SDK turn.result response had an invalid status.");
	if (result.clientRef !== undefined && result.clientRef !== expectedClientRef)
		invalidResponse("SDK turn.result response returned a different clientRef.");
	const commandId = stringAt(result, "commandId", "SDK turn.result response was missing commandId.");
	const turnId =
		result.turnId === undefined
			? undefined
			: stringAt(result, "turnId", "SDK turn.result response had an invalid turnId.");
	const error =
		result.error && typeof result.error === "object" && !Array.isArray(result.error)
			? (result.error as Record<string, unknown>)
			: undefined;
	const errorCode = typeof error?.code === "string" && error.code.length > 0 ? error.code : undefined;
	const refusalNotAdmitted = result.status === "failed" && error?.admitted === false;
	const outcome = promptReconciliationOutcome(result.outcome);
	return {
		status: result.status,
		commandId,
		...(turnId === undefined ? {} : { turnId }),
		...(errorCode === undefined ? {} : { errorCode }),
		...(refusalNotAdmitted ? { refusalNotAdmitted: true } : {}),
		...(outcome === undefined ? {} : { outcome }),
	};
}

function wireEventInfo(frame: Record<string, unknown>): { eventType?: string; commandId?: string } {
	const payload = frame.payload;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
	const recordPayload = payload as Record<string, unknown>;
	const nested =
		recordPayload.event && typeof recordPayload.event === "object" && !Array.isArray(recordPayload.event)
			? (recordPayload.event as Record<string, unknown>)
			: undefined;
	const event = nested ?? recordPayload;
	const eventType =
		typeof recordPayload.event_type === "string"
			? recordPayload.event_type
			: typeof event.type === "string"
				? event.type
				: typeof recordPayload.kind === "string"
					? recordPayload.kind
					: typeof frame.kind === "string"
						? frame.kind
						: undefined;
	const commandId =
		typeof event.commandId === "string"
			? event.commandId
			: typeof recordPayload.commandId === "string"
				? recordPayload.commandId
				: typeof frame.commandId === "string"
					? frame.commandId
					: undefined;
	return { eventType, commandId };
}

function sdkEventToAgentWire(frame: Record<string, unknown>): Record<string, unknown> {
	if (frame.type !== "event") return frame;
	const payload = frame.payload;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return frame;
	const event = payload as Record<string, unknown>;
	const eventType =
		typeof event.type === "string" ? event.type : typeof event.kind === "string" ? event.kind : undefined;
	return eventType ? { type: "event", payload: { event_type: eventType, event } } : frame;
}

/**
 * Connects an owner to the child session's public SDK endpoint. The SDK client owns
 * hello-gated reconnects; this adapter only owns the bounded discovery wait and child
 * lifecycle.
 */
export async function createSdkSessionTransport(
	options: CreateSdkSessionTransportOptions,
): Promise<HarnessSessionTransport> {
	let child: SpawnedHarnessSession | undefined;
	const readEndpoint = options.readEndpoint ?? readSdkSessionEndpoint;
	const readOwnedEndpoint = async (): Promise<DiscoveredHarnessEndpoint | null> => {
		const found = await readEndpoint(options.repo, options.sessionId);
		if (!found || !isOwnedHarnessDiscoveryEndpoint(found, options.sessionId)) return null;
		return found;
	};
	let endpoint = await readOwnedEndpoint();
	if (!endpoint && options.spawn) child = await options.spawn();
	const timeoutMs = options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS;
	const deadline = Date.now() + timeoutMs;
	while (!endpoint && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, DISCOVERY_POLL_MS));
		try {
			endpoint = await readOwnedEndpoint();
		} catch (error) {
			// A discovery read that fails after spawn must not orphan the spawned child;
			// await stop before propagating, preserving both causes on dual failure (no double stop).
			try {
				await child?.stop();
			} catch (cleanupError) {
				throw new AggregateError(
					[error, cleanupError],
					"SDK endpoint discovery and spawned harness child cleanup both failed.",
				);
			}
			throw error;
		}
	}
	if (!endpoint) {
		const timeoutError = new HarnessSdkTransportError(
			"endpoint_unavailable",
			`SDK endpoint for harness session ${options.sessionId} did not appear within ${timeoutMs}ms.`,
		);
		try {
			// Await child stop so a discovery timeout never orphans the spawned session.
			await child?.stop();
		} catch (cleanupError) {
			throw new AggregateError(
				[timeoutError, cleanupError],
				"SDK endpoint discovery timed out and spawned harness child cleanup failed.",
			);
		}
		throw timeoutError;
	}

	let client: SdkClient;
	try {
		client = await (options.connect ?? SdkClient.connect)(endpoint.url, endpoint.token);
	} catch (error) {
		try {
			await child?.stop();
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"SDK connection and spawned harness child cleanup both failed.",
			);
		}
		throw error;
	}
	let cursor = 0;
	let uninterrupted = true;
	let legacyCompletedCommandId: string | undefined;
	// Only the outstanding control request needs to collect a batch of starts.
	let earlyStarts: Map<string, number> | undefined;
	let earlyEnds: Set<string> | undefined;
	let awaitingCommand: string | undefined;
	let lastLiveStart: { cursor: number; commandId: string | undefined } | undefined;
	// Unlike start evidence, a terminal is still needed after the start wait ends.
	type PendingTerminal = { commandId: string; retryOnObservation: boolean };
	let pendingTerminal: PendingTerminal | undefined;
	let reconnectEpoch = 0;
	let lastCommandlessStart: number | undefined;
	let acknowledgedAtCursor = 0;
	let lastFrameAt: string | null = null;
	let live = true;
	let closed = false;
	const frames = new Set<(frame: Record<string, unknown>) => void>();
	let correlationUnsupportedReason: string | null = null;
	const supportsPromptCorrelation = (): boolean => {
		const candidate = client as unknown as { hasHostCapability?: unknown };
		return (
			typeof candidate.hasHostCapability === "function" &&
			candidate.hasHostCapability(TURN_PROMPT_CORRELATION_CAPABILITY) === true
		);
	};
	// Initial replay and live traffic can both precede owner attachment. Retain
	// only the terminal fields needed to settle a persisted command, never text.
	let missedEnds: Map<string, Record<string, unknown>> | undefined = new Map();
	function deliver(frame: Record<string, unknown>, normalized: Record<string, unknown>): void {
		if (frame.type === "event" && frame.payload && typeof frame.payload === "object") {
			const event = frame.payload as Record<string, unknown>;
			const id = event.commandId;
			const terminal = (event.type ?? event.kind) === "agent_end" && typeof id === "string";
			if (terminal) {
				earlyEnds?.add(id);
				if (id === pendingTerminal?.commandId) pendingTerminal = undefined;
			}
			if (terminal && missedEnds && !missedEnds.has(id)) {
				const outcome = event.outcome as { kind?: unknown; reason?: unknown; admitted?: unknown } | undefined;
				missedEnds.set(id, {
					type: "agent_end",
					commandId: id,
					outcome: {
						kind: outcome?.kind,
						reason: outcome?.reason,
						...(outcome?.admitted === false ? { admitted: false } : {}),
					},
				});
			}
		}
		for (const listener of frames) listener(normalized);
	}
	client.onFrame(frame => {
		if (frame.type === "hello" || frame.type === "server_hello") {
			if (!supportsPromptCorrelation()) correlationUnsupportedReason = "hello-capability-absent";
			return;
		}
		if (frame.type === "event") uninterrupted = false;
		cursor += 1;
		lastFrameAt = new Date().toISOString();
		const normalized = sdkEventToAgentWire(frame);
		const info = wireEventInfo(frame);
		// The complete turn can arrive before the prompt ACK resumes its caller.
		// Retain only live start evidence, never the replay or a later frame's cursor.
		if (info.eventType === "agent_start") {
			const commandId = info.commandId;
			if (commandId === undefined || typeof commandId === "string") {
				// Host-originated runs can start without owning the submitted prompt.
				if (commandId === undefined) lastCommandlessStart = cursor;
				if (earlyStarts && commandId !== undefined && !earlyStarts.has(commandId)) {
					earlyStarts.set(commandId, cursor);
				}
				if (awaitingCommand === undefined || commandId === awaitingCommand) {
					lastLiveStart = { cursor, commandId };
				}
			}
		}
		deliver(frame, normalized);
	});
	const reconnectListeners = new Set<() => void>();
	client.onReconnectFailed(() => {
		uninterrupted = false;
		live = false;
	});

	async function readReplay() {
		const response = await client.request({
			type: "event_replay",
			id: randomUUID(),
			sinceGeneration: 0,
			sinceSeq: 0,
		});
		return replayEvents(response);
	}

	// Never replay historical starts or unrelated activity into a live owner.
	// A gap, a failed read or a late response cannot release the pending command.
	async function recoverTerminal(pending: PendingTerminal): Promise<void> {
		// Consume the retry before yielding so concurrent observations cannot duplicate it.
		pending.retryOnObservation = false;
		const { commandId } = pending;
		const epoch = reconnectEpoch;
		try {
			const { events } = await readReplay();
			if (!live || pendingTerminal !== pending || epoch !== reconnectEpoch) return;
			for (const event of events) {
				if (event.type !== "event" || !event.payload || typeof event.payload !== "object") continue;
				const payload = event.payload as Record<string, unknown>;
				if ((payload.type ?? payload.kind) !== "agent_end" || payload.commandId !== commandId) continue;
				cursor += 1;
				lastFrameAt = new Date().toISOString();
				deliver(event, sdkEventToAgentWire(event));
				return;
			}
			// A successful replay without this command's terminal (empty or gap) proves
			// nothing: re-arm so a later observation reads the replay again.
			pending.retryOnObservation = true;
		} catch (error) {
			if (!live || pendingTerminal !== pending || epoch !== reconnectEpoch) return;
			pending.retryOnObservation = true;
			logger.warn("Harness SDK terminal replay failed; command remains pending", {
				error: error instanceof Error ? error.name : "unknown",
			});
		}
	}
	const unsubscribeReconnect = client.onReconnect(() => {
		if (closed) return;
		uninterrupted = false;
		live = true;
		reconnectEpoch++;
		if (pendingTerminal) void recoverTerminal(pendingTerminal);
		for (const listener of [...reconnectListeners]) {
			try {
				listener();
			} catch {
				// A reconnect observer cannot break other observers or transport state.
			}
		}
	});
	// The SDK normally reconnects on the next request. A pending command can
	// block every such request, so start its bounded reconnect without sending a turn.
	const unsubscribeDisconnect =
		typeof client.onDisconnect === "function"
			? client.onDisconnect(() => {
					uninterrupted = false;
					if (!live || (!pendingTerminal && !earlyStarts && !missedEnds)) return;
					void client.connect().catch(error => {
						if (live)
							logger.warn("Harness SDK reconnect did not complete", {
								error: error instanceof Error ? error.name : "unknown",
							});
					});
				})
			: () => {};
	let initialReplay: "complete" | "gap";
	let legacyReplayGeneration: number | undefined;
	try {
		const replay = await readReplay();
		legacyCompletedCommandId = soleCompletedCommand(replay, options.sessionId);
		const { events, gap } = replay;
		initialReplay = gap != null ? "gap" : "complete";
		if (legacyCompletedCommandId && replay.generation > 0) legacyReplayGeneration = replay.generation;
		for (const event of events) {
			cursor += 1;
			lastFrameAt = new Date().toISOString();
			deliver(event, sdkEventToAgentWire(event));
		}
	} catch (error) {
		unsubscribeDisconnect();
		unsubscribeReconnect();
		const failures: unknown[] = [error];
		try {
			await client.close();
		} catch (cleanupError) {
			failures.push(cleanupError);
		}
		try {
			await child?.stop();
		} catch (cleanupError) {
			failures.push(cleanupError);
		}
		if (failures.length > 1) throw new AggregateError(failures, "SDK replay and harness child cleanup failed.");
		throw error;
	}

	return {
		initialReplay,
		legacyReplayGeneration,
		get legacyCompletedCommandId() {
			return uninterrupted && !closed ? legacyCompletedCommandId : undefined;
		},
		supportsPromptCorrelation,
		onReconnect(listener) {
			reconnectListeners.add(listener);
			return () => reconnectListeners.delete(listener);
		},
		async getState(): Promise<SessionStateSnapshot> {
			if (live && pendingTerminal?.retryOnObservation) void recoverTerminal(pendingTerminal);
			const [metadata, context] = await Promise.all([client.query("session.metadata"), client.query("context.get")]);
			metadataItem(metadata);
			return contextItem(context);
		},
		async sendPrompt(prompt: string, options?: SendPromptOptions): Promise<PromptDispatchAck> {
			if (!supportsPromptCorrelation()) {
				throw preSendTransportError(
					"unsupported_host",
					`SDK host does not advertise ${TURN_PROMPT_CORRELATION_CAPABILITY}` +
						(correlationUnsupportedReason === null ? "." : ` (${correlationUnsupportedReason}).`),
				);
			}
			const clientRef = options?.clientRef ?? randomUUID();
			if (clientRef.length === 0 || clientRef.length > PROMPT_CLIENT_REF_MAX_LENGTH) {
				throw preSendTransportError(
					"invalid_response",
					"Harness prompt clientRef must be a non-empty string of at most 128 characters.",
				);
			}
			uninterrupted = false;
			const sentEpoch = reconnectEpoch;
			earlyStarts = new Map();
			earlyEnds = new Set();
			awaitingCommand = undefined;
			lastLiveStart = undefined;
			try {
				const accepted = acceptedPrompt(
					// Fail before sending rather than reconnect, so an unsent prompt is never mistaken for a lost reply.
					await client.control(
						"turn.prompt",
						{ text: prompt, clientRef },
						{ idempotencyKey: randomUUID(), connectedOnly: true },
					),
					clientRef,
				);
				const commandId = accepted.commandId;
				awaitingCommand = commandId;
				acknowledgedAtCursor = cursor;
				pendingTerminal = earlyEnds.has(commandId) ? undefined : { commandId, retryOnObservation: false };
				if (pendingTerminal && sentEpoch !== reconnectEpoch) void recoverTerminal(pendingTerminal);
				const start = earlyStarts.get(commandId);
				// Keep an agent_start observed before the SDK ACK for callers that do not
				// correlate a commandId; correlated waits still ignore unmatched starts.
				if (start !== undefined) lastLiveStart = { cursor: start, commandId };
				return {
					commandId,
					...(accepted.turnId === undefined ? {} : { turnId: accepted.turnId }),
					clientRef,
					ack: true,
				};
			} catch (error) {
				if (
					error instanceof SdkPreparedDispatchError ||
					(error instanceof SdkClientError && error.admitted === false)
				)
					throw new PromptNotAdmittedError(error);
				throw error;
			} finally {
				earlyStarts = undefined;
				earlyEnds = undefined;
			}
		},
		async reconcilePrompt(clientRef: string): Promise<PromptReconciliationResult> {
			if (!supportsPromptCorrelation()) return { status: "unsupported" };
			const reconciled = promptReconciliation(
				await client.query("turn.result", { kind: "prompt", clientRef }),
				clientRef,
			);
			if (
				live &&
				(reconciled.status === "admitted" ||
					reconciled.status === "accepted" ||
					reconciled.status === "in_flight") &&
				!pendingTerminal
			) {
				pendingTerminal = { commandId: reconciled.commandId, retryOnObservation: false };
				if (reconnectEpoch > 0) void recoverTerminal(pendingTerminal);
			}
			return reconciled;
		},
		eventCursor: () => cursor,
		async waitForAgentStart(
			afterCursor: number,
			timeout: number,
			commandId?: string,
		): Promise<AgentStartResult | null> {
			if (commandId !== undefined && (typeof commandId !== "string" || commandId.length === 0)) return null;
			const matchingStart = (): AgentStartResult | null => {
				if (lastLiveStart && lastLiveStart.cursor > afterCursor) {
					if (commandId === undefined || lastLiveStart.commandId === commandId)
						return { cursor: lastLiveStart.cursor };
				}
				if (
					commandId !== undefined &&
					lastCommandlessStart !== undefined &&
					lastCommandlessStart > afterCursor &&
					lastCommandlessStart > acknowledgedAtCursor
				) {
					return { cursor: lastCommandlessStart, commandIdMissing: true };
				}
				return null;
			};
			const early = matchingStart();
			awaitingCommand = undefined;
			if (early) return early;
			const pending = Promise.withResolvers<{ cursor: number } | null>();
			const listener = (): void => {
				const start = matchingStart();
				if (start) pending.resolve(start);
			};
			frames.add(listener);
			const timer = setTimeout(() => pending.resolve(null), timeout);
			try {
				return await pending.promise;
			} finally {
				clearTimeout(timer);
				frames.delete(listener);
			}
		},
		onEventFrame(listener, resumeCommandId) {
			const missed = resumeCommandId && missedEnds?.get(resumeCommandId);
			missedEnds = undefined;
			if (missed) listener(sdkEventToAgentWire({ type: "event", payload: missed }));
			frames.add(listener);
			if (resumeCommandId && !missed) {
				pendingTerminal = { commandId: resumeCommandId, retryOnObservation: true };
				if (reconnectEpoch > 0) void recoverTerminal(pendingTerminal);
			}
			return () => frames.delete(listener);
		},
		isLive: () => live,
		lastFrameAt: () => lastFrameAt,
		async getLastAssistantText(): Promise<string | null> {
			const value = queryItem(await client.query("session.last_assistant"), "session.last_assistant");
			return typeof value.text === "string" ? value.text : typeof value.content === "string" ? value.content : null;
		},
		async close(): Promise<void> {
			missedEnds = undefined;
			closed = true;
			live = false;
			unsubscribeDisconnect();
			unsubscribeReconnect();
			pendingTerminal = undefined;
			const failures: unknown[] = [];
			try {
				await client.close();
			} catch (error) {
				failures.push(error);
			}
			try {
				// Await child stop so close never orphans the spawned session.
				await child?.stop();
			} catch (error) {
				failures.push(error);
			}
			if (failures.length > 1)
				throw new AggregateError(failures, "SDK client and harness child cleanup both failed.");
			if (failures.length === 1) throw failures[0];
		},
	};
}

export interface ReapableHarnessChild {
	kill(signal?: number | NodeJS.Signals): void;
	readonly exited: Promise<number>;
	readonly exitCode: number | null;
}

/**
 * Stop an exact spawned child: SIGTERM with bounded grace, SIGKILL escalation, then
 * authoritative `child.exited` verification. A rejected exit promise is NOT proof of exit
 * and therefore fails closed after SIGKILL rather than being mistaken for termination.
 * Failure to verify exit after SIGKILL throws — the caller must not assume the child died.
 */
async function reapChild(child: ReapableHarnessChild, termGraceMs: number, killVerifyMs: number): Promise<void> {
	const exited = child.exited.then(
		() => true,
		() => false,
	);
	const send = (signal: NodeJS.Signals): void => {
		if (child.exitCode !== null) return;
		try {
			child.kill(signal);
		} catch {
			// Kill may fail if the child already exited; the exited race below is authoritative.
		}
	};
	if (child.exitCode !== null) return;
	send("SIGTERM");
	let verified = await Promise.race([exited, Bun.sleep(termGraceMs).then(() => false)]);
	if (!verified) {
		send("SIGKILL");
		verified = await Promise.race([exited, Bun.sleep(killVerifyMs).then(() => false)]);
	}
	if (!verified) {
		throw new HarnessSdkTransportError("endpoint_unavailable", "Harness child session did not exit after SIGKILL.");
	}
}

function ownedHarnessSession(
	child: ReapableHarnessChild,
	termGraceMs: number,
	killVerifyMs: number,
): SpawnedHarnessSession {
	let stopPromise: Promise<void> | null = null;
	return {
		stop(): Promise<void> {
			if (stopPromise) return stopPromise;
			const pending = reapChild(child, termGraceMs, killVerifyMs);
			stopPromise = pending;
			void pending.catch(() => {
				if (stopPromise === pending) stopPromise = null;
			});
			return pending;
		},
	};
}

export function spawnNormalHarnessSession(
	repo: string,
	sessionId: string,
	options: { termGraceMs?: number; killVerifyMs?: number } = {},
): SpawnedHarnessSession {
	const entry = process.argv[1];
	if (process.env.GJC_SDK_DISABLE === "1") {
		throw new HarnessSdkTransportError(
			"endpoint_unavailable",
			"SDK hosting is disabled for the harness child session.",
		);
	}
	if (!entry)
		throw new HarnessSdkTransportError(
			"endpoint_unavailable",
			"Cannot determine the GJC CLI entrypoint for harness session startup.",
		);
	const child = Bun.spawn([process.execPath, path.resolve(entry)], {
		cwd: repo,
		env: { ...process.env, GJC_LIFECYCLE_REQUEST_ID: `harness-${sessionId}`, GJC_SESSION_ID: sessionId },
		terminal: { cols: 80, rows: 24 },
		stdout: "ignore",
		stderr: "ignore",
	});
	child.unref();
	const termGraceMs = options.termGraceMs ?? TERM_GRACE_MS;
	const killVerifyMs = options.killVerifyMs ?? KILL_VERIFY_MS;
	return ownedHarnessSession(child, termGraceMs, killVerifyMs);
}

/** Test hook for exact-child stop serialization and retry semantics. */
export function ownedHarnessSessionForTest(
	child: ReapableHarnessChild,
	options: { termGraceMs?: number; killVerifyMs?: number } = {},
): SpawnedHarnessSession {
	return ownedHarnessSession(child, options.termGraceMs ?? TERM_GRACE_MS, options.killVerifyMs ?? KILL_VERIFY_MS);
}
