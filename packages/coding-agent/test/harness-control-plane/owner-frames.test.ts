import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ControlServer, callEndpoint } from "../../src/harness-control-plane/control-endpoint";
import type { FinalizeChecks } from "../../src/harness-control-plane/finalize";
import { RuntimeOwner } from "../../src/harness-control-plane/owner";
import { releaseLease } from "../../src/harness-control-plane/session-lease";
import type { HarnessSessionTransport, SessionStateSnapshot } from "../../src/harness-control-plane/session-transport";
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

/** In-process RPC that lets a test push event frames through the owner's onEventFrame path. */
class FrameTransport implements HarnessSessionTransport {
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

function finishingOwner(transport: FrameTransport): RuntimeOwner {
	return new RuntimeOwner({
		root,
		sessionId: SID,
		transport,
		finalizeChecks: passingChecks,
		validationCommands: [{ name: "test", command: "bun test" }],
	});
}

function seed(workspace: string): SessionState {
	const now = new Date().toISOString();
	return {
		schemaVersion: SESSION_SCHEMA_VERSION,
		sessionId: SID,
		lifecycle: "observing",
		harness: "gajae-code",
		handle: { sessionId: SID, harness: "gajae-code", workspace, branch: "feat/test" } as SessionHandle,
		retries: {},
		blockers: [],
		createdAt: now,
		updatedAt: now,
	};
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
		transport.emit({ type: "agent_start" });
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
		transport.emit({ type: "agent_end" });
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
			transport.emit({ type: "agent_start" });
			for (let i = 0; i < 500; i++)
				transport.emit({ type: "message_update", messageId: `m${turn}`, delta: "noise" });
			transport.emit({ type: "agent_end" });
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
			transport.emit({ type: "agent_end" });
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
			owner = finishingOwner(restarted);
			const next = await owner.start();
			restarted.emit({ type: "agent_end", commandId: "other" });
			const retry = await callEndpoint(next.socketPath, { verb: "operate", input: { ...input, maxIterations: 1 } });
			expect(retry).toMatchObject({ ok: false });
			expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
		});
	}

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
		const retry = await callEndpoint(next.socketPath, { verb: "operate", input });
		expect(retry).toMatchObject({ ok: true, state: { lifecycle: "completed" } });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
	});

	it("resumes a matching durable completion after restart without resubmission", async () => {
		const transport = new FrameTransport();
		owner = finishingOwner(transport);
		await owner.start();
		transport.emit({ type: "agent_end" });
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

	it("does not credit an unrelated terminal to inherited unmarked finalizing state", async () => {
		await writeSessionState(root, { ...seed(root), lifecycle: "finalizing" });
		const transport = new FrameTransport();
		owner = finishingOwner(transport);
		const info = await owner.start();
		transport.emit({ type: "agent_end" });
		const input = { goal: "finish", maxIterations: 0 };
		const result = await callEndpoint(info.socketPath, { verb: "operate", input });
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
		transport.emit({ type: "agent_end" });
		await callEndpoint(info.socketPath, { verb: "observe", input: {} });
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
			restarted.emit({ type: "agent_end", commandId: "c" });
			for (const maxIterations of [0, 1]) {
				const retry = await callEndpoint(next.socketPath, {
					verb: "operate",
					input: { goal: "quick", maxIterations },
				});
				expect(retry).toMatchObject({ ok: false, error: "frame-persistence-failed" });
			}
			expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
			expect((await readEvents(root, SID, 0)).map(event => event.kind)).not.toContain("rpc_agent_completed");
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
		transport.emit({ type: "agent_end" });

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
