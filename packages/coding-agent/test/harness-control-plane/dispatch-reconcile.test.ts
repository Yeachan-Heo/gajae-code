import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { callEndpoint } from "../../src/harness-control-plane/control-endpoint";
import type { FinalizeChecks } from "../../src/harness-control-plane/finalize";
import { RuntimeOwner } from "../../src/harness-control-plane/owner";
import { releaseLease } from "../../src/harness-control-plane/session-lease";
import type {
	HarnessSessionTransport,
	PromptDispatchAck,
	PromptReconciliationResult,
	SendPromptOptions,
	SessionStateSnapshot,
} from "../../src/harness-control-plane/session-transport";
import {
	readEvents,
	readReceiptIndex,
	readSessionState,
	sessionPaths,
	writeSessionState,
} from "../../src/harness-control-plane/storage";
import {
	type DispatchIntent,
	SESSION_SCHEMA_VERSION,
	type SessionHandle,
	type SessionState,
} from "../../src/harness-control-plane/types";
import { SdkClientError } from "../../src/sdk/client/client";
import { QueuedSubmissionUncertainError } from "../../src/session/internal/prompt-ingress-refusal";

class DurableHostTransport implements HarnessSessionTransport {
	cursor = 0;
	sendCalls = 0;
	reconcileCalls = 0;
	hostExecutions = 0;
	nonAdmissionError: unknown = null;
	capability = true;
	startMode: "correlated" | "uncorrelated" = "correlated";
	skipStart = false;
	echoMismatchedClientRef = false;
	emitTerminalBeforeAck = false;
	terminalOutcomeBeforeAck: Record<string, unknown> | undefined;
	reconcileHook: ((clientRef: string) => Promise<void> | void) | null = null;
	state: SessionStateSnapshot = { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
	records = new Map<string, PromptReconciliationResult>();
	starts: Array<{ cursor: number; commandId: string }> = [];
	listeners = new Set<(frame: Record<string, unknown>) => void>();
	reconnectListeners = new Set<() => void>();
	onSend: ((clientRef: string) => Promise<void> | void) | null = null;

	async getState(): Promise<SessionStateSnapshot> {
		return this.state;
	}
	eventCursor(): number {
		return this.cursor;
	}
	supportsPromptCorrelation(): boolean {
		return this.capability;
	}
	async sendPrompt(_prompt: string, options?: SendPromptOptions): Promise<PromptDispatchAck> {
		this.sendCalls += 1;
		if (this.nonAdmissionError !== null) {
			const error = this.nonAdmissionError;
			this.nonAdmissionError = null;
			throw error;
		}
		const clientRef = options?.clientRef ?? "missing-client-ref";
		if (this.onSend) await this.onSend(clientRef);
		this.hostExecutions += 1;
		const commandId = `sdk-command-${this.hostExecutions}`;
		const turnId = `turn-${this.hostExecutions}`;
		this.records.set(clientRef, { status: "in_flight", commandId, turnId });
		if (this.startMode === "correlated") {
			if (!this.skipStart) {
				this.cursor += 1;
				this.starts.push({ cursor: this.cursor, commandId });
			}
			if (this.emitTerminalBeforeAck || this.terminalOutcomeBeforeAck) {
				this.emitLifecycle("agent_end", commandId, this.terminalOutcomeBeforeAck);
				await Bun.sleep(10);
			}
		} else {
			this.emitLifecycle("agent_start");
		}
		return {
			commandId,
			turnId,
			clientRef: this.echoMismatchedClientRef ? `mismatch-${clientRef}` : clientRef,
			ack: true,
		};
	}
	async waitForAgentStart(
		afterCursor: number,
		_timeoutMs: number,
		commandId: string,
	): Promise<{ cursor: number } | null> {
		const found = this.starts.find(start => start.cursor > afterCursor && start.commandId === commandId);
		return found ? { cursor: found.cursor } : null;
	}
	async reconcilePrompt(clientRef: string): Promise<PromptReconciliationResult> {
		this.reconcileCalls += 1;
		const result = this.records.get(clientRef) ?? { status: "unknown" };
		if (this.reconcileHook) await this.reconcileHook(clientRef);
		return result;
	}
	onEventFrame(listener: (frame: Record<string, unknown>) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	onReconnect(listener: () => void): () => void {
		this.reconnectListeners.add(listener);
		return () => this.reconnectListeners.delete(listener);
	}
	triggerReconnect(): void {
		for (const listener of [...this.reconnectListeners]) listener();
	}
	emitLifecycle(
		type: "agent_start" | "agent_failed" | "agent_end",
		commandId?: string,
		outcome?: Record<string, unknown>,
	): void {
		this.cursor += 1;
		const event: Record<string, unknown> = {
			type,
			sessionId: SID,
			...(commandId ? { commandId } : {}),
			...(outcome ? { outcome } : {}),
		};
		const frame = { type: "event", payload: { event_type: type, event } };
		for (const listener of this.listeners) listener(frame);
	}
	async close(): Promise<void> {}
}

let root: string;
const SID = "dr";
let owner: RuntimeOwner | null = null;

function seedState(workspace: string): SessionState {
	const now = new Date().toISOString();
	const handle = { sessionId: SID, harness: "gajae-code", workspace, branch: "feat/x" } as SessionHandle;
	return {
		schemaVersion: SESSION_SCHEMA_VERSION,
		sessionId: SID,
		lifecycle: "started",
		promptCommandId: null,
		harness: "gajae-code",
		handle,
		retries: {},
		blockers: [],
		createdAt: now,
		updatedAt: now,
	};
}

function fullSeedHandle(workspace: string, now: string): SessionHandle {
	return {
		sessionId: SID,
		harness: "gajae-code",
		repo: workspace,
		workspace,
		branch: "feat/x",
		base: null,
		issueOrPr: null,
		processHandle: { kind: "runtime-owner", ownerId: null, pid: null },
		sdkHandle: { kind: "sdk-session-endpoint", sessionId: SID },
		ownerHandle: { leasePath: path.join(workspace, "lease.json"), endpoint: null, heartbeatAt: null },
		routerHandle: { kind: "default-in-owner", policy: "default", eventsPath: path.join(workspace, "events.jsonl") },
		viewportHandle: { kind: "event-monitor", tmuxSessionName: null, viewOnly: true },
		startedAt: now,
		updatedAt: now,
	};
}

function pendingIntent(clientRef: string, overrides: Partial<DispatchIntent> = {}): DispatchIntent {
	const now = new Date().toISOString();
	return {
		clientRef,
		targetSessionId: SID,
		promptDigest: "digest",
		phase: "intent",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

const passingFinalizeChecks: FinalizeChecks = {
	async runValidation(spec) {
		return { exactCommand: spec.command, cwd: ".", exitStatus: 0, pass: true };
	},
	async resolveCommit() {
		return "abc123";
	},
	async commitOnBranch() {
		return true;
	},
	async prOrIssue() {
		return { prUrl: "https://x/pr/1", issueArtifact: null };
	},
};

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 1_500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await Bun.sleep(10);
	}
	throw new Error("timed out waiting for condition");
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
	await writeSessionState(root, seedState(root));
	owner = null;
});

afterEach(async () => {
	await owner?.stop().catch(() => undefined);
	owner = null;
	await fs.rm(root, { recursive: true, force: true });
});

describe("durable harness dispatch reconciliation", () => {
	it("persists dispatch intent before send and records the host commandId separately", async () => {
		const transport = new DurableHostTransport();
		const captured: { stateAtSend: SessionState | null } = { stateAtSend: null };
		transport.onSend = async () => {
			captured.stateAtSend = await readSessionState(root, SID);
		};
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const res = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "SECRET_PROMPT_TEXT" },
		})) as Record<string, unknown>;

		expect(res.ok).toBe(true);
		expect((res.evidence as Record<string, unknown>).accepted).toBe(true);
		expect(transport.sendCalls).toBe(1);
		expect(transport.hostExecutions).toBe(1);
		expect(captured.stateAtSend?.pendingDispatch?.phase).toBe("intent");
		expect(captured.stateAtSend?.pendingDispatch?.commandId).toBeUndefined();
		const clientRef = captured.stateAtSend?.pendingDispatch?.clientRef;
		expect(typeof clientRef).toBe("string");

		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("observing");
		expect(state?.pendingDispatch?.phase).toBe("acknowledged");
		expect(state?.pendingDispatch?.clientRef).toBe(clientRef as string);
		expect(state?.pendingDispatch?.commandId).toBe("sdk-command-1");
		expect(state?.pendingDispatch?.commandId).not.toBe(state?.pendingDispatch?.clientRef);
		expect(JSON.stringify(state)).not.toContain("SECRET_PROMPT_TEXT");

		// An uncorrelated host turn or a frame carrying the clientRef instead of the
		// accepted commandId must not settle or finalize the harness dispatch.
		transport.emitLifecycle("agent_end");
		transport.emitLifecycle("agent_end", clientRef);
		await Bun.sleep(60);
		const beforeMatch = await readSessionState(root, SID);
		expect(beforeMatch?.pendingDispatch?.commandId).toBe("sdk-command-1");
		expect(beforeMatch?.lifecycle).toBe("observing");

		transport.emitLifecycle("agent_end", "sdk-command-1");
		await waitFor(async () => {
			const current = await readSessionState(root, SID);
			const events = await readEvents(root, SID, 0);
			return current?.pendingDispatch === undefined && events.some(event => event.kind === "rpc_agent_completed");
		});
		const settled = await readSessionState(root, SID);
		expect(settled?.lifecycle).toBe("finalizing");
		const events = await readEvents(root, SID, 0);
		expect(events.map(event => event.kind)).toContain("prompt_accepted");
		expect(events.map(event => event.kind)).toContain("rpc_agent_completed");
		expect(JSON.stringify(events)).not.toContain("SECRET_PROMPT_TEXT");
	});

	it("settles a correlated terminal frame received before ACK persistence", async () => {
		const transport = new DurableHostTransport();
		transport.emitTerminalBeforeAck = true;
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const res = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "fast terminal" },
		})) as Record<string, unknown>;

		expect(res.ok).toBe(true);
		expect((res.evidence as Record<string, unknown>).accepted).toBe(true);
		expect(transport.sendCalls).toBe(1);
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("finalizing");
		expect(state?.blockers).toEqual([]);
		const events = await readEvents(root, SID, 0);
		expect(events.map(event => event.kind)).toContain("rpc_agent_completed");
	});

	it("retains the dispatch fence across agent_failed until agent_end", async () => {
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();
		const submitted = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "work" },
		})) as Record<string, unknown>;
		expect(submitted.ok).toBe(true);

		transport.emitLifecycle("agent_failed", "sdk-command-1");
		await waitFor(async () => (await readEvents(root, SID, 0)).some(event => event.kind === "rpc_agent_failed"));
		const failed = await readSessionState(root, SID);
		expect(failed?.pendingDispatch?.commandId).toBe("sdk-command-1");
		expect(failed?.lifecycle).toBe("observing");
		const fenced = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>;
		expect(fenced.nextAllowedActions).toContainEqual({
			verb: "finalize",
			available: false,
			reason: "prompt-terminal-pending",
		});

		transport.emitLifecycle("agent_end", "sdk-command-1");
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		const settled = await readSessionState(root, SID);
		expect(settled?.lifecycle).toBe("finalizing");
		expect(settled?.blockers).toEqual([]);
		const observed = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>;
		expect(observed.nextAllowedActions).toContainEqual({ verb: "finalize", available: true });
	});

	it("clears dispatch intent after an explicit non-admission refusal and allows retry", async () => {
		const transport = new DurableHostTransport();
		transport.nonAdmissionError = Object.assign(new Error("busy before admission"), {
			admitted: false,
			code: "busy",
		});
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry me" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "prompt-not-admitted",
			errorCode: "busy",
		});
		expect(refused.nextAllowedActions).toContainEqual({ verb: "submit", available: true });
		const cleared = await readSessionState(root, SID);
		expect(cleared?.pendingDispatch).toBeUndefined();
		expect(cleared?.blockers).toEqual([]);
		expect(cleared?.lifecycle).toBe("started");
		expect(transport.hostExecutions).toBe(0);

		const retried = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry me" },
		})) as Record<string, unknown>;
		expect(retried.ok).toBe(true);
		expect((retried.evidence as Record<string, unknown>).accepted).toBe(true);
		expect(transport.hostExecutions).toBe(1);
		expect((await readSessionState(root, SID))?.pendingDispatch?.phase).toBe("acknowledged");
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"fails closed before dispatch when the pre-send directory-entry barrier cannot be opened",
		async () => {
			const transport = new DurableHostTransport();
			owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
			const info = await owner.start();
			const dir = sessionPaths(root, SID).dir;
			await fs.chmod(dir, 0o300);
			try {
				const failed = (await callEndpoint(info.socketPath, {
					verb: "submit",
					input: { prompt: "must not dispatch without a durable directory entry" },
				})) as Record<string, unknown>;
				expect(failed.ok).toBe(false);
				expect(transport.sendCalls).toBe(0);
				const state = await readSessionState(root, SID);
				expect(state?.pendingDispatch).toBeUndefined();
				expect(state?.lifecycle).toBe("started");
			} finally {
				await fs.chmod(dir, 0o700);
			}
		},
	);

	it("fails closed before dispatch when the required directory barrier is unsupported", async () => {
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();
		const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		try {
			const failed = (await callEndpoint(info.socketPath, {
				verb: "submit",
				input: { prompt: "must not dispatch without a durable directory entry" },
			})) as Record<string, unknown>;
			expect(failed.ok).toBe(false);
			expect(transport.sendCalls).toBe(0);
			const state = await readSessionState(root, SID);
			expect(state?.pendingDispatch).toBeUndefined();
			expect(state?.lifecycle).toBe("started");
		} finally {
			if (descriptor) Object.defineProperty(process, "platform", descriptor);
		}
		const retried = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry once directory durability is available" },
		})) as Record<string, unknown>;
		expect(retried.ok).toBe(true);
		expect(transport.sendCalls).toBe(1);
	});

	it("rolls back a pre-send intent when persistence fails after rename and allows retry", async () => {
		const transport = new DurableHostTransport();
		let failPostRename = true;
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			framePersistence: {
				async writeSessionState(writeRoot, state, options) {
					await writeSessionState(writeRoot, state, options);
					if (failPostRename && options?.requireDirectorySync) {
						failPostRename = false;
						throw new Error("directory sync failed after rename");
					}
				},
			},
		});
		const info = await owner.start();

		const failed = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "unsent intent write" },
		})) as Record<string, unknown>;
		expect(failed.ok).toBe(false);
		expect(transport.sendCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.pendingDispatch).toBeUndefined();
		expect(state?.lifecycle).toBe("started");
		expect(state?.blockers).toEqual([]);

		const retried = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry after unsent intent rollback" },
		})) as Record<string, unknown>;
		expect(retried.ok).toBe(true);
		expect(transport.sendCalls).toBe(1);
	});

	it("keeps the dispatch fence when a pre-send intent rollback cannot be confirmed", async () => {
		const transport = new DurableHostTransport();
		let failedIntent = false;
		let failedRollback = false;
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 20,
			framePersistence: {
				async writeSessionState(writeRoot, state, options) {
					if (state.pendingDispatch?.phase === "intent" && options?.requireDirectorySync) {
						await writeSessionState(writeRoot, state, options);
						failedIntent = true;
						throw new Error("directory sync failed after rename");
					}
					if (failedIntent && !failedRollback && state.pendingDispatch === undefined) {
						failedRollback = true;
						throw new Error("rollback persistence failed");
					}
					await writeSessionState(writeRoot, state, options);
				},
			},
		});
		const info = await owner.start();

		const failed = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "unconfirmed intent rollback" },
		})) as Record<string, unknown>;
		expect(failed.ok).toBe(false);
		expect(transport.sendCalls).toBe(0);
		await waitFor(async () => {
			const state = await readSessionState(root, SID);
			return state?.pendingDispatch?.phase === "intent" && state.blockers.includes("dispatch-outcome-unknown");
		});
		const fenced = await readSessionState(root, SID);
		expect(fenced?.lifecycle).toBe("blocked");
		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must not retry while cleanup is unconfirmed" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
		expect(transport.sendCalls).toBe(0);
	});

	it("clears a dispatch intent for a synchronous pre-handoff SDK send failure", async () => {
		const transport = new DurableHostTransport();
		transport.nonAdmissionError = new SdkClientError(
			"unavailable",
			"SDK WebSocket send failed",
			new Error("EPIPE"),
			undefined,
			{ transport: true, admitted: false },
		);
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const failed = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry after synchronous send failure" },
		})) as Record<string, unknown>;
		expect(failed.ok).toBe(false);
		expect(failed.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "prompt-not-admitted",
			errorCode: "unavailable",
		});
		expect(failed.nextAllowedActions).toContainEqual({ verb: "submit", available: true });
		const cleared = await readSessionState(root, SID);
		expect(cleared?.pendingDispatch).toBeUndefined();
		expect(cleared?.blockers).toEqual([]);
		expect(cleared?.lifecycle).toBe("started");
		expect(transport.reconcileCalls).toBe(0);
		expect(transport.hostExecutions).toBe(0);

		const retried = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry after synchronous send failure" },
		})) as Record<string, unknown>;
		expect(retried.ok).toBe(true);
		expect((retried.evidence as Record<string, unknown>).accepted).toBe(true);
		expect(transport.hostExecutions).toBe(1);
	});

	it("keeps an uncertain-after-send SDK failure fenced as an unknown dispatch", async () => {
		const transport = new DurableHostTransport();
		transport.onSend = async () => {
			throw new SdkClientError(
				"uncertain_after_send",
				"SDK request outcome is uncertain after the frame was sent.",
				{ id: "request-id", operation: "turn.prompt" },
			);
		};
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const failed = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "uncertain send" },
		})) as Record<string, unknown>;
		expect(failed.ok).toBe(false);
		expect(failed.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
		await waitFor(async () => {
			const current = await readSessionState(root, SID);
			return current?.blockers.includes("dispatch-outcome-unknown") === true;
		});
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("dispatch-outcome-unknown");
		expect(state?.pendingDispatch?.phase).toBe("intent");

		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must not redispatch uncertain send" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({ reason: "dispatch-outcome-unknown" });
		expect(transport.sendCalls).toBe(1);
	});

	it("keeps a dispatch intent fenced when the executed command echoes a mismatched clientRef", async () => {
		const transport = new DurableHostTransport();
		transport.echoMismatchedClientRef = true;
		transport.reconcilePrompt = async () => ({ status: "unknown" });
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const executed = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "run once with a mismatched ack echo" },
		})) as Record<string, unknown>;
		expect(executed.ok).toBe(false);
		expect(executed.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
		expect(transport.sendCalls).toBe(1);
		expect(transport.hostExecutions).toBe(1);
		expect(executed.nextAllowedActions).toContainEqual({
			verb: "submit",
			available: false,
			reason: "dispatch-outcome-unknown",
		});
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("dispatch-outcome-unknown");
		expect(state?.pendingDispatch?.phase).toBe("intent");

		const retried = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must not redispatch after a correlation mismatch" },
		})) as Record<string, unknown>;
		expect(retried.ok).toBe(false);
		expect(retried.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
		expect(transport.sendCalls).toBe(1);
		expect(transport.hostExecutions).toBe(1);
		const events = await readEvents(root, SID, 0);
		expect(events.map(event => event.kind)).toContain("dispatch_reconcile_unresolved");
		expect(events.map(event => event.kind)).not.toContain("prompt_accepted");
	});

	it("keeps busy preflight zero-send and retryable", async () => {
		const transport = new DurableHostTransport();
		transport.state = { isStreaming: true, steeringQueueDepth: 0, followupQueueDepth: 0 };
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const busy = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "first" },
		})) as Record<string, unknown>;
		expect(busy.ok).toBe(false);
		expect(busy.evidence).toMatchObject({ accepted: false, submitted: false, reason: "pre-state-not-idle" });
		expect(busy.nextAllowedActions).toContainEqual({ verb: "submit", available: false, reason: "rpc-not-idle" });
		expect(transport.sendCalls).toBe(0);
		expect(transport.hostExecutions).toBe(0);
		expect((await readSessionState(root, SID))?.pendingDispatch).toBeUndefined();
		expect((await readSessionState(root, SID))?.lifecycle).toBe("started");

		transport.state = { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
		const retried = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "first" },
		})) as Record<string, unknown>;
		expect(retried.ok).toBe(true);
		expect((retried.evidence as Record<string, unknown>).accepted).toBe(true);
		expect(transport.sendCalls).toBe(1);
		expect(transport.hostExecutions).toBe(1);
		expect((await readSessionState(root, SID))?.pendingDispatch?.phase).toBe("acknowledged");
	});

	it("keeps a zero-send busy operate rejection submit-ready after its observation window", async () => {
		const transport = new DurableHostTransport();
		transport.state = { isStreaming: true, steeringQueueDepth: 0, followupQueueDepth: 0 };
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const operated = (await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "retry after busy host", maxIterations: 1 },
		})) as Record<string, unknown>;
		expect(operated.ok).toBe(false);
		expect((operated.evidence as Record<string, unknown>).operate).toMatchObject({
			completed: false,
			lifecycle: "observing",
		});
		expect(transport.sendCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("observing");
		expect(state?.pendingDispatch).toBeUndefined();

		transport.state = { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
		const retried = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry after busy host" },
		})) as Record<string, unknown>;
		expect(retried.ok).toBe(true);
		expect((retried.evidence as Record<string, unknown>).accepted).toBe(true);
		expect(transport.sendCalls).toBe(1);
	});

	it("rejects an unsupported host before dispatch when capability evidence is absent", async () => {
		const transport = new DurableHostTransport();
		transport.capability = false;
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const res = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "do not send" },
		})) as Record<string, unknown>;

		expect(res.ok).toBe(false);
		expect(res.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "unsupported-host:turn-prompt-correlation",
		});
		expect(res.nextAllowedActions).toContainEqual({
			verb: "submit",
			available: false,
			reason: "unsupported-host:turn-prompt-correlation",
		});
		expect(transport.sendCalls).toBe(0);
		expect((await readSessionState(root, SID))?.pendingDispatch).toBeUndefined();
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "prompt_not_accepted")).toMatchObject({
			severity: "warn",
			evidence: { reason: "unsupported-host:turn-prompt-correlation" },
		});
	});

	it("does not fabricate acceptance for an uncorrelated mixed-version start and blocks retry", async () => {
		const transport = new DurableHostTransport();
		transport.startMode = "uncorrelated";
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 20 });
		const info = await owner.start();

		const res = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "run" },
		})) as Record<string, unknown>;

		expect(res.ok).toBe(false);
		expect(res.evidence).toMatchObject({
			accepted: false,
			submitted: true,
			reason: "no-agent-start-within-timeout",
			commandId: "sdk-command-1",
		});
		expect(transport.sendCalls).toBe(1);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("submitted");
		expect(state?.pendingDispatch?.phase).toBe("acknowledged");
		expect(state?.pendingDispatch?.commandId).toBe("sdk-command-1");
		expect(res.nextAllowedActions).toContainEqual({
			verb: "submit",
			available: false,
			reason: "prompt-terminal-pending",
		});
		const events = await readEvents(root, SID, 0);
		expect(events.map(event => event.kind)).toContain("prompt_not_accepted");
		expect(events.map(event => event.kind)).not.toContain("prompt_accepted");

		const retry = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "run again" },
		})) as Record<string, unknown>;
		expect(retry.ok).toBe(false);
		expect(retry.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "prompt-terminal-pending",
		});
		expect(retry.nextAllowedActions).toContainEqual({
			verb: "finalize",
			available: false,
			reason: "prompt-terminal-pending",
		});
		expect(transport.sendCalls).toBe(1);
	});

	it("drains terminal frames that arrive during startup reconciliation", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-startup"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-startup", {
			status: "in_flight",
			commandId: "sdk-command-startup",
		});
		transport.reconcileHook = () => {
			transport.emitLifecycle("agent_end", "sdk-command-startup");
		};
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		await owner.start();

		expect(transport.sendCalls).toBe(0);
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("finalizing");
		const events = await readEvents(root, SID, 0);
		expect(events.map(event => event.kind)).toContain("dispatch_reconciled");
		expect(events.map(event => event.kind)).toContain("rpc_agent_completed");
	});

	it("does not mark another request's dispatch unresolved when an overlapping submit is rejected", async () => {
		const transport = new DurableHostTransport();
		const aSendStarted = Promise.withResolvers<void>();
		const releaseASend = Promise.withResolvers<void>();
		transport.onSend = async () => {
			aSendStarted.resolve();
			await releaseASend.promise;
		};
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const first = callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "first" },
		});
		await aSendStarted.promise;
		const second = callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "second" },
		});
		const secondRes = (await second) as Record<string, unknown>;
		expect(secondRes.ok).toBe(false);
		expect(secondRes.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "rpc-not-idle",
		});
		const mid = await readSessionState(root, SID);
		expect(mid?.pendingDispatch?.phase).toBe("intent");
		expect(mid?.blockers).toEqual([]);

		releaseASend.resolve();
		const firstRes = (await first) as Record<string, unknown>;
		expect(firstRes.ok).toBe(true);
		expect((firstRes.evidence as Record<string, unknown>).accepted).toBe(true);
		const acknowledged = await readSessionState(root, SID);
		expect(acknowledged?.pendingDispatch?.commandId).toBe("sdk-command-1");
		expect(acknowledged?.blockers).toEqual([]);

		transport.emitLifecycle("agent_end", "sdk-command-1");
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		const settled = await readSessionState(root, SID);
		expect(settled?.lifecycle).toBe("finalizing");
		expect(settled?.blockers).not.toContain("dispatch-outcome-unknown");
		const observed = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>;
		expect(observed.nextAllowedActions).toContainEqual({ verb: "finalize", available: true });
	});

	it("reconciles an admitted preflight record and later settles its exact command", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-admitted"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-admitted", {
			status: "admitted",
			commandId: "sdk-command-admitted",
			turnId: "turn-admitted",
		});
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("started");
		expect(state?.promptCommandId).toBeNull();
		expect(state?.pendingDispatch).toMatchObject({
			clientRef: "client-ref-admitted",
			commandId: "sdk-command-admitted",
			turnId: "turn-admitted",
			phase: "admitted",
		});
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconciled")).toMatchObject({
			evidence: { status: "admitted", commandId: "sdk-command-admitted" },
		});
		const blockedRetry = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must not dispatch during preflight" },
		})) as Record<string, unknown>;
		expect(blockedRetry.ok).toBe(false);
		expect(blockedRetry.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
		expect(transport.sendCalls).toBe(0);

		transport.emitLifecycle("agent_end", "sdk-command-admitted");
		await waitFor(async () => (await readEvents(root, SID, 0)).some(event => event.kind === "rpc_agent_completed"));
		const settled = await readSessionState(root, SID);
		expect(settled?.pendingDispatch).toBeUndefined();
		expect(settled?.lifecycle).toBe("finalizing");
		expect(settled?.promptCommandId).toBe("sdk-command-admitted");
		expect(settled?.blockers).toEqual([]);
	});

	it("reconciles an acknowledged dispatch after transport reconnect", async () => {
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();
		const submitted = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "work" },
		})) as Record<string, unknown>;
		expect(submitted.ok).toBe(true);
		const pending = await readSessionState(root, SID);
		const clientRef = pending?.pendingDispatch?.clientRef;
		expect(typeof clientRef).toBe("string");

		transport.records.set(clientRef as string, {
			status: "terminal_ok",
			commandId: "sdk-command-1",
		});
		transport.triggerReconnect();
		await waitFor(async () =>
			(await readEvents(root, SID, 0)).some(
				event => event.kind === "dispatch_reconciled" && event.evidence.status === "terminal_ok",
			),
		);
		const settled = await readSessionState(root, SID);
		expect(settled?.pendingDispatch).toBeUndefined();
		expect(settled?.lifecycle).toBe("finalizing");
		expect(settled?.blockers).toEqual([]);
		expect(transport.sendCalls).toBe(1);
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconciled")).toMatchObject({
			evidence: { status: "terminal_ok", commandId: "sdk-command-1" },
		});
	});

	it("reconciles an unacknowledged dispatch on restart against the same target and clientRef", async () => {
		const now = new Date().toISOString();
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-1"),
			updatedAt: now,
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-1", {
			status: "in_flight",
			commandId: "sdk-command-7",
			turnId: "turn-7",
		});
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		expect(transport.hostExecutions).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("observing");
		expect(state?.pendingDispatch).toMatchObject({
			clientRef: "client-ref-1",
			commandId: "sdk-command-7",
			turnId: "turn-7",
			phase: "acknowledged",
		});
		expect(state?.blockers).toEqual([]);
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconciled")).toMatchObject({
			severity: "info",
			evidence: { status: "in_flight", clientRef: "client-ref-1", commandId: "sdk-command-7" },
		});

		const retry = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "replacement" },
		})) as Record<string, unknown>;
		expect(retry.ok).toBe(false);
		expect(retry.evidence).toMatchObject({ accepted: false, submitted: false, reason: "prompt-terminal-pending" });
		expect(transport.sendCalls).toBe(0);

		transport.emitLifecycle("agent_end", "sdk-command-7");
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
		expect(transport.sendCalls).toBe(0);
	});

	it("refuses a pending dispatch bound to a different target session", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-foreign", { targetSessionId: "other-session" }),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-foreign", { status: "terminal_ok", commandId: "sdk-command-foreign" });
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		expect(transport.reconcileCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("dispatch-target-mismatch");
		expect(state?.pendingDispatch?.clientRef).toBe("client-ref-foreign");
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconcile_unresolved")).toMatchObject({
			severity: "critical",
			evidence: { reason: "target-mismatch", clientRef: "client-ref-foreign" },
		});
		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "foreign prompt" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-target-mismatch",
		});
		expect(transport.sendCalls).toBe(0);
	});

	it("records authoritative reconciled terminal completion evidence for finalization", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-terminal"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-terminal", {
			status: "terminal_ok",
			commandId: "sdk-command-terminal",
			turnId: "turn-terminal",
		});
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			finalizeChecks: passingFinalizeChecks,
			validationCommands: [{ name: "test", command: "true" }],
		});
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.pendingDispatch).toBeUndefined();
		expect(state?.lifecycle).toBe("finalizing");
		expect(state?.promptCommandId).toBe("sdk-command-terminal");
		const events = await readEvents(root, SID, 0);
		const completion = events.find(event => event.kind === "rpc_agent_completed");
		expect(completion).toMatchObject({
			evidence: {
				commandId: "sdk-command-terminal",
				turnId: "turn-terminal",
				signal: "completed",
				stopReason: "completed",
				reconciled: true,
			},
		});
		expect(state?.completionEventId).toBe(completion?.eventId);
		expect(events.find(event => event.kind === "dispatch_reconciled")).toMatchObject({
			evidence: { status: "terminal_ok", reconciledTerminal: true, commandId: "sdk-command-terminal" },
		});
		const submit = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "again" },
		})) as Record<string, unknown>;
		expect(submit.ok).toBe(false);
		expect(transport.sendCalls).toBe(0);
		const finalized = (await callEndpoint(info.socketPath, { verb: "finalize", input: {} })) as Record<
			string,
			unknown
		>;
		expect(finalized).toMatchObject({ ok: true, state: { lifecycle: "completed" } });
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(1);
	});

	it("treats a reconciled cancelled terminal outcome as a failed prompt", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-cancelled"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-cancelled", {
			status: "terminal_ok",
			commandId: "sdk-command-cancelled",
			turnId: "turn-cancelled",
			outcome: { kind: "stopped", reason: "cancelled", provenance: "client_cancel" },
		});
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			finalizeChecks: passingFinalizeChecks,
			validationCommands: [{ name: "test", command: "true" }],
		});
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.pendingDispatch).toBeUndefined();
		expect(state?.completionEventId).toBeUndefined();
		expect(state?.blockers).toContain("prompt-terminal-failed");
		expect(state?.blockers).toContain("prompt-failed");
		const events = await readEvents(root, SID, 0);
		expect(events.map(event => event.kind)).not.toContain("rpc_agent_completed");
		expect(events.find(event => event.kind === "dispatch_reconciled")).toMatchObject({
			severity: "critical",
			evidence: {
				status: "failed",
				hostStatus: "terminal_ok",
				outcome: { kind: "stopped", reason: "cancelled" },
			},
		});

		const finalized = (await callEndpoint(info.socketPath, { verb: "finalize", input: {} })) as Record<
			string,
			unknown
		>;
		expect(finalized.ok).toBe(false);
		expect(await readReceiptIndex(root, SID, "completion")).toHaveLength(0);
		const submitted = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must stay fenced" },
		})) as Record<string, unknown>;
		expect(submitted.ok).toBe(false);
	});

	it("preserves reconciled terminal evidence when a delayed ACK callback runs afterward", async () => {
		const transport = new DurableHostTransport();
		transport.onSend = async clientRef => {
			transport.records.set(clientRef, {
				status: "terminal_ok",
				commandId: "sdk-command-1",
				turnId: "turn-1",
			});
			transport.triggerReconnect();
			await waitFor(async () => {
				const current = await readSessionState(root, SID);
				return current?.lifecycle === "finalizing" && current.completionEventId !== undefined;
			});
		};
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const submitted = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "work" },
		})) as Record<string, unknown>;
		expect(submitted.ok).toBe(true);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("finalizing");
		expect(state?.promptCommandId).toBe("sdk-command-1");
		expect(state?.pendingDispatch).toBeUndefined();
		expect(state?.promptStartPending).toBeUndefined();
		const completions = (await readEvents(root, SID, 0)).filter(event => event.kind === "rpc_agent_completed");
		expect(completions).toHaveLength(1);
		expect(state?.completionEventId).toBe(completions[0]?.eventId);
	});

	it("fences a pre-durability v2 submit-ready state without an intent before dispatch", async () => {
		await writeSessionState(root, {
			...seedState(root),
			schemaVersion: 2,
			lifecycle: "observing",
		});
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		expect(transport.reconcileCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.schemaVersion).toBe(SESSION_SCHEMA_VERSION);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("dispatch-outcome-unknown");
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconcile_unresolved")).toMatchObject({
			severity: "critical",
			evidence: { reason: "legacy-dispatch-ambiguous", schemaVersion: 2 },
		});
		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "ambiguous v2 retry" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
		expect(transport.sendCalls).toBe(0);
	});

	it("fences ambiguous legacy v1 submitted state before allowing another dispatch", async () => {
		await writeSessionState(root, {
			...seedState(root),
			schemaVersion: 1,
			lifecycle: "submitted",
		});
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		expect(transport.reconcileCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.schemaVersion).toBe(SESSION_SCHEMA_VERSION);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("dispatch-outcome-unknown");
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconcile_unresolved")).toMatchObject({
			severity: "critical",
			evidence: { reason: "legacy-dispatch-ambiguous", schemaVersion: 1 },
		});
		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "ambiguous legacy submitted retry" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
		expect(transport.sendCalls).toBe(0);
	});

	it("fences ambiguous legacy v1 submit-ready state before allowing another dispatch", async () => {
		await writeSessionState(root, {
			...seedState(root),
			schemaVersion: 1,
			lifecycle: "observing",
		});
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		expect(transport.reconcileCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.schemaVersion).toBe(SESSION_SCHEMA_VERSION);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("dispatch-outcome-unknown");
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconcile_unresolved")).toMatchObject({
			severity: "critical",
			evidence: { reason: "legacy-dispatch-ambiguous", schemaVersion: 1 },
		});
		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "ambiguous retry" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
		expect(transport.sendCalls).toBe(0);
	});

	it("exempts a replacement-startup proof for a provably never-started legacy v1 session", async () => {
		const state = seedState(root);
		const now = new Date().toISOString();
		await writeSessionState(root, {
			...state,
			schemaVersion: 1,
			lifecycle: "started",
			ownerNeverStarted: true,
			handle: fullSeedHandle(root, now),
			createdAt: now,
			updatedAt: now,
		});
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start({ restore: true, tmuxSessionName: null });

		expect(transport.sendCalls).toBe(0);
		expect(transport.reconcileCalls).toBe(0);
		const recovered = await readSessionState(root, SID);
		expect(recovered?.schemaVersion).toBe(SESSION_SCHEMA_VERSION);
		expect(recovered?.ownerNeverStarted).toBeUndefined();
		expect(recovered?.lifecycle).toBe("observing");
		expect(recovered?.blockers).toEqual([]);
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconcile_unresolved")).toBeUndefined();
		const submit = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "first prompt after legacy bootstrap" },
		})) as Record<string, unknown>;
		expect(submit.ok).toBe(true);
		expect((submit.evidence as Record<string, unknown>).accepted).toBe(true);
	});

	it("clears the legacy dispatch fence on an exact terminal for its persisted commandId", async () => {
		await writeSessionState(root, {
			...seedState(root),
			schemaVersion: 1,
			lifecycle: "submitted",
			promptCommandId: "legacy-dispatch-command",
		});
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();
		expect((await readSessionState(root, SID))?.blockers).toContain("dispatch-outcome-unknown");

		const stillBlocked = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must not bypass legacy fence before terminal" },
		})) as Record<string, unknown>;
		expect(stillBlocked.ok).toBe(false);
		expect(stillBlocked.evidence).toMatchObject({ reason: "dispatch-outcome-unknown" });

		transport.emitLifecycle("agent_end", "legacy-dispatch-command");
		await waitFor(async () =>
			(await readEvents(root, SID, 0)).some(
				event => event.kind === "rpc_agent_completed" && event.evidence.commandId === "legacy-dispatch-command",
			),
		);
		const settled = await readSessionState(root, SID);
		expect(settled?.blockers).not.toContain("dispatch-outcome-unknown");
		expect(settled?.promptCommandId).toBe("legacy-dispatch-command");
		expect(typeof settled?.completionEventId).toBe("string");
		expect(settled?.lifecycle).toBe("finalizing");
	});

	it("keeps an ambiguous legacy v1 started state fenced despite a stale never-started marker", async () => {
		await writeSessionState(root, {
			...seedState(root),
			schemaVersion: 1,
			lifecycle: "started",
			ownerNeverStarted: true,
			promptCommandId: "legacy-dispatch-command",
		});
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		expect(transport.sendCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.schemaVersion).toBe(SESSION_SCHEMA_VERSION);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("dispatch-outcome-unknown");
		const events = await readEvents(root, SID, 0);
		expect(events.find(event => event.kind === "dispatch_reconcile_unresolved")).toMatchObject({
			severity: "critical",
			evidence: { reason: "legacy-dispatch-ambiguous", schemaVersion: 1 },
		});
		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must not bypass legacy ambiguity" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "dispatch-outcome-unknown",
		});
	});

	it("rechecks reconciliation when the transport reconnects during startup", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-reconnect"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-reconnect", {
			status: "in_flight",
			commandId: "sdk-command-reconnect",
			turnId: "turn-reconnect",
		});
		let queries = 0;
		transport.reconcilePrompt = async clientRef => {
			queries += 1;
			if (queries === 1) {
				transport.triggerReconnect();
				throw new Error("transient lookup failure");
			}
			return transport.records.get(clientRef) ?? { status: "unknown" };
		};
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		await owner.start();

		expect(queries).toBeGreaterThanOrEqual(2);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("observing");
		expect(state?.blockers).toEqual([]);
		expect(state?.pendingDispatch).toMatchObject({
			clientRef: "client-ref-reconnect",
			commandId: "sdk-command-reconnect",
			turnId: "turn-reconnect",
			phase: "acknowledged",
		});
	});

	it("fences finalization when a correlated prompt ends with a failed outcome", async () => {
		const transport = new DurableHostTransport();
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();
		const submitted = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "failing work" },
		})) as Record<string, unknown>;
		expect(submitted.ok).toBe(true);

		transport.emitLifecycle("agent_failed", "sdk-command-1");
		transport.emitLifecycle("agent_end", "sdk-command-1", {
			kind: "failed",
			code: "prompt_failed",
			message: "provider failed",
		});
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);

		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("prompt-failed");
		const observed = (await callEndpoint(info.socketPath, { verb: "observe", input: {} })) as Record<string, unknown>;
		expect(observed.nextAllowedActions).toContainEqual({
			verb: "finalize",
			available: false,
			reason: "prompt-failed",
		});
		const finalized = (await callEndpoint(info.socketPath, {
			verb: "finalize",
			input: {},
		})) as Record<string, unknown>;
		expect(finalized.ok).toBe(false);
		expect(finalized.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "prompt-failed",
		});
	});

	it("clears an admitted:false terminal outcome without recording a failure fence", async () => {
		const transport = new DurableHostTransport();
		transport.terminalOutcomeBeforeAck = { kind: "failed", admitted: false };
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const submitted = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "cancelled preflight" },
		})) as Record<string, unknown>;
		expect(submitted.ok).toBe(true);
		const state = await readSessionState(root, SID);
		expect(state?.pendingDispatch).toBeUndefined();
		expect(state?.blockers).not.toContain("prompt-failed");
		expect(state?.lifecycle).toBe("observing");
	});

	it("does not treat an admitted:false terminal outcome as completion for operate", async () => {
		const transport = new DurableHostTransport();
		transport.terminalOutcomeBeforeAck = { kind: "failed", admitted: false };
		let finalizeChecksCalls = 0;
		const finalizeChecks: FinalizeChecks = {
			async runValidation(spec) {
				finalizeChecksCalls += 1;
				return { exactCommand: spec.command, cwd: ".", exitStatus: 0, pass: true };
			},
			async resolveCommit() {
				finalizeChecksCalls += 1;
				return "abc123";
			},
			async commitOnBranch() {
				finalizeChecksCalls += 1;
				return true;
			},
			async prOrIssue() {
				finalizeChecksCalls += 1;
				return { prUrl: "https://x/pr/1", issueArtifact: null };
			},
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			finalizeChecks,
			validationCommands: [{ name: "t", command: "true" }],
		});
		const info = await owner.start();

		const operated = (await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "cancelled preflight", maxIterations: 1 },
		})) as Record<string, unknown>;
		expect(operated.ok).toBe(false);
		expect((operated.evidence as Record<string, unknown>).operate).toMatchObject({
			completed: false,
			lifecycle: "observing",
		});
		expect(finalizeChecksCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("observing");
		expect(state?.blockers).toEqual([]);
		const events = await readEvents(root, SID, 0);
		expect(
			events.filter(event => (event.evidence as { signal?: unknown } | undefined)?.signal === "completed"),
		).toHaveLength(0);
	});

	for (const maxIterations of [0, 2] as const) {
		it(`keeps operate retryable after a non-admitted preflight cancellation before agent_start (budget=${maxIterations})`, async () => {
			const transport = new DurableHostTransport();
			transport.skipStart = true;
			transport.terminalOutcomeBeforeAck = { kind: "failed", admitted: false };
			owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
			const info = await owner.start();

			const operated = (await callEndpoint(info.socketPath, {
				verb: "operate",
				input: { goal: "cancelled preflight", maxIterations },
			})) as Record<string, unknown>;
			expect(operated.ok).toBe(false);
			expect((operated.evidence as Record<string, unknown>).operate).toMatchObject({
				completed: false,
				lifecycle: "observing",
			});
			const state = await readSessionState(root, SID);
			expect(state?.lifecycle).toBe("observing");
			expect(state?.blockers).toEqual([]);
			expect(state?.pendingDispatch).toBeUndefined();

			transport.skipStart = false;
			transport.terminalOutcomeBeforeAck = undefined;
			const retry = (await callEndpoint(info.socketPath, {
				verb: "submit",
				input: { prompt: "retry after cancellation" },
			})) as Record<string, unknown>;
			expect(retry.ok).toBe(true);
			expect((retry.evidence as Record<string, unknown>).accepted).toBe(true);
		});
	}

	it("blocks operate finalization when its prompt ends with a failed outcome", async () => {
		const transport = new DurableHostTransport();
		transport.terminalOutcomeBeforeAck = { kind: "failed", code: "prompt_failed", message: "provider failed" };
		let finalizeChecksCalls = 0;
		const finalizeChecks: FinalizeChecks = {
			async runValidation(spec) {
				finalizeChecksCalls += 1;
				return { exactCommand: spec.command, cwd: ".", exitStatus: 0, pass: true };
			},
			async resolveCommit() {
				finalizeChecksCalls += 1;
				return "abc123";
			},
			async commitOnBranch() {
				finalizeChecksCalls += 1;
				return true;
			},
			async prOrIssue() {
				finalizeChecksCalls += 1;
				return { prUrl: "https://x/pr/1", issueArtifact: null };
			},
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			finalizeChecks,
			validationCommands: [{ name: "t", command: "true" }],
		});
		const info = await owner.start();

		const operated = (await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "failing work", maxIterations: 2 },
		})) as Record<string, unknown>;
		expect(operated.ok).toBe(false);
		expect((operated.evidence as Record<string, unknown>).operate).toMatchObject({
			completed: false,
			lifecycle: "blocked",
			blockers: ["prompt-failed"],
		});
		expect(finalizeChecksCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("prompt-failed");
	});

	it("does not overwrite a failure fence that appears while operate finalization is running", async () => {
		const transport = new DurableHostTransport();
		transport.emitTerminalBeforeAck = true;
		let injected = false;
		const finalizeChecks: FinalizeChecks = {
			...passingFinalizeChecks,
			async runValidation(spec) {
				if (!injected) {
					injected = true;
					const current = await readSessionState(root, SID);
					if (current) {
						current.lifecycle = "blocked";
						current.blockers = [...current.blockers, "prompt-failed"];
						await writeSessionState(root, current);
					}
				}
				return { exactCommand: spec.command, cwd: ".", exitStatus: 0, pass: true };
			},
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			finalizeChecks,
			validationCommands: [{ name: "t", command: "true" }],
		});
		const info = await owner.start();

		const operated = (await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "finish", maxIterations: 1 },
		})) as Record<string, unknown>;
		expect(injected).toBe(true);
		expect(operated.ok).toBe(false);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("prompt-failed");
	});

	it("continues admission polling after a transient reconciliation error", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-transient"),
		});
		const transport = new DurableHostTransport();
		let queries = 0;
		transport.reconcilePrompt = async () => {
			queries += 1;
			if (queries === 1) return { status: "admitted", commandId: "sdk-command-transient", turnId: "turn-transient" };
			if (queries === 2) throw new Error("transient reconcile failure");
			return {
				status: "failed",
				commandId: "sdk-command-transient",
				turnId: "turn-transient",
				errorCode: "busy",
				refusalNotAdmitted: true,
			};
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 20,
		});
		await owner.start();
		const admittedState = await readSessionState(root, SID);
		expect(admittedState?.lifecycle).toBe("started");
		expect(admittedState?.pendingDispatch?.phase).toBe("admitted");

		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		expect(queries).toBeGreaterThanOrEqual(3);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("started");
		expect(state?.blockers).toEqual([]);
	});

	it("continues reconciling an admitted preflight until definitive rejection", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-admitted-retry"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-admitted-retry", {
			status: "admitted",
			commandId: "sdk-command-admitted",
			turnId: "turn-admitted",
		});
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 20,
		});
		await owner.start();
		expect((await readSessionState(root, SID))?.lifecycle).toBe("started");
		expect((await readSessionState(root, SID))?.pendingDispatch?.phase).toBe("admitted");

		transport.records.set("client-ref-admitted-retry", {
			status: "failed",
			commandId: "sdk-command-admitted",
			turnId: "turn-admitted",
			errorCode: "preflight_failed",
		});
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("blocked");
		expect(state?.blockers).toContain("prompt-failed");
		expect(transport.reconcileCalls).toBeGreaterThanOrEqual(2);
	});

	it("starts reconciliation after an ambiguous send timeout and records a later terminal outcome", async () => {
		const transport = new DurableHostTransport();
		transport.onSend = async clientRef => {
			transport.records.set(clientRef, {
				status: "admitted",
				commandId: "sdk-command-timeout",
				turnId: "turn-timeout",
			});
			throw Object.assign(new Error("turn.prompt timed out after send"), { code: "timeout" });
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 20,
		});
		const info = await owner.start();

		const timedOut = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "timeout after send" },
		})) as Record<string, unknown>;
		expect(timedOut.ok).toBe(false);
		await waitFor(
			async () => (await readSessionState(root, SID))?.pendingDispatch?.commandId === "sdk-command-timeout",
		);
		const reconciled = await readSessionState(root, SID);
		expect(reconciled?.pendingDispatch).toMatchObject({
			phase: "admitted",
			commandId: "sdk-command-timeout",
		});
		expect(reconciled?.lifecycle).toBe("blocked");
		expect(reconciled?.blockers).toContain("dispatch-outcome-unknown");
		expect(transport.reconcileCalls).toBeGreaterThanOrEqual(1);

		transport.emitLifecycle("agent_end", "sdk-command-timeout");
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
	});

	it("drains a buffered terminal frame after an ambiguous timeout recovers its commandId", async () => {
		const transport = new DurableHostTransport();
		let failReconcile = true;
		transport.reconcilePrompt = async clientRef => {
			transport.reconcileCalls += 1;
			if (failReconcile) throw new Error("host reconnect in progress");
			return transport.records.get(clientRef) ?? { status: "unknown" };
		};
		transport.onSend = async clientRef => {
			transport.records.set(clientRef, {
				status: "admitted",
				commandId: "sdk-command-buffer-timeout",
				turnId: "turn-buffer-timeout",
			});
			throw Object.assign(new Error("turn.prompt timed out after send"), { code: "timeout" });
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 20,
		});
		const info = await owner.start();

		await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "buffer terminal during timeout" },
		});
		await waitFor(async () => {
			const current = await readSessionState(root, SID);
			return (
				current?.pendingDispatch?.phase === "intent" &&
				current.blockers.includes("dispatch-outcome-unknown") &&
				transport.reconcileCalls >= 1
			);
		});

		transport.emitLifecycle("agent_end", "sdk-command-buffer-timeout");
		await Bun.sleep(20);
		expect((await readSessionState(root, SID))?.pendingDispatch?.phase).toBe("intent");
		failReconcile = false;
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("finalizing");
		expect(transport.reconcileCalls).toBeGreaterThanOrEqual(2);
	});

	it("reconciles a timed-out operate dispatch and drains its buffered terminal frame", async () => {
		const transport = new DurableHostTransport();
		let failReconcile = true;
		transport.reconcilePrompt = async clientRef => {
			transport.reconcileCalls += 1;
			if (failReconcile) throw new Error("host reconnect in progress");
			return transport.records.get(clientRef) ?? { status: "unknown" };
		};
		transport.onSend = async clientRef => {
			transport.records.set(clientRef, {
				status: "admitted",
				commandId: "sdk-command-operate-timeout",
				turnId: "turn-operate-timeout",
			});
			throw Object.assign(new Error("turn.prompt timed out after send"), { code: "timeout" });
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 20,
		});
		const info = await owner.start();

		await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "operate timeout", maxIterations: 1 },
		}).catch(() => undefined);
		await waitFor(async () => {
			const current = await readSessionState(root, SID);
			return (
				current?.pendingDispatch?.phase === "intent" &&
				current.blockers.includes("dispatch-outcome-unknown") &&
				transport.reconcileCalls >= 1
			);
		});

		transport.emitLifecycle("agent_end", "sdk-command-operate-timeout");
		await Bun.sleep(20);
		expect((await readSessionState(root, SID))?.pendingDispatch?.phase).toBe("intent");
		failReconcile = false;
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("finalizing");
		expect(state?.blockers).toEqual([]);
		expect(transport.reconcileCalls).toBeGreaterThanOrEqual(2);
	});

	it("preserves a failed prompt fence across an empty operate observation window", async () => {
		const transport = new DurableHostTransport();
		transport.terminalOutcomeBeforeAck = { kind: "failed", code: "prompt_failed", message: "provider failed" };
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const operated = (await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "failing work", maxIterations: 0 },
		})) as Record<string, unknown>;
		expect(operated.ok).toBe(false);
		const state = await readSessionState(root, SID);
		expect(state?.blockers).toContain("prompt-failed");

		const submitted = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must stay fenced" },
		})) as Record<string, unknown>;
		expect(submitted.ok).toBe(false);
		expect(submitted.evidence).toMatchObject({ reason: "prompt-failed" });
		const finalized = (await callEndpoint(info.socketPath, {
			verb: "finalize",
			input: {},
		})) as Record<string, unknown>;
		expect(finalized.ok).toBe(false);
		expect(finalized.evidence).toMatchObject({ reason: "prompt-failed" });
	});

	it("serializes an uncorrelated agent_end against a concurrent dispatch intent", async () => {
		const transport = new DurableHostTransport();
		const terminalWriteStarted = Promise.withResolvers<void>();
		const releaseTerminalWrite = Promise.withResolvers<void>();
		const intentWriteAttempted = Promise.withResolvers<void>();
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			framePersistence: {
				async writeSessionState(writeRoot, state) {
					if (state.pendingDispatch) intentWriteAttempted.resolve();
					if (!state.pendingDispatch && state.lifecycle === "finalizing") {
						terminalWriteStarted.resolve();
						await releaseTerminalWrite.promise;
					}
					return writeSessionState(writeRoot, state);
				},
			},
		});
		const info = await owner.start();
		transport.emitLifecycle("agent_end");
		await terminalWriteStarted.promise;

		const submitPromise = callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "racing dispatch" },
		});
		const reachedIntentWrite = await Promise.race([
			intentWriteAttempted.promise.then(() => true),
			Bun.sleep(50).then(() => false),
		]);
		releaseTerminalWrite.resolve();
		const submitted = (await submitPromise) as Record<string, unknown>;
		expect(reachedIntentWrite).toBe(false);
		expect(submitted.ok).toBe(false);
		expect(submitted.evidence).toMatchObject({ reason: "lifecycle-not-idle:finalizing" });
		expect(transport.sendCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("finalizing");
		expect(state?.pendingDispatch).toBeUndefined();
	});

	it("blocks a submit that passed entry checks from dispatching while finalization is in progress", async () => {
		const stateLookupStarted = Promise.withResolvers<void>();
		const releaseStateLookup = Promise.withResolvers<void>();
		const finalizeStarted = Promise.withResolvers<void>();
		const releaseFinalize = Promise.withResolvers<void>();
		const transport = new DurableHostTransport();
		transport.getState = async () => {
			stateLookupStarted.resolve();
			await releaseStateLookup.promise;
			return { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
		};
		const finalizeChecks: FinalizeChecks = {
			...passingFinalizeChecks,
			async resolveCommit() {
				finalizeStarted.resolve();
				await releaseFinalize.promise;
				return "abc123";
			},
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			finalizeChecks,
			validationCommands: [{ name: "true", command: "true" }],
		});
		const info = await owner.start();

		const submitPromise = callEndpoint(info.socketPath, { verb: "submit", input: { prompt: "racy" } });
		await stateLookupStarted.promise;
		const finalizePromise = callEndpoint(info.socketPath, { verb: "finalize", input: {} });
		await finalizeStarted.promise;
		releaseStateLookup.resolve();

		const submitRes = (await submitPromise) as Record<string, unknown>;
		expect(submitRes.ok).toBe(false);
		expect(submitRes.evidence).toMatchObject({
			accepted: false,
			submitted: false,
			reason: "finalize-in-progress",
		});
		expect(transport.sendCalls).toBe(0);
		expect((await readSessionState(root, SID))?.pendingDispatch).toBeUndefined();

		releaseFinalize.resolve();
		const finalizeRes = (await finalizePromise) as Record<string, unknown>;
		expect(finalizeRes.ok).toBe(true);
		const settled = await readSessionState(root, SID);
		expect(settled?.lifecycle).toBe("completed");
		expect(settled?.pendingDispatch).toBeUndefined();
	});

	it("restores a submit-ready lifecycle after an admitted preflight settles as a refusal", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-refused"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-refused", {
			status: "admitted",
			commandId: "sdk-command-refused",
			turnId: "turn-refused",
		});
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 20,
		});
		const info = await owner.start();
		expect((await readSessionState(root, SID))?.lifecycle).toBe("started");
		expect((await readSessionState(root, SID))?.pendingDispatch?.phase).toBe("admitted");

		transport.records.set("client-ref-refused", {
			status: "failed",
			commandId: "sdk-command-refused",
			turnId: "turn-refused",
			errorCode: "busy",
			refusalNotAdmitted: true,
		});
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("started");
		expect(state?.blockers).toEqual([]);

		const retry = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry after refusal" },
		})) as Record<string, unknown>;
		expect(retry.ok).toBe(true);
		expect(transport.sendCalls).toBe(1);
	});

	it("restores a submit-ready lifecycle when a live preflight refusal follows admitted reconciliation", async () => {
		const transport = new DurableHostTransport();
		const refusal = Object.assign(new Error("busy"), { admitted: false, code: "busy" });
		transport.onSend = async clientRef => {
			transport.records.set(clientRef, {
				status: "admitted",
				commandId: "sdk-command-live-refusal",
				turnId: "turn-live-refusal",
			});
			transport.triggerReconnect();
			await waitFor(async () => {
				const state = await readSessionState(root, SID);
				return (
					state?.pendingDispatch?.phase === "admitted" &&
					state.pendingDispatch.commandId === "sdk-command-live-refusal"
				);
			});
			throw refusal;
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 10_000,
		});
		const info = await owner.start();

		const refused = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "refused after admission observation" },
		})) as Record<string, unknown>;
		expect(refused.ok).toBe(false);
		expect(refused.evidence).toMatchObject({ reason: "prompt-not-admitted" });
		const state = await readSessionState(root, SID);
		expect(state?.pendingDispatch).toBeUndefined();
		expect(state?.lifecycle).toBe("started");
		expect(state?.blockers).toEqual([]);
		expect(state?.promptCommandId).toBeNull();

		transport.onSend = null;
		const retry = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry after live refusal" },
		})) as Record<string, unknown>;
		expect(retry.ok).toBe(true);
	});

	it("joins an in-progress reconciliation before releasing the owner lease", async () => {
		const transport = new DurableHostTransport();
		const reconcileStarted = Promise.withResolvers<void>();
		const releaseReconcile = Promise.withResolvers<void>();
		let releaseCalls = 0;
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			leaseRelease: async (releaseRoot, releaseSession, releaseOwnerId) => {
				releaseCalls += 1;
				return releaseLease(releaseRoot, releaseSession, releaseOwnerId);
			},
		});
		await owner.start();
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-stop-join"),
		});
		transport.records.set("client-ref-stop-join", {
			status: "in_flight",
			commandId: "sdk-command-stop-join",
			turnId: "turn-stop-join",
		});
		transport.reconcilePrompt = async () => {
			reconcileStarted.resolve();
			await releaseReconcile.promise;
			return {
				status: "in_flight",
				commandId: "sdk-command-stop-join",
				turnId: "turn-stop-join",
			};
		};
		transport.triggerReconnect();
		await reconcileStarted.promise;

		const stopPromise = owner.stop();
		try {
			await Bun.sleep(25);
			expect(releaseCalls).toBe(0);
		} finally {
			releaseReconcile.resolve();
		}
		await stopPromise;
		owner = null;
		expect(releaseCalls).toBe(1);
		const state = await readSessionState(root, SID);
		expect(state?.pendingDispatch?.phase).toBe("acknowledged");
	});

	it("keeps refusal readiness when draining a buffered startup terminal frame", async () => {
		await writeSessionState(root, {
			...seedState(root),
			lifecycle: "submitted",
			pendingDispatch: pendingIntent("client-ref-startup-refusal"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-startup-refusal", {
			status: "failed",
			commandId: "sdk-command-startup-refusal",
			turnId: "turn-startup-refusal",
			errorCode: "busy",
			refusalNotAdmitted: true,
		});
		transport.reconcileHook = () => {
			transport.emitLifecycle("agent_end", "sdk-command-startup-refusal", { kind: "failed", admitted: false });
		};
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();
		await waitFor(async () => (await readEvents(root, SID, 0)).some(event => event.kind === "rpc_agent_completed"));

		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("observing");
		expect(state?.blockers).toEqual([]);
		expect(state?.pendingDispatch).toBeUndefined();
		const retry = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry after startup refusal" },
		})) as Record<string, unknown>;
		expect(retry.ok).toBe(true);
	});

	it("refuses a mismatched operate goal after terminal reconciliation sets lifecycle finalizing", async () => {
		await writeSessionState(root, {
			...seedState(root),
			pendingDispatch: pendingIntent("client-ref-terminal-ok"),
		});
		const transport = new DurableHostTransport();
		transport.records.set("client-ref-terminal-ok", {
			status: "terminal_ok",
			commandId: "sdk-command-terminal",
			turnId: "turn-terminal",
		});
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();
		expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
		expect((await readSessionState(root, SID))?.pendingDispatch).toBeUndefined();

		const operated = (await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "must not dispatch", maxIterations: 1 },
		})) as Record<string, unknown>;
		expect(operated.ok).toBe(false);
		expect(operated.evidence).toMatchObject({ reason: "prompt-goal-mismatch" });
		expect(transport.sendCalls).toBe(0);
		const state = await readSessionState(root, SID);
		expect(state?.lifecycle).toBe("finalizing");
		expect(state?.pendingDispatch).toBeUndefined();
	});

	it("keeps an uncertain queued prompt fenced and reconciles the same clientRef", async () => {
		const transport = new DurableHostTransport();
		const queued = new QueuedSubmissionUncertainError(new Error("post-enqueue refusal"));
		transport.onSend = async clientRef => {
			const record = {
				status: "in_flight" as const,
				commandId: "sdk-command-uncertain",
				turnId: "turn-uncertain",
			};
			transport.records.set(clientRef, record);
			throw queued;
		};
		owner = new RuntimeOwner({
			root,
			sessionId: SID,
			transport,
			acceptanceTimeoutMs: 200,
			admissionReconcileMs: 20,
		});
		const info = await owner.start();

		const failed = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "uncertain queued prompt" },
		})) as Record<string, unknown>;
		expect(failed.ok).toBe(false);
		expect(failed.evidence).toMatchObject({ reason: "dispatch-outcome-unknown" });
		await waitFor(async () => {
			const state = await readSessionState(root, SID);
			return (
				state?.pendingDispatch?.phase === "acknowledged" &&
				state.pendingDispatch.commandId === "sdk-command-uncertain"
			);
		});
		const reconciled = await readSessionState(root, SID);
		expect(reconciled?.promptCommandId).toBe("sdk-command-uncertain");
		expect(reconciled?.blockers).toEqual([]);
		expect(transport.sendCalls).toBe(1);

		const refusedRetry = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "must not duplicate uncertain delivery" },
		})) as Record<string, unknown>;
		expect(refusedRetry.ok).toBe(false);
		expect(refusedRetry.evidence).toMatchObject({ reason: "prompt-terminal-pending" });
		expect(transport.sendCalls).toBe(1);

		transport.emitLifecycle("agent_end", "sdk-command-uncertain");
		await waitFor(async () => (await readSessionState(root, SID))?.pendingDispatch === undefined);
		expect((await readSessionState(root, SID))?.lifecycle).toBe("finalizing");
	});

	it("clears a dispatch intent when operate receives an explicit non-admission refusal", async () => {
		const transport = new DurableHostTransport();
		transport.nonAdmissionError = Object.assign(new Error("busy"), { admitted: false, code: "busy" });
		owner = new RuntimeOwner({ root, sessionId: SID, transport, acceptanceTimeoutMs: 200 });
		const info = await owner.start();

		const operated = (await callEndpoint(info.socketPath, {
			verb: "operate",
			input: { goal: "work", maxIterations: 1 },
		})) as Record<string, unknown>;
		expect(operated.ok).toBe(false);
		const state = await readSessionState(root, SID);
		expect(state?.pendingDispatch).toBeUndefined();
		expect(state?.lifecycle).toBe("started");
		expect(state?.blockers).toEqual([]);

		const retry = (await callEndpoint(info.socketPath, {
			verb: "submit",
			input: { prompt: "retry after refusal" },
		})) as Record<string, unknown>;
		expect(retry.ok).toBe(true);
	});

	it("terminates a live owner after host execution but before ACK persistence and refuses duplicate dispatch", async () => {
		const markerDir = await fs.mkdtemp(path.join(os.tmpdir(), "m"));
		const fixture = path.join(import.meta.dir, "fixtures", "dispatch-crash-owner.ts");
		const child = Bun.spawn([process.execPath, fixture, root, SID, markerDir], {
			stdout: "pipe",
			stderr: "pipe",
		});
		let replacement: RuntimeOwner | null = null;
		try {
			await waitFor(() => Bun.file(path.join(markerDir, "ready.json")).exists(), 5_000);
			const info = JSON.parse(await fs.readFile(path.join(markerDir, "ready.json"), "utf8")) as {
				socketPath: string;
			};
			const submit = callEndpoint(
				info.socketPath,
				{ verb: "submit", input: { prompt: "CRASH_SECRET_PROMPT" } },
				1_000,
			).catch(() => undefined);
			await waitFor(() => Bun.file(path.join(markerDir, "executed.flag")).exists(), 5_000);
			await waitFor(async () => {
				const state = await readSessionState(root, SID);
				return state?.pendingDispatch?.phase === "intent";
			}, 2_000);
			child.kill("SIGKILL");
			await child.exited;
			await submit;

			const retained = await readSessionState(root, SID);
			expect(retained?.pendingDispatch?.phase).toBe("intent");
			expect(retained?.pendingDispatch?.commandId).toBeUndefined();
			const retainedEvents = await readEvents(root, SID, 0);
			expect(retainedEvents.map(event => event.kind)).not.toContain("prompt_accepted");
			expect(JSON.stringify(retained)).not.toContain("CRASH_SECRET_PROMPT");

			let replacementSendCalls = 0;
			const recoveryTransport: HarnessSessionTransport = {
				async getState() {
					return { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
				},
				eventCursor: () => 0,
				supportsPromptCorrelation: () => true,
				async sendPrompt() {
					replacementSendCalls += 1;
					return { commandId: "sdk-command-duplicate", ack: true };
				},
				async waitForAgentStart() {
					return null;
				},
				async reconcilePrompt() {
					return { status: "unknown" };
				},
				async close() {},
			};
			replacement = new RuntimeOwner({
				root,
				sessionId: SID,
				transport: recoveryTransport,
				acceptanceTimeoutMs: 50,
			});
			const replacementInfo = await replacement.start();
			expect(replacementSendCalls).toBe(0);
			const restarted = await readSessionState(root, SID);
			expect(restarted?.lifecycle).toBe("blocked");
			expect(restarted?.blockers).toContain("dispatch-outcome-unknown");
			expect(restarted?.pendingDispatch?.clientRef).toBe(retained?.pendingDispatch?.clientRef);

			const refused = (await callEndpoint(replacementInfo.socketPath, {
				verb: "submit",
				input: { prompt: "CRASH_SECRET_PROMPT" },
			})) as Record<string, unknown>;
			expect(refused.ok).toBe(false);
			expect(refused.evidence).toMatchObject({
				accepted: false,
				submitted: false,
				reason: "dispatch-outcome-unknown",
			});
			expect(refused.nextAllowedActions).toContainEqual({
				verb: "submit",
				available: false,
				reason: "dispatch-outcome-unknown",
			});
			expect(refused.nextAllowedActions).toContainEqual({ verb: "observe", available: true });
			expect(refused.nextAllowedActions).toContainEqual({ verb: "retire", available: true });
			expect(refused.nextAllowedActions).toContainEqual({
				verb: "recover",
				available: false,
				reason: "dispatch-outcome-unknown",
			});
			expect(replacementSendCalls).toBe(0);
			const hostRecord = JSON.parse(await fs.readFile(path.join(markerDir, "host-record.json"), "utf8")) as {
				executions: number;
			};
			expect(hostRecord.executions).toBe(1);
			const afterRestartEvents = await readEvents(root, SID, 0);
			expect(afterRestartEvents.map(event => event.kind)).toContain("dispatch_reconcile_unresolved");
			expect(afterRestartEvents.map(event => event.kind)).not.toContain("prompt_accepted");
			expect(afterRestartEvents.map(event => event.kind)).not.toContain("rpc_agent_completed");
			expect(JSON.stringify(restarted)).not.toContain("CRASH_SECRET_PROMPT");
			await replacement.stop();
			replacement = null;
		} finally {
			try {
				child.kill("SIGKILL");
			} catch {}
			await child.exited.catch(() => undefined);
			if (replacement) await replacement.stop().catch(() => undefined);
			await fs.rm(markerDir, { recursive: true, force: true });
		}
	});
});
