import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ControlServer, callEndpoint } from "../../src/harness-control-plane/control-endpoint";
import { type FinalizeChecks, ValidationObservationUncertainError } from "../../src/harness-control-plane/finalize";
import { RuntimeOwner } from "../../src/harness-control-plane/owner";
import { acquireLease, releaseLease } from "../../src/harness-control-plane/session-lease";
import {
	type HarnessSessionTransport,
	PromptNotAdmittedError,
	type SessionStateSnapshot,
} from "../../src/harness-control-plane/session-transport";
import * as storage from "../../src/harness-control-plane/storage";
import {
	readEvents,
	readReceiptIndex,
	readSessionState,
	writeSessionState,
} from "../../src/harness-control-plane/storage";
import {
	type EventEnvelope,
	type PrimitiveResponse,
	SESSION_SCHEMA_VERSION,
	type SessionHandle,
	type SessionState,
} from "../../src/harness-control-plane/types";
import { observeAgentWireFrame } from "../../src/modes/shared/agent-wire/event-observation";

/** In-process RPC that lets a test push event frames through the owner's onEventFrame path. */
class FrameTransport implements HarnessSessionTransport {
	initialReplay?: "complete" | "gap";
	legacyCompletedCommandId?: string;
	legacyReplayGeneration?: number;
	cursor = 0;
	live = true;
	closeCalls = 0;
	closeFailures = 0;
	closeFailure: (() => unknown) | null = null;
	closed = false;
	#cb: ((frame: Record<string, unknown>) => void) | null = null;
	#lastAt: string | null = null;
	async getState(): Promise<SessionStateSnapshot> {
		return { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
	}
	eventCursor(): number {
		return this.cursor;
	}
	supportsPromptCorrelation?: () => boolean;
	async sendPrompt(): Promise<{ commandId: string; ack: boolean }> {
		return { commandId: "c", ack: true };
	}
	async waitForAgentStart(): Promise<{ cursor: number } | null> {
		return null;
	}
	async close(): Promise<void> {
		this.closeCalls += 1;
		if (this.closeFailures > 0) {
			this.closeFailures -= 1;
			throw this.closeFailure?.() ?? new Error("injected transport cleanup failure");
		}
		this.closed = true;
	}
	onEventFrame(cb: (frame: Record<string, unknown>) => void): () => void {
		this.#cb = cb;
		return () => {
			this.#cb = null;
		};
	}
	isLive(): boolean {
		return this.live;
	}
	lastFrameAt(): string | null {
		return this.#lastAt;
	}
	emit(frame: Record<string, unknown>): void {
		this.cursor += 1;
		this.#lastAt = new Date().toISOString();
		// Mirror the wire: AgentSessionEvents are delivered wrapped in a canonical
		// `event` frame; control frames stay flat.
		const control = new Set([
			"ready",
			"response",
			"event",
			"extension_ui_request",
			"extension_error",
			"workflow_gate",
			"host_tool_call",
			"host_tool_cancel",
			"host_uri_request",
			"host_uri_cancel",
		]);
		const wire =
			typeof frame.type === "string" && !control.has(frame.type)
				? { type: "event", payload: { event_type: frame.type, event: frame } }
				: frame;
		this.#cb?.(wire);
	}
}

const flush = (): Promise<void> => new Promise(r => setTimeout(r, 40));

async function waitForEventKind(kind: string, timeoutMs = 1_000): Promise<EventEnvelope[]> {
	const deadline = Date.now() + timeoutMs;
	while (true) {
		const events = await readEvents(root, SID, 0);
		if (events.some(event => event.kind === kind)) return events;
		if (Date.now() >= deadline) return events;
		await Bun.sleep(10);
	}
}

let root: string;
const SID = "fr";
let owner: RuntimeOwner | null = null;

const passingChecks: FinalizeChecks = {
	async runValidation(spec) {
		return { exactCommand: spec.command, cwd: root, exitStatus: 0, pass: true };
	},
	async resolveCommit() {
		return "abc123";
	},
	async commitOnBranch() {
		return true;
	},
	async prOrIssue() {
		return { prUrl: "https://example.invalid/pr/1", issueArtifact: null };
	},
};

function finishingOwner(transport: FrameTransport, checks = passingChecks): RuntimeOwner {
	return new RuntimeOwner({
		root,
		sessionId: SID,
		transport,
		finalizeChecks: checks,
		validationCommands: [{ name: "test", command: "bun test" }],
	});
}

function seed(workspace: string): SessionState {
	const now = new Date().toISOString();
	return {
		schemaVersion: SESSION_SCHEMA_VERSION,
		sessionId: SID,
		lifecycle: "observing",
		promptCommandId: null,
		harness: "gajae-code",
		handle: {
			sessionId: SID,
			harness: "gajae-code",
			workspace,
			branch: "feat/test",
			processHandle: { kind: "runtime-owner", ownerId: null, pid: null },
			ownerHandle: { leasePath: storage.sessionPaths(workspace, SID).lease, endpoint: null, heartbeatAt: null },
			viewportHandle: { kind: "event-monitor", tmuxSessionName: null, viewOnly: true },
		} as SessionHandle,
		retries: {},
		blockers: [],
		createdAt: now,
		updatedAt: now,
	};
}

async function bindTurn(commandId: string): Promise<void> {
	await writeSessionState(root, { ...seed(root), promptCommandId: commandId });
}

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), "h"));
	await writeSessionState(root, seed(root));
	owner = null;
});

afterEach(async () => {
	await owner?.stop();
	await rm(root, { recursive: true, force: true });
});

function obsOf(res: any) {
	return res.evidence.observation as { observedSignals: string[]; rpcLive?: boolean; lifecycle: string };
}

describe("owner frame -> observability", () => {
	it("AC-1: a tool turn surfaces tool-call/test-running + completed; single-writer events; lifecycle finalizing", async () => {
		const transport = new FrameTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport });
		const info = await owner.start();
		await bindTurn("tools");
		transport.emit({ type: "agent_start", commandId: "tools" });
		transport.emit({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "bun test x" },
		});
		transport.emit({
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			result: { details: { status: "ok" } },
		});
		transport.emit({ type: "agent_end", commandId: "tools" });
		const events = await waitForEventKind("rpc_agent_completed");
		const kinds = events.map(e => e.kind);
		expect(kinds).toContain("rpc_tool_started");
		expect(kinds).toContain("rpc_agent_completed");
		// single-writer: every event stamped with the owner's lease identity; cursors strictly increasing.
		expect(events.every(e => e.writer.ownerId === info.ownerId)).toBe(true);
		const cursors = events.map(e => e.cursor);
		expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
		expect(new Set(cursors).size).toBe(cursors.length);

		const res = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>;
		const obs = obsOf(res);
		expect(obs.observedSignals).toContain("test-running");
		expect(obs.observedSignals).toContain("completed");
		expect(obs.rpcLive).toBe(true);
		const completed = events.find(e => e.kind === "rpc_agent_completed");
		expect(completed?.nextAllowedActions).toContainEqual({
			verb: "submit",
			available: false,
			reason: "lifecycle-not-idle:finalizing",
		});
		expect(obs.lifecycle).toBe("finalizing");
	});

	for (const timing of ["queued", "persisted"]) {
		it(`keeps finalizing when agent_end is ${timing} before the prompt ACK`, async () => {
			const transport = new FrameTransport();
			let startCursor: number | null = null;
			transport.sendPrompt = async () => {
				transport.emit({ type: "agent_start", commandId: "c" });
				startCursor = transport.eventCursor();
				transport.emit({ type: "agent_end", commandId: "c" });
				if (timing === "persisted") {
					const events = await waitForEventKind("rpc_agent_end_pending");
					expect(events.map(event => event.kind)).toContain("rpc_agent_end_pending");
					expect(events.map(event => event.kind)).not.toContain("rpc_agent_completed");
				}
				return { commandId: "c", ack: true };
			};
			transport.waitForAgentStart = async () => (startCursor === null ? null : { cursor: startCursor });
			owner = new RuntimeOwner({ root, sessionId: SID, transport });
			const info = await owner.start();
			const res = (await callEndpoint(info.socketPath, {
				verb: "submit",
				input: { prompt: "quick turn" },
			})) as PrimitiveResponse;

			expect(res.evidence.accepted).toBe(true);
			expect(res.evidence.agentStartCursor).toBe(startCursor);
			expect((await readEvents(root, SID, 0)).filter(event => event.kind === "rpc_agent_completed")).toHaveLength(1);
			expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
			expect(res.state.lifecycle).toBe("finalizing");
			expect(res.nextAllowedActions).toContainEqual({
				verb: "submit",
				available: false,
				reason: "lifecycle-not-idle:finalizing",
			});
		});
	}

	it("reconnects through getState before rejecting an idle host capability", async () => {
		let connected = true;
		const transport = new FrameTransport();
		const getState = transport.getState.bind(transport);
		transport.getState = async () => {
			connected = true;
			return await getState();
		};
		transport.supportsPromptCorrelation = () => connected;
		let sends = 0;
		transport.sendPrompt = async () => {
			sends += 1;
			transport.emit({ type: "agent_start", commandId: "c" });
			return { commandId: "c", ack: true };
		};
		transport.waitForAgentStart = async () => ({ cursor: transport.cursor });
		owner = new RuntimeOwner({ root, sessionId: SID, transport });
		const info = await owner.start();

		connected = false;
		const submitted = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "after disconnect" },
		})) as PrimitiveResponse;
		expect(submitted.ok).toBe(true);
		expect(submitted.evidence).toMatchObject({ accepted: true });
		expect(connected).toBe(true);
		expect(sends).toBe(1);
		expect((await readSessionState(root, SID))?.lifecycle).toBe("observing");
	});

	it("refuses operate while submit is waiting for completion persistence", async () => {
		const transport = new FrameTransport();
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let sends = 0;
		transport.sendPrompt = async () => {
			sends++;
			transport.emit({ type: "agent_start", commandId: "c" });
			transport.emit({ type: "agent_end", commandId: "c" });
			return { commandId: "c", ack: true };
		};
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			framePersistence: {
				writeSessionState: async (dir, state) => {
					if (state.lifecycle !== "finalizing") return writeSessionState(dir, state);
					writing.resolve();
					await release.promise;
					await writeSessionState(dir, state);
				},
			},
		});
		const info = await owner.start();
		const first = callEndpoint(info.socketPath, { verb: "submit", input: { prompt: "first" } });
		try {
			await Promise.race([writing.promise, first]);
			const overlap = await callEndpoint(info.socketPath, { verb: "operate", input: { goal: "overlap" } });
			expect(overlap).toMatchObject({ ok: false, evidence: { submitted: false, reason: "rpc-not-idle" } });
			expect(sends).toBe(1);
		} finally {
			release.resolve();
			await first;
		}
		expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
	});

	it("rejects an overlapping submit before replacing the pending terminal buffer", async () => {
		const transport = new FrameTransport();
		const sendStarted = Promise.withResolvers<void>();
		const sendRelease = Promise.withResolvers<void>();
		const secondGetStateRelease = Promise.withResolvers<void>();
		let getStateCalls = 0;
		transport.sendPrompt = async () => {
			sendStarted.resolve();
			await sendRelease.promise;
			transport.emit({ type: "agent_start", commandId: "c" });
			transport.emit({ type: "agent_end", commandId: "c" });
			return { commandId: "c", ack: true };
		};
		transport.waitForAgentStart = async () => ({ cursor: transport.cursor });
		owner = new RuntimeOwner({ root, sessionId: SID, transport });
		const info = await owner.start();
		transport.getState = async () => {
			getStateCalls += 1;
			if (getStateCalls === 2) await secondGetStateRelease.promise;
			return { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
		};

		const firstPromise = callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "first" },
		}) as Promise<Record<string, unknown>>;
		await sendStarted.promise;
		const secondPromise = callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "second" },
		}) as Promise<Record<string, unknown>>;
		let secondResult: Record<string, unknown> | null = null;
		try {
			secondResult = await Promise.race([secondPromise, Bun.sleep(50).then(() => null)]);
		} finally {
			sendRelease.resolve();
			await Bun.sleep(10);
			secondGetStateRelease.resolve();
		}
		const firstResult = await firstPromise;
		const resolvedSecond = secondResult ?? (await secondPromise);

		expect(resolvedSecond).toMatchObject({
			ok: false,
			evidence: { accepted: false, submitted: false, reason: "rpc-not-idle" },
		});
		expect(firstResult).toMatchObject({ ok: true, evidence: { accepted: true } });
		expect(getStateCalls).toBe(1);
		const state = await readSessionState(root, SID);
		expect(state).toMatchObject({ lifecycle: "finalizing", promptCommandId: "c" });
		expect(state?.pendingDispatch).toBeUndefined();
		const completions = (await readEvents(root, SID, 0)).filter(event => event.kind === "rpc_agent_completed");
		expect(completions).toHaveLength(1);
		expect(state?.completionEventId).toBe(completions[0]?.eventId);
	});

	it("maps real partial/error tool frames without persisting raw args or output", async () => {
		const transport = new FrameTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport });
		const info = await owner.start();
		transport.emit({
			type: "tool_execution_start",
			toolCallId: "t-secret",
			toolName: "bash",
			args: { command: "bun test SECRET_COMMAND" },
		});
		transport.emit({
			type: "tool_execution_update",
			toolCallId: "t-secret",
			toolName: "bash",
			args: { command: "bun test SECRET_COMMAND" },
			partialResult: { status: "running", content: [{ type: "text", text: "SECRET_PARTIAL" }] },
		});
		transport.emit({
			type: "tool_execution_end",
			toolCallId: "t-secret",
			toolName: "bash",
			args: { command: "bun test SECRET_COMMAND" },
			result: { content: [{ type: "text", text: "SECRET_OUTPUT" }], details: { status: "failed" } },
			isError: true,
		});
		await flush();

		const events = await readEvents(root, SID, 0);
		const ended = events.find(e => e.kind === "rpc_tool_ended");
		// tool_execution_end has no args, so test-detection is by tool name -> tool-call.
		expect(ended).toMatchObject({ severity: "warn", evidence: { status: "error", signal: "tool-call" } });
		expect(events.every(e => e.writer.ownerId === info.ownerId)).toBe(true);
		const eventJson = JSON.stringify(events);
		expect(eventJson).not.toContain("SECRET_COMMAND");
		expect(eventJson).not.toContain("SECRET_PARTIAL");
		expect(eventJson).not.toContain("SECRET_OUTPUT");

		const res = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>;
		const obsJson = JSON.stringify((res.evidence as Record<string, unknown>).observation);
		expect(obsJson).toContain("test-running");
		expect(obsJson).not.toContain("SECRET_COMMAND");
		expect(obsJson).not.toContain("SECRET_PARTIAL");
		expect(obsJson).not.toContain("SECRET_OUTPUT");
	});
	it("AC-6: repeated message_update storms cannot starve terminal observation or bloat the event log", async () => {
		const transport = new FrameTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport });
		const info = await owner.start();
		for (let turn = 0; turn < 8; turn++) {
			const commandId = `turn-${turn}`;
			await bindTurn(commandId);
			transport.emit({ type: "agent_start", commandId });
			for (let i = 0; i < 500; i++)
				transport.emit({ type: "message_update", messageId: `m${turn}`, delta: "noise" });
			transport.emit({ type: "agent_end", commandId });
			const obs = obsOf(
				(await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>,
			);
			expect(obs.observedSignals).toContain("completed");
		}

		const events = await readEvents(root, SID, 0);
		expect(events.filter(event => event.kind === "rpc_agent_completed")).toHaveLength(8);
		// Four thousand message_update frames are coalesced instead of emitted 1:1.
		expect(events.length).toBeLessThan(60);
	});

	it("AC-7: repeated poll gaps retain sticky tool-call/completed signals without settlement sleeps", async () => {
		const transport = new FrameTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport });
		const info = await owner.start();
		for (let turn = 0; turn < 8; turn++) {
			const commandId = `turn-${turn}`;
			await bindTurn(commandId);
			// Every frame sequence lands between observe polls.
			transport.emit({
				type: "tool_execution_start",
				toolCallId: `t${turn}`,
				toolName: "read",
				args: { path: "x" },
			});
			transport.emit({
				type: "tool_execution_end",
				toolCallId: `t${turn}`,
				toolName: "read",
				result: { details: { status: "ok" } },
			});
			transport.emit({ type: "agent_end", commandId });
			const obs = obsOf(
				(await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>,
			);
			expect(obs.observedSignals).toContain("tool-call");
			expect(obs.observedSignals).toContain("completed");
			expect(obs.observedSignals).toContain("idle");
		}
	});

	it("does not submit a successor when a previous command ends as operate starts", async () => {
		await writeSessionState(root, { ...seed(root), promptCommandId: "previous" });
		const transport = new FrameTransport();
		let sends = 0;
		transport.sendPrompt = async () => {
			sends++;
			transport.emit({ type: "agent_start", commandId: "c" });
			return { commandId: "c", ack: true };
		};
		transport.waitForAgentStart = async () => ({ cursor: transport.cursor });
		owner = finishingOwner(transport);
		const info = await owner.start();
		const append = storage.appendEvent;
		const spy = spyOn(storage, "appendEvent").mockImplementation(async (dir, sid, event) => {
			if (event.kind === "operate_started") {
				transport.emit({ type: "agent_end", commandId: "previous" });
				await waitForEventKind("rpc_agent_completed");
			}
			return append(dir, sid, event);
		});
		try {
			const result = await callEndpoint(info.socketPath, {
				verb: "operate",
				input: { goal: "next", maxIterations: 0 },
			});
			expect(result).toMatchObject({ ok: false });
			expect(sends).toBe(0);
			expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
		} finally {
			spy.mockRestore();
		}
	});

	for (const verb of ["submit", "operate"] as const) {
		for (const failed of [false, true]) {
			it(`refuses ${verb} until the previous ${failed ? "failure" : "completion"} settles`, async () => {
				const transport = new FrameTransport();
				transport.waitForAgentStart = async () => ({ cursor: 1 });
				owner = finishingOwner(transport);
				const { socketPath } = await owner.start();
				const first = await callEndpoint(socketPath, { verb: "submit", input: { prompt: "first" } });
				expect(first).toMatchObject({ ok: true });
				const end = () =>
					transport.emit({
						type: "agent_end",
						commandId: "c",
						...(failed ? { outcome: { kind: "failed" } } : {}),
					});
				const send = spyOn(transport, "sendPrompt").mockImplementation(async () => {
					// Previously the earlier end was discarded when this new ACK arrived.
					end();
					return { commandId: "next", ack: true };
				});
				const result = await callEndpoint(socketPath, {
					verb,
					input: { prompt: "next", goal: "next", maxIterations: 0 },
				});
				expect(send).not.toHaveBeenCalled();
				expect(result).toMatchObject({ ok: false });
				expect(first).toMatchObject({
					nextAllowedActions: expect.arrayContaining([
						{ verb: "submit", available: false, reason: "prompt-terminal-pending" },
					]),
				});
				end();
				await callEndpoint(socketPath, { verb: "observe", input: {} });
				const stored = await readSessionState(root, SID);
				expect(stored).toMatchObject({ promptCommandId: "c", lifecycle: failed ? "blocked" : "finalizing" });
				if (failed) expect(stored?.blockers).toContain("prompt-terminal-failed");
				expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
			});
		}
	}

	for (const preflight of ["throws", "returns idle"]) {
		it(`keeps an admitted end when the next preflight ${preflight}`, async () => {
			await writeSessionState(root, { ...seed(root), promptCommandId: "previous" });
			const transport = new FrameTransport();
			transport.getState = async () => {
				transport.emit({ type: "agent_end", commandId: "previous" });
				if (preflight === "throws") throw new Error("preflight failed");
				return { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
			};
			let sends = 0;
			transport.sendPrompt = async () => {
				sends++;
				return { commandId: "new", ack: true };
			};
			owner = finishingOwner(transport);
			const info = await owner.start();
			const input = { goal: "finish", maxIterations: 0 };
			expect(await callEndpoint(info.socketPath, { verb: "operate", input })).toMatchObject({
				ok: false,
				error: preflight === "throws" ? "preflight failed" : "lifecycle-not-idle:finalizing",
			});
			expect(sends).toBe(0);
			await owner.stop();
			expect((await readEvents(root, SID, 0)).filter(event => event.kind === "rpc_agent_completed")).toHaveLength(1);
			const restarted = new FrameTransport();
			restarted.sendPrompt = async () => {
				throw new Error("unexpected submission");
			};
			owner = finishingOwner(restarted);
			const next = await owner.start();
			expect(await callEndpoint(next.socketPath, { verb: "operate", input })).toMatchObject({ ok: true });
		});
	}

	it("latches a failed binding of an early terminal", async () => {
		const transport = new FrameTransport();
		transport.sendPrompt = async () => {
			transport.emit({ type: "agent_start", commandId: "c" });
			transport.emit({ type: "agent_end", commandId: "c" });
			return { commandId: "c", ack: true };
		};
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			framePersistence: {
				async writeSessionState(dir, state) {
					if (state.lifecycle === "finalizing") throw new Error("binding failed");
					await writeSessionState(dir, state);
				},
			},
		});
		const info = await owner.start();
		await callEndpoint(info.socketPath, { verb: "operate", input: { goal: "quick" } });
		expect(await callEndpoint(info.socketPath, { verb: "observe", input: {} })).toMatchObject({
			ok: false,
			state: { lifecycle: "blocked" },
		});
		await expect(owner.stop()).rejects.toThrow("binding failed");
		owner = null;
	});

	for (const race of ["busy", "prior-end", "maintenance", "other-command"]) {
		it(`does not complete a new operate from ${race} before or after restart`, async () => {
			const transport = new FrameTransport();
			let reads = 0;
			let sends = 0;
			transport.getState = async () => {
				const busy = ++reads === 1 && race === "busy";
				if (busy) transport.emit({ type: "agent_end", commandId: "prior" });
				return { isStreaming: busy, steeringQueueDepth: 0, followupQueueDepth: 0 };
			};
			transport.sendPrompt = async () => {
				sends++;
				if (race === "prior-end") transport.emit({ type: "agent_end", commandId: "prior" });
				transport.emit({ type: "agent_start", commandId: "c" });
				if (race === "maintenance") transport.emit({ type: "agent_end" });
				if (race === "other-command") transport.emit({ type: "agent_end", commandId: "other" });
				return { commandId: "c", ack: true };
			};
			transport.waitForAgentStart = async () => ({ cursor: race === "prior-end" ? 2 : 1 });
			owner = finishingOwner(transport);
			const info = await owner.start();
			const input = { goal: "new", maxIterations: 0 };
			const result = await callEndpoint(info.socketPath, { verb: "operate", input });
			expect(result).toMatchObject({ ok: false, evidence: { operate: { completed: false } } });
			expect(sends).toBe(race === "busy" ? 0 : 1);
			await owner.stop();
			expect((await readEvents(root, SID, 0)).map(event => event.kind)).not.toContain("rpc_agent_completed");
			expect((await readSessionState(root, SID))?.lifecycle).not.toBe("finalizing");
			const restarted = new FrameTransport();
			const retried = spyOn(restarted, "sendPrompt");
			owner = finishingOwner(restarted);
			const next = await owner.start();
			restarted.emit({ type: "agent_end", commandId: "other" });
			const retry = await callEndpoint(next.socketPath, { verb: "operate", input: { ...input, maxIterations: 1 } });
			expect(retry).toMatchObject({ ok: false });
			if (race === "busy") expect(retried).toHaveBeenCalledTimes(1);
			expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
		});
	}

	for (const terminal of [{ type: "agent_end" }, { type: "agent_end", commandId: "foreign" }]) {
		for (const restart of [false, true]) {
			it(`dispatches first operate despite ${terminal.commandId ?? "unbound"} end (restart=${restart})`, async () => {
				let transport = new FrameTransport();
				owner = finishingOwner(transport);
				let info = await owner.start();
				transport.emit(terminal);
				if (restart) {
					await owner.stop();
					transport = new FrameTransport();
					owner = finishingOwner(transport);
					info = await owner.start();
				}
				let sends = 0;
				transport.sendPrompt = async () => {
					sends++;
					transport.emit({ type: "agent_start", commandId: "requested" });
					return { commandId: "requested", ack: true };
				};
				transport.waitForAgentStart = async () => ({ cursor: transport.eventCursor() });
				const result = await callEndpoint(info.socketPath, {
					verb: "operate",
					input: { goal: "requested", maxIterations: 1 },
				});
				expect(sends).toBe(1);
				expect(result).toMatchObject({ ok: false, state: { lifecycle: "observing" } });
				expect((await readSessionState(root, SID))?.promptCommandId).toBe("requested");
				expect((await readEvents(root, SID, 0)).map(event => event.kind)).not.toContain("rpc_agent_completed");
				expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
			});
		}
	}

	for (const timing of ["before timeout", "after timeout", "after restart"]) {
		it(`retains an ACK without start until its end ${timing}`, async () => {
			let transport = new FrameTransport();
			let sends = 0;
			const send = async () => {
				sends++;
				return { commandId: "acked", ack: true };
			};
			transport.sendPrompt = send;
			transport.waitForAgentStart = async () => {
				if (timing === "before timeout") transport.emit({ type: "agent_end", commandId: "acked" });
				return null;
			};
			owner = finishingOwner(transport);
			let info = await owner.start();
			const submit = { verb: "submit", input: { prompt: "finish" } } as const;
			const operate = { verb: "operate", input: { goal: "finish", maxIterations: 2 } } as const;
			expect(await callEndpoint(info.socketPath, submit)).toMatchObject({
				ok: false,
				evidence: { accepted: false, commandId: "acked" },
			});
			expect((await readSessionState(root, SID))?.promptCommandId).toBe("acked");
			if (timing === "after restart") {
				await owner.stop();
				transport = new FrameTransport();
				transport.sendPrompt = send;
				owner = finishingOwner(transport);
				info = await owner.start();
				transport.emit({ type: "agent_end" });
				transport.emit({ type: "agent_end", commandId: "foreign" });
				expect(await callEndpoint(info.socketPath, submit)).toMatchObject({ ok: false });
				expect(await callEndpoint(info.socketPath, operate)).toMatchObject({ ok: false });
				expect(sends).toBe(1);
				expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
				expect((await readEvents(root, SID, 0)).map(event => event.kind)).not.toContain("rpc_agent_completed");
			}
			if (timing !== "before timeout") transport.emit({ type: "agent_end", commandId: "acked" });
			await callEndpoint(info.socketPath, { verb: "observe", input: {} });
			const ends = (await readEvents(root, SID, 0)).filter(event => event.kind === "rpc_agent_completed");
			expect(ends).toHaveLength(1);
			expect(await readSessionState(root, SID)).toMatchObject({
				lifecycle: "finalizing",
				promptCommandId: "acked",
				completionEventId: ends[0]?.eventId,
			});
			expect(await callEndpoint(info.socketPath, operate)).toMatchObject({
				ok: true,
				state: { lifecycle: "completed" },
			});
			expect(sends).toBe(1);
			expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
		});
	}

	for (const timing of ["before ACK", "during start wait"]) {
		it(`persists an acknowledged end ${timing} without waiting for start timeout`, async () => {
			const transport = new FrameTransport();
			const end = () => transport.emit({ type: "agent_end", commandId: "c", outcome: { kind: "failed" } });
			transport.sendPrompt = async () => {
				if (timing === "before ACK") end();
				return { commandId: "c", ack: true };
			};
			const release = Promise.withResolvers<void>();
			transport.waitForAgentStart = async () => {
				if (timing === "during start wait") end();
				await release.promise;
				return null;
			};
			owner = finishingOwner(transport);
			const info = await owner.start();
			const submit = callEndpoint(info.socketPath, { verb: "submit", input: { prompt: "quick" } });
			try {
				const events = await waitForEventKind("rpc_agent_failed");
				expect(events.filter(event => event.kind === "rpc_agent_failed")).toHaveLength(1);
				expect((await readSessionState(root, SID))?.blockers).toContain("prompt-terminal-failed");
			} finally {
				release.resolve();
				await submit;
			}
		});
	}

	it.each([false, true])("resumes a validated completion without resending the goal (restart=%p)", async restart => {
		const transport = new FrameTransport();
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		const first = spyOn(transport, "sendPrompt");
		owner = finishingOwner(transport);
		let { socketPath } = await owner.start();
		expect(await callEndpoint(socketPath, { verb: "submit", input: { prompt: "goal" } })).toMatchObject({ ok: true });
		transport.emit({ type: "agent_end", commandId: "c" });
		await waitForEventKind("rpc_agent_completed");
		expect(await callEndpoint(socketPath, { verb: "validate", input: {} })).toMatchObject({ ok: true });
		expect(await readReceiptIndex(root, SID, "validation")).toHaveLength(1);
		const next = new FrameTransport();
		const resent = spyOn(next, "sendPrompt");
		if (restart) {
			await owner.stop();
			owner = finishingOwner(next);
			({ socketPath } = await owner.start());
		}
		const result = await callEndpoint(socketPath, { verb: "operate", input: { goal: "goal", maxIterations: 0 } });
		expect(first).toHaveBeenCalledTimes(1);
		expect(resent).not.toHaveBeenCalled();
		expect(result).toMatchObject({ ok: true, state: { lifecycle: "completed" } });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
	});

	it("does not certify a started command until its successful end", async () => {
		const transport = new FrameTransport();
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		owner = finishingOwner(transport);
		const { socketPath } = await owner.start();
		expect(await callEndpoint(socketPath, { verb: "submit", input: { prompt: "goal" } })).toMatchObject({ ok: true });
		expect(await callEndpoint(socketPath, { verb: "finalize", input: {} })).toMatchObject({
			ok: false,
			state: { lifecycle: "observing" },
			evidence: { reason: "prompt-terminal-pending" },
		});
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
		transport.emit({ type: "agent_end", commandId: "c", outcome: { kind: "failed" } });
		await waitForEventKind("rpc_agent_failed");
		expect((await readSessionState(root, SID))?.blockers).toContain("prompt-terminal-failed");
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
	});

	it("does not commit a completion receipt after a concurrent prompt failure", async () => {
		const transport = new FrameTransport();
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			validationCommands: [{ name: "test", command: "bun test" }],
			finalizeChecks: {
				...passingChecks,
				async resolveCommit() {
					// Admit the command after finalize preflight to exercise the receipt fence.
					await bindTurn("c");
					transport.emit({ type: "agent_end", commandId: "c", outcome: { kind: "failed" } });
					await waitForEventKind("rpc_agent_failed");
					return "abc123";
				},
			},
		});
		const info = await owner.start();
		const result = await callEndpoint(info.socketPath, { verb: "finalize", input: {} });
		expect((await readSessionState(root, SID))?.blockers).toContain("prompt-terminal-failed");
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
		expect(result).toMatchObject({ ok: false });
	});

	for (const failed of [false, true]) {
		it(`preserves the first ${failed ? "failure" : "completion"} after validation starts`, async () => {
			const transport = new FrameTransport();
			transport.waitForAgentStart = async () => ({ cursor: 1 });
			owner = new RuntimeOwner({ root, sessionId: SID, transport });
			const { socketPath } = await owner.start();
			expect(await callEndpoint(socketPath, { verb: "submit", input: { prompt: "run" } })).toMatchObject({
				ok: true,
			});
			expect(await callEndpoint(socketPath, { verb: "validate", input: {} })).toMatchObject({
				state: { lifecycle: "validating" },
			});
			transport.emit({ type: "agent_end", commandId: "c", ...(failed ? { outcome: { kind: "failed" } } : {}) });
			await callEndpoint(socketPath, { verb: "observe", input: {} });
			const stored = await readSessionState(root, SID);
			if (failed) expect(stored?.blockers).toContain("prompt-terminal-failed");
			else expect(stored?.lifecycle).toBe("finalizing");
			const ends = (await readEvents(root, SID, 0)).filter(
				e => e.kind === (failed ? "rpc_agent_failed" : "rpc_agent_completed"),
			);
			expect(ends).toHaveLength(1);
			if (!failed) expect(stored?.completionEventId).toBe(ends[0]?.eventId);
		});
	}

	it("drains a queued prompt failure before writing receipts", async () => {
		const transport = new FrameTransport();
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			validationCommands: [{ name: "test", command: "bun test" }],
			framePersistence: {
				async appendEvent(dir, sid, event) {
					if (event.kind === "rpc_tool_started") {
						writing.resolve();
						await release.promise;
					}
					await storage.appendEvent(dir, sid, event);
				},
			},
			finalizeChecks: {
				...passingChecks,
				async resolveCommit() {
					await bindTurn("c");
					transport.emit({ type: "tool_execution_start", toolName: "read", toolCallId: "held" });
					transport.emit({ type: "agent_end", commandId: "c", outcome: { kind: "failed" } });
					return "abc123";
				},
			},
		});
		const info = await owner.start();
		const result = callEndpoint(info.socketPath, { verb: "finalize", input: {} });
		try {
			await Promise.race([writing.promise, result]);
			await Promise.race([result, flush()]);
			expect(await readReceiptIndex(root, SID, "validation")).toHaveLength(0);
		} finally {
			release.resolve();
			await result;
		}
		expect(await result).toMatchObject({ ok: false });
		expect((await readSessionState(root, SID))?.blockers).toContain("prompt-terminal-failed");
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
	});

	it("records the ACK before waiting for start and never finalizes a preflight failure", async () => {
		const transport = new FrameTransport();
		const send = spyOn(transport, "sendPrompt");
		let waiting: SessionState | null | undefined;
		transport.waitForAgentStart = async () => {
			waiting = await readSessionState(root, SID);
			transport.emit({ type: "agent_end", commandId: "c", outcome: { kind: "failed", phase: "pre_start" } });
			return null;
		};
		owner = finishingOwner(transport);
		const info = await owner.start();
		const request = { verb: "operate", input: { goal: "finish", maxIterations: 2 } } as const;
		expect(await callEndpoint(info.socketPath, request)).toMatchObject({ ok: false });
		expect(waiting).toMatchObject({ lifecycle: "submitted", promptCommandId: "c" });
		transport.emit({ type: "agent_end", commandId: "c" });
		expect(await callEndpoint(info.socketPath, request)).toMatchObject({
			ok: false,
			state: { lifecycle: "blocked" },
		});
		expect(send).toHaveBeenCalledTimes(1);
		expect((await readEvents(root, SID, 0)).map(event => event.kind)).not.toContain("rpc_agent_completed");
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
	});

	for (const history of ["dead lease", "published handles", "pending dispatch", "prompt digest"]) {
		it(`never infers legacy idle on repeated restore with ${history} and no events`, async () => {
			const state = seed(root);
			state.lifecycle = "started";
			delete state.promptCommandId;
			const { events } = storage.sessionPaths(root, SID);

			if (history === "dead lease") {
				await acquireLease(root, SID, {
					ownerId: "dead",
					pid: 2_147_483_646,
					endpoint: { kind: "unix-socket", path: path.join(root, "dead.sock") },
					eventsPath: events,
					ttlMs: 30_000,
				});
			}
			if (history === "published handles") state.handle.processHandle.ownerId = "dead";
			if (history === "pending dispatch") state.promptDispatchPending = true;
			if (history === "prompt digest") state.promptDigest = "prior";
			await writeSessionState(root, state);
			for (let attempt = 0; attempt < 2; attempt++) {
				const transport = new FrameTransport();
				const send = spyOn(transport, "sendPrompt");
				owner = finishingOwner(transport);
				const { socketPath } = await owner.start({ restore: true, tmuxSessionName: null });
				expect(await callEndpoint(socketPath, { verb: "submit", input: { prompt: "again" } })).toMatchObject({
					ok: false,
					evidence: { reason: "prompt-identity-unknown" },
				});
				expect(send).not.toHaveBeenCalled();
				expect((await readSessionState(root, SID))?.promptCommandId).toBeUndefined();
				await owner.stop();
			}
		});
	}

	for (const initialVerb of ["submit", "operate"]) {
		it(`fences both owners when ${initialVerb} loses the SDK response after dispatch`, async () => {
			const transport = new FrameTransport();
			let sends = 0;
			transport.sendPrompt = async () => {
				expect((await readSessionState(root, SID))?.promptDispatchPending).toBe(true);
				sends++;
				throw new Error("missing SDK response");
			};
			owner = finishingOwner(transport);
			const first = await owner.start();
			const input = { goal: "finish", prompt: "finish", maxIterations: 1 };
			expect(await callEndpoint(first.socketPath, { verb: initialVerb, input })).toMatchObject({ ok: false });
			expect(sends).toBe(1);

			async function assertFenced(socketPath: string) {
				const reason = "prompt-identity-unknown";
				expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({
					evidence: { observation: { readyForSubmit: false, submitUnavailableReason: reason } },
				});
				for (const verb of ["submit", "operate", "validate", "finalize"]) {
					const result = await callEndpoint(socketPath, { verb, input });
					expect(result).toMatchObject({ ok: false, evidence: { reason } });
				}
				expect((await readSessionState(root, SID))?.promptDispatchPending).toBe(true);
			}

			await assertFenced(first.socketPath);
			expect(sends).toBe(1);
			await owner.stop();
			const restarted = new FrameTransport();
			const retry = spyOn(restarted, "sendPrompt");
			owner = finishingOwner(restarted);
			await assertFenced((await owner.start()).socketPath);
			expect(retry).not.toHaveBeenCalled();
			expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
		});
	}

	for (const verb of ["submit", "operate"]) {
		for (const restart of [false, true]) {
			it(`keeps the session usable after a refused ${verb}${restart ? " and a restart" : ""}`, async () => {
				const transport = new FrameTransport();
				let marked: true | undefined;
				transport.sendPrompt = async () => {
					marked = (await readSessionState(root, SID))?.promptDispatchPending;
					throw new PromptNotAdmittedError(new Error("prompt refused"));
				};
				owner = finishingOwner(transport);
				let { socketPath } = await owner.start();
				const input = { goal: "finish", prompt: "finish", maxIterations: 0 };
				expect(await callEndpoint(socketPath, { verb, input })).toMatchObject({ ok: false });
				expect(marked).toBe(true);
				expect((await readSessionState(root, SID))?.promptDispatchPending).toBeUndefined();

				let next = transport;
				if (restart) {
					await owner.stop();
					next = new FrameTransport();
					owner = finishingOwner(next);
					({ socketPath } = await owner.start());
				}
				expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({
					evidence: { observation: { readyForSubmit: true } },
					nextAllowedActions: expect.arrayContaining(
						["submit", "recover", "finalize"].map(action => ({ verb: action, available: true })),
					),
				});
				next.sendPrompt = async () => ({ commandId: "retry", ack: true });
				next.waitForAgentStart = async () => ({ cursor: 1 });
				expect(await callEndpoint(socketPath, { verb: "submit", input })).toMatchObject({
					evidence: { accepted: true, commandId: "retry" },
				});
			});
		}
	}

	it("does not dispatch when the pre-dispatch marker cannot be persisted", async () => {
		const transport = new FrameTransport();
		const send = spyOn(transport, "sendPrompt");
		const write = storage.writeSessionState;
		let failedMarker = false;
		const persist = spyOn(storage, "writeSessionState").mockImplementation(async (dir, state) => {
			if (state.promptDispatchPending === true) {
				failedMarker = true;
				throw new Error("injected dispatch marker write failure");
			}
			await write(dir, state);
		});
		try {
			owner = finishingOwner(transport);
			const { socketPath } = await owner.start();
			const result = await callEndpoint(socketPath, { verb: "submit", input: { prompt: "finish" } });
			expect(failedMarker).toBe(true);
			expect(send).not.toHaveBeenCalled();
			expect(result).toMatchObject({ ok: false });
		} finally {
			persist.mockRestore();
		}
	});

	it("does not reinject an ACKed operate when neither start nor end arrives", async () => {
		const transport = new FrameTransport();
		const send = spyOn(transport, "sendPrompt");
		owner = finishingOwner(transport);
		const info = await owner.start();
		const input = { goal: "finish", maxIterations: 3 };
		expect(await callEndpoint(info.socketPath, { verb: "operate", input })).toMatchObject({ ok: false });
		expect(send).toHaveBeenCalledTimes(1);
		const acknowledged = await readSessionState(root, SID);
		expect(acknowledged?.promptCommandId).toBe("c");
		expect(acknowledged?.promptDispatchPending).not.toBe(true);
		await owner.stop();
		const restarted = new FrameTransport();
		const retry = spyOn(restarted, "sendPrompt");
		owner = finishingOwner(restarted);
		const next = await owner.start();
		expect(await callEndpoint(next.socketPath, { verb: "operate", input })).toMatchObject({ ok: false });
		expect(retry).not.toHaveBeenCalled();
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
	});

	it("does not bind an early or late terminal for a command without ACK", async () => {
		const transport = new FrameTransport();
		transport.sendPrompt = async () => {
			transport.emit({ type: "agent_end", commandId: "rejected" });
			return { commandId: "rejected", ack: false };
		};
		owner = finishingOwner(transport);
		const info = await owner.start();
		const submit = await callEndpoint(info.socketPath, { verb: "submit", input: { prompt: "finish" } });
		expect(submit).toMatchObject({ ok: false, evidence: { accepted: false } });
		expect((await readSessionState(root, SID))?.promptDispatchPending).not.toBe(true);
		transport.emit({ type: "agent_end", commandId: "rejected" });
		await callEndpoint(info.socketPath, { verb: "observe", input: {} });
		expect((await readSessionState(root, SID))?.promptCommandId).toBeFalsy();
		expect((await readEvents(root, SID, 0)).map(event => event.kind)).not.toContain("rpc_agent_completed");
		await owner.stop();
		const restarted = new FrameTransport();
		owner = finishingOwner(restarted);
		const next = await owner.start();
		const send = spyOn(restarted, "sendPrompt").mockResolvedValue({ commandId: "retry", ack: true });
		await callEndpoint(next.socketPath, { verb: "operate", input: { goal: "finish", maxIterations: 0 } });
		expect(send).toHaveBeenCalledTimes(1);
		expect((await readSessionState(root, SID))?.promptCommandId).toBe("retry");
	});

	it("classifies a new zero-budget turn that finishes before ACK without submitting twice", async () => {
		const transport = new FrameTransport();
		let sends = 0;
		transport.sendPrompt = async () => {
			sends++;
			transport.emit({ type: "agent_start", commandId: "c" });
			transport.emit({ type: "agent_end", commandId: "c" });
			return { commandId: "c", ack: true };
		};
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		owner = finishingOwner(transport);
		const info = await owner.start();
		const input = { goal: "quick", maxIterations: 0 };
		const result = await callEndpoint(info.socketPath, { verb: "operate", input });
		expect(result).toMatchObject({
			ok: true,
			state: { lifecycle: "completed" },
			evidence: { operate: { iterations: 1 } },
		});
		await callEndpoint(info.socketPath, { verb: "operate", input });
		expect(sends).toBe(1);
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
	});

	it("retains the admitted command through restart until its own end arrives", async () => {
		const transport = new FrameTransport();
		transport.sendPrompt = async () => {
			transport.emit({ type: "agent_start", commandId: "c" });
			return { commandId: "c", ack: true };
		};
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		owner = finishingOwner(transport);
		const first = await owner.start();
		const input = { goal: "finish", maxIterations: 0 };
		await callEndpoint(first.socketPath, { verb: "operate", input });
		await owner.stop();
		const restarted = new FrameTransport();
		owner = finishingOwner(restarted);
		const next = await owner.start();
		restarted.emit({ type: "agent_end" });
		restarted.emit({ type: "agent_end", commandId: "other" });
		const obs = await callEndpoint(next.socketPath, { verb: "observe", input: {} });
		expect(obs).toMatchObject({ state: { lifecycle: "observing" } });
		restarted.emit({ type: "agent_end", commandId: "c" });
		const different = await callEndpoint(next.socketPath, {
			verb: "operate",
			input: { ...input, goal: "different goal" },
		});
		expect(different).toMatchObject({ ok: false });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
		const retry = await callEndpoint(next.socketPath, { verb: "operate", input });
		expect(retry).toMatchObject({ ok: true, state: { lifecycle: "completed" } });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
	});

	it.each([false, true])("keeps a bound completion after uncertain validation (restart=%s)", async restart => {
		const transport = new FrameTransport();
		const send = spyOn(transport, "sendPrompt");
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		let uncertain = true;
		owner = finishingOwner(transport, {
			...passingChecks,
			async runValidation(spec, signal) {
				if (uncertain) throw new ValidationObservationUncertainError(spec.command, root);
				return passingChecks.runValidation(spec, signal);
			},
		});
		let info = await owner.start();
		const input = { goal: "finish", maxIterations: 0 };
		await callEndpoint(info.socketPath, { verb: "operate", input });
		transport.emit({ type: "agent_end", commandId: "c" });
		await waitForEventKind("rpc_agent_completed");
		const completion = (await readSessionState(root, SID))?.completionEventId;
		expect(completion).toBeTruthy();
		expect(await callEndpoint(info.socketPath, { verb: "validate", input: {} })).toMatchObject({
			ok: false,
			evidence: { uncertain: true },
		});
		uncertain = false;
		if (restart) {
			await owner.stop();
			const next = new FrameTransport();
			next.sendPrompt = send;
			owner = finishingOwner(next);
			info = await owner.start();
		}
		const result = await callEndpoint(info.socketPath, { verb: "operate", input });
		expect(send).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ ok: true, state: { lifecycle: "completed" } });
		expect(await readSessionState(root, SID)).toMatchObject({ completionEventId: completion, blockers: [] });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
	});

	it.each([
		["blocked", "human-check-required"],
		["blocked", "fallback-codex-exec-requested"],
		["blocked", "invalid-vanish-receipt"],
		["finalizing", "fallback-codex-exec-requested"],
	] as const)("does not turn a %s %s hold into a validation retry on restore", async (lifecycle, blocker) => {
		await bindTurn("prior");
		const transport = new FrameTransport();
		owner = finishingOwner(transport);
		await owner.start();
		transport.emit({ type: "agent_end", commandId: "prior" });
		await owner.stop();
		const state = await readSessionState(root, SID);
		if (!state?.completionEventId) throw new Error("missing fixture completion");
		await writeSessionState(root, { ...state, lifecycle, blockers: [blocker] });
		const next = new FrameTransport();
		const send = spyOn(next, "sendPrompt");
		owner = finishingOwner(next);
		const { socketPath } = await owner.start({ restore: true, tmuxSessionName: null });
		expect(
			await callEndpoint(socketPath, { verb: "operate", input: { goal: "finish", maxIterations: 0 } }),
		).toMatchObject({ ok: false });
		expect(send).not.toHaveBeenCalled();
		expect(await readSessionState(root, SID)).toMatchObject({
			lifecycle,
			blockers: [blocker],
		});
	});

	for (const proof of ["matching", "missing", "mismatched", "failed", "missing artifact"]) {
		it(`restores a legacy validation block with ${proof} completion evidence`, async () => {
			await bindTurn("prior");
			const transport = new FrameTransport();
			owner = finishingOwner(transport);
			await owner.start();
			transport.emit({ type: "agent_end", commandId: "prior" });
			await owner.stop();
			const state = await readSessionState(root, SID);
			if (!state?.completionEventId) throw new Error("missing fixture completion");
			state.lifecycle = "blocked";
			state.blockers = proof === "missing artifact" ? ["missing-pr-or-issue"] : ["validation-unknown:tests"];
			if (proof === "missing") state.completionEventId = "unwritten";
			if (proof === "mismatched") state.promptCommandId = "other";
			if (proof === "failed") state.blockers.push("prompt-terminal-failed");
			await writeSessionState(root, state);

			const restarted = new FrameTransport();
			const send = spyOn(restarted, "sendPrompt");
			owner = finishingOwner(restarted);
			const { socketPath } = await owner.start({ restore: true, tmuxSessionName: null });
			const input = { goal: "finish", maxIterations: 0 };
			const submit = await callEndpoint(socketPath, { verb: "submit", input: { prompt: "finish" } });
			expect(submit).toMatchObject({ ok: false });
			const result = await callEndpoint(socketPath, { verb: "operate", input });
			const verified = proof === "matching" || proof === "missing artifact";
			if (verified) {
				expect(result).toMatchObject({ ok: true, state: { lifecycle: "completed", blockers: [] } });
			} else {
				expect(result).toMatchObject({ ok: false });
				expect(await callEndpoint(socketPath, { verb: "finalize", input: {} })).toMatchObject({ ok: false });
			}
			expect(send).not.toHaveBeenCalled();
			expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(verified ? 1 : 0);
		});
	}

	it.each([
		["blocked", ["validation-unknown:test"]],
		["validating", []],
	] as const)("restores a %s completion written by an older owner without resending", async (lifecycle, blockers) => {
		const transport = new FrameTransport();
		const send = spyOn(transport, "sendPrompt");
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		owner = finishingOwner(transport);
		let info = await owner.start();
		const input = { goal: "finish", maxIterations: 0 };
		await callEndpoint(info.socketPath, { verb: "operate", input });
		transport.emit({ type: "agent_end", commandId: "c" });
		await waitForEventKind("rpc_agent_completed");
		await owner.stop();
		const old = await readSessionState(root, SID);
		if (!old?.completionEventId) throw new Error("missing completion");
		await writeSessionState(root, { ...old, lifecycle, blockers: [...blockers] });

		const next = new FrameTransport();
		next.sendPrompt = send;
		owner = finishingOwner(next);
		info = await owner.start();
		expect(await readSessionState(root, SID)).toMatchObject({ lifecycle: "finalizing", blockers });
		const other = await callEndpoint(info.socketPath, { verb: "operate", input: { ...input, goal: "other" } });
		expect(other).toMatchObject({ ok: false });
		const result = await callEndpoint(info.socketPath, { verb: "operate", input });
		expect(send).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ ok: true, state: { lifecycle: "completed" } });
		expect(await readSessionState(root, SID)).toMatchObject({
			completionEventId: old.completionEventId,
			blockers: [],
		});
		await callEndpoint(info.socketPath, { verb: "operate", input });
		expect(send).toHaveBeenCalledTimes(1);
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
	});
	it("resumes a matching durable completion after restart without resubmission", async () => {
		const transport = new FrameTransport();
		owner = finishingOwner(transport);
		await bindTurn("durable");
		await owner.start();
		transport.emit({ type: "agent_end", commandId: "durable" });
		await owner.stop();
		const restarted = new FrameTransport();
		restarted.sendPrompt = async () => {
			throw new Error("unexpected submission");
		};
		owner = finishingOwner(restarted);
		const info = await owner.start();
		const result = await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "finish", maxIterations: 0 },
		});
		expect(result).toMatchObject({ ok: true, state: { lifecycle: "completed" } });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
	});

	for (const history of [
		"verified",
		"validated",
		"validated then restarted",
		"legacy validating",
		"direct legacy validating",
		"legacy validating then recover",
		"direct legacy validating then recover",
		"legacy validating then late ACK",
		"direct legacy validating then late ACK",
		"legacy validating retry checks",
		"direct legacy validating retry checks",
		"late ACK retry checks",
		"direct late ACK retry checks",
		"late ACK retry checks uncertain lost proof",
		"direct late ACK retry checks uncertain lost proof",
		"legacy validating then late ACK before validated",
		"direct legacy validating then late ACK before validated",
		"legacy validating then late ACK before validated without validated",
		"late ACK retry checks lost proof",
		"direct late ACK retry checks lost proof",
		"legacy validating without validated",
		"direct legacy validating without validated",
		"legacy validating no SDK success",
		"legacy validating different goal",
		"late ACK",
		"direct late ACK",
		"direct missing late ACK",
		"no owner acceptance",
		"duplicate late ACK",
		"other writer late ACK",
		"direct other writer late ACK",
		"late ACK no SDK success",
		"late ACK different goal",
		"recovered",
		"direct recovered",
		"recovered no SDK success",
		"direct verified",
		"direct cancelled",
		"direct no SDK success",
		"direct disconnect during validation",
		"multiple turns",
		"newer host",
		"turn before agent start",
		"disconnect during validation",
		"new command during validation",
		"turn before acceptance",
		"submit with start cursor",
		"submit without start cursor",
		"different goal",
		"operate_started",
		"rpc_turn_started",
		"cancelled",
		"maintenance",
		"no SDK success",
		"replay gap",
		"missing",
		"uncertain missing",
		"direct uncertain missing",
		"command-bound",
		"error",
		"aborted",
		"rpc_agent_started",
		"prompt_accepted",
		"rpc_agent_failed",
		"rpc_agent_completed",
	]) {
		it(`resumes legacy completion only with unambiguous completion evidence (${history})`, async () => {
			owner = finishingOwner(new FrameTransport());
			await owner.start();
			await owner.stop();
			const [started] = await readEvents(root, SID, 0);
			if (started?.kind !== "owner_started") throw new Error("missing original owner event");
			let cursor = started.cursor;
			const state = seed(root);
			delete state.promptCommandId;
			const append = (
				kind: string,
				evidence: EventEnvelope["evidence"],
				severity: EventEnvelope["severity"] = "info",
			) => {
				cursor++;
				return storage.appendEvent(root, SID, {
					...started,
					writer:
						kind === "prompt_accepted" && history.includes("other writer late ACK")
							? { ...started.writer, ownerId: "other" }
							: started.writer,
					eventId: `legacy-${cursor}`,
					cursor,
					createdAt: state.updatedAt,
					state: { ...started.state, lifecycle: state.lifecycle },
					kind,
					evidence,
					severity,
				});
			};
			const rpc = (type: string, fields: Record<string, unknown> = {}) => {
				const event = { type, sessionId: SID, ...fields };
				const mapped = observeAgentWireFrame({ type: "event", payload: { event_type: type, event } });
				if (!mapped) throw new Error(`missing observation for ${type}`);
				const evidence = { ...mapped.evidence, signal: mapped.signal };
				if (type === "agent_end" && history === "command-bound") Object.assign(evidence, { commandId: "foreign" });
				return append(mapped.kind, evidence, mapped.severity);
			};
			const accepted = () =>
				append("prompt_accepted", {
					reason: "protocol-ack-single-flight",
					...(history === "submit with start cursor" ? { agentStartCursor: 1 } : {}),
				});
			const submitted = history.startsWith("submit ");
			if (!submitted) await append("operate_started", { goal: "finish" });
			if (history === "turn before agent start") await rpc("turn_start");
			await rpc("agent_start", { commandId: "original" });
			if (history === "turn before acceptance") await rpc("turn_start");
			const lateAck = history.includes("late ACK");
			if (!lateAck && history !== "no owner acceptance") await accepted();
			if (!history.startsWith("turn before")) await rpc("turn_start");
			if (history === "multiple turns") await rpc("turn_start");
			// The old owner persisted finalizing before appending the commandless agent_end.
			state.lifecycle = "finalizing";
			await writeSessionState(root, state);
			const outcome = history.endsWith("cancelled")
				? { kind: "stopped", reason: "cancelled", provenance: "client_cancel" }
				: { kind: "stopped", reason: "end_turn", provenance: "agent" };
			const end = history === "maintenance" ? {} : { commandId: "original", outcome };
			if (history === "error" || history === "aborted") await rpc("agent_end", { stopReason: history });
			else if (!history.endsWith("missing")) await rpc("agent_end", end);
			// Legacy operate could record the protocol ACK after the original command had already ended.
			if (lateAck && !history.endsWith("missing late ACK") && !history.includes("then late ACK")) await accepted();
			if (history === "duplicate late ACK") await accepted();
			// Legacy validate persisted validating before emitting its event, without a command binding.
			if (history.includes("legacy validating")) {
				state.lifecycle = "validating";
				await writeSessionState(root, state);
				if (history.includes("before validated")) await accepted();
				if (!history.endsWith("without validated")) await append("validated", { count: 1 });
				if (history.endsWith("then recover")) await append("recover_classified", { classification: "continue" });
				if (history.endsWith("then late ACK")) await accepted();
			}
			if (history === "operate_started") await append("operate_started", { goal: "later" });
			if (history === "prompt_accepted") await accepted();
			if (history === "rpc_agent_started") await rpc("agent_start");
			if (history === "rpc_turn_started") await rpc("turn_start");
			if (history === "rpc_agent_failed") await rpc("agent_failed");
			if (history === "rpc_agent_completed") await rpc("agent_end", end);
			// The legacy mapper drops the SDK outcome, even for cancellation and maintenance.
			const restarted = new FrameTransport();
			restarted.initialReplay = ["multiple turns", "newer host", "replay gap"].includes(history)
				? "gap"
				: "complete";
			if (history === "multiple turns") restarted.legacyReplayGeneration = Date.parse(started.createdAt) - 1;
			if (history === "newer host") restarted.legacyReplayGeneration = Date.parse(started.createdAt) + 1;
			if (!["cancelled", "maintenance", "no SDK success"].some(reason => history.endsWith(reason))) {
				restarted.legacyCompletedCommandId = "original";
			}
			const send = spyOn(restarted, "sendPrompt");
			let failChecks = history.includes("retry checks");
			let uncertain = false;
			owner = finishingOwner(restarted, {
				...passingChecks,
				async runValidation(spec, signal) {
					if (uncertain) throw new ValidationObservationUncertainError(spec.command, root);
					return passingChecks.runValidation(spec, signal);
				},
				async prOrIssue() {
					if (failChecks) return { prUrl: null, issueArtifact: null };
					if (history.endsWith("disconnect during validation")) {
						restarted.live = false;
						restarted.legacyCompletedCommandId = undefined;
					} else if (history === "new command during validation") {
						restarted.emit({ type: "agent_start", commandId: "later" });
						restarted.legacyCompletedCommandId = undefined;
					}
					return passingChecks.prOrIssue();
				},
			});
			let info = await owner.start();
			if (history.includes("recovered")) {
				expect(await callEndpoint(info.socketPath, { verb: "recover", input: {} })).toMatchObject({
					ok: true,
					state: { lifecycle: "finalizing" },
				});
				expect((await readEvents(root, SID, 0)).at(-1)?.kind).toBe("recover_classified");
			}
			if (history.startsWith("validated")) {
				expect(await callEndpoint(info.socketPath, { verb: "validate", input: {} })).toMatchObject({ ok: true });
				if (history === "validated then restarted") {
					await owner.stop();
					const next = new FrameTransport();
					next.initialReplay = "complete";
					next.legacyCompletedCommandId = "original";
					next.sendPrompt = restarted.sendPrompt;
					owner = finishingOwner(next);
					info = await owner.start();
				}
			}
			const direct = history.startsWith("direct ");
			if (failChecks) {
				const first = await callEndpoint(info.socketPath, {
					verb: direct ? "finalize" : "operate",
					input: direct ? {} : { goal: "finish", maxIterations: 1 },
				});
				expect(first).toMatchObject({ ok: false });
				expect((await readSessionState(root, SID))?.blockers).toContain("missing-pr-or-issue");
				expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
				expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
				failChecks = false;
			}
			if (history.includes("uncertain")) {
				uncertain = true;
				expect(await callEndpoint(info.socketPath, { verb: "validate", input: {} })).toMatchObject({
					ok: false,
					evidence: { uncertain: true },
				});
				uncertain = false;
				expect((await readSessionState(root, SID))?.blockers).toContain("validation-unknown:test");
				expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
			}
			if (history.endsWith("lost proof")) restarted.legacyCompletedCommandId = undefined;
			const differentGoal = history.endsWith("different goal");
			const result = await callEndpoint(info.socketPath, {
				verb: direct ? "finalize" : "operate",
				input: direct ? {} : { goal: differentGoal ? "other" : "finish", maxIterations: 1 },
			});
			expect(send).not.toHaveBeenCalled();
			if (history.endsWith("during validation")) {
				expect(restarted.legacyCompletedCommandId).toBeUndefined();
				expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
			}
			if (
				[
					"verified",
					"validated",
					"validated then restarted",
					"legacy validating",
					"direct legacy validating",
					"legacy validating then recover",
					"direct legacy validating then recover",
					"legacy validating then late ACK",
					"direct legacy validating then late ACK",
					"legacy validating then late ACK before validated",
					"direct legacy validating then late ACK before validated",
					"legacy validating retry checks",
					"direct legacy validating retry checks",
					"late ACK retry checks",
					"direct late ACK retry checks",
					"late ACK",
					"direct late ACK",
					"recovered",
					"direct recovered",
					"direct verified",
					"multiple turns",
					"turn before agent start",
					"turn before acceptance",
					"submit with start cursor",
				].includes(history)
			) {
				expect(result).toMatchObject({ ok: true, state: { lifecycle: "completed" } });
				const kinds = (await readEvents(root, SID, 0)).map(event => event.kind);
				expect(kinds.filter(kind => kind === "operate_started")).toHaveLength(submitted ? 0 : 1);
				expect(kinds.includes("operate_resumed")).toBe(!direct);
				expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
			} else {
				if (differentGoal) {
					expect(result).toMatchObject({ ok: false, evidence: { reason: "prompt-goal-mismatch" } });
				} else if (history.includes("legacy validating")) {
					expect(result).toMatchObject({ ok: false, evidence: { reason: "prompt-identity-unknown" } });
					expect((await readSessionState(root, SID))?.lifecycle).toBe("validating");
				} else {
					expect(result).toMatchObject({ ok: false, error: "frame-persistence-failed" });
				}
				expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
			}
		});
	}

	it.each([
		"absent",
		"different",
	])("rejects inherited finalizing with a durable event but %s command binding", async binding => {
		await bindTurn("prior");
		const transport = new FrameTransport();
		owner = finishingOwner(transport);
		await owner.start();
		transport.emit({ type: "agent_end", commandId: "prior" });
		await owner.stop();
		const state = await readSessionState(root, SID);
		if (!state?.completionEventId) throw new Error("missing fixture completion");
		expect(await readEvents(root, SID, 0)).toContainEqual(
			expect.objectContaining({ eventId: state.completionEventId, kind: "rpc_agent_completed" }),
		);
		if (binding === "absent") delete state.promptCommandId;
		else state.promptCommandId = "different";
		await writeSessionState(root, state);
		const restarted = new FrameTransport();
		const send = spyOn(restarted, "sendPrompt");
		owner = finishingOwner(restarted);
		const info = await owner.start();
		const result = await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "finish", maxIterations: 1 },
		});
		expect(result).toMatchObject({ ok: false });
		expect(send).not.toHaveBeenCalled();
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
	});

	it.each([
		"operate",
		"finalize",
	] as const)("does not credit an unrelated terminal to inherited unmarked finalizing state via %s", async verb => {
		await writeSessionState(root, { ...seed(root), lifecycle: "finalizing" });
		const transport = new FrameTransport();
		owner = finishingOwner(transport);
		const info = await owner.start();
		transport.emit({ type: "agent_end" });
		const input = verb === "operate" ? { goal: "finish", maxIterations: 0 } : {};
		const result = await callEndpoint(info.socketPath, { verb, input });
		expect(result).toMatchObject({ ok: false, error: "frame-persistence-failed" });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
	});

	it("keeps finalizing when the last observation races a terminal frame", async () => {
		const transport = new FrameTransport();
		let reads = 0;
		transport.getState = async () => {
			if (++reads === 2) transport.emit({ type: "agent_end", commandId: "c" });
			return { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
		};
		transport.waitForAgentStart = async () => ({ cursor: 1 });
		owner = finishingOwner(transport);
		const info = await owner.start();
		const result = await callEndpoint(info.socketPath, { verb: "operate", input: { goal: "new", maxIterations: 1 } });
		expect(result).toMatchObject({ ok: false, state: { lifecycle: "finalizing" } });
		expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
	});

	it("does not finalize an active turn from a sticky prior completion", async () => {
		const transport = new FrameTransport();
		owner = finishingOwner(transport);
		const info = await owner.start();
		await bindTurn("prior");
		transport.emit({ type: "agent_end", commandId: "prior" });
		expect(obsOf(await callEndpoint(info.socketPath, { verb: "observe", input: {} })).observedSignals).toContain(
			"completed",
		);
		await writeSessionState(root, seed(root));
		transport.sendPrompt = async () => {
			transport.emit({ type: "agent_start" });
			return { commandId: "c", ack: true };
		};
		transport.waitForAgentStart = async () => ({ cursor: transport.cursor });
		const result = await callEndpoint(info.socketPath, { verb: "operate", input: { goal: "new", maxIterations: 1 } });
		expect(result).toMatchObject({ ok: false, state: { lifecycle: "observing" } });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
	});

	for (const failureKind of ["rpc_agent_end_pending", "rpc_agent_completed", "previous-preflight"]) {
		it(`stops operate when a completed turn cannot append ${failureKind}`, async () => {
			const transport = new FrameTransport();
			const preflight = failureKind === "previous-preflight";
			if (preflight) {
				await writeSessionState(root, { ...seed(root), promptCommandId: "c" });
				transport.getState = async () => {
					transport.emit({ type: "agent_end", commandId: "c" });
					throw new Error("preflight failed");
				};
			}
			transport.sendPrompt = async () => {
				transport.emit({ type: "agent_start", commandId: "c" });
				transport.emit({ type: "agent_end", commandId: "c" });
				return { commandId: "c", ack: true };
			};
			transport.waitForAgentStart = async () => ({ cursor: 1 });
			owner = new RuntimeOwner({
				root,
				sessionId: SID,
				transport,
				framePersistence: {
					async appendEvent(dir, sessionId, event) {
						if (event.kind === (preflight ? "rpc_agent_end_pending" : failureKind))
							throw new Error("terminal append failed");
						await storage.appendEvent(dir, sessionId, event);
					},
				},
			});
			const info = await owner.start();
			const result = await callEndpoint(info.socketPath, { verb: "operate", input: { goal: "quick" } });
			expect(result).toMatchObject({ ok: false, error: "frame-persistence-failed" });
			expect((await readEvents(root, SID, 0)).map(event => event.kind)).not.toContain("operate_finalized");
			const interrupted = await readSessionState(root, SID);
			if (!interrupted) throw new Error("Missing interrupted state");
			interrupted.handle.mode = "review";
			await writeSessionState(root, interrupted);
			expect(await callEndpoint(info.socketPath, { verb: "validate", input: {} })).toMatchObject({ ok: false });
			await expect(owner.stop()).rejects.toThrow("terminal append failed");
			expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
			const restarted = new FrameTransport();
			restarted.sendPrompt = async () => {
				throw new Error("unexpected submission");
			};
			owner = finishingOwner(restarted);
			const next = await owner.start();
			// An unrelated terminal on the replacement owner cannot repair the missing event.
			restarted.emit({ type: "agent_end" });
			restarted.emit({ type: "agent_end", commandId: "other" });
			for (const maxIterations of [0, 1]) {
				const retry = await callEndpoint(next.socketPath, {
					verb: "operate",
					input: { goal: "quick", maxIterations },
				});
				expect(retry).toMatchObject({ ok: false, evidence: { reason: "prompt-terminal-pending" } });
			}
			expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
			expect((await readEvents(root, SID, 0)).map(event => event.kind)).not.toContain("rpc_agent_completed");
			const reserved = (await readSessionState(root, SID))?.completionEventId;
			if (!reserved) throw new Error("Missing reserved terminal ID");
			restarted.emit({ type: "agent_end", commandId: "c" });
			await callEndpoint(next.socketPath, { verb: "observe", input: {} });
			const repaired = (await readEvents(root, SID, 0)).filter(event => event.kind === "rpc_agent_completed");
			expect(repaired.map(event => event.eventId)).toEqual([reserved]);
		});
	}

	it("latches append failure as blocking observation evidence and rejects shutdown", async () => {
		const transport = new FrameTransport();
		const runtime = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			framePersistence: {
				async appendEvent() {
					throw new Error("injected frame append failure");
				},
			},
		});
		owner = runtime;
		const info = await runtime.start();
		transport.emit({ type: "agent_start" });

		const response = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, any>;
		expect(response.ok).toBe(false);
		expect(response.state.lifecycle).toBe("blocked");
		expect(response.state.blockers).toContain("frame-persistence-failed");
		expect(obsOf(response).observedSignals).toEqual(["frame-persistence-failed"]);
		expect(response.evidence.framePumpFailure.error).toContain("injected frame append failure");
		expect(response.evidence.framePumpFailure.severity).toBe("critical");
		const repeated = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, any>;
		expect(repeated.ok).toBe(false);
		expect(repeated.state.blockers).toContain("frame-persistence-failed");
		await expect(runtime.stop()).rejects.toThrow("injected frame append failure");
		owner = null;
	});

	it("retries all cleanup stages before surfacing a latched frame-pump failure", async () => {
		const transport = new FrameTransport();
		transport.closeFailures = 1;
		let serverCloseCalls = 0;
		let serverClosed = false;
		let leaseReleaseCalls = 0;
		let leaseReleased = false;
		const runtime = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			cleanupRetryMs: 0,
			cleanupRetryLimit: 4,
			controlServerFactory(socketPath, handler) {
				const server = new ControlServer(socketPath, handler);
				const close = server.close.bind(server);
				server.close = async () => {
					serverCloseCalls += 1;
					await close();
					serverClosed = true;
					if (serverCloseCalls === 1) throw new Error("injected server cleanup failure");
				};
				return server;
			},
			leaseRelease: async (...args) => {
				leaseReleaseCalls += 1;
				if (leaseReleaseCalls === 1) throw new Error("injected lease cleanup failure");
				await releaseLease(...args);
				leaseReleased = true;
			},
			framePersistence: {
				async appendEvent() {
					throw new Error("injected frame pump failure");
				},
			},
		});
		owner = runtime;
		const info = await runtime.start();
		transport.emit({ type: "agent_start" });
		const blocked = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, any>;
		expect(blocked.state.blockers).toContain("frame-persistence-failed");

		const failure = await runtime.stop().then(
			() => null,
			error => error,
		);
		expect(failure).toBeInstanceOf(AggregateError);
		const causes = (failure as AggregateError).errors.map(String).join("\n");
		expect(causes).toContain("injected frame pump failure");
		expect(causes).toContain("injected transport cleanup failure");
		expect(causes).toContain("injected server cleanup failure");
		expect(causes).toContain("injected lease cleanup failure");
		expect(transport.closed).toBe(true);
		expect(serverClosed).toBe(true);
		expect(leaseReleased).toBe(true);
		expect(transport.closeCalls).toBe(2);
		expect(serverCloseCalls).toBe(2);
		expect(leaseReleaseCalls).toBe(2);
		owner = null;
	});

	it("retries a lookalike frame-pump cleanup aggregate before surfacing the latched failure", async () => {
		const transport = new FrameTransport();
		transport.closeFailures = 1;
		transport.closeFailure = () =>
			new AggregateError(
				[new Error("injected lookalike transport cleanup failure")],
				"Runtime owner frame pump failed after verified cleanup: lookalike",
			);
		let serverCloseCalls = 0;
		let serverClosed = false;
		let leaseReleaseCalls = 0;
		let leaseReleased = false;
		const runtime = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			cleanupRetryMs: 0,
			cleanupRetryLimit: 4,
			controlServerFactory(socketPath, handler) {
				const server = new ControlServer(socketPath, handler);
				const close = server.close.bind(server);
				server.close = async () => {
					serverCloseCalls += 1;
					await close();
					serverClosed = true;
				};
				return server;
			},
			leaseRelease: async (...args) => {
				leaseReleaseCalls += 1;
				await releaseLease(...args);
				leaseReleased = true;
			},
			framePersistence: {
				async appendEvent() {
					throw new Error("injected latched frame pump failure");
				},
			},
		});
		owner = runtime;
		await runtime.start();
		transport.emit({ type: "agent_start" });
		await flush();

		const failure = await runtime.stop().then(
			() => null,
			error => error,
		);
		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as Error).message).toContain("Runtime owner frame pump failed after verified cleanup:");
		const causes = (failure as AggregateError).errors.map(String).join("\n");
		expect(causes).toContain("injected latched frame pump failure");
		expect(causes).toContain("injected lookalike transport cleanup failure");
		expect(transport.closed).toBe(true);
		expect(serverClosed).toBe(true);
		expect(leaseReleased).toBe(true);
		expect(transport.closeCalls).toBe(2);
		expect(serverCloseCalls).toBe(1);
		expect(leaseReleaseCalls).toBe(1);
		owner = null;
	});

	it("latches terminal state-write failure before emitting completion", async () => {
		const transport = new FrameTransport();
		const runtime = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			framePersistence: {
				async writeSessionState() {
					throw new Error("injected terminal state write failure");
				},
			},
		});
		owner = runtime;
		const info = await runtime.start();
		await bindTurn("write-failure");
		transport.emit({ type: "agent_end", commandId: "write-failure" });

		const response = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, any>;
		expect(response.ok).toBe(false);
		expect(response.state.lifecycle).toBe("blocked");
		expect(response.state.blockers).toContain("frame-persistence-failed");
		expect(obsOf(response).observedSignals).toEqual(["frame-persistence-failed"]);
		expect(response.evidence.framePumpFailure.error).toContain("injected terminal state write failure");
		expect(response.evidence.framePumpFailure.severity).toBe("critical");
		expect(await readEvents(root, SID, 0)).not.toContainEqual(
			expect.objectContaining({ kind: "rpc_agent_completed" }),
		);
		await expect(runtime.stop()).rejects.toThrow("injected terminal state write failure");
		owner = null;
	});

	it("rpcLive is distinct from ownerLive (RPC death does not imply dead owner)", async () => {
		const transport = new FrameTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport });
		const info = await owner.start();
		transport.live = false; // SDK transport died; owner endpoint still serving
		const res = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>;
		expect((res.state as Record<string, unknown>).ownerLive).toBe(true);
		expect(obsOf(res).rpcLive).toBe(false);
	});
});
