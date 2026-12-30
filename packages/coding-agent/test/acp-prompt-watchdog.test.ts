import { expect, setDefaultTimeout, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as path from "node:path";
import type { PromptRequest, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { getProviderFirstEventTimeoutFallbackMs } from "@gajae-code/ai/utils/idle-iterator";
import { logger } from "@gajae-code/utils";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import packageJson from "../package.json" with { type: "json" };
import { AcpAgent, acpPromptPayload } from "../src/modes/acp/acp-agent";
import type { AcpClientPeer } from "../src/modes/acp/acp-connection";
import { AcpSdkAdapter } from "../src/sdk/acp/adapter";
import { writeBrokerDiscovery } from "../src/sdk/broker/discovery";
import { SESSION_INDEX_EVENT_VERSION } from "../src/sdk/broker/state-version";
import {
	ACP_PROMPT_INACTIVITY_TIMEOUT_MS,
	ACP_PROMPT_INFERENCE_TIMEOUT_MS,
	ACP_PROMPT_TOOL_ACTIVITY_TIMEOUT_MS,
} from "../src/sdk/prompt-watchdog";
import { REQUEST_FRAME_BYTES } from "../src/sdk/transport/relay";
import { awaitedJobSession } from "./helpers/awaited-job-session";
import {
	type ExactSessionAuthorityFixture,
	type ExactSessionAuthorityOptions,
	prepareExactSessionAuthority,
	publishExactSessionAuthority,
} from "./helpers/sdk-exact-session-authority";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const trackedTemp = trackTempDirs();

setDefaultTimeout(60_000);

type TestSocket = { send(message: string): void };
type StoppedReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

/**
 * Virtual timer source for the prompt watchdog. Every watchdog assertion moves this
 * clock instead of sleeping, so a 60min tool-activity bound costs no wall time.
 */
class VirtualClock {
	#now = 0;
	#nextId = 1;
	readonly #timers = new Map<number, { at: number; handler: () => void }>();

	now(): number {
		return this.#now;
	}

	schedule(handler: () => void, delayMs: number): () => void {
		const id = this.#nextId++;
		this.#timers.set(id, { at: this.#now + delayMs, handler });
		return () => {
			this.#timers.delete(id);
		};
	}

	get pending(): number {
		return this.#timers.size;
	}

	/** The single armed watchdog timer; every re-arm replaces it, so the id changes with it. */
	get armed(): { id: number; at: number } | undefined {
		for (const [id, timer] of this.#timers) return { id, at: timer.at };
		return undefined;
	}

	advance(ms: number): void {
		const target = this.#now + ms;
		for (;;) {
			let dueId: number | undefined;
			let dueAt = Number.POSITIVE_INFINITY;
			for (const [id, timer] of this.#timers)
				if (timer.at <= target && timer.at < dueAt) {
					dueId = id;
					dueAt = timer.at;
				}
			if (dueId === undefined) break;
			const due = this.#timers.get(dueId);
			this.#timers.delete(dueId);
			this.#now = dueAt;
			due?.handler();
		}
		this.#now = target;
	}
}

type Fixture = {
	agent: AcpAgent;
	sessionId: string;
	updates: SessionNotification[];
	clock: VirtualClock;
	/** Correlation the fixture host acknowledged for the turn currently in flight. */
	correlation(): { commandId: string; turnId: string };
	promptDeliveryCount(): number;
	/** Sends one raw frame down the session socket, correlation included or omitted verbatim. */
	send(frame: Record<string, unknown>): void;
	sendAssistantText(text: string): void;
	sendAssistantToolCall(): void;
	sendStopped(reason: StoppedReason): void;
	sendToolStart(toolCallId: string): void;
	sendToolEnd(toolCallId: string): void;
	sendModelChanged(model: string, sessionId?: string): void;
	sendSessionClosed(): void;
	sendSessionTerminated(): void;
	acknowledgeCancel(): void;
	acknowledgePrompt(): void;
	/** Every control request the fixture host received, in arrival order, with its raw frame size. */
	controlFrames: Array<{ operation: string; input: Record<string, unknown>; bytes: number }>;
	/** Answer a `turn.image.finish` held by `deferImageFinish`. */
	releaseImageFinish(): void;
	dispose(): void;
};

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
	return await Promise.race([
		promise,
		Bun.sleep(45_000).then(() => {
			throw new Error(`Timed out waiting for ${label}`);
		}),
	]);
}

const waitFor = (predicate: () => boolean, label: string): Promise<void> =>
	waitForCondition(predicate, 45_000, { intervalMs: 5, label });

function workingUpdates(updates: SessionNotification[]): number {
	return updates.filter(
		update =>
			update.update.sessionUpdate === "session_info_update" &&
			(update.update as { _meta?: { gjcPhase?: string } })._meta?.gjcPhase === "working",
	).length;
}

function idleUpdates(updates: SessionNotification[]): number {
	return updates.filter(
		update =>
			update.update.sessionUpdate === "session_info_update" &&
			(update.update as { _meta?: { gjcPhase?: string } })._meta?.gjcPhase === "idle",
	).length;
}

function latestPhase(updateList: SessionNotification[]): { phase?: string; running?: boolean } | undefined {
	for (let index = updateList.length - 1; index >= 0; index--) {
		const update = updateList[index]?.update;
		if (update?.sessionUpdate !== "session_info_update") continue;
		const meta = (update as { _meta?: { gjcPhase?: string; gjcRunning?: boolean } })._meta;
		if (meta) return { phase: meta.gjcPhase, running: meta.gjcRunning };
	}
	return undefined;
}

function textChunks(updates: SessionNotification[]): number {
	return updates.filter(update => update.update.sessionUpdate === "agent_message_chunk").length;
}

/** ACP `tool_call` updates, i.e. tool executions the host reported as started. */
function toolCalls(updates: SessionNotification[]): number {
	return updates.filter(update => update.update.sessionUpdate === "tool_call").length;
}

/** ACP `tool_call_update` updates, i.e. tool executions the host reported as finished. */
function toolCallUpdates(updates: SessionNotification[]): number {
	return updates.filter(update => update.update.sessionUpdate === "tool_call_update").length;
}

type FixtureOptions = {
	onUpdate?: (update: SessionNotification) => void;
	onPrompt?: (input: Record<string, unknown>) => void;
	agentStartBeforeAcknowledgement?: boolean;
	deferFirstPromptAcknowledgement?: boolean;
	cancelSettlementGraceMs?: number;
	preflightCancelAcknowledgement?: boolean;
	deferCancelAcknowledgement?: boolean;
	/** Reject every `turn.image.finish` like a host that fails digest/decode verification. */
	rejectImageFinish?: boolean;
	/** Hold every `turn.image.finish` response until `releaseImageFinish()`. */
	deferImageFinish?: boolean;
	/** Answer a control request in place of the fixture host; return true when it was handled. */
	controlRequest?: (request: {
		operation: string;
		input: Record<string, unknown>;
		send(frame: Record<string, unknown>): void;
		respond(result: Record<string, unknown>): void;
	}) => boolean;
};

async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
	const tempDir = trackedTemp.tempDirSync("@acp-prompt-watchdog-");
	const agentDir = path.join(tempDir.path(), "agent");
	const cwd = path.join(tempDir.path(), "workspace");
	const token = "acp-prompt-watchdog-token";
	const sessionId = "prompt-watchdog-session";
	const updates: SessionNotification[] = [];
	const clock = new VirtualClock();
	const abort = new AbortController();
	let turnCount = 0;
	let commandId = "";
	let turnId = "";
	let promptSocket: TestSocket | undefined;
	let endpointSocket: TestSocket | undefined;
	let server!: ReturnType<typeof Bun.serve>;
	let deferredPromptAcknowledgement:
		| { socket: TestSocket; id: unknown; result: { commandId: string; turnId: string; accepted: true } }
		| undefined;
	let deferredCancelAcknowledgement: { socket: TestSocket; id: unknown; result: Record<string, unknown> } | undefined;
	const controlFrames: Fixture["controlFrames"] = [];
	const deferredImageFinishes: Array<{ socket: TestSocket; id: unknown; result: Record<string, unknown> }> = [];
	let imageUploads = 0;

	const send = (frame: Record<string, unknown>): void => {
		if (!promptSocket) throw new Error("Expected a prompt socket");
		promptSocket.send(JSON.stringify(frame));
	};
	const acknowledgePrompt = (): void => {
		const deferred = deferredPromptAcknowledgement;
		if (!deferred) throw new Error("Expected a deferred prompt acknowledgement");
		deferredPromptAcknowledgement = undefined;
		deferred.socket.send(
			JSON.stringify({
				type: "control_response",
				id: deferred.id,
				ok: true,
				result: deferred.result,
			}),
		);
	};
	const acknowledgeCancel = (): void => {
		const deferred = deferredCancelAcknowledgement;
		if (!deferred) throw new Error("Expected a deferred cancel acknowledgement");
		deferredCancelAcknowledgement = undefined;
		deferred.socket.send(
			JSON.stringify({ type: "control_response", id: deferred.id, ok: true, result: deferred.result }),
		);
	};
	const sendAssistantText = (text: string): void => {
		send({
			type: "event",
			kind: "message_end",
			sessionId,
			commandId,
			turnId,
			payload: {
				event_type: "message_end",
				event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
			},
		});
	};
	const sendAssistantToolCall = (): void => {
		send({
			type: "event",
			kind: "message_end",
			sessionId,
			commandId,
			turnId,
			payload: {
				event_type: "message_end",
				event: {
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: "todo-1", name: "todo_write", arguments: {} }],
					},
				},
			},
		});
	};
	const sendStopped = (reason: StoppedReason): void => {
		send({
			type: "agent_end",
			sessionId,
			commandId,
			turnId,
			outcome: { kind: "stopped", reason, provenance: reason === "cancelled" ? "client_cancel" : "agent" },
		});
	};
	const sendToolStart = (toolCallId: string): void => {
		send({
			type: "event",
			kind: "tool_execution_start",
			sessionId,
			commandId,
			turnId,
			payload: {
				event_type: "tool_execution_start",
				event: {
					type: "tool_execution_start",
					toolCallId,
					toolName: "bash",
					args: { command: "sleep 100000" },
				},
			},
		});
	};
	const sendToolEnd = (toolCallId: string): void => {
		send({
			type: "event",
			kind: "tool_execution_end",
			sessionId,
			commandId,
			turnId,
			payload: {
				event_type: "tool_execution_end",
				event: {
					type: "tool_execution_end",
					toolCallId,
					toolName: "bash",
					isError: false,
					result: { content: [{ type: "text", text: "done" }] },
				},
			},
		});
	};
	const sendModelChanged = (model: string, frameSessionId: string = sessionId): void => {
		if (!endpointSocket) throw new Error("Expected an endpoint socket");
		endpointSocket.send(
			JSON.stringify({
				type: "event",
				kind: "model_changed",
				sessionId: frameSessionId,
				payload: {
					event_type: "model_changed",
					event: { type: "model_changed", model },
				},
			}),
		);
	};
	const sendSessionClosed = (): void => {
		send({
			type: "event",
			kind: "session_closed",
			sessionId,
			payload: {
				type: "session_closed",
				sessionId,
				reason: "host_exit",
			},
		});
	};
	const sendSessionTerminated = (): void => {
		send({
			type: "event",
			kind: "session_terminated",
			sessionId,
			payload: { type: "session_terminated", sessionId, reason: "host_exit" },
		});
	};

	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (new URL(request.url).searchParams.get("token") !== token)
				return new Response("Unauthorized", { status: 401 });
			if (!server.upgrade(request, { data: undefined })) return new Response("Upgrade failed", { status: 400 });
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify({ type: "hello", connectionId: "acp-prompt-watchdog" }));
			},
			message(socket, raw) {
				endpointSocket = socket;
				const frame = JSON.parse(String(raw)) as Record<string, unknown>;
				if (frame.type === "register_provider") {
					socket.send(
						JSON.stringify({ type: "register_provider_result", id: frame.id, ok: true, leaseId: "lease" }),
					);
					return;
				}
				if (frame.type === "broker_request") {
					if (frame.operation !== "session.create") {
						socket.send(JSON.stringify({ type: "broker_response", id: frame.id, ok: true, result: {} }));
						return;
					}
					socket.send(JSON.stringify({ type: "broker_response", id: frame.id, ok: true, result: authority }));
					setTimeout(() => void publishExactSessionAuthority(authorityOptions, authority), 10);
					return;
				}
				if (frame.type === "query_request") {
					const items =
						frame.query === "config.list/get"
							? [{ mode: "default", model: "openai/gpt", thinking: "medium" }]
							: frame.query === "models.list/current"
								? [{ provider: "openai", id: "gpt", name: "GPT" }]
								: frame.query === "providers.list/active"
									? [{ providerId: "openai", connectionKind: "credential" }]
									: [];
					const result =
						frame.query === "runtime.capabilities"
							? { promptTerminalOutcomeVersion: 1, primaryControlSurface: "sdk" }
							: frame.query === "context.get"
								? { usage: { tokens: 0, contextWindow: 200_000, percent: 0, source: "test" } }
								: { page: { items, complete: true } };
					socket.send(JSON.stringify({ type: "query_response", id: frame.id, ok: true, result }));
					return;
				}
				if (frame.type !== "control_request") return;
				const input = (frame.input ?? {}) as Record<string, unknown>;
				controlFrames.push({ operation: String(frame.operation), input, bytes: Buffer.byteLength(String(raw)) });
				if (
					options.controlRequest?.({
						operation: String(frame.operation),
						input,
						send: hostFrame => socket.send(JSON.stringify(hostFrame)),
						respond: result =>
							socket.send(JSON.stringify({ type: "control_response", id: frame.id, ok: true, result })),
					})
				)
					return;
				if (typeof frame.operation === "string" && frame.operation.startsWith("turn.image.")) {
					const reply = (ok: boolean, result: Record<string, unknown>) =>
						socket.send(
							JSON.stringify(
								ok
									? { type: "control_response", id: frame.id, ok, result }
									: { type: "control_response", id: frame.id, ok, error: result },
							),
						);
					if (frame.operation === "turn.image.begin") {
						imageUploads += 1;
						reply(true, { id: `staged-${imageUploads}`, nextSequence: 0 });
					} else if (frame.operation === "turn.image.append")
						reply(true, { id: input.id, nextSequence: Number(input.sequence) + 1 });
					else if (frame.operation === "turn.image.finish") {
						if (options.rejectImageFinish)
							reply(false, { code: "invalid_input", message: "Image SHA-256 digest mismatch." });
						else if (options.deferImageFinish)
							deferredImageFinishes.push({ socket, id: frame.id, result: { id: input.id } });
						else reply(true, { id: input.id });
					} else reply(true, { discarded: true });
					return;
				}
				if (frame.operation === "turn.prompt") {
					promptSocket = socket;
					turnCount += 1;
					commandId = `watchdog-command-${turnCount}`;
					turnId = `watchdog-turn-${turnCount}`;
					options.onPrompt?.(input);
				}
				if (frame.operation === "turn.prompt" && options.agentStartBeforeAcknowledgement)
					socket.send(JSON.stringify({ type: "agent_start", sessionId, commandId, turnId }));
				const result =
					frame.operation === "turn.prompt"
						? { commandId, turnId, accepted: true as const }
						: frame.operation === "turn.abort"
							? (() => {
									const scope = (frame.input as { scope?: string })?.scope === "owned" ? "owned" : "turn";
									return {
										ok: true,
										selection: scope,
										turn: "stopped",
										...(options.preflightCancelAcknowledgement ? { disposition: "preflight_cancelled" } : {}),
										ownedWork: scope === "owned" ? "stopped" : "left_running",
										automaticDelivery: scope === "owned" ? "none" : "enabled",
										resumeOnOwnedCompletion: scope !== "owned",
									};
								})()
							: {};
				if (frame.operation === "turn.prompt" && options.deferFirstPromptAcknowledgement && turnCount === 1) {
					deferredPromptAcknowledgement = {
						socket,
						id: frame.id,
						result: { commandId, turnId, accepted: true },
					};
				} else if (frame.operation === "turn.abort" && options.deferCancelAcknowledgement) {
					deferredCancelAcknowledgement = { socket, id: frame.id, result };
				} else {
					socket.send(
						JSON.stringify({
							type: "control_response",
							id: frame.id,
							ok: true,
							result,
						}),
					);
				}
				if (
					frame.operation === "turn.prompt" &&
					!options.agentStartBeforeAcknowledgement &&
					!(options.deferFirstPromptAcknowledgement && turnCount === 1)
				) {
					// Frames are FIFO on the socket, so the client records the acknowledged
					// correlation before this start frame reaches the session record.
					socket.send(JSON.stringify({ type: "agent_start", sessionId, commandId, turnId }));
				}
			},
		},
	});
	const port = server.port;
	if (port === undefined) throw new Error("Expected an ACP fixture server port");
	const authorityOptions: ExactSessionAuthorityOptions = {
		agentDir,
		cwd,
		sessionId,
		url: `ws://127.0.0.1:${port}`,
		token,
	};
	const authority: ExactSessionAuthorityFixture = await prepareExactSessionAuthority(authorityOptions);
	await writeBrokerDiscovery(agentDir, {
		version: 1,
		protocolVersion: 3,
		packageGeneration: packageJson.version,
		sessionIndexVersion: SESSION_INDEX_EVENT_VERSION,
		filtersSessionEnv: 1,
		filtersEmbeddedLaunchEnv: 1,
		exitReceipts: 1,
		acpParentEnrollment: 1,
		subsessions: 1,
		ownerId: "test-owner",
		pid: process.pid,
		host: "127.0.0.1",
		port,
		url: `ws://127.0.0.1:${port}`,
		token,
		startedAt: Date.now(),
		heartbeatAt: Date.now(),
	});
	const agent = new AcpAgent(
		{
			sessionUpdate: async (update: SessionNotification) => {
				updates.push(update);
				options.onUpdate?.(update);
			},
			signal: abort.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AcpClientPeer,
		{
			agentDir,
			promptWatchdogClock: clock,
			...(options.cancelSettlementGraceMs === undefined
				? {}
				: { cancelSettlementGraceMs: options.cancelSettlementGraceMs }),
		},
	);
	const created = await bounded(agent.newSession({ cwd, mcpServers: [] }), "new session");
	await waitFor(() => idleUpdates(updates) > 0, "bootstrap update");

	return {
		agent,
		sessionId: created.sessionId,
		updates,
		clock,
		correlation: () => ({ commandId, turnId }),
		promptDeliveryCount: () => turnCount,
		send,
		sendAssistantText,
		sendAssistantToolCall,
		sendStopped,
		sendToolStart,
		sendToolEnd,
		sendModelChanged,
		sendSessionClosed,
		sendSessionTerminated,
		acknowledgeCancel,
		acknowledgePrompt,
		controlFrames,
		releaseImageFinish: () => {
			for (const deferred of deferredImageFinishes.splice(0))
				deferred.socket.send(
					JSON.stringify({ type: "control_response", id: deferred.id, ok: true, result: deferred.result }),
				);
		},
		dispose: () => {
			abort.abort();
			server.stop(true);
			tempDir.removeSync();
		},
	};
}

function prompt(fixture: Fixture, text: string): Promise<{ stopReason: StoppedReason }> {
	return fixture.agent.prompt({
		sessionId: fixture.sessionId,
		messageId: "00000000-0000-4000-8000-000000000001",
		prompt: [{ type: "text", text }],
	} as PromptRequest) as Promise<{ stopReason: StoppedReason }>;
}

/**
 * Runs a turn up to its acknowledged, started state; the host then goes silent.
 * The pending prompt is returned wrapped, because an async function would await it.
 */
async function startTurn(fixture: Fixture): Promise<{ pending: Promise<{ stopReason: StoppedReason }> }> {
	const started = workingUpdates(fixture.updates);
	const expectedDelivery = fixture.promptDeliveryCount() + 1;
	const pending = prompt(fixture, "work");
	// A working phase can be published before the host's agent_start is ingested.
	// Wait for its inference watchdog before capturing timers or advancing the clock.
	await waitFor(
		() =>
			fixture.promptDeliveryCount() === expectedDelivery &&
			workingUpdates(fixture.updates) > started &&
			fixture.clock.pending === 1 &&
			fixture.clock.armed?.at === fixture.clock.now() + ACP_PROMPT_INFERENCE_TIMEOUT_MS,
		"turn start",
	);
	return { pending };
}

async function startTurnAfterFence(fixture: Fixture): Promise<{ pending: Promise<{ stopReason: StoppedReason }> }> {
	for (;;) {
		const started = workingUpdates(fixture.updates);
		const pending = prompt(fixture, "work");
		const outcome = await Promise.race([
			pending.then(
				() => ({ kind: "settled" as const }),
				error => ({ kind: "rejected" as const, error }),
			),
			waitFor(() => workingUpdates(fixture.updates) > started, "successor turn start").then(() => ({
				kind: "delivered" as const,
			})),
		]);
		if (outcome.kind === "delivered") return { pending };
		if (
			outcome.kind === "rejected" &&
			outcome.error instanceof Error &&
			"code" in outcome.error &&
			outcome.error.code === "conflict"
		) {
			await Bun.sleep(0);
			continue;
		}
		throw outcome.kind === "rejected" ? outcome.error : new Error("Successor settled before delivery barrier");
	}
}

function imagePrompt(fixture: Fixture, images: Buffer[]): Promise<{ stopReason: StoppedReason }> {
	return fixture.agent.prompt({
		sessionId: fixture.sessionId,
		prompt: [
			{ type: "text", text: "inspect" },
			...images.map(image => ({ type: "image" as const, mimeType: "image/png", data: image.toString("base64") })),
		],
	}) as Promise<{ stopReason: StoppedReason }>;
}

function imageOperations(fixture: Fixture): string[] {
	return fixture.controlFrames
		.map(frame => frame.operation)
		.filter(operation => operation === "turn.prompt" || operation.startsWith("turn.image."));
}

test("oversize ACP prompt text is rejected before dispatch without losing the session", async () => {
	const fixture = await createFixture();
	const control = vi.spyOn(AcpSdkAdapter.prototype, "control");
	try {
		for (const textLength of [REQUEST_FRAME_BYTES - 100, REQUEST_FRAME_BYTES + 1_000]) {
			const request: PromptRequest = {
				sessionId: fixture.sessionId,
				prompt: [{ type: "text", text: "A".repeat(textLength) }],
			};
			// The first payload fits; its real SDK envelope must still be refused.
			if (textLength < REQUEST_FRAME_BYTES)
				expect(Buffer.byteLength(JSON.stringify(acpPromptPayload(request.prompt)))).toBeLessThan(
					REQUEST_FRAME_BYTES,
				);
			await expect(fixture.agent.prompt(request)).rejects.toMatchObject({
				code: "invalid_input",
				message: expect.stringContaining("over the 256 KiB transport limit"),
			});
		}
		expect(fixture.promptDeliveryCount()).toBe(0);
		expect(control).not.toHaveBeenCalled();
		expect(imageOperations(fixture)).toEqual([]);
		expect(fixture.clock.pending).toBe(0);
		const { pending } = await startTurn(fixture);
		fixture.sendStopped("end_turn");
		await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
		expect(fixture.promptDeliveryCount()).toBe(1);
	} finally {
		control.mockRestore();
		fixture.dispose();
	}
});

test("ACP images over the frame cap are staged in sub-cap chunks and referenced by ID", async () => {
	const fixture = await createFixture();
	try {
		const first = crypto.randomBytes(300_000);
		const second = crypto.randomBytes(5_000);
		const pending = imagePrompt(fixture, [first, second]);
		await waitFor(() => fixture.promptDeliveryCount() === 1, "staged prompt delivery");
		fixture.sendStopped("end_turn");
		await expect(pending).resolves.toEqual({ stopReason: "end_turn" });

		const frames = fixture.controlFrames;
		const prompt = frames.at(-1)!;
		expect(prompt.operation).toBe("turn.prompt");
		expect(prompt.input.images).toBeUndefined();
		expect(prompt.input.stagedImages).toEqual([{ id: "staged-1" }, { id: "staged-2" }]);
		for (const frame of frames) expect(frame.bytes).toBeLessThan(REQUEST_FRAME_BYTES);
		expect(imageOperations(fixture)).not.toContain("turn.image.discard");
		for (const [index, source] of [first, second].entries()) {
			const id = `staged-${index + 1}`;
			const begin = frames.filter(frame => frame.operation === "turn.image.begin")[index]!;
			expect(begin.input).toEqual({
				mimeType: "image/png",
				byteLength: source.length,
				sha256: crypto.createHash("sha256").update(source).digest("hex"),
				batchId: prompt.input.clientRef,
			});
			const appends = frames.filter(frame => frame.operation === "turn.image.append" && frame.input.id === id);
			expect(appends.map(frame => frame.input.sequence)).toEqual(appends.map((_, sequence) => sequence));
			expect(Buffer.concat(appends.map(frame => Buffer.from(String(frame.input.data), "base64")))).toEqual(source);
			expect(frames.some(frame => frame.operation === "turn.image.finish" && frame.input.id === id)).toBe(true);
		}
		expect(frames.filter(frame => frame.operation === "turn.image.append").length).toBeGreaterThan(3);
	} finally {
		fixture.dispose();
	}
});

test("ACP images that fit the frame cap stay inline", async () => {
	const fixture = await createFixture();
	try {
		const image = crypto.randomBytes(10_000);
		const pending = imagePrompt(fixture, [image]);
		await waitFor(() => fixture.promptDeliveryCount() === 1, "inline prompt delivery");
		fixture.sendStopped("end_turn");
		await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
		expect(imageOperations(fixture)).toEqual(["turn.prompt"]);
		expect(fixture.controlFrames.find(frame => frame.operation === "turn.prompt")!.input.images).toEqual([
			{ data: image.toString("base64"), mimeType: "image/png" },
		]);
	} finally {
		fixture.dispose();
	}
});

test("a rejected image upload is discarded and fails the prompt without losing the session", async () => {
	const fixture = await createFixture({ rejectImageFinish: true });
	try {
		await expect(imagePrompt(fixture, [crypto.randomBytes(300_000)])).rejects.toMatchObject({
			message: expect.stringContaining("Image SHA-256 digest mismatch."),
		});
		const operations = imageOperations(fixture);
		expect(operations).not.toContain("turn.prompt");
		expect(operations.at(-1)).toBe("turn.image.discard");
		expect(fixture.controlFrames.at(-1)!.input).toEqual({ id: "staged-1" });
		expect(fixture.promptDeliveryCount()).toBe(0);
		const { pending } = await startTurn(fixture);
		fixture.sendStopped("end_turn");
		await expect(pending).resolves.toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("cancelling while an image is staging discards it and never submits the prompt", async () => {
	const fixture = await createFixture({ deferImageFinish: true });
	try {
		const pending = imagePrompt(fixture, [crypto.randomBytes(300_000), crypto.randomBytes(300_000)]);
		await waitFor(() => imageOperations(fixture).includes("turn.image.finish"), "first image finish");
		await fixture.agent.cancel({ sessionId: fixture.sessionId });
		fixture.releaseImageFinish();
		await expect(bounded(pending, "cancelled staged prompt")).resolves.toEqual({ stopReason: "cancelled" });
		await waitFor(() => imageOperations(fixture).includes("turn.image.discard"), "staged image discard");
		const operations = imageOperations(fixture);
		expect(operations).not.toContain("turn.prompt");
		expect(operations.filter(operation => operation === "turn.image.begin")).toHaveLength(1);
		expect(fixture.controlFrames.find(frame => frame.operation === "turn.image.discard")!.input).toEqual({
			id: "staged-1",
		});
		expect(fixture.promptDeliveryCount()).toBe(0);
	} finally {
		fixture.dispose();
	}
});

test("a prompt awaiting the model past the inference bound is rejected instead of hanging", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		const { commandId, turnId } = fixture.correlation();
		const idleBefore = idleUpdates(fixture.updates);

		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS + 1);

		const error = await bounded(
			pending.then(
				() => undefined,
				(reason: unknown) => reason,
			),
			"watchdog rejection",
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("ACP prompt was abandoned");
		expect(message).toContain(`${Math.round(ACP_PROMPT_INFERENCE_TIMEOUT_MS / 1_000)}s of silence`);
		expect(message).toContain("the SDK session host stopped producing frames");
		expect(message).toContain("the session still accepts the next prompt");
		expect(message).toContain('"agent_start"');
		expect(message).toContain(`commandId=${commandId}`);
		expect(message).toContain(`turnId=${turnId}`);
		// The ACP waiter is retired, but the host did not acknowledge cancellation and
		// remains observably busy until it publishes a real terminal/activity boundary.
		expect(idleUpdates(fixture.updates)).toBe(idleBefore);
		expect(workingUpdates(fixture.updates)).toBeGreaterThan(0);
	} finally {
		fixture.dispose();
	}
});

test("a streamed tool-call start stays on the awaiting-model bound until execution starts", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		fixture.sendAssistantToolCall();
		await Bun.sleep(10);
		const armed = fixture.clock.armed;
		expect(armed?.at).toBe(ACP_PROMPT_INFERENCE_TIMEOUT_MS);
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS + 1);
		await expect(
			bounded(
				pending.then(
					() => undefined,
					reason => reason,
				),
				"tool-call watchdog rejection",
			),
		).resolves.toBeInstanceOf(Error);
	} finally {
		fixture.dispose();
	}
});

test("a silent completed todo_write argument stream rejects the ACP client within the documented bound", async () => {
	const fixture = await createFixture();
	const diagnostic = vi.spyOn(logger, "error");
	try {
		const { pending } = await startTurn(fixture);
		const outcome = pending.catch((reason: unknown) => reason);
		const { commandId, turnId } = fixture.correlation();
		const message = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "todo-complete-args",
					name: "todo_write",
					arguments: { ops: [{ op: "init", phases: [] }] },
				},
			],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		};
		// Real provider streams first publish an empty assistant shell, then tool chunks.
		// Neither complete JSON arguments nor a toolcall_start means tool execution began.
		for (const type of ["message_start", "message_update"]) {
			const previousTimer = fixture.clock.armed?.id;
			fixture.send({
				type: "event",
				kind: type,
				sessionId: fixture.sessionId,
				commandId,
				turnId,
				payload: {
					event_type: type,
					event: {
						type,
						message: type === "message_start" ? { ...message, content: [] } : message,
						...(type === "message_update"
							? { assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: message } }
							: {}),
					},
				},
			});
			await waitFor(() => fixture.clock.armed?.id !== previousTimer, `${type} watchdog ingress`);
		}
		const deadline = fixture.clock.armed?.at;
		expect(deadline).toBeDefined();
		expect(deadline).toBeLessThanOrEqual(fixture.clock.now() + ACP_PROMPT_INFERENCE_TIMEOUT_MS);
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS);
		const error = await bounded(outcome, "silent todo ACP rejection");
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("ACP prompt was abandoned");
		expect((error as Error).message).toContain('"message_update"');
		expect(
			diagnostic.mock.calls.some(
				call =>
					call[0] === "acp_prompt_watchdog_expired" &&
					(call[1] as { toolRunning?: boolean })?.toolRunning === false,
			),
		).toBe(true);
	} finally {
		diagnostic.mockRestore();
		fixture.dispose();
	}
});

test("a foreign failed terminal cannot clear host busy before watchdog rejection", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		const idleBefore = idleUpdates(fixture.updates);
		fixture.send({
			type: "agent_failed",
			sessionId: fixture.sessionId,
			commandId: "foreign-command",
			turnId: "foreign-turn",
			outcome: { kind: "failed", code: "prompt_failed", message: "foreign failure", provenance: "agent_failed" },
		});
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS + 1);
		await bounded(
			pending.then(
				() => undefined,
				() => undefined,
			),
			"watchdog rejection after foreign terminal",
		);
		expect(idleUpdates(fixture.updates)).toBe(idleBefore);
		expect(workingUpdates(fixture.updates)).toBeGreaterThan(0);
	} finally {
		fixture.dispose();
	}
});

test("a prompt refreshed by frames just under the bound is never rejected", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		for (let round = 0; round < 5; round++) {
			const chunks = textChunks(fixture.updates);
			fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS - 1);
			expect(settled).toBe(false);
			fixture.sendAssistantText(`slow chunk ${round}`);
			await waitFor(() => textChunks(fixture.updates) > chunks, `assistant chunk ${round}`);
			// The frame re-armed a live watchdog; the bound is per-gap, not per-turn.
			expect(fixture.clock.pending).toBe(1);
		}

		// Total elapsed silence is five times the bound, but no single gap ever reached it.
		expect(settled).toBe(false);
		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("a session accepts a new prompt after a watchdog rejection", async () => {
	const fixture = await createFixture();
	try {
		const { pending: abandoned } = await startTurn(fixture);
		const firstCommandId = fixture.correlation().commandId;
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS + 1);
		await bounded(
			abandoned.then(
				() => undefined,
				() => undefined,
			),
			"watchdog rejection",
		);

		const { pending: recovered } = await startTurn(fixture);
		expect(fixture.correlation().commandId).not.toBe(firstCommandId);
		fixture.sendStopped("end_turn");
		expect(await bounded(recovered, "recovered prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("a prompt stalled in provider preflight is rejected at the bound instead of hanging", async () => {
	const fixture = await createFixture();
	const preflightEntered = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	// The session is already established, so this wedges only the per-prompt preflight:
	// the window between the waiter taking ownership and the turn reaching the host.
	const ensureProviders = vi.spyOn(AcpSdkAdapter.prototype, "ensureProviders").mockImplementation(async () => {
		preflightEntered.resolve();
		await releasePreflight.promise;
	});
	const diagnostic = vi.spyOn(logger, "error").mockImplementation(() => {});
	try {
		const deliveriesBefore = fixture.promptDeliveryCount();
		const pending = prompt(fixture, "stalled provider preflight");
		await bounded(preflightEntered.promise, "provider preflight");
		// Nothing reached the host, so no frame can ever refresh this prompt.
		expect(fixture.promptDeliveryCount()).toBe(deliveriesBefore);
		// The bound is live while the preflight is still wedged; without it the advance
		// below would settle nothing and this prompt would run forever.
		expect(fixture.clock.pending).toBe(1);

		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS + 1);

		const error = await bounded(
			pending.then(
				() => undefined,
				(reason: unknown) => reason,
			),
			"preflight watchdog rejection",
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ code: "prompt_abandoned" });
		const message = (error as Error).message;
		expect(message).toContain("ACP prompt was abandoned");
		expect(message).toContain(`${Math.round(ACP_PROMPT_INACTIVITY_TIMEOUT_MS / 1_000)}s of silence`);
		// The phase is named: a preflight stall is not a host that went quiet mid-turn.
		expect(message).toContain("never finished provider preflight");
		expect(message).toContain('"prompt_dispatch"');
		expect(
			diagnostic.mock.calls.some(
				call =>
					call[0] === "acp_prompt_watchdog_expired" &&
					(call[1] as { awaitingProviderPreflight?: boolean })?.awaitingProviderPreflight === true,
			),
		).toBe(true);
		expect(fixture.promptDeliveryCount()).toBe(deliveriesBefore);

		// The rejection releases the session rather than poisoning it.
		releasePreflight.resolve();
		ensureProviders.mockRestore();
		const { pending: recovered } = await startTurn(fixture);
		expect(fixture.promptDeliveryCount()).toBe(deliveriesBefore + 1);
		fixture.sendStopped("end_turn");
		expect(await bounded(recovered, "prompt after preflight stall")).toEqual({ stopReason: "end_turn" });
	} finally {
		releasePreflight.resolve();
		ensureProviders.mockRestore();
		diagnostic.mockRestore();
		fixture.dispose();
	}
});

test("a session host close settles an active prompt immediately", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		const idleBefore = idleUpdates(fixture.updates);
		fixture.sendToolStart("host-exit-tool");
		await waitFor(() => toolCalls(fixture.updates) > 0, "tool start");
		fixture.sendSessionClosed();
		const error = await Promise.race([
			pending.then(
				() => undefined,
				reason => reason,
			),
			Bun.sleep(3_000).then(() => {
				throw new Error("prompt did not settle after the session host closed");
			}),
		]);
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ code: "prompt_abandoned" });
		expect((error as { message: string }).message).toContain("host_exit");
		expect((error as { message: string }).message).not.toContain("still accepts the next prompt");
		await waitFor(() => idleUpdates(fixture.updates) > idleBefore, "host-close idle phase");
		expect(latestPhase(fixture.updates)).toMatchObject({
			phase: "idle",
			running: false,
		});
	} finally {
		fixture.dispose();
	}
});

test("host-close settlement preserves independent background busy state", async () => {
	const fixture = await createFixture();
	try {
		const first = await startTurn(fixture);
		fixture.sendSessionClosed();
		await expect(bounded(first.pending, "first host-close settlement")).rejects.toMatchObject({
			code: "prompt_abandoned",
		});
		fixture.send({ type: "activity", sessionId: fixture.sessionId, state: "busy" });
		const { pending } = await startTurn(fixture);
		fixture.sendSessionClosed();
		await expect(bounded(pending, "host-close settlement")).rejects.toMatchObject({ code: "prompt_abandoned" });
		expect(latestPhase(fixture.updates)).toMatchObject({
			phase: "working",
			running: true,
		});
	} finally {
		fixture.dispose();
	}
});

test("an acknowledged cancel wins over session_closed", async () => {
	const fixture = await createFixture({ cancelSettlementGraceMs: 25 });
	try {
		const { pending } = await startTurn(fixture);
		await bounded(fixture.agent.cancel({ sessionId: fixture.sessionId }), "cancel acknowledgement");
		fixture.sendSessionClosed();
		expect(await bounded(pending, "cancelled host close settlement")).toEqual({ stopReason: "cancelled" });
	} finally {
		fixture.dispose();
	}
});

test("an acknowledged cancel wins over session_terminated", async () => {
	const fixture = await createFixture({ cancelSettlementGraceMs: 25 });
	try {
		const { pending } = await startTurn(fixture);
		await bounded(fixture.agent.cancel({ sessionId: fixture.sessionId }), "cancel acknowledgement");
		fixture.sendSessionTerminated();
		expect(await bounded(pending, "cancelled host termination settlement")).toEqual({ stopReason: "cancelled" });
	} finally {
		fixture.dispose();
	}
});

test("a host close before cancel acknowledgement keeps abandonment behavior", async () => {
	const fixture = await createFixture({ deferCancelAcknowledgement: true });
	try {
		const { pending } = await startTurn(fixture);
		const cancel = fixture.agent.cancel({ sessionId: fixture.sessionId });
		void cancel.catch(() => undefined);
		fixture.sendSessionClosed();
		const error = await bounded(
			pending.then(
				() => undefined,
				reason => reason,
			),
			"unacknowledged cancel host close settlement",
		);
		expect(error).toMatchObject({ code: "prompt_abandoned" });
		fixture.acknowledgeCancel();
		await Bun.sleep(0);
	} finally {
		fixture.dispose();
	}
});

test("an acknowledged cancel followed by a late terminal settles exactly once", async () => {
	const fixture = await createFixture({ cancelSettlementGraceMs: 25 });
	try {
		const { pending } = await startTurn(fixture);
		await bounded(fixture.agent.cancel({ sessionId: fixture.sessionId }), "cancel acknowledgement");
		fixture.sendSessionClosed();
		expect(await bounded(pending, "cancelled host close settlement")).toEqual({ stopReason: "cancelled" });
		fixture.sendStopped("end_turn");
		await Bun.sleep(0);
		expect(await bounded(pending, "already settled prompt")).toEqual({ stopReason: "cancelled" });
	} finally {
		fixture.dispose();
	}
});

test("an acknowledged cancel remains cancelled when its grace timeout fires", async () => {
	const fixture = await createFixture({ cancelSettlementGraceMs: 25 });
	try {
		const { pending } = await startTurn(fixture);
		await bounded(fixture.agent.cancel({ sessionId: fixture.sessionId }), "cancel acknowledgement");
		fixture.clock.advance(25);
		expect(await bounded(pending, "grace cancellation settlement")).toEqual({ stopReason: "cancelled" });
	} finally {
		fixture.dispose();
	}
});

test("a dispatched prompt without acknowledgement enters uncertain recovery after host close", async () => {
	const fixture = await createFixture({ deferFirstPromptAcknowledgement: true });
	try {
		const pending = prompt(fixture, "uncertain host close");
		await waitFor(() => fixture.correlation().commandId.length > 0, "prompt dispatch");
		fixture.sendSessionClosed();
		const error = await bounded(
			pending.then(
				() => undefined,
				reason => reason,
			),
			"uncertain host close recovery",
		);
		expect(error).toMatchObject({ code: "terminal_uncertain" });
	} finally {
		fixture.dispose();
	}
});

test("a normal agent_end settles the prompt once and disarms the watchdog", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		// The turn is being watched, so the disarm assertion below cannot pass vacuously.
		expect(fixture.clock.pending).toBe(1);
		const idleBeforeTerminal = idleUpdates(fixture.updates);
		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });

		// The prompt settles on its terminal frame, ahead of the advisory end-of-turn
		// queries, so the phase publication is snapshotted once those have flushed.
		await waitFor(() => idleUpdates(fixture.updates) > idleBeforeTerminal, "end-of-turn idle update");
		const updatesAfterSettle = fixture.updates.length;
		const idleAfterSettle = idleUpdates(fixture.updates);
		expect(fixture.clock.pending).toBe(0);

		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS * 3);
		await Bun.sleep(0);

		// No second settlement: no rejection, no extra phase publication.
		expect(fixture.updates.length).toBe(updatesAfterSettle);
		expect(idleUpdates(fixture.updates)).toBe(idleAfterSettle);
		expect(await bounded(pending, "settled prompt")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("the watchdog bounds stay pinned to their derivation", () => {
	// Slowest tool default (`bash`, 300s) + one SDK reconnect budget (2 x 20s heartbeat).
	expect(ACP_PROMPT_INACTIVITY_TIMEOUT_MS).toBe(340_000);
	// Widest per-provider first-event window (`alibaba-token-plan`, 600s) + the same budget.
	expect(ACP_PROMPT_INFERENCE_TIMEOUT_MS).toBe(640_000);
	// Slowest per-tool ceiling (`bash`/`ssh`, 3600s) + the same reconnect budget.
	expect(ACP_PROMPT_TOOL_ACTIVITY_TIMEOUT_MS).toBe(3_640_000);
	// A frame-free gap with nothing running must stay operationally useful; the wide
	// bound is only ever reachable while a tool call is observably in flight.
	expect(ACP_PROMPT_INACTIVITY_TIMEOUT_MS).toBeLessThan(10 * 60_000);
	expect(ACP_PROMPT_TOOL_ACTIVITY_TIMEOUT_MS).toBeGreaterThan(3_600_000);
	// Each bound is strictly wider than the evidence-free one it replaces, and the
	// inference bound stays far below the tool ceiling: thinking is not executing.
	expect(ACP_PROMPT_INFERENCE_TIMEOUT_MS).toBeGreaterThan(ACP_PROMPT_INACTIVITY_TIMEOUT_MS);
	expect(ACP_PROMPT_INFERENCE_TIMEOUT_MS).toBeLessThan(ACP_PROMPT_TOOL_ACTIVITY_TIMEOUT_MS);
	// The inference bound mirrors a constant that lives in another package. If that
	// widens or narrows, this fails instead of silently drifting.
	expect(getProviderFirstEventTimeoutFallbackMs("alibaba-token-plan")).toBe(600_000);
	expect(getProviderFirstEventTimeoutFallbackMs("kimi-code")).toBe(300_000);
});

test("a tool call running past the idle bound is protected while it runs, not after it ends", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		const started = toolCalls(fixture.updates);
		fixture.sendToolStart("watchdog-tool-1");
		await waitFor(() => toolCalls(fixture.updates) > started, "tool call start");

		// A `bash` that blocks far past the idle bound is evidenced as running, so the
		// silence it produces is legitimate and must not be rejected.
		fixture.clock.advance(ACP_PROMPT_TOOL_ACTIVITY_TIMEOUT_MS - 1);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		const ended = toolCallUpdates(fixture.updates);
		fixture.sendToolEnd("watchdog-tool-1");
		await waitFor(() => toolCallUpdates(fixture.updates) > ended, "tool call end");

		// Tool evidence is gone, but returning a tool result re-invokes the model, so the
		// gap that follows is an inference gap — the idle bound no longer governs it.
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS + 1);
		const error = await bounded(
			pending.then(
				() => undefined,
				(reason: unknown) => reason,
			),
			"watchdog rejection",
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("ACP prompt was abandoned");
		expect((error as Error).message).toContain('"tool_execution_end"');
	} finally {
		fixture.dispose();
	}
});

test("a tool call still in flight keeps the wide bound armed across silent gaps", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		const started = toolCalls(fixture.updates);
		fixture.sendToolStart("watchdog-tool-a");
		await waitFor(() => toolCalls(fixture.updates) > started, "first tool call start");

		// A second tool starting and finishing must not retire the evidence held by the
		// first one, which is still running.
		const ended = toolCallUpdates(fixture.updates);
		fixture.sendToolStart("watchdog-tool-b");
		fixture.sendToolEnd("watchdog-tool-b");
		await waitFor(() => toolCallUpdates(fixture.updates) > ended, "second tool call end");

		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS * 3);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("a turn silent after agent_start is not killed while the model is still answering", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		// 49 of the 65 production expiries looked exactly like this: the host went quiet
		// right after `agent_start` because the provider was still reasoning. Nothing is
		// executing, but a dispatched model call has not answered, so the evidence-free
		// bound is the wrong one to apply.
		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS + 1);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		// Still one tick short of the inference bound after the whole gap.
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS - ACP_PROMPT_INACTIVITY_TIMEOUT_MS - 2);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		const chunks = textChunks(fixture.updates);
		fixture.sendAssistantText("done thinking");
		await waitFor(() => textChunks(fixture.updates) > chunks, "assistant chunk");
		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("a turn silent after message_update is not killed at the narrow bound while streaming is ongoing", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		// A `message_update` is a streaming chunk, not the end of the response (issue #5571):
		// the model is still producing output, so the gap after it is an inference gap. The
		// host went quiet mid-stream — clearing inference state here would have dropped the
		// turn to the narrow idle bound and killed a slow next chunk at 340s.
		const { commandId, turnId } = fixture.correlation();
		const chunks = textChunks(fixture.updates);
		fixture.send({
			type: "event",
			kind: "message_update",
			sessionId: fixture.sessionId,
			commandId,
			turnId,
			payload: {
				event_type: "message_update",
				event: {
					type: "message_update",
					message: { role: "assistant", content: [{ type: "text", text: "streaming chunk" }] },
					assistantMessageEvent: { type: "text_delta", delta: "streaming chunk", contentIndex: 0 },
				},
			},
		});
		await waitFor(() => textChunks(fixture.updates) > chunks, "streaming chunk ingress");

		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS + 1);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		// Still one tick short of the inference bound after the whole gap.
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS - ACP_PROMPT_INACTIVITY_TIMEOUT_MS - 2);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		fixture.sendAssistantText("done streaming");
		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("cancelling during message_update streaming settles as cancelled and permits a follow-up", async () => {
	const fixture = await createFixture({ cancelSettlementGraceMs: 25 });
	try {
		const { pending } = await startTurn(fixture);
		const { commandId, turnId } = fixture.correlation();
		fixture.send({
			type: "event",
			kind: "message_update",
			sessionId: fixture.sessionId,
			commandId,
			turnId,
			payload: {
				event_type: "message_update",
				event: {
					type: "message_update",
					message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
					assistantMessageEvent: { type: "text_delta", delta: "partial", contentIndex: 0 },
				},
			},
		});
		await waitFor(() => textChunks(fixture.updates) > 0, "streaming chunk ingress");

		await bounded(fixture.agent.cancel({ sessionId: fixture.sessionId }), "streaming cancel acknowledgement");
		// A streamed host can report its normal stopped reason after acknowledging the
		// abort. The client-visible cause must remain the cancellation.
		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "streaming cancellation settlement")).toEqual({ stopReason: "cancelled" });

		const followUp = prompt(fixture, "follow-up after streaming cancel");
		await waitFor(() => fixture.promptDeliveryCount() === 2, "follow-up prompt delivery");
		fixture.sendStopped("end_turn");
		expect(await bounded(followUp, "follow-up completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("a turn silent after tool_execution_end is not killed while the model is re-invoked", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		const started = toolCalls(fixture.updates);
		fixture.sendToolStart("watchdog-inference-tool");
		await waitFor(() => toolCalls(fixture.updates) > started, "tool call start");
		const ended = toolCallUpdates(fixture.updates);
		fixture.sendToolEnd("watchdog-inference-tool");
		await waitFor(() => toolCallUpdates(fixture.updates) > ended, "tool call end");

		// The other 15 expiries: the tool result went back to the model and the next
		// provider call had not answered yet. No tool is running, so the wide tool bound is
		// correctly retired — but the turn is still legitimately silent.
		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS + 1);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS - ACP_PROMPT_INACTIVITY_TIMEOUT_MS - 2);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		const chunks = textChunks(fixture.updates);
		fixture.sendAssistantText("after the tool");
		await waitFor(() => textChunks(fixture.updates) > chunks, "assistant chunk");
		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("a turn with no tool running and no model call pending is still held to the narrow bound", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		// The model answered, so no inference is pending; no tool ever started, so nothing
		// is executing. Nobody is working — this is the state the narrow bound exists for,
		// and widening it for inference must not have blinded it here.
		const chunks = textChunks(fixture.updates);
		fixture.sendAssistantText("answered, then died");
		await waitFor(() => textChunks(fixture.updates) > chunks, "assistant chunk");

		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS + 1);
		const error = await bounded(
			pending.then(
				() => undefined,
				(reason: unknown) => reason,
			),
			"watchdog rejection",
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("ACP prompt was abandoned");
		expect(message).toContain(`${Math.round(ACP_PROMPT_INACTIVITY_TIMEOUT_MS / 1_000)}s of silence`);
		expect(message).toContain("the SDK session host stopped producing frames");
		expect(message).toContain('"message_end"');
	} finally {
		fixture.dispose();
	}
});

/**
 * Abandons one turn and starts a second one, then hands back the settled turn's correlation.
 * This is the supported recovery flow: the watchdog rejects a turn, the client re-prompts, and
 * the slow-but-alive host then flushes the abandoned turn's frames onto the live turn's socket.
 */
async function abandonTurnThenStartAnother(
	fixture: Fixture,
): Promise<{ stale: { commandId: string; turnId: string }; pending: Promise<{ stopReason: StoppedReason }> }> {
	const { pending: abandoned } = await startTurn(fixture);
	const stale = fixture.correlation();
	fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS + 1);
	await bounded(
		abandoned.then(
			() => undefined,
			() => undefined,
		),
		"watchdog rejection",
	);
	const { pending } = await startTurn(fixture);
	expect(fixture.correlation().turnId).not.toBe(stale.turnId);
	return { stale, pending };
}

function staleEventFrame(
	stale: { commandId: string; turnId: string },
	eventType: string,
	event: Record<string, unknown>,
): Record<string, unknown> {
	return {
		type: "event",
		commandId: stale.commandId,
		turnId: stale.turnId,
		payload: { event_type: eventType, event },
	};
}

function correlationlessAssistantFrame(text: string): Record<string, unknown> {
	return {
		type: "event",
		payload: {
			event_type: "message_end",
			event: {
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text }] },
			},
		},
	};
}

test("a late acknowledgement tombstones a prompt rejected before ownership was known", async () => {
	const diagnostic = vi.spyOn(logger, "error").mockImplementation(() => {});
	const fixture = await createFixture({ deferFirstPromptAcknowledgement: true });
	try {
		const idleBefore = idleUpdates(fixture.updates);
		const abandoned = prompt(fixture, "withhold acknowledgement").then(
			() => undefined,
			(reason: unknown) => reason,
		);
		await waitFor(() => fixture.correlation().commandId.length > 0, "first prompt dispatch");
		const stale = fixture.correlation();
		const firstWatchdog = fixture.clock.armed;
		if (!firstWatchdog) throw new Error("Expected the pre-acknowledgement watchdog to be armed");

		fixture.clock.advance(firstWatchdog.at - fixture.clock.now() + 1);
		await waitFor(() => idleUpdates(fixture.updates) === idleBefore + 1, "pre-acknowledgement watchdog rejection");
		expect(fixture.clock.pending).toBe(0);
		const abandonedError = await bounded(abandoned, "watchdog rejection before acknowledgement");
		expect(abandonedError).toBeInstanceOf(Error);
		expect((abandonedError as Error).message).toContain("ACP prompt was abandoned");
		await expect(prompt(fixture, "blocked until late acknowledgement")).rejects.toMatchObject({
			code: "conflict",
		});

		fixture.acknowledgePrompt();
		const { pending } = await startTurnAfterFence(fixture);
		expect(fixture.correlation()).not.toEqual(stale);
		const armedBeforeStaleFrames = fixture.clock.armed;
		const chunksBefore = textChunks(fixture.updates);
		const toolCallsBefore = toolCalls(fixture.updates);
		const toolUpdatesBefore = toolCallUpdates(fixture.updates);
		const updateBoundary = fixture.updates.length;
		const privateMessage = "PRIVATE_LATE_MESSAGE_SENTINEL";
		const privateTool = "PRIVATE_LATE_TOOL_SENTINEL";
		const staleToolCallId = "late-stale-tool";

		fixture.send(
			staleEventFrame(stale, "message_update", {
				type: "message_update",
				message: { role: "assistant", content: [{ type: "text", text: privateMessage }] },
			}),
		);
		fixture.send(
			staleEventFrame(stale, "tool_execution_start", {
				type: "tool_execution_start",
				toolCallId: staleToolCallId,
				toolName: "bash",
				args: { command: privateTool },
			}),
		);
		fixture.send({
			type: "event",
			payload: {
				event_type: "tool_execution_end",
				event: {
					type: "tool_execution_end",
					toolCallId: staleToolCallId,
					toolName: "bash",
					isError: false,
					result: { content: [{ type: "text", text: "correlationless tool completion" }] },
				},
			},
		});
		fixture.send(correlationlessAssistantFrame("correlationless session marker"));
		await waitFor(() => textChunks(fixture.updates) === chunksBefore + 1, "correlationless session publication");
		await waitFor(
			() => toolCallUpdates(fixture.updates) === toolUpdatesBefore + 1,
			"correlationless tool publication",
		);

		expect(toolCalls(fixture.updates)).toBe(toolCallsBefore);
		expect(fixture.clock.armed).toEqual(armedBeforeStaleFrames);
		const published = JSON.stringify(fixture.updates.slice(updateBoundary));
		const diagnostics = JSON.stringify(diagnostic.mock.calls);
		expect(published).not.toContain(privateMessage);
		expect(published).not.toContain(privateTool);
		expect(diagnostics).not.toContain(privateMessage);
		expect(diagnostics).not.toContain(privateTool);

		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "successor prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		diagnostic.mockRestore();
		fixture.dispose();
	}
});

test("a foreign correlated frame waits for exact pre-acknowledgement ownership", async () => {
	const fixture = await createFixture({ deferFirstPromptAcknowledgement: true });
	try {
		const pending = prompt(fixture, "withhold acknowledgement");
		await waitFor(() => fixture.correlation().commandId.length > 0, "prompt dispatch");
		const chunksBefore = textChunks(fixture.updates);
		const updateBoundary = fixture.updates.length;
		const privateMessage = "PRIVATE_FOREIGN_PRE_ACK_SENTINEL";

		fixture.send(
			staleEventFrame({ commandId: "foreign-command", turnId: "foreign-turn" }, "message_end", {
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: privateMessage }] },
			}),
		);
		fixture.send(correlationlessAssistantFrame("pre-acknowledgement ingress marker"));
		await waitFor(() => textChunks(fixture.updates) > chunksBefore, "pre-acknowledgement frame ingress");

		expect(textChunks(fixture.updates)).toBe(chunksBefore + 1);
		expect(JSON.stringify(fixture.updates.slice(updateBoundary))).not.toContain(privateMessage);

		fixture.acknowledgePrompt();
		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("a cancelled pre-acknowledgement prompt settles without its acknowledgement", async () => {
	const fixture = await createFixture({ deferFirstPromptAcknowledgement: true, cancelSettlementGraceMs: 25 });
	try {
		const pending = prompt(fixture, "cancel before acknowledgement");
		await waitFor(() => fixture.correlation().commandId.length > 0, "prompt dispatch");
		await bounded(fixture.agent.cancel({ sessionId: fixture.sessionId }), "cancel acknowledgement");
		expect(await bounded(pending, "pre-acknowledgement cancellation")).toEqual({ stopReason: "cancelled" });

		fixture.acknowledgePrompt();
	} finally {
		fixture.dispose();
	}
});

test("a preflight-cancelled prompt clears its watchdog before settlement", async () => {
	const fixture = await createFixture({
		deferFirstPromptAcknowledgement: true,
		preflightCancelAcknowledgement: true,
	});
	try {
		const pending = prompt(fixture, "preflight cancel cleanup");
		await waitFor(() => fixture.correlation().commandId.length > 0, "prompt dispatch");
		expect(fixture.clock.pending).toBe(1);
		await bounded(fixture.agent.cancel({ sessionId: fixture.sessionId }), "preflight cancel acknowledgement");
		expect(await bounded(pending, "preflight cancellation settlement")).toEqual({ stopReason: "cancelled" });
		expect(fixture.clock.pending).toBe(0);
		fixture.acknowledgePrompt();
	} finally {
		fixture.dispose();
	}
});

test("a settled turn's stale message frame does not narrow the live turn off the inference bound", async () => {
	const fixture = await createFixture();
	try {
		const { stale, pending } = await abandonTurnThenStartAnother(fixture);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		const armedBefore = fixture.clock.armed;
		const chunks = textChunks(fixture.updates);
		fixture.send(
			staleEventFrame(stale, "message_update", {
				type: "message_update",
				message: { role: "assistant", content: [{ type: "text", text: "flushed from the abandoned turn" }] },
			}),
		);
		fixture.send(correlationlessAssistantFrame("stale message ingress marker"));
		await waitFor(() => textChunks(fixture.updates) > chunks, "stale message frame ingress");

		// The live turn has emitted only `agent_start`: its own model call is still unanswered, so
		// the inference bound owns it. A frame belonging to a settled turn cannot clear that.
		expect(fixture.clock.armed).toEqual(armedBefore);
		expect(fixture.clock.armed?.at).toBe(fixture.clock.now() + ACP_PROMPT_INFERENCE_TIMEOUT_MS);
		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS + 1);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		fixture.sendStopped("end_turn");
		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.dispose();
	}
});

test("a settled turn's stale tool start does not pin the live turn to the tool bound", async () => {
	const fixture = await createFixture();
	try {
		const { stale, pending } = await abandonTurnThenStartAnother(fixture);

		const armedBefore = fixture.clock.armed;
		const chunks = textChunks(fixture.updates);
		fixture.send(
			staleEventFrame(stale, "tool_execution_start", {
				type: "tool_execution_start",
				toolCallId: "stale-turn-tool",
				toolName: "bash",
				args: { command: "sleep 100000" },
			}),
		);
		fixture.send(correlationlessAssistantFrame("stale tool ingress marker"));
		await waitFor(() => textChunks(fixture.updates) > chunks, "stale tool frame ingress");

		// Nothing is executing on the live turn, so the hour-wide tool bound must stay retired:
		// borrowing it from a settled turn would blind the safety net to a dead producer.
		expect(fixture.clock.armed).toEqual(armedBefore);
		expect(fixture.clock.armed?.at).toBe(fixture.clock.now() + ACP_PROMPT_INFERENCE_TIMEOUT_MS);
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS + 1);
		const error = await bounded(
			pending.then(
				() => undefined,
				(reason: unknown) => reason,
			),
			"watchdog rejection",
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("ACP prompt was abandoned");
		expect(message).toContain(`${Math.round(ACP_PROMPT_INFERENCE_TIMEOUT_MS / 1_000)}s of silence`);
	} finally {
		fixture.dispose();
	}
});

test("correlationless frames do not refresh the active prompt watchdog", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		const armedBefore = fixture.clock.armed;
		if (!armedBefore) throw new Error("Expected an armed prompt watchdog");

		// Heartbeats and session-scoped events carry no command/turn identity. They can be
		// published as session activity, but must not be attributed to this prompt's watchdog.
		const chunks = textChunks(fixture.updates);
		fixture.send({ type: "activity", sessionId: fixture.sessionId, state: "idle" });
		fixture.send(correlationlessAssistantFrame("unowned"));
		await waitFor(() => textChunks(fixture.updates) > chunks, "correlationless frame ingress");

		expect(fixture.clock.armed).toEqual(armedBefore);
		fixture.clock.advance(armedBefore.at - fixture.clock.now() + 1);
		const error = await bounded(
			pending.then(
				() => undefined,
				(reason: unknown) => reason,
			),
			"watchdog rejection",
		);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain(`${Math.round(ACP_PROMPT_INFERENCE_TIMEOUT_MS / 1_000)}s of silence`);
		expect(message).toContain('"agent_start"');
		const idleToolUpdates = toolCallUpdates(fixture.updates);
		expect(fixture.clock.pending).toBe(0);
		fixture.send({
			type: "event",
			payload: {
				event_type: "tool_execution_end",
				event: {
					type: "tool_execution_end",
					toolCallId: "idle-session-tool",
					toolName: "bash",
					isError: false,
					result: { content: [{ type: "text", text: "idle session event" }] },
				},
			},
		});
		await waitFor(() => toolCallUpdates(fixture.updates) === idleToolUpdates + 1, "idle correlationless publication");
		expect(fixture.clock.pending).toBe(0);
	} finally {
		fixture.dispose();
	}
});

test("correlationless assistant text does not consume the prompt final text", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		const chunksBefore = textChunks(fixture.updates);
		const correlationlessText = "CORRELATIONLESS_SESSION_TEXT";
		const finalText = "AUTHORITATIVE_PROMPT_FINAL_TEXT";

		fixture.send(correlationlessAssistantFrame(correlationlessText));
		await waitFor(() => textChunks(fixture.updates) === chunksBefore + 1, "correlationless assistant publication");
		const { commandId, turnId } = fixture.correlation();
		fixture.send({
			type: "agent_end",
			sessionId: fixture.sessionId,
			commandId,
			turnId,
			finalText,
			outcome: { kind: "stopped", reason: "end_turn", provenance: "agent" },
		});

		expect(await bounded(pending, "prompt completion")).toEqual({ stopReason: "end_turn" });
		await waitFor(
			() =>
				fixture.updates.some(
					update =>
						update.update.sessionUpdate === "agent_message_chunk" &&
						(update.update as { content: { text: string } }).content.text === finalText,
				),
			"detached authoritative final text",
		);
		const published = fixture.updates
			.filter(update => update.update.sessionUpdate === "agent_message_chunk")
			.map(update => (update.update as { content: { text: string } }).content.text);
		expect(published.slice(-2)).toEqual([correlationlessText, finalText]);
	} finally {
		fixture.dispose();
	}
});

test("conflicting frame and event identities do not publish or refresh the active prompt", async () => {
	const fixture = await createFixture();
	try {
		const { pending } = await startTurn(fixture);
		const armedBefore = fixture.clock.armed;
		if (!armedBefore) throw new Error("Expected an armed prompt watchdog");
		const { commandId, turnId } = fixture.correlation();
		const chunksBefore = textChunks(fixture.updates);
		const updateBoundary = fixture.updates.length;
		const privateMessage = "PRIVATE_CONFLICTING_IDENTITY_SENTINEL";

		fixture.send({
			type: "event",
			commandId,
			turnId,
			payload: {
				event_type: "message_end",
				event: {
					type: "message_end",
					commandId: "foreign-command",
					turnId: "foreign-turn",
					message: { role: "assistant", content: [{ type: "text", text: privateMessage }] },
				},
			},
		});
		fixture.send(correlationlessAssistantFrame("conflicting identity ingress marker"));
		await waitFor(() => textChunks(fixture.updates) > chunksBefore, "conflicting identity frame ingress");

		expect(textChunks(fixture.updates)).toBe(chunksBefore + 1);
		expect(JSON.stringify(fixture.updates.slice(updateBoundary))).not.toContain(privateMessage);
		expect(fixture.clock.armed).toEqual(armedBefore);
		fixture.clock.advance(armedBefore.at - fixture.clock.now() + 1);
		const error = await bounded(
			pending.then(
				() => undefined,
				(reason: unknown) => reason,
			),
			"watchdog rejection",
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain('"agent_start"');
	} finally {
		fixture.dispose();
	}
});
test("a pre-ack agent_start keeps the live prompt on the inference bound", async () => {
	const fixture = await createFixture({ agentStartBeforeAcknowledgement: true });
	try {
		const { pending } = await startTurn(fixture);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		fixture.clock.advance(ACP_PROMPT_INACTIVITY_TIMEOUT_MS + 1);
		await Bun.sleep(0);
		expect(settled).toBe(false);

		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS - ACP_PROMPT_INACTIVITY_TIMEOUT_MS);
		const error = await bounded(
			pending.then(
				() => undefined,
				(reason: unknown) => reason,
			),
			"watchdog rejection",
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain(`${Math.round(ACP_PROMPT_INFERENCE_TIMEOUT_MS / 1_000)}s of silence`);
	} finally {
		fixture.dispose();
	}
});

test("a pre-ack watchdog rejection retires tentative foreground activity", async () => {
	const fixture = await createFixture({
		agentStartBeforeAcknowledgement: true,
		deferFirstPromptAcknowledgement: true,
	});
	try {
		const pending = prompt(fixture, "pre-ack watchdog retirement");
		void pending.catch(() => undefined);
		await waitFor(() => fixture.promptDeliveryCount() === 1, "prompt delivery");
		const idleBefore = idleUpdates(fixture.updates);
		fixture.clock.advance(ACP_PROMPT_INFERENCE_TIMEOUT_MS + 1);
		await Bun.sleep(0);
		await waitFor(() => idleUpdates(fixture.updates) > idleBefore, "pre-ack idle phase");
		fixture.acknowledgePrompt();
		await Bun.sleep(0);
		expect(idleUpdates(fixture.updates)).toBeGreaterThan(idleBefore);
	} finally {
		fixture.dispose();
	}
});

function assistantTextFrame(
	sessionId: string,
	correlation: { commandId: string; turnId: string },
	text: string,
): Record<string, unknown> {
	return {
		type: "event",
		kind: "message_end",
		sessionId,
		...correlation,
		payload: {
			event_type: "message_end",
			event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
		},
	};
}

function assistantTexts(updates: SessionNotification[]): string[] {
	const texts: string[] = [];
	for (const { update } of updates)
		if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
			texts.push(update.content.text);
	return texts;
}

test("a control-submitted replacement turn publishes frames that precede its response, in order, and keeps foreign turns closed", async () => {
	const sessionId = "prompt-watchdog-session";
	const replacement = { commandId: "replacement-command", turnId: "replacement-turn" };
	const foreign = { commandId: "foreign-command", turnId: "foreign-turn" };
	let original: { commandId: string; turnId: string } | undefined;
	const fixture = await createFixture({
		controlRequest: ({ operation, send, respond }) => {
			if (operation !== "turn.abort_and_prompt" || !original) return false;
			// The SDK may emit the replacement run's whole lifecycle before its control
			// response reaches the requester; a foreign owner's correlated output interleaves.
			send({
				type: "agent_end",
				sessionId,
				...original,
				outcome: { kind: "stopped", reason: "cancelled", provenance: "client_cancel" },
			});
			send({ type: "agent_start", sessionId, ...replacement });
			send(assistantTextFrame(sessionId, replacement, "REPLACED-EARLY"));
			send(assistantTextFrame(sessionId, foreign, "FOREIGN-OUTPUT"));
			send(assistantTextFrame(sessionId, replacement, "REPLACED-LATE"));
			send({
				type: "agent_end",
				sessionId,
				...replacement,
				outcome: { kind: "stopped", reason: "end_turn", provenance: "agent" },
			});
			respond({ ...replacement, accepted: true });
			return true;
		},
	});
	try {
		const { pending } = await startTurn(fixture);
		original = fixture.correlation();
		const settled = pending.then(
			response => response,
			(error: unknown) => error,
		);
		const result = await bounded(
			fixture.agent.extMethod("_gjc/sdk/control", {
				sessionId: fixture.sessionId,
				operation: "turn.abort_and_prompt",
				input: { text: "replacement" },
			}),
			"replacement control response",
		);
		expect(result).toMatchObject({ ...replacement, accepted: true });
		await bounded(settled, "original prompt settlement");
		await waitFor(() => assistantTexts(fixture.updates).includes("REPLACED-LATE"), "replacement output");
		await waitFor(() => latestPhase(fixture.updates)?.phase === "idle", "replacement idle phase");

		expect(assistantTexts(fixture.updates)).toEqual(["REPLACED-EARLY", "REPLACED-LATE"]);
		// The replacement's terminal did not overtake the output it closes.
		const lastChunk = fixture.updates.findLastIndex(({ update }) => update.sessionUpdate === "agent_message_chunk");
		const idleAfterChunk = fixture.updates.findIndex(
			({ update }, index) =>
				index > lastChunk &&
				update.sessionUpdate === "session_info_update" &&
				(update as { _meta?: { gjcPhase?: string } })._meta?.gjcPhase === "idle",
		);
		expect(idleAfterChunk).toBeGreaterThan(lastChunk);

		// Output of a turn no control response named stays closed after the hold drains.
		fixture.send(assistantTextFrame(sessionId, foreign, "FOREIGN-LATE"));
		// The replacement's terminal retired it, so its late duplicates stay closed too.
		fixture.send(assistantTextFrame(sessionId, replacement, "REPLACED-DUPLICATE"));
		const next = prompt(fixture, "follow up");
		await waitFor(() => fixture.promptDeliveryCount() === 2, "follow-up delivery");
		fixture.sendAssistantText("FOLLOW-UP");
		fixture.sendStopped("end_turn");
		expect(await bounded(next, "follow-up completion")).toEqual({ stopReason: "end_turn" });
		expect(assistantTexts(fixture.updates)).toEqual(["REPLACED-EARLY", "REPLACED-LATE", "FOLLOW-UP"]);
	} finally {
		fixture.dispose();
	}
});

test("a correlated awaited-wait notice disarms the ACP inactivity watchdog", async () => {
	const observed = Promise.withResolvers<void>();
	const fixture = await createFixture({
		onUpdate: update => {
			if (JSON.stringify(update).includes("waiting fixture")) observed.resolve();
		},
	});
	const { pending } = await startTurn(fixture);
	try {
		fixture.send({
			type: "event",
			sessionId: fixture.sessionId,
			...fixture.correlation(),
			kind: "notice",
			payload: {
				event_type: "notice",
				event: { type: "notice", source: "awaited-jobs-wait", level: "info", message: "waiting fixture" },
			},
		});
		await observed.promise;
		expect(fixture.clock.pending).toBe(0);
		fixture.clock.advance(2 * ACP_PROMPT_TOOL_ACTIVITY_TIMEOUT_MS);
		fixture.sendAssistantText("finished result");
		fixture.sendStopped("end_turn");
		expect(await pending).toEqual({ stopReason: "end_turn" });
	} finally {
		fixture.sendStopped("cancelled");
		await pending.catch(() => {});
		fixture.dispose();
	}
});

test("an ACP prompt replacing a held wait is admitted instead of conflicting", async () => {
	const observed = Promise.withResolvers<void>();
	const submitted = Promise.withResolvers<void>();
	const fixture = await createFixture({
		onPrompt: input => {
			if (input.text === "replacement") submitted.resolve();
		},
		onUpdate: update => {
			if (JSON.stringify(update).includes("waiting fixture")) observed.resolve();
		},
	});
	const { pending } = await startTurn(fixture);
	try {
		fixture.send({
			type: "event",
			sessionId: fixture.sessionId,
			...fixture.correlation(),
			kind: "notice",
			payload: {
				event_type: "notice",
				event: { type: "notice", source: "awaited-jobs-wait", level: "info", message: "waiting fixture" },
			},
		});
		await observed.promise;
		const replacement = prompt(fixture, "replacement");
		const outcome = replacement.then(
			value => ({ value }),
			error => ({ error }),
		);
		fixture.sendStopped("cancelled");
		expect(await pending).toEqual({ stopReason: "cancelled" });
		// The prompt's acknowledged start is an event-driven barrier for the second submission.
		await Promise.race([submitted.promise, outcome]);
		if (fixture.promptDeliveryCount() === 2) {
			fixture.sendAssistantText("replacement finished");
			fixture.sendStopped("end_turn");
		}
		expect(await outcome).toEqual({ value: { stopReason: "end_turn" } });
	} finally {
		fixture.sendStopped("cancelled");
		await pending.catch(() => {});
		fixture.dispose();
	}
});

test("an out-of-prompt model change updates ACP gjcModel without prompt correlation", async () => {
	const fixture = await createFixture();
	try {
		const boundary = fixture.updates.length;
		fixture.sendModelChanged("openai/foreign", "foreign-session");
		fixture.sendModelChanged("openai/gpt-5");
		const modelUpdates = () =>
			fixture.updates.slice(boundary).filter(update => {
				if (update.update.sessionUpdate !== "session_info_update") return false;
				const meta = (update.update as { _meta?: { gjcModel?: unknown } })._meta;
				return meta?.gjcModel !== undefined;
			});
		await waitFor(
			() =>
				modelUpdates().some(
					update => (update.update as { _meta?: { gjcModel?: string } })._meta?.gjcModel === "openai/gpt-5",
				),
			"idle model update",
		);
		expect(
			modelUpdates().map(update => (update.update as { _meta?: { gjcModel?: string } })._meta?.gjcModel),
		).toEqual(["openai/gpt-5"]);
		expect(fixture.clock.pending).toBe(0);
	} finally {
		fixture.dispose();
	}
});

for (const route of ["prompt", "skill"] as const) {
	for (const action of ["complete", "cancel", "replace"] as const) {
		test(`ACP awaited ${route} holds one turn through ${action}, without a watchdog or lost result`, async () => {
			const h = await awaitedJobSession();
			const wireWaiting = Promise.withResolvers<void>();
			let fixture: Fixture;
			let sequence = 0;
			let send: (frame: Record<string, unknown>) => void = () => {};
			let correlation = { commandId: "", turnId: "" };
			const runs: Promise<void>[] = [];
			fixture = await createFixture({
				onUpdate: update => {
					if (JSON.stringify(update).includes("Waiting for awaited jobs.")) wireWaiting.resolve();
				},
				controlRequest: request => {
					if (request.operation === "turn.prompt" || request.operation === "skill.invoke") {
						send = request.send;
						correlation = { commandId: `held-command-${++sequence}`, turnId: `held-turn-${sequence}` };
						request.respond({ ...correlation, accepted: true });
						runs.push(
							request.operation === "skill.invoke"
								? h.session
										.invokeSkill(String(request.input.name), "", {
											holdAwaitedJobs: request.input.holdAwaitedJobs === true,
										})
										.then(() => {})
								: h.session.sendUserMessage(String(request.input.text), {
										holdAwaitedJobs: request.input.holdAwaitedJobs === true,
									}),
						);
						return true;
					}
					if (request.operation === "turn.abort") {
						void h.cancelTurn().then(() =>
							request.respond({
								ok: true,
								selection: "turn",
								turn: "stopped",
								ownedWork: "left_running",
								automaticDelivery: "enabled",
								resumeOnOwnedCompletion: true,
							}),
						);
						return true;
					}
					return false;
				},
			});
			const unsubscribe = h.session.subscribe(event => {
				if (event.type === "agent_start") send({ ...event, sessionId: fixture.sessionId, ...correlation });
				else if (event.type === "agent_end")
					send({
						type: "agent_end",
						sessionId: fixture.sessionId,
						...correlation,
						outcome: {
							kind: "stopped",
							reason: event.stopReason === "cancelled" ? "cancelled" : "end_turn",
							provenance: event.stopReason === "cancelled" ? "client_cancel" : "agent",
						},
					});
				else
					send({
						type: "event",
						kind: event.type,
						sessionId: fixture.sessionId,
						...correlation,
						payload: { event_type: event.type, event },
					});
			});
			let settled = false;
			const first = prompt(fixture, route === "skill" ? "/skill:held-fixture" : "launch").finally(() => {
				settled = true;
			});
			try {
				await Promise.race([wireWaiting.promise, first]);
				expect(settled).toBe(false);
				expect(
					fixture.controlFrames.find(
						frame => frame.operation === (route === "skill" ? "skill.invoke" : "turn.prompt"),
					)?.input.holdAwaitedJobs,
				).toBe(true);
				expect(fixture.clock.pending).toBe(0);
				fixture.clock.advance(2 * ACP_PROMPT_TOOL_ACTIVITY_TIMEOUT_MS);
				expect(h.job().status).toBe("running");
				expect(h.events.filter(event => event.type === "agent_end")).toHaveLength(0);
				let next: Promise<{ stopReason: StoppedReason }> | undefined;
				if (action === "cancel") {
					await fixture.agent.cancel({ sessionId: fixture.sessionId });
					expect(await first).toEqual({ stopReason: "cancelled" });
				} else if (action === "replace") {
					next = prompt(fixture, "new request");
					expect(await first).toEqual({ stopReason: "cancelled" });
				}
				expect(h.job().abortController.signal.aborted).toBe(false);
				h.complete();
				await h.job().promise;
				if (action === "cancel") next = prompt(fixture, "collect result");
				await h.continued;
				h.finish();
				expect(await (next ?? first)).toEqual({ stopReason: "end_turn" });
				await Promise.all(runs);
				const results = h.session.state.messages.filter(
					message => message.role === "custom" && message.customType === "async-result",
				);
				expect(results).toHaveLength(1);
				expect(JSON.stringify(results).match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
				expect(h.events.filter(event => event.type === "agent_end")).toHaveLength(action === "complete" ? 1 : 2);
			} finally {
				await h.dispose();
				await Promise.allSettled(runs);
				unsubscribe();
				fixture.dispose();
				await first.catch(() => {});
			}
		});
	}
}
