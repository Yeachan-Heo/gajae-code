import * as crypto from "node:crypto";

export interface SessionStateSnapshot {
	isStreaming: boolean;
	steeringQueueDepth: number;
	followupQueueDepth: number;
}

export interface SendPromptOptions {
	/** Durable caller-chosen correlation identity sent as turn.prompt clientRef. */
	clientRef?: string;
}

export interface PromptDispatchAck {
	commandId: string;
	turnId?: string;
	clientRef?: string;
	ack: boolean;
}

export interface PromptReconciliationOutcome {
	kind?: string;
	reason?: string;
	code?: string;
	provenance?: string;
	admitted?: false;
}

export type PromptReconciliationResult =
	| {
			status: "admitted" | "accepted" | "in_flight" | "terminal_ok" | "failed";
			commandId: string;
			turnId?: string;
			errorCode?: string;
			refusalNotAdmitted?: boolean;
			outcome?: PromptReconciliationOutcome;
	  }
	| { status: "unknown" }
	| { status: "unsupported" };

export interface SingleFlightAcceptHooks {
	/** Persist durable dispatch intent after idle preflight and before sendPrompt. */
	beforeDispatch?: (dispatch: { clientRef: string; promptDigest: string }) => Promise<void>;
	/** Persist the host acknowledgement before waiting for a correlated agent_start. */
	onAcknowledged?: (ack: {
		clientRef: string;
		commandId: string;
		turnId?: string;
		preSubmitCursor: number;
	}) => Promise<void>;
}

export interface HarnessSessionTransportCloseContext {
	/**
	 * Immediate cycle-break acknowledgment for the exact direct close path.
	 *
	 * Invoke this method synchronously before an async close() reaches its first await
	 * (or before a non-async close() returns its promise); the returned promise may be
	 * awaited later. It does NOT signal that RuntimeOwner teardown has completed.
	 */
	acknowledgeDirectOwnerStopReentry(): Promise<void>;
}

/** The prompt definitely did not run: it was refused before admission or never left this process. */
export class PromptNotAdmittedError extends Error {
	constructor(cause: Error) {
		super(cause.message, { cause });
		this.name = "PromptNotAdmittedError";
	}
}

/** Result of waiting for a live agent start. */
export interface AgentStartResult {
	cursor: number;
	/** The host started a run without a commandId, so it cannot be bound to the acknowledged prompt. */
	commandIdMissing?: true;
}

/** SDK-backed transport contract for a live harness session. */
export interface HarnessSessionTransport {
	getState(): Promise<SessionStateSnapshot>;
	/** Throws PromptNotAdmittedError only with proof that the prompt did not run; any other error leaves it unknown. */
	sendPrompt(prompt: string, options?: SendPromptOptions): Promise<PromptDispatchAck>;
	eventCursor(): number;
	/**
	 * Require a live start strictly after the cursor and, when supplied, an exact command ID match.
	 * A live start without a commandId resolves `{ commandIdMissing: true }` instead of waiting for timeout.
	 */
	waitForAgentStart(afterCursor: number, timeoutMs: number, commandId?: string): Promise<AgentStartResult | null>;
	/** Host capability evidence; false rejects dispatch before sending. */
	supportsPromptCorrelation?(): boolean;
	/** Durable host lookup for a previously dispatched clientRef after owner loss. */
	reconcilePrompt?(clientRef: string): Promise<PromptReconciliationResult>;
	/** Notify when the transport reconnects so the owner can reconcile an in-flight dispatch. */
	onReconnect?(listener: () => void): () => void;
	/**
	 * Await every transport-owned cleanup step. close() MUST NOT call public
	 * RuntimeOwner.stop(), which would circularly await this close and hang. A transport
	 * that needs that direct cycle break must synchronously invoke
	 * `context.acknowledgeDirectOwnerStopReentry()` before its first await.
	 */
	close(context?: HarnessSessionTransportCloseContext): Promise<void>;
	/** Initial SDK history, when this transport supports replay. Idle does not settle a missing command. */
	readonly initialReplay?: "complete" | "gap";
	/** The sole correlated successful SDK run in an uninterrupted replay, invalidated by later activity. */
	readonly legacyCompletedCommandId?: string;
	/** Complete SDK generation replayed from sequence one despite an initial generation-zero reset. */
	readonly legacyReplayGeneration?: number;
	/** Deliver a missed terminal only for the persisted command, never replay start evidence. */
	onEventFrame?(listener: (frame: Record<string, unknown>) => void, resumeCommandId?: string): () => void;
	isLive?(): boolean;
	lastFrameAt?(): string | null;
	getLastAssistantText?(): Promise<string | null>;
}

export interface AcceptanceResult {
	accepted: boolean;
	reason: string;
	commandId: string | null;
	preSubmitCursor: number;
	agentStartCursor: number | null;
	preSubmitState: SessionStateSnapshot;
}

// Both direct submit and operate use this entry point. Reserve the transport
// before polling idle state so one live start cannot acknowledge two prompts.
const accepting = new WeakSet<HarnessSessionTransport>();

export async function singleFlightAccept(
	transport: HarnessSessionTransport,
	prompt: string,
	timeoutMs: number,
	hooks: SingleFlightAcceptHooks = {},
): Promise<AcceptanceResult> {
	const busy = accepting.has(transport);
	if (!busy) accepting.add(transport);
	try {
		const pre = await transport.getState();
		if (busy || pre.isStreaming || pre.steeringQueueDepth > 0 || pre.followupQueueDepth > 0) {
			return {
				accepted: false,
				reason: "pre-state-not-idle",
				commandId: null,
				preSubmitCursor: transport.eventCursor(),
				agentStartCursor: null,
				preSubmitState: pre,
			};
		}
		if (transport.supportsPromptCorrelation?.() === false) {
			return {
				accepted: false,
				reason: "unsupported-host:turn-prompt-correlation",
				commandId: null,
				preSubmitCursor: transport.eventCursor(),
				agentStartCursor: null,
				preSubmitState: pre,
			};
		}
		const clientRef = crypto.randomUUID();
		const promptDigest = crypto.createHash("sha256").update(prompt).digest("hex");
		// The owner must commit its uncertainty marker before the SDK can have an effect.
		// Frames arriving during that write cannot belong to this request.
		if (hooks.beforeDispatch) await hooks.beforeDispatch({ clientRef, promptDigest });
		const preSubmitCursor = transport.eventCursor();
		const {
			commandId,
			turnId,
			clientRef: acknowledgedClientRef,
			ack,
		} = await transport.sendPrompt(prompt, {
			clientRef,
		});
		if (ack === false) {
			return {
				accepted: false,
				reason: "no-ack",
				commandId: commandId ?? null,
				preSubmitCursor,
				agentStartCursor: null,
				preSubmitState: pre,
			};
		}
		if (ack !== true || typeof commandId !== "string" || !commandId.trim()) throw new Error("invalid-prompt-ack");
		if (acknowledgedClientRef !== undefined && acknowledgedClientRef !== clientRef) {
			return {
				accepted: false,
				reason: "no-ack",
				commandId,
				preSubmitCursor,
				agentStartCursor: null,
				preSubmitState: pre,
			};
		}
		if (hooks.onAcknowledged) {
			await hooks.onAcknowledged({ clientRef, commandId, turnId, preSubmitCursor });
		}
		const started = await transport.waitForAgentStart(preSubmitCursor, timeoutMs, commandId);
		if (!started || started.commandIdMissing) {
			return {
				accepted: false,
				reason: started ? "agent-start-without-command-id" : "no-agent-start-within-timeout",
				commandId,
				preSubmitCursor,
				agentStartCursor: null,
				preSubmitState: pre,
			};
		}
		return {
			accepted: true,
			reason: "protocol-ack-single-flight",
			commandId,
			preSubmitCursor,
			agentStartCursor: started.cursor,
			preSubmitState: pre,
		};
	} finally {
		if (!busy) accepting.delete(transport);
	}
}
