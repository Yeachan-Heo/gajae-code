import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEvent } from "@gajae-code/agent-core";
import { AttachedSession, type AttachedSessionTransport } from "../src/sdk/attached-session";
import { writeBrokerDiscovery } from "../src/sdk/broker/discovery";
import { endpointIncarnation } from "../src/sdk/broker/endpoint-authority";
import type { SessionIndex } from "../src/sdk/broker/session-index";
import { SdkClient, SdkClientError } from "../src/sdk/client";
import type { SessionLifecycleService } from "../src/sdk/lifecycle/service";
import { type SessionRouterClient, SessionRouterError, type SessionRouterFrame } from "../src/sdk/router";
import { getSecureLocalAuthority } from "../src/sdk/secure-local-authority";
import type { SpawnRelationV1 } from "../src/sdk/subsession-relation";

const flush = async (rounds = 8) => {
	for (let i = 0; i < rounds; i += 1) await Bun.sleep(0);
};

async function waitFor(predicate: () => boolean, message = "Condition not reached"): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(message);
		await Bun.sleep(5);
	}
}

type QueryHandler = (
	query: string,
	input: Record<string, unknown>,
	cursor?: string,
) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;

type ControlHandler = (
	operation: string,
	input: Record<string, unknown>,
	options?: { confirm?: boolean; idempotencyKey?: string },
) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;

class FakeTransport implements AttachedSessionTransport {
	queries: Array<{ query: string; input: Record<string, unknown>; cursor?: string }> = [];
	controls: Array<{
		operation: string;
		input: Record<string, unknown>;
		options?: { confirm?: boolean; idempotencyKey?: string };
	}> = [];
	operatorAborts: Array<"turn" | "owned"> = [];
	operatorAbortOptions: Array<{
		scope: "turn" | "owned";
		options?: { idempotencyKey?: string; expectedSdkRunToken?: string };
	}> = [];
	closeCalls = 0;
	info: Record<string, unknown> = {
		sessionId: "child-1",
		name: "review-child",
		cwd: "/tmp/review-child",
		streaming: false,
	};
	checkpointSeq = 5;
	checkpointGeneration = 7;
	transcriptItems: Record<string, unknown>[] = [
		{ id: "e1", type: "message", role: "user", body: "hello", ts: "2025-01-01T00:00:00.000Z" },
		{ id: "e2", type: "message", role: "assistant", body: "working", ts: "2025-01-01T00:00:01.000Z" },
	];
	asks: Record<string, unknown>[] = [];
	permissions: Record<string, unknown>[] = [];
	gates: Record<string, unknown>[] = [];
	turnStatus = "in_flight";
	queryHandler?: QueryHandler;
	controlHandler?: ControlHandler;
	closeHandler?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
	operatorAbortHandler?: (
		scope: "turn" | "owned",
		options?: { idempotencyKey?: string; expectedSdkRunToken?: string },
	) => Record<string, unknown> | Promise<Record<string, unknown>>;

	async query(query: string, input: Record<string, unknown> = {}, cursor?: string): Promise<Record<string, unknown>> {
		this.queries.push({ query, input, ...(cursor === undefined ? {} : { cursor }) });
		if (this.queryHandler) {
			const override = await this.queryHandler(query, input, cursor);
			if (override !== undefined) return override;
		}
		switch (query) {
			case "session.info":
				return { ok: true, result: { ...this.info } };
			case "session.checkpoint":
				return {
					ok: true,
					result: {
						checkpointToken: `cp-${this.checkpointGeneration}-${this.checkpointSeq}`,
						checkpoint: {
							revision: 2,
							generation: this.checkpointGeneration,
							seq: this.checkpointSeq,
							idle: false,
						},
					},
				};
			case "transcript.list":
				return {
					ok: true,
					page: { items: this.transcriptItems, complete: true, revision: "rev-1" },
				};
			case "ask.requests.list":
				return { ok: true, page: { items: this.asks, complete: true, revision: "rev-1" } };
			case "permission.requests.list":
				return {
					ok: true,
					result: { sessionId: "child-1", enabled: true, requests: this.permissions },
				};
			case "workflow.gates.list":
				return { ok: true, page: { items: this.gates, complete: true, revision: "rev-1" } };
			case "turn.result":
				return { ok: true, result: { status: this.turnStatus } };
			default:
				return { ok: false, error: { code: "unavailable", message: `Unknown query ${query}` } };
		}
	}

	async control(
		operation: string,
		input: Record<string, unknown>,
		options?: { confirm?: boolean; idempotencyKey?: string },
	): Promise<Record<string, unknown>> {
		this.controls.push({ operation, input, ...(options ? { options } : {}) });
		if (this.controlHandler) {
			const override = await this.controlHandler(operation, input, options);
			if (override !== undefined) return override;
		}
		switch (operation) {
			case "turn.prompt":
				return {
					ok: true,
					result: {
						commandId: `cmd-${String(input.clientRef)}`,
						turnId: `turn-${String(input.clientRef)}`,
						clientRef: input.clientRef,
					},
				};
			case "turn.steer":
				return { ok: true, result: { accepted: true, queued: true } };
			case "ask.answer":
				return { ok: true, result: { kind: "commit" } };
			case "permission.respond":
				return { ok: true, result: { accepted: true } };
			case "workflow.gate_answer":
				return { ok: true, result: { status: "accepted" } };
			case "turn.abort":
				return { ok: true, result: { aborted: true, turn: "stopped" } };
			default:
				return { ok: false, error: { code: "unknown_operation", message: `Unknown control ${operation}` } };
		}
	}

	async operatorAbort(
		scope: "turn" | "owned",
		options?: { idempotencyKey?: string; expectedSdkRunToken?: string },
	): Promise<Record<string, unknown>> {
		this.operatorAborts.push(scope);
		this.operatorAbortOptions.push({ scope, ...(options ? { options } : {}) });
		if (this.operatorAbortHandler) return await this.operatorAbortHandler(scope, options);
		return { aborted: true, turn: "stopped" };
	}

	async closeSession(): Promise<Record<string, unknown>> {
		this.closeCalls += 1;
		if (this.closeHandler) return await this.closeHandler();
		return { status: "closed" };
	}
}

function frame(
	name: string,
	generation: number,
	seq: number | undefined,
	body: Record<string, unknown>,
	extra: Partial<SessionRouterFrame> = {},
): SessionRouterFrame {
	return {
		name,
		body,
		sessionId: "child-1",
		generation,
		...(seq === undefined ? {} : { seq }),
		...extra,
	};
}

function messageUpdateFrame(generation: number, seq: number, text: string): SessionRouterFrame {
	return frame("message_update", generation, seq, {
		event: {
			type: "message_update",
			message: { role: "assistant", content: [{ type: "text", text }] },
		},
	});
}

function toolStartFrame(generation: number, seq: number): SessionRouterFrame {
	return frame("tool_execution_start", generation, seq, {
		event: { type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { command: "pwd" } },
	});
}

function attachRouterIndex(repo: string, sessionId: string | undefined, endpointMtimeMs = 0): SessionIndex {
	const stateRoot = path.join(repo, ".gjc", "state");
	return {
		open: async () => {},
		refresh: async () => {},
		refreshIfChanged: async () => true,
		get indexSeq() {
			return 1;
		},
		listSessions: () => ({
			indexSeq: 1,
			sessions:
				sessionId === undefined
					? []
					: [
							{
								sessionId,
								locator: { cwd: repo, worktreeRoot: null, stateRoot },
								endpointGeneration: 1,
								pid: process.pid,
								endpointMtimeMs,
								live: true,
								indexSeq: 1,
								terminalUncertain: undefined,
								ambiguous: false,
								terminal: false,
							},
						],
			warnings: [],
		}),
	} as unknown as SessionIndex;
}

async function writeAttachEndpoint(repo: string, sessionId: string): Promise<number> {
	const directory = path.join(repo, ".gjc", "state", "sdk");
	await fs.mkdir(directory, { recursive: true });
	const file = path.join(directory, `${sessionId}.json`);
	await Bun.write(
		file,
		JSON.stringify({ sessionId, url: "ws://attach-fixture.test", token: "secret", pid: process.pid }),
	);
	return (await fs.stat(file)).mtimeMs;
}

function hostedChildRelation(repo: string, sessionId: string): SpawnRelationV1 {
	return {
		version: 1,
		relationId: "relation-1",
		parentSessionId: "parent-session",
		rootSessionId: "parent-session",
		childSessionId: sessionId,
		createdAt: 1,
		workspace: { cwd: repo, worktreeRoot: null },
	};
}

function dynamicRouterIndex(
	repo: string,
	sessionId: string,
	state: { generation: number; endpointMtimeMs: number },
): SessionIndex {
	const stateRoot = path.join(repo, ".gjc", "state");
	return {
		open: async () => {},
		refresh: async () => {},
		refreshIfChanged: async () => true,
		get indexSeq() {
			return state.generation;
		},
		listSessions: () => ({
			indexSeq: state.generation,
			sessions: [
				{
					sessionId,
					locator: { cwd: repo, worktreeRoot: null, stateRoot },
					endpointGeneration: state.generation,
					pid: process.pid,
					endpointMtimeMs: state.endpointMtimeMs,
					live: true,
					indexSeq: state.generation,
					terminalUncertain: undefined,
					ambiguous: false,
					terminal: false,
				},
			],
			warnings: [],
		}),
	} as unknown as SessionIndex;
}

function attachRouterClientForGeneration(
	sessionId: string,
	repo: string,
	generation: () => number,
): SessionRouterClient {
	const base = attachRouterClient(sessionId, repo);
	return {
		...base,
		request: async (frame, options) => {
			if (frame.type === "event_replay") return { ok: true, generation: generation(), lastSeq: 0, events: [] };
			return await base.request(frame, options);
		},
	};
}

function hostedChildLifecycle(
	repo: string,
	sessionId: string,
	endpointMtimeMs: number,
	options: { present?: boolean; live?: boolean; relation?: SpawnRelationV1 | null } = {},
): SessionLifecycleService {
	const incarnation = endpointIncarnation({ endpointGeneration: 1, endpointMtimeMs, pid: process.pid }, sessionId);
	return {
		list: async () => ({
			ok: true,
			operation: "session.list",
			result: {
				indexSeq: 1,
				warnings: [],
				sessions:
					options.present === false
						? []
						: [
								{
									sessionId,
									live: options.live !== false,
									...(incarnation === undefined
										? {}
										: { endpointGeneration: 1, endpointIncarnation: incarnation }),
									...(options.relation === null
										? {}
										: { spawnRelation: options.relation ?? hostedChildRelation(repo, sessionId) }),
								},
							],
			},
		}),
	} as unknown as SessionLifecycleService;
}

function attachRouterClient(sessionId: string, repo: string, activeSdkRunToken?: string): SessionRouterClient {
	return {
		onFrame: () => () => {},
		request: async frame => {
			if (frame.type === "event_replay") return { ok: true, generation: 1, lastSeq: 0, events: [] };
			if (frame.type === "query_request") {
				switch (frame.query) {
					case "session.info":
						return {
							ok: true,
							result: {
								sessionId,
								name: sessionId,
								cwd: repo,
								streaming: activeSdkRunToken !== undefined,
								...(activeSdkRunToken === undefined ? {} : { run: { state: "running", activeSdkRunToken } }),
							},
						};
					case "session.checkpoint":
						return {
							ok: true,
							result: {
								checkpointToken: "cp-1",
								checkpoint: { revision: 1, generation: 1, seq: 0, idle: true },
							},
						};
					case "transcript.list":
						return { ok: true, page: { items: [], complete: true, revision: "rev-1" } };
					case "ask.requests.list":
						return { ok: true, page: { items: [], complete: true, revision: "rev-1" } };
					case "permission.requests.list":
						return { ok: true, result: { sessionId, enabled: true, requests: [] } };
					case "workflow.gates.list":
						return { ok: true, page: { items: [], complete: true, revision: "rev-1" } };
					default:
						return { ok: false, error: { code: "unavailable", message: `Unknown query ${String(frame.query)}` } };
				}
			}
			return { ok: true, result: {} };
		},
		close: async () => {},
		send: () => {},
	};
}

describe("attached session model", () => {
	test("late join attaches read-only by default, reads snapshot, and receives mid-message/mid-tool live events", async () => {
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			transport,
		});
		const events: Array<AgentEvent | undefined> = [];
		await attached.start();
		attached.receiveAttachment(7, false);
		attached.subscribeFocus(attached.target, event => events.push(event));
		expect(attached.controlMode).toBe(false);
		expect(attached.connectionState).toBe("attached");
		expect(attached.target.label).toBe("review-child");
		expect(attached.target.cwd).toBe("/tmp/review-child");
		expect(attached.target.hostState).toBe("open");

		const snapshot = await attached.read(attached.handle, { limit: 100 });
		expect(snapshot.entries.map(entry => entry.id)).toEqual(["e1", "e2"]);
		expect(snapshot.retentionGap).toBe(false);
		expect(await attached.result(attached.handle, attached.target.turn)).toEqual({ status: "terminal_ok" });

		attached.ingestFrame(messageUpdateFrame(7, 6, "partial answer"), 7, true);
		attached.ingestFrame(toolStartFrame(7, 7), 7, true);
		expect(events.filter(Boolean).map(event => event!.type)).toEqual(["message_update", "tool_execution_start"]);
		expect(await attached.result(attached.handle, attached.target.turn)).toEqual({ status: "in_flight" });
		expect(attached.running).toBe(true);
		await attached.stop();
	});

	test("buffers frames during snapshot acquisition and dedupes snapshot/live overlap by seq and transcript id", async () => {
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			transport,
		});
		await attached.start();
		attached.receiveAttachment(7, false);
		const events: Array<AgentEvent | undefined> = [];
		attached.subscribeFocus(attached.target, event => events.push(event));
		const deferred = Promise.withResolvers<Record<string, unknown>>();
		transport.queryHandler = (query, input) => {
			if (query === "session.checkpoint") {
				return deferred.promise;
			}
			if (query === "transcript.list" && input.checkpointToken === "cp-live") {
				return {
					ok: true,
					page: {
						items: [
							{ id: "e2", type: "message", role: "assistant", body: "working", ts: "t2" },
							{ id: "e3", type: "message", role: "assistant", body: "finished", ts: "t3" },
							{ id: "e3", type: "message", role: "assistant", body: "finished", ts: "t3" },
						],
						complete: true,
						revision: "rev-2",
					},
				};
			}
			return undefined;
		};
		const refreshing = attached.refreshSnapshot({ throwOnFailure: true });
		// Duplicate checkpoint position is skipped, seq 6 then seq 7 are buffered in order.
		attached.ingestFrame(messageUpdateFrame(7, 5, "old"), 7, true);
		attached.ingestFrame(
			frame("message_start", 7, 6, {
				event: { type: "message_start", message: { role: "assistant", content: [] } },
			}),
			7,
			true,
		);
		attached.ingestFrame(messageUpdateFrame(7, 7, "live partial"), 7, true);
		deferred.resolve({
			ok: true,
			result: {
				checkpointToken: "cp-live",
				checkpoint: { revision: 3, generation: 7, seq: 5, idle: false },
			},
		});
		await refreshing;
		const snapshot = await attached.read(attached.handle);
		expect(snapshot.entries.map(entry => entry.id)).toEqual(["e2", "e3"]);
		expect(events.some(event => event?.type === "message_update")).toBe(true);
		expect(JSON.stringify(events.filter(Boolean))).not.toContain('"old"');
		// The buffered sequence advanced the ring watermark to 7; a replay at or below it is ignored.
		const count = events.length;
		attached.ingestFrame(messageUpdateFrame(7, 7, "duplicate live"), 7, true);
		expect(events.length).toBe(count);
		await attached.stop();
	});

	test("retention gap on transcript snapshot retries fresh and reports a persistent gap", async () => {
		const transport = new FakeTransport();
		let checkpointCalls = 0;
		let transcriptCalls = 0;
		transport.queryHandler = (query, input) => {
			if (query === "session.checkpoint") {
				checkpointCalls += 1;
				return {
					ok: true,
					result: {
						checkpointToken: checkpointCalls === 1 ? "cp-expired" : "cp-fresh",
						checkpoint: { revision: checkpointCalls, generation: 7, seq: 5, idle: false },
					},
				};
			}
			if (query === "transcript.list") {
				transcriptCalls += 1;
				if (input.checkpointToken === "cp-expired") {
					return {
						ok: false,
						error: { code: "resource_gone", message: "checkpoint expired", restartQuery: true },
					};
				}
				return {
					ok: true,
					page: {
						items: [{ id: "e9", type: "message", role: "assistant", body: "survived", ts: "t9" }],
						complete: true,
						revision: "rev-fresh",
					},
				};
			}
			return undefined;
		};
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			transport,
		});
		await attached.start();
		expect(checkpointCalls).toBe(2);
		expect(transcriptCalls).toBe(2);
		expect(attached.historyGap).toBe(true);
		const snapshot = await attached.read(attached.handle);
		expect(snapshot.entries.map(entry => entry.id)).toEqual(["e9"]);
		expect(snapshot.truncated).toBe(true);
		expect(snapshot.retentionGap).toBe(true);
		await attached.stop();
	});

	test("reconnect keeps cached transcript; generation replacement clears live state and fences stale frames", async () => {
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			transport,
		});
		await attached.start();
		attached.receiveAttachment(7, false);
		const events: Array<AgentEvent | undefined> = [];
		attached.subscribeFocus(attached.target, event => events.push(event));
		attached.ingestFrame(messageUpdateFrame(7, 6, "generation 7"), 7, true);
		expect(events.filter(Boolean)).toHaveLength(1);

		attached.markReconnecting();
		expect(attached.connectionState).toBe("reconnecting");
		expect(await attached.result(attached.handle, attached.target.turn)).toEqual({ status: "unknown" });
		const cached = await attached.read(attached.handle);
		expect(cached.entries.map(entry => entry.id)).toEqual(["e1", "e2"]);

		attached.receiveAttachment(7, false);
		await waitFor(() => attached.connectionState === "attached");
		events.length = 0;
		attached.ingestFrame(messageUpdateFrame(7, 7, "same generation"), 7, true);
		expect(events.filter(Boolean)).toHaveLength(1);

		transport.checkpointSeq = 0;
		transport.transcriptItems = [{ id: "g8", type: "message", role: "assistant", body: "replacement", ts: "t8" }];
		attached.receiveAttachment(8, false);
		await waitFor(() => attached.generation === 1 && attached.connectionState === "attached");
		await waitFor(() => attached.read !== undefined);
		await flush();
		const replaced = await attached.read(attached.handle);
		expect(replaced.entries.map(entry => entry.id)).toEqual(["g8"]);
		events.length = 0;
		attached.ingestFrame(messageUpdateFrame(7, 99, "stale generation"), 7, true);
		expect(events).toHaveLength(0);
		attached.ingestFrame(messageUpdateFrame(8, 1, "generation 8"), 8, true);
		expect(events.filter(event => event?.type === "message_update")).toHaveLength(1);

		attached.markUnavailable();
		expect(attached.connectionState).toBe("unavailable");
		expect(await attached.result(attached.handle, attached.target.turn)).toEqual({ status: "unknown" });
		attached.receiveAttachment(8, false);
		await waitFor(() => attached.connectionState === "attached");
		await attached.stop();
	});

	test("coalesced snapshot reads wait for the dirty retry after a generation replacement", async () => {
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			transport,
		});
		await attached.start();
		attached.receiveAttachment(7, false);
		await attached.read(attached.handle);

		let afterReplacement = false;
		let transcriptAttempts = 0;
		const firstAttemptStarted = Promise.withResolvers<void>();
		const releaseFirstAttempt = Promise.withResolvers<void>();
		transport.queryHandler = query => {
			if (!afterReplacement || query !== "transcript.list") return undefined;
			transcriptAttempts += 1;
			if (transcriptAttempts === 1) {
				firstAttemptStarted.resolve();
				return releaseFirstAttempt.promise.then(() => {
					throw new SdkClientError("timeout", "transient snapshot timeout");
				});
			}
			return {
				ok: true,
				page: {
					items: [{ id: "g8", type: "message", role: "assistant", body: "replacement", ts: "t8" }],
					complete: true,
					revision: "rev-2",
				},
			};
		};
		try {
			afterReplacement = true;
			attached.receiveAttachment(8, false);
			await firstAttemptStarted.promise;
			const readPromise = attached.read(attached.handle);
			await flush();
			releaseFirstAttempt.resolve();
			const snapshot = await readPromise;
			expect(transcriptAttempts).toBeGreaterThanOrEqual(2);
			expect(snapshot.entries.map(entry => entry.id)).toEqual(["g8"]);
			expect(snapshot.truncated).toBe(false);
			expect(snapshot.retentionGap).toBe(false);
		} finally {
			await attached.stop().catch(() => {});
		}
	});

	test("reports an incomplete replacement transcript and refreshes active focus when a background snapshot succeeds", async () => {
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			transport,
		});
		await attached.start();
		attached.receiveAttachment(7, false);
		await attached.read(attached.handle);

		let failSnapshots = true;
		let transcriptAttempts = 0;
		transport.queryHandler = query => {
			if (query !== "transcript.list") return undefined;
			transcriptAttempts += 1;
			if (failSnapshots) throw new SdkClientError("unavailable", "snapshot host unavailable");
			return {
				ok: true,
				page: {
					items: [{ id: "g8", type: "message", role: "assistant", body: "replacement", ts: "t8" }],
					complete: true,
					revision: "rev-2",
				},
			};
		};
		try {
			attached.receiveAttachment(8, false);
			await waitFor(() => transcriptAttempts >= 1, "replacement snapshot was not attempted");
			const incomplete = await attached.read(attached.handle);
			expect(incomplete.entries).toEqual([]);
			expect(incomplete.truncated).toBe(true);
			expect(incomplete.retentionGap).toBe(true);
			expect(attached.historyGap).toBe(false);

			await flush();
			const focusEvents: Array<AgentEvent | undefined> = [];
			attached.subscribeFocus(attached.target, event => focusEvents.push(event));
			failSnapshots = false;
			await attached.refreshSnapshot({ throwOnFailure: false });
			expect(focusEvents.length).toBeGreaterThan(0);
			const complete = await attached.read(attached.handle);
			expect(complete.entries.map(entry => entry.id)).toEqual(["g8"]);
			expect(complete.truncated).toBe(false);
			expect(complete.retentionGap).toBe(false);
		} finally {
			await attached.stop().catch(() => {});
		}
	});

	test("competing human prompts from two attach views reach the host control without local suppression", async () => {
		const transport = new FakeTransport();
		transport.info = { ...transport.info, streaming: true };
		const first = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		const second = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await first.start();
		await second.start();
		const [turnA, turnB] = await Promise.all([
			first.prompt(first.handle, "first terminal prompt", "terminal-a"),
			second.prompt(second.handle, "second terminal prompt", "terminal-b"),
		]);
		expect(turnA.clientRef).toBe("terminal-a");
		expect(turnB.clientRef).toBe("terminal-b");
		const prompts = transport.controls.filter(call => call.operation === "turn.prompt");
		expect(prompts.map(call => call.input.text)).toEqual(["first terminal prompt", "second terminal prompt"]);
		expect(prompts.map(call => call.options?.idempotencyKey)).toEqual(["terminal-a", "terminal-b"]);
		expect(prompts.every(call => call.input.clientRef !== undefined)).toBe(true);
		await first.stop();
		await second.stop();
	});

	test("stale turn status response cannot clear a newer active turn", async () => {
		const transport = new FakeTransport();
		const delayedA = Promise.withResolvers<Record<string, unknown>>();
		transport.queryHandler = (query, input) => {
			if (query === "turn.result" && input.commandId === "cmd-key-a" && input.turnId === "turn-key-a") {
				return delayedA.promise;
			}
			return undefined;
		};
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		attached.receiveAttachment(7, false);
		await attached.prompt(attached.handle, "first", "key-a");
		attached.ingestFrame(
			frame("agent_start", 7, undefined, {}, { commandId: "cmd-key-a", turnId: "turn-key-a" }),
			7,
			true,
		);
		await waitFor(() =>
			transport.queries.some(call => call.query === "turn.result" && call.input.turnId === "turn-key-a"),
		);
		await attached.prompt(attached.handle, "second", "key-b");
		delayedA.resolve({ ok: true, result: { status: "terminal_ok" } });
		await flush();
		expect(attached.running).toBe(true);
		expect(await attached.result(attached.handle, attached.target.turn)).toEqual({ status: "in_flight" });
		await attached.steer(attached.handle, attached.target.turn, "keep steering", "steer-b");
		const steer = transport.controls.findLast(call => call.operation === "turn.steer");
		expect(steer?.input.expectedSdkRunToken).toBe("cmd-key-b:turn-key-b");
		await attached.stop();
	});

	test("gate answers are exactly-once under duplicate presses and reuse one idempotency key on ambiguous retry", async () => {
		const gate = {
			gate_id: "gate-1",
			tag: "pending",
			stage: "plan",
			kind: "approval",
			schema: { type: "object", properties: { decision: { enum: ["approve"] } } },
			context: { title: "Approve plan?" },
			options: [{ value: { decision: "approve" }, label: "Approve" }],
		};
		const transport = new FakeTransport();
		transport.gates = [gate];
		const deferred = Promise.withResolvers<Record<string, unknown>>();
		transport.controlHandler = operation => {
			if (operation === "workflow.gate_answer") return deferred.promise;
			return undefined;
		};
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		expect(attached.pendingCount).toBe(1);
		const first = attached.answerGate("gate:gate-1", { decision: "approve" });
		const second = attached.answerGate("gate:gate-1", { decision: "approve" });
		await flush();
		expect(transport.controls.filter(call => call.operation === "workflow.gate_answer")).toHaveLength(1);
		deferred.resolve({ ok: true, result: { status: "accepted" } });
		await Promise.all([first, second]);
		expect(attached.pendingCount).toBe(0);
		await attached.stop();

		const retryTransport = new FakeTransport();
		retryTransport.gates = [gate];
		let attempts = 0;
		retryTransport.controlHandler = operation => {
			if (operation !== "workflow.gate_answer") return undefined;
			attempts += 1;
			if (attempts === 1) throw new SessionRouterError("ambiguous", "connection lost after send");
			return { ok: true, result: { status: "accepted" } };
		};
		const retrying = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport: retryTransport,
		});
		await retrying.start();
		await expect(retrying.answerGate("gate:gate-1", { decision: "approve" })).rejects.toThrow("connection lost");
		expect(retrying.pendingCount).toBe(1);
		await retrying.answerGate("gate:gate-1", { decision: "approve" });
		const gateCalls = retryTransport.controls.filter(call => call.operation === "workflow.gate_answer");
		expect(gateCalls).toHaveLength(2);
		expect(gateCalls[0]?.options?.idempotencyKey).toBeString();
		expect(gateCalls[1]?.options?.idempotencyKey).toBe(gateCalls[0]?.options?.idempotencyKey);
		expect(retrying.pendingCount).toBe(0);
		await retrying.stop();
	});

	test("read-only mode refuses every control without sending host frames and preserves writes for explicit control mode", async () => {
		const transport = new FakeTransport();
		transport.asks = [{ id: "ask-1", question: "Pick one", options: ["A"], interaction: "selector", controls: [] }];
		transport.permissions = [
			{
				id: "perm-1",
				toolCall: { name: "bash" },
				options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
				expiresAt: "2099-01-01T00:00:00.000Z",
			},
		];
		transport.gates = [
			{
				gate_id: "gate-1",
				tag: "pending",
				stage: "plan",
				kind: "approval",
				schema: {},
				context: { title: "Approve?" },
				options: [{ value: { decision: "approve" }, label: "Approve" }],
			},
		];
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			transport,
		});
		await attached.start();
		expect(attached.pendingCount).toBe(3);
		const attempts = [
			() => attached.prompt(attached.handle, "hello", "key-1"),
			() => attached.steer(attached.handle, attached.target.turn, "steer", "key-2"),
			() => attached.answerAsk("ask:ask-1", { kind: "value", value: "A" }),
			() => attached.answerPermission("permission:perm-1", "allow"),
			() => attached.answerGate("gate:gate-1", { decision: "approve" }),
			() => attached.cancelActiveTurn("turn"),
			() => attached.closeSession(),
		];
		for (const attempt of attempts) {
			await expect(attempt()).rejects.toMatchObject({ code: "read_only" });
		}
		expect(transport.controls).toHaveLength(0);
		expect(transport.operatorAborts).toHaveLength(0);
		expect(transport.closeCalls).toBe(0);
		attached.setControlMode(true);
		await expect(attached.prompt(attached.handle, "hello", "key-1")).resolves.toMatchObject({
			clientRef: "key-1",
		});
		expect(transport.controls.filter(call => call.operation === "turn.prompt")).toHaveLength(1);
		await attached.stop();
	});

	test("detach never cancels or closes the child; cancel and close are separate explicit actions", async () => {
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		await attached.prompt(attached.handle, "run", "prompt-1");
		await attached.stop();
		expect(transport.operatorAborts).toHaveLength(0);
		expect(transport.closeCalls).toBe(0);

		const cancelTransport = new FakeTransport();
		const cancelSession = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport: cancelTransport,
		});
		await cancelSession.start();
		await cancelSession.prompt(cancelSession.handle, "run", "prompt-cancel");
		const cancelled = await cancelSession.cancelActiveTurn("turn");
		expect(cancelled.aborted).toBe(true);
		expect(cancelTransport.operatorAborts).toEqual(["turn"]);
		expect(cancelTransport.closeCalls).toBe(0);
		expect(cancelTransport.controls.some(call => call.operation === "turn.abort")).toBe(false);
		await cancelSession.stop();
		expect(cancelTransport.closeCalls).toBe(0);

		const closeTransport = new FakeTransport();
		const closeSession = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport: closeTransport,
		});
		await closeSession.start();
		await expect(closeSession.closeSession()).resolves.toEqual({ status: "closed" });
		expect(closeTransport.closeCalls).toBe(1);
		expect(closeTransport.operatorAborts).toHaveLength(0);
		expect(closeSession.connectionState).toBe("closed");
		await closeSession.stop();
		expect(closeTransport.closeCalls).toBe(1);
	});

	test("pending interactions parse asks, permissions, and gates and refuse stale ids", async () => {
		const transport = new FakeTransport();
		transport.asks = [
			{
				id: "ask-1",
				question: "Choose a plan",
				options: ["Plan A", "Plan B"],
				interaction: "selector",
				controls: [{ id: "navigation_forward", kind: "navigation", label: "Done", enabled: true }],
				recommendedIndex: 1,
			},
		];
		transport.permissions = [
			{
				id: "perm-1",
				toolCall: { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
				options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
				expiresAt: "2099-01-01T00:00:00.000Z",
			},
		];
		transport.gates = [
			{
				gate_id: "gate-1",
				tag: "pending",
				stage: "deep-interview",
				kind: "ask",
				schema: { type: "object", properties: { selected: { items: { enum: ["Alpha", "Beta"] } } } },
				context: { title: "Clarify", prompt: "Which direction?" },
			},
		];
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		const pending = attached.pendingInteractions();
		expect(pending.map(item => item.kind)).toEqual(["ask", "permission", "gate"]);
		const ask = pending.find(item => item.kind === "ask");
		expect(ask?.kind === "ask" ? ask.recommendedIndex : undefined).toBe(1);
		const gate = pending.find(item => item.kind === "gate");
		expect(gate?.kind === "gate" ? gate.choices.map(choice => choice.label) : []).toEqual(["Alpha", "Beta"]);
		await attached.answerAsk("ask:ask-1", { kind: "value", value: "Plan A" });
		await attached.answerPermission("permission:perm-1", "allow");
		await attached.answerGate("gate:gate-1", { selected: ["Alpha"], other: false, action: "answer" });
		expect(transport.controls.map(call => call.operation)).toEqual([
			"ask.answer",
			"permission.respond",
			"workflow.gate_answer",
		]);
		await expect(attached.answerAsk("ask:missing", { kind: "value", value: "A" })).rejects.toMatchObject({
			code: "stale_request",
		});
		await attached.stop();
	});

	test("pending refresh follows continuation cursors for asks and gates", async () => {
		const transport = new FakeTransport();
		transport.queryHandler = async (query, _input, cursor) => {
			if (query === "ask.requests.list") {
				return cursor === undefined
					? {
							ok: true,
							page: {
								items: [{ id: "ask-1", question: "First", options: ["A"], interaction: "selector" }],
								complete: false,
								continuationCursor: "asks:2",
							},
						}
					: {
							ok: true,
							page: {
								items: [{ id: "ask-2", question: "Second", options: ["B"], interaction: "selector" }],
								complete: true,
							},
						};
			}
			if (query === "workflow.gates.list") {
				return cursor === undefined
					? {
							ok: true,
							page: {
								items: [{ gate_id: "gate-1", tag: "pending", stage: "plan", kind: "ask" }],
								complete: false,
								continuationCursor: "gates:2",
							},
						}
					: {
							ok: true,
							page: {
								items: [{ gate_id: "gate-2", tag: "pending", stage: "plan", kind: "ask" }],
								complete: true,
							},
						};
			}
			return undefined;
		};
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			transport,
		});
		await attached.start();
		expect(
			attached
				.pendingInteractions()
				.map(item => item.key)
				.filter(key => key.startsWith("ask:")),
		).toEqual(["ask:ask-1", "ask:ask-2"]);
		expect(
			attached
				.pendingInteractions()
				.map(item => item.key)
				.filter(key => key.startsWith("gate:")),
		).toEqual(["gate:gate-1", "gate:gate-2"]);
		expect(transport.queries.filter(query => query.query === "ask.requests.list").map(query => query.cursor)).toEqual(
			[undefined, "asks:2"],
		);
		expect(
			transport.queries.filter(query => query.query === "workflow.gates.list").map(query => query.cursor),
		).toEqual([undefined, "gates:2"]);
		await attached.stop();
	});

	test("advertises gate and execution-approval responder capabilities only while control mode is active", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-responder-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "responder-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		await getSecureLocalAuthority(agentDir);
		const capabilities: Array<readonly string[] | undefined> = [];
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async authority => {
					capabilities.push(authority.capabilities);
					return attachRouterClient(sessionId, repo);
				},
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			expect(capabilities).toHaveLength(1);
			expect(capabilities[0]).not.toContain("gate_responder_v1");
			expect(capabilities[0]).not.toContain("execution_approval_responder_v1");
			attached.setControlMode(true);
			await waitFor(() => capabilities.length === 2, "control-mode capability renegotiation did not reconnect");
			expect(capabilities[1]).toContain("gate_responder_v1");
			expect(capabilities[1]).toContain("execution_approval_responder_v1");
			attached.setControlMode(false);
			await waitFor(() => capabilities.length === 3, "read-only capability renegotiation did not reconnect");
			expect(capabilities[2]).not.toContain("gate_responder_v1");
			expect(capabilities[2]).not.toContain("execution_approval_responder_v1");
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("keeps router retries alive when a live session connects after the router startup budget", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-slow-connect-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "slow-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		const connectGate = Promise.withResolvers<void>();
		let connectAttempts = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			attachmentReadyTimeoutMs: 2_000,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => {
					connectAttempts += 1;
					await connectGate.promise;
					return attachRouterClient(sessionId, repo);
				},
				startupAttachBudgetMs: 25,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			const starting = attached.start();
			await waitFor(() => connectAttempts === 1, "router never attempted the live session connect");
			await Bun.sleep(60);
			expect(attached.connectionState).toBe("connecting");
			connectGate.resolve();
			await starting;
			expect(attached.connectionState).toBe("attached");
			expect(connectAttempts).toBe(1);
		} finally {
			connectGate.resolve();
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("reports a caller timeout separately from absence and keeps retries running", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-timeout-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "timeout-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		const connectGate = Promise.withResolvers<void>();
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			attachmentReadyTimeoutMs: 80,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => {
					await connectGate.promise;
					return attachRouterClient(sessionId, repo);
				},
				startupAttachBudgetMs: 15,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await expect(attached.start()).rejects.toMatchObject({ code: "timeout" });
			expect(attached.connectionState).toBe("connecting");
			connectGate.resolve();
			await waitFor(() => attached.connectionState === "attached", "router retry was stopped after timeout");
		} finally {
			connectGate.resolve();
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("reports definitive absence as unavailable without waiting for the readiness timeout", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-absent-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		let connectAttempts = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId: "missing-session",
			pollIntervalMs: 0,
			attachmentReadyTimeoutMs: 2_000,
			lifecycle: hostedChildLifecycle(repo, "missing-session", 1, { present: false }),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, undefined),
				createClient: async () => {
					connectAttempts += 1;
					throw new Error("missing session must not connect");
				},
				startupAttachBudgetMs: 25,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			const startedAt = Date.now();
			await expect(attached.start()).rejects.toMatchObject({ code: "session_unavailable" });
			expect(Date.now() - startedAt).toBeLessThan(1_000);
			expect(attached.connectionState).toBe("unavailable");
			expect(connectAttempts).toBe(0);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("refuses live sessions without an authoritative Broker hosted-child relation", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-non-child-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "non-child-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		let connectAttempts = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs, { relation: null }),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => {
					connectAttempts += 1;
					throw new Error("non-child session must not connect");
				},
				startupAttachBudgetMs: 25,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await expect(attached.start()).rejects.toMatchObject({ code: "not_hosted_child" });
			expect(attached.connectionState).toBe("unavailable");
			expect(connectAttempts).toBe(0);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("refuses a hosted-child relation for a different child", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-wrong-child-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "wrong-child-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		const wrongRelation = {
			...hostedChildRelation(repo, sessionId),
			childSessionId: "another-child",
		};
		let connectAttempts = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs, { relation: wrongRelation }),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => {
					connectAttempts += 1;
					throw new Error("mismatched child relation must not connect");
				},
				startupAttachBudgetMs: 25,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await expect(attached.start()).rejects.toMatchObject({ code: "not_hosted_child" });
			expect(attached.connectionState).toBe("unavailable");
			expect(connectAttempts).toBe(0);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("fails closed when the authorized hosted-child endpoint is replaced before attachment", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-replaced-child-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "replaced-child-session";
		const authorizedMtimeMs = await writeAttachEndpoint(repo, sessionId);
		let connectAttempts = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle: hostedChildLifecycle(repo, sessionId, authorizedMtimeMs),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, authorizedMtimeMs + 1),
				createClient: async () => {
					connectAttempts += 1;
					throw new Error("replaced endpoint must not connect");
				},
				startupAttachBudgetMs: 25,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await expect(attached.start()).rejects.toMatchObject({ code: "session_unavailable" });
			expect(attached.connectionState).toBe("unavailable");
			expect(connectAttempts).toBe(0);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("rebinds initial attach when the same hosted child re-registers before the first index refresh", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-initial-rebind-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "initial-rebind-session";
		const endpointMtimeMsB = await writeAttachEndpoint(repo, sessionId);
		const indexState = { generation: 2, endpointMtimeMs: endpointMtimeMsB };
		const incarnationA = endpointIncarnation(
			{ endpointGeneration: 1, endpointMtimeMs: Math.max(1, endpointMtimeMsB - 1), pid: process.pid },
			sessionId,
		)!;
		const incarnationB = endpointIncarnation(
			{ endpointGeneration: 2, endpointMtimeMs: endpointMtimeMsB, pid: process.pid },
			sessionId,
		)!;
		const relation = hostedChildRelation(repo, sessionId);
		let lookups = 0;
		const lifecycle = {
			list: async () => {
				lookups += 1;
				const current =
					lookups === 1
						? { generation: 1, incarnation: incarnationA }
						: { generation: 2, incarnation: incarnationB };
				return {
					ok: true,
					operation: "session.list",
					result: {
						indexSeq: current.generation,
						warnings: [],
						sessions: [
							{
								sessionId,
								live: true,
								endpointGeneration: current.generation,
								endpointIncarnation: current.incarnation,
								spawnRelation: relation,
							},
						],
					},
				};
			},
		} as unknown as SessionLifecycleService;
		let clientsConnected = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle,
			routerDeps: {
				createIndex: () => dynamicRouterIndex(repo, sessionId, indexState),
				createClient: async () => {
					clientsConnected += 1;
					return attachRouterClientForGeneration(sessionId, repo, () => indexState.generation);
				},
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			expect(attached.connectionState).toBe("attached");
			expect(attached.attachmentGeneration).toBe(2);
			expect(lookups).toBe(2);
			expect(clientsConnected).toBe(1);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("refuses initial rebind when the re-registered authority changes the hosted relation", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-initial-rebind-relation-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "initial-rebind-relation-session";
		const endpointMtimeMsB = await writeAttachEndpoint(repo, sessionId);
		const indexState = { generation: 2, endpointMtimeMs: endpointMtimeMsB };
		const incarnationA = endpointIncarnation(
			{ endpointGeneration: 1, endpointMtimeMs: Math.max(1, endpointMtimeMsB - 1), pid: process.pid },
			sessionId,
		)!;
		const incarnationB = endpointIncarnation(
			{ endpointGeneration: 2, endpointMtimeMs: endpointMtimeMsB, pid: process.pid },
			sessionId,
		)!;
		const relation = hostedChildRelation(repo, sessionId);
		let lookups = 0;
		const lifecycle = {
			list: async () => {
				lookups += 1;
				const first = lookups === 1;
				return {
					ok: true,
					operation: "session.list",
					result: {
						indexSeq: first ? 1 : 2,
						warnings: [],
						sessions: [
							{
								sessionId,
								live: true,
								endpointGeneration: first ? 1 : 2,
								endpointIncarnation: first ? incarnationA : incarnationB,
								spawnRelation: first ? relation : { ...relation, relationId: "relation-changed" },
							},
						],
					},
				};
			},
		} as unknown as SessionLifecycleService;
		let clientsConnected = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle,
			routerDeps: {
				createIndex: () => dynamicRouterIndex(repo, sessionId, indexState),
				createClient: async () => {
					clientsConnected += 1;
					return attachRouterClientForGeneration(sessionId, repo, () => indexState.generation);
				},
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await expect(attached.start()).rejects.toMatchObject({ code: "not_hosted_child" });
			expect(attached.connectionState).toBe("unavailable");
			expect(clientsConnected).toBe(0);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("rebinds an open attach after the same child host is replaced with a new endpoint incarnation", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-rebind-child-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "rebind-child-session";
		const endpointMtimeMsA = await writeAttachEndpoint(repo, sessionId);
		const incarnationA = endpointIncarnation(
			{ endpointGeneration: 1, endpointMtimeMs: endpointMtimeMsA, pid: process.pid },
			sessionId,
		)!;
		const indexState = { generation: 1, endpointMtimeMs: endpointMtimeMsA };
		let generation = 1;
		let incarnation = incarnationA;
		const relation = hostedChildRelation(repo, sessionId);
		const lifecycle = {
			list: async () => ({
				ok: true,
				operation: "session.list",
				result: {
					indexSeq: generation,
					warnings: [],
					sessions: [
						{
							sessionId,
							live: true,
							endpointGeneration: generation,
							endpointIncarnation: incarnation,
							spawnRelation: relation,
						},
					],
				},
			}),
		} as unknown as SessionLifecycleService;
		let intervalTick: (() => void) | undefined;
		let clientsConnected = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle,
			routerDeps: {
				createIndex: () => dynamicRouterIndex(repo, sessionId, indexState),
				createClient: async () => {
					clientsConnected += 1;
					return attachRouterClientForGeneration(sessionId, repo, () => generation);
				},
				startupAttachBudgetMs: 250,
				setInterval: ((callback: () => void) => {
					intervalTick = callback;
					return 0;
				}) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			expect(attached.attachmentGeneration).toBe(1);
			await Bun.sleep(5);
			const endpointMtimeMsB = await writeAttachEndpoint(repo, sessionId);
			const incarnationB = endpointIncarnation(
				{ endpointGeneration: 2, endpointMtimeMs: endpointMtimeMsB, pid: process.pid },
				sessionId,
			)!;
			indexState.generation = 2;
			indexState.endpointMtimeMs = endpointMtimeMsB;
			generation = 2;
			incarnation = incarnationB;
			intervalTick?.();
			await waitFor(
				() =>
					attached.connectionState === "attached" && attached.attachmentGeneration === 2 && clientsConnected === 2,
				"open attach did not rebind to the replacement host generation",
			);
			expect(attached.generation).toBe(1);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("moves an open attach to reopen_required when a replacement host changes the captured hosted relation", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-reopen-child-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "reopen-child-session";
		const endpointMtimeMsA = await writeAttachEndpoint(repo, sessionId);
		const incarnationA = endpointIncarnation(
			{ endpointGeneration: 1, endpointMtimeMs: endpointMtimeMsA, pid: process.pid },
			sessionId,
		)!;
		const indexState = { generation: 1, endpointMtimeMs: endpointMtimeMsA };
		let generation = 1;
		let incarnation = incarnationA;
		let relation = hostedChildRelation(repo, sessionId);
		const lifecycle = {
			list: async () => ({
				ok: true,
				operation: "session.list",
				result: {
					indexSeq: generation,
					warnings: [],
					sessions: [
						{
							sessionId,
							live: true,
							endpointGeneration: generation,
							endpointIncarnation: incarnation,
							spawnRelation: relation,
						},
					],
				},
			}),
		} as unknown as SessionLifecycleService;
		let intervalTick: (() => void) | undefined;
		let clientsConnected = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle,
			routerDeps: {
				createIndex: () => dynamicRouterIndex(repo, sessionId, indexState),
				createClient: async () => {
					clientsConnected += 1;
					return attachRouterClientForGeneration(sessionId, repo, () => generation);
				},
				startupAttachBudgetMs: 250,
				setInterval: ((callback: () => void) => {
					intervalTick = callback;
					return 0;
				}) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			await Bun.sleep(5);
			const endpointMtimeMsB = await writeAttachEndpoint(repo, sessionId);
			indexState.generation = 2;
			indexState.endpointMtimeMs = endpointMtimeMsB;
			generation = 2;
			incarnation = endpointIncarnation(
				{ endpointGeneration: 2, endpointMtimeMs: endpointMtimeMsB, pid: process.pid },
				sessionId,
			)!;
			relation = { ...relation, relationId: "relation-changed" };
			intervalTick?.();
			await waitFor(
				() => attached.connectionState === "reopen_required",
				"open attach did not enter reopen_required after relation change",
			);
			expect(clientsConnected).toBe(1);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("retries a transient hosted authority lookup during generation replacement", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-transient-recovery-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "transient-recovery-session";
		const endpointMtimeMsA = await writeAttachEndpoint(repo, sessionId);
		const incarnationA = endpointIncarnation(
			{ endpointGeneration: 1, endpointMtimeMs: endpointMtimeMsA, pid: process.pid },
			sessionId,
		)!;
		const indexState = { generation: 1, endpointMtimeMs: endpointMtimeMsA };
		let generation = 1;
		let incarnation = incarnationA;
		const relation = hostedChildRelation(repo, sessionId);
		let lookupCalls = 0;
		let failNextLookup = false;
		const lifecycle = {
			list: async () => {
				lookupCalls += 1;
				if (failNextLookup) {
					failNextLookup = false;
					return {
						ok: false,
						operation: "session.list",
						certainty: "retryable",
						error: { code: "unavailable", message: "transient broker unavailable" },
					};
				}
				return {
					ok: true,
					operation: "session.list",
					result: {
						indexSeq: generation,
						warnings: [],
						sessions: [
							{
								sessionId,
								live: true,
								endpointGeneration: generation,
								endpointIncarnation: incarnation,
								spawnRelation: relation,
							},
						],
					},
				};
			},
		} as unknown as SessionLifecycleService;
		let intervalTick: (() => void) | undefined;
		let clientsConnected = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle,
			routerDeps: {
				createIndex: () => dynamicRouterIndex(repo, sessionId, indexState),
				createClient: async () => {
					clientsConnected += 1;
					return attachRouterClientForGeneration(sessionId, repo, () => generation);
				},
				startupAttachBudgetMs: 250,
				setInterval: ((callback: () => void) => {
					intervalTick = callback;
					return 0;
				}) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			expect(attached.attachmentGeneration).toBe(1);
			await Bun.sleep(5);
			const endpointMtimeMsB = await writeAttachEndpoint(repo, sessionId);
			const incarnationB = endpointIncarnation(
				{ endpointGeneration: 2, endpointMtimeMs: endpointMtimeMsB, pid: process.pid },
				sessionId,
			)!;
			indexState.generation = 2;
			indexState.endpointMtimeMs = endpointMtimeMsB;
			generation = 2;
			incarnation = incarnationB;
			const lookupsBeforeReplacement = lookupCalls;
			failNextLookup = true;
			intervalTick?.();
			await waitFor(
				() =>
					attached.connectionState === "attached" && attached.attachmentGeneration === 2 && clientsConnected === 2,
				"open attach did not retry a transient authority lookup and rebind",
			);
			expect(lookupCalls).toBeGreaterThanOrEqual(lookupsBeforeReplacement + 2);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("retries an uncertain post-send SDK snapshot timeout independently of socket reconnect", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-uncertain-snapshot-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "uncertain-snapshot-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		let transcriptAttempts = 0;
		let clientConnects = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => {
					clientConnects += 1;
					const base = attachRouterClient(sessionId, repo);
					return {
						...base,
						request: async (frame, options) => {
							if (frame.type === "query_request" && frame.query === "transcript.list") {
								transcriptAttempts += 1;
								if (transcriptAttempts === 1) {
									throw new SdkClientError(
										"uncertain_after_send",
										"SDK session request deadline elapsed after dispatch.",
									);
								}
								return {
									ok: true,
									page: {
										items: [
											{
												id: "after-uncertain",
												type: "message",
												role: "assistant",
												body: "recovered without reconnect",
												ts: "t1",
											},
										],
										complete: true,
										revision: "rev-1",
									},
								};
							}
							return await base.request(frame, options);
						},
					};
				},
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await expect(attached.start()).rejects.toMatchObject({ code: "uncertain_after_send" });
			expect(attached.connectionState).toBe("reconnecting");
			expect(clientConnects).toBe(1);
			await waitFor(
				() => attached.connectionState === "attached",
				"attach did not recover its snapshot without a socket reconnect",
			);
			await waitFor(() => transcriptAttempts >= 2, "initial snapshot was not retried");
			const deadline = Date.now() + 2_000;
			let entryIds: string[] = [];
			while (Date.now() < deadline) {
				entryIds = (await attached.read(attached.handle)).entries.map(entry => entry.id);
				if (entryIds.includes("after-uncertain")) break;
				await Bun.sleep(5);
			}
			expect(entryIds).toContain("after-uncertain");
			expect(clientConnects).toBe(1);
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("keeps the Router retrying after a lost initial transcript response and reacquires the snapshot on reconnect", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-lost-snapshot-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "lost-snapshot-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		let reconnect: (() => void) | undefined;
		let transcriptAttempts = 0;
		let clientConnects = 0;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => {
					clientConnects += 1;
					const base = attachRouterClient(sessionId, repo);
					return {
						...base,
						onReconnect: (handler: () => void) => {
							reconnect = handler;
							return () => {
								reconnect = undefined;
							};
						},
						request: async (requestFrame, options) => {
							if (requestFrame.type === "query_request" && requestFrame.query === "transcript.list") {
								transcriptAttempts += 1;
								if (transcriptAttempts === 1)
									throw new SessionRouterError("ambiguous", "lost initial transcript response");
								return {
									ok: true,
									page: {
										items: [
											{
												id: "after-reconnect",
												type: "message",
												role: "assistant",
												body: "recovered after reconnect",
												ts: "t1",
											},
										],
										complete: true,
										revision: "rev-1",
									},
								};
							}
							return await base.request(requestFrame, options);
						},
					};
				},
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await expect(attached.start()).rejects.toMatchObject({ phase: "ambiguous" });
			expect(attached.connectionState).toBe("reconnecting");
			expect(clientConnects).toBe(1);
			await waitFor(() => reconnect !== undefined, "client did not register a reconnect handler");
			reconnect?.();
			await waitFor(() => attached.connectionState === "attached", "attach did not recover after reconnect");
			await waitFor(() => transcriptAttempts >= 2, "snapshot was not reacquired after reconnect");
			const deadline = Date.now() + 2_000;
			let entryIds: string[] = [];
			while (Date.now() < deadline) {
				entryIds = (await attached.read(attached.handle)).entries.map(entry => entry.id);
				if (entryIds.includes("after-reconnect")) break;
				await Bun.sleep(5);
			}
			expect(entryIds).toContain("after-reconnect");
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("refreshes cached close authority after definitive endpoint_stale and observed generation replacement", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-close-stale-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "close-stale-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		const incarnationA = endpointIncarnation(
			{ endpointGeneration: 1, endpointMtimeMs, pid: process.pid },
			sessionId,
		)!;
		const incarnationB = "b".repeat(64);
		let currentGeneration = 1;
		let currentIncarnation = incarnationA;
		let listCalls = 0;
		let closeCalls = 0;
		const closeRequests: Array<{ requestKey: string; target: Record<string, unknown> }> = [];
		const lifecycle = {
			list: async (_request: unknown) => {
				listCalls += 1;
				return {
					ok: true,
					operation: "session.list",
					result: {
						sessions: [
							{
								sessionId,
								live: true,
								endpointGeneration: currentGeneration,
								endpointIncarnation: currentIncarnation,
								spawnRelation: hostedChildRelation(repo, sessionId),
							},
						],
					},
				};
			},
			close: async (request: { requestKey: string; target: Record<string, unknown> }) => {
				closeRequests.push(request);
				closeCalls += 1;
				if (closeCalls === 1) {
					return {
						ok: false,
						operation: "session.close",
						certainty: "terminal",
						error: { code: "endpoint_stale", message: "session endpoint is stale" },
					};
				}
				return { ok: true, operation: "session.close", result: { sessionId, closed: true } };
			},
		} as unknown as SessionLifecycleService;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			controlMode: true,
			lifecycle,
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => attachRouterClient(sessionId, repo),
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			listCalls = 0;
			await expect(attached.closeSession()).rejects.toMatchObject({ code: "endpoint_stale" });
			expect(listCalls).toBe(1);
			expect(closeRequests[0]?.target).toMatchObject({
				sessionId,
				endpointGeneration: 1,
				endpointIncarnation: incarnationA,
			});
			currentGeneration = 2;
			currentIncarnation = incarnationB;
			attached.receiveAttachment(2, false);
			await expect(attached.closeSession()).resolves.toEqual({ sessionId, closed: true });
			expect(listCalls).toBe(2);
			expect(closeRequests[1]?.target).toMatchObject({
				sessionId,
				endpointGeneration: 2,
				endpointIncarnation: incarnationB,
			});
			expect(closeRequests[1]?.requestKey).not.toBe(closeRequests[0]?.requestKey);
			expect(attached.connectionState).toBe("closed");
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("refreshes cached close authority after same-generation endpoint replacement", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-close-same-gen-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "close-same-generation-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		const incarnationA = endpointIncarnation(
			{ endpointGeneration: 1, endpointMtimeMs, pid: process.pid },
			sessionId,
		)!;
		const incarnationB = "f".repeat(64);
		let currentIncarnation = incarnationA;
		let listCalls = 0;
		let closeCalls = 0;
		const closeRequests: Array<{ requestKey: string; target: Record<string, unknown> }> = [];
		const lifecycle = {
			list: async (_request: unknown) => {
				listCalls += 1;
				return {
					ok: true,
					operation: "session.list",
					result: {
						sessions: [
							{
								sessionId,
								live: true,
								endpointGeneration: 1,
								endpointIncarnation: currentIncarnation,
								spawnRelation: hostedChildRelation(repo, sessionId),
							},
						],
					},
				};
			},
			close: async (request: { requestKey: string; target: Record<string, unknown> }) => {
				closeRequests.push(request);
				closeCalls += 1;
				if (closeCalls === 1) {
					return {
						ok: false,
						operation: "session.close",
						certainty: "terminal",
						error: { code: "endpoint_stale", message: "session endpoint was replaced" },
					};
				}
				return { ok: true, operation: "session.close", result: { sessionId, closed: true } };
			},
		} as unknown as SessionLifecycleService;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			controlMode: true,
			lifecycle,
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => attachRouterClient(sessionId, repo),
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			listCalls = 0;
			await expect(attached.closeSession()).rejects.toMatchObject({ code: "endpoint_stale" });
			expect(listCalls).toBe(1);
			currentIncarnation = incarnationB;
			await expect(attached.closeSession()).resolves.toEqual({ sessionId, closed: true });
			expect(listCalls).toBe(2);
			expect(closeRequests[0]?.target).toMatchObject({
				sessionId,
				endpointGeneration: 1,
				endpointIncarnation: incarnationA,
			});
			expect(closeRequests[1]?.target).toMatchObject({
				sessionId,
				endpointGeneration: 1,
				endpointIncarnation: incarnationB,
			});
			expect(closeRequests[1]?.requestKey).not.toBe(closeRequests[0]?.requestKey);
			expect(attached.connectionState).toBe("closed");
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("retains cached close authority and key for ambiguous close outcomes", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-close-ambiguous-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "close-ambiguous-session";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		const incarnationA = endpointIncarnation(
			{ endpointGeneration: 1, endpointMtimeMs, pid: process.pid },
			sessionId,
		)!;
		const incarnationB = "d".repeat(64);
		let currentGeneration = 1;
		let currentIncarnation = incarnationA;
		let listCalls = 0;
		let closeCalls = 0;
		const closeRequests: Array<{ requestKey: string; target: Record<string, unknown> }> = [];
		const lifecycle = {
			list: async (_request: unknown) => {
				listCalls += 1;
				return {
					ok: true,
					operation: "session.list",
					result: {
						sessions: [
							{
								sessionId,
								live: true,
								endpointGeneration: currentGeneration,
								endpointIncarnation: currentIncarnation,
								spawnRelation: hostedChildRelation(repo, sessionId),
							},
						],
					},
				};
			},
			close: async (request: { requestKey: string; target: Record<string, unknown> }) => {
				closeRequests.push(request);
				closeCalls += 1;
				if (closeCalls === 1) {
					return {
						ok: false,
						operation: "session.close",
						certainty: "uncertain",
						error: { code: "timeout", message: "close outcome is uncertain" },
					};
				}
				return { ok: true, operation: "session.close", result: { sessionId, closed: true } };
			},
		} as unknown as SessionLifecycleService;
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			controlMode: true,
			lifecycle,
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => attachRouterClient(sessionId, repo),
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			listCalls = 0;
			await expect(attached.closeSession()).rejects.toMatchObject({ code: "timeout" });
			expect(listCalls).toBe(1);
			currentGeneration = 2;
			currentIncarnation = incarnationB;
			attached.receiveAttachment(2, false);
			await expect(attached.closeSession()).resolves.toEqual({ sessionId, closed: true });
			expect(listCalls).toBe(1);
			expect(closeRequests).toHaveLength(2);
			expect(closeRequests[1]?.requestKey).toBe(closeRequests[0]?.requestKey);
			expect(closeRequests[1]?.target).toEqual(closeRequests[0]?.target);
			expect(attached.connectionState).toBe("closed");
		} finally {
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("broker operator abort stays within the control key limit for the longest canonical session id", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-long-id-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "a".repeat(128);
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		await writeBrokerDiscovery(agentDir, {
			version: 1,
			protocolVersion: 3,
			packageGeneration: "test",
			ownerId: "fixture",
			pid: process.pid,
			host: "127.0.0.1",
			port: 12345,
			url: "ws://127.0.0.1:12345",
			token: "broker-token",
			startedAt: 1,
			heartbeatAt: Date.now(),
		});
		const globalCalls: Array<{
			operation: string;
			input: Record<string, unknown>;
			options?: { idempotencyKey?: string };
		}> = [];
		const fakeBrokerClient = {
			supportsCapability: () => true,
			global: async (operation: string, input: Record<string, unknown>, options?: { idempotencyKey?: string }) => {
				globalCalls.push({ operation, input, ...(options ? { options } : {}) });
				return { ok: true, result: { aborted: true, turn: "stopped" } };
			},
			close: async () => {},
		} as unknown as SdkClient;
		const connectSpy = spyOn(SdkClient, "connect").mockResolvedValue(fakeBrokerClient);
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			controlMode: true,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => attachRouterClient(sessionId, repo, "cmd-long:turn-long"),
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			await attached.cancelActiveTurn("turn");
			await attached.cancelActiveTurn("owned");
			expect(globalCalls).toHaveLength(2);
			for (const call of globalCalls) {
				expect(call.operation).toBe("session.control");
				expect(call.input).toMatchObject({
					sessionId,
					operation: "turn.abort",
					input: { expectedSdkRunToken: "cmd-long:turn-long" },
				});
				const key = call.options?.idempotencyKey;
				expect(typeof key).toBe("string");
				expect(new TextEncoder().encode(key ?? "").length).toBeLessThanOrEqual(128);
				expect(key).not.toContain(sessionId);
			}
			expect(globalCalls[0]?.options?.idempotencyKey).not.toBe(globalCalls[1]?.options?.idempotencyKey);
		} finally {
			connectSpy.mockRestore();
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("discards a delayed session.info response that sampled an older active turn", async () => {
		const transport = new FakeTransport();
		const delayedInfo = Promise.withResolvers<Record<string, unknown>>();
		let infoCalls = 0;
		transport.queryHandler = query => {
			if (query !== "session.info") return undefined;
			infoCalls += 1;
			return infoCalls === 1 ? undefined : delayedInfo.promise;
		};
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		attached.ingestFrame(
			frame("message_end", 7, 1, {
				event: { type: "message_end", message: { role: "assistant", content: [] } },
			}),
			7,
			true,
		);
		await waitFor(() => infoCalls === 2, "delayed info refresh did not start");
		const accepted = await attached.prompt(attached.handle, "newer prompt", "newer-key");
		delayedInfo.resolve({
			ok: true,
			result: {
				...transport.info,
				streaming: true,
				run: { state: "running", activeSdkRunToken: "cmd-old:turn-old" },
			},
		});
		await flush();
		await attached.cancelActiveTurn("turn");
		expect(transport.operatorAbortOptions.at(-1)?.options?.expectedSdkRunToken).toBe(
			`${accepted.commandId}:${accepted.turnId}`,
		);
		await attached.stop();
	});

	test("late attach restores an authoritative run identity from session.info for token-bound cancellation", async () => {
		const transport = new FakeTransport();
		transport.info = {
			...transport.info,
			run: { state: "running", activeSdkRunToken: "cmd-late:turn-late" },
		};
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		expect(attached.running).toBe(true);
		const result = await attached.cancelActiveTurn("turn");
		expect(result).toMatchObject({ aborted: true, turn: "stopped" });
		expect(transport.operatorAborts).toEqual(["turn"]);
		expect(transport.operatorAbortOptions[0]?.options?.expectedSdkRunToken).toBe("cmd-late:turn-late");
		await attached.stop();
	});

	test("replay eviction without an authoritative run identity fails closed instead of dispatching an unbound abort", async () => {
		const transport = new FakeTransport();
		transport.info = { ...transport.info, run: { state: "running" } };
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		expect(attached.running).toBe(true);
		await expect(attached.cancelActiveTurn("turn")).rejects.toMatchObject({
			code: "abort_target_unavailable",
		});
		expect(transport.operatorAborts).toHaveLength(0);
		await attached.stop();
	});

	test("idle attach cancellation returns no_active_turn without dispatching an unbound abort", async () => {
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		await expect(attached.cancelActiveTurn("turn")).resolves.toEqual({
			ok: true,
			aborted: false,
			turn: "no_active_turn",
		});
		expect(transport.operatorAborts).toHaveLength(0);
		await attached.stop();
	});

	test("delayed abort admission sends the attached run token so a successor already active at host admission is preserved", async () => {
		const transport = new FakeTransport();
		transport.info = {
			...transport.info,
			run: { state: "running", activeSdkRunToken: "cmd-original:turn-original" },
		};
		transport.operatorAbortHandler = (_scope, options) => {
			expect(options?.expectedSdkRunToken).toBe("cmd-original:turn-original");
			return { ok: true, selection: "turn", turn: "no_active_turn", terminal: "terminal_no_effect" };
		};
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		await attached.start();
		await expect(attached.cancelActiveTurn("turn")).resolves.toMatchObject({ turn: "no_active_turn" });
		expect(transport.operatorAborts).toEqual(["turn"]);
		await attached.stop();
	});

	test("broker operator abort fails closed when the broker lacks token-bound capability", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-attach-old-broker-"));
		const agentDir = path.join(repo, ".gjc", "agent");
		const sessionId = "old-broker-attach";
		const endpointMtimeMs = await writeAttachEndpoint(repo, sessionId);
		await writeBrokerDiscovery(agentDir, {
			version: 1,
			protocolVersion: 3,
			packageGeneration: "test",
			ownerId: "fixture",
			pid: process.pid,
			host: "127.0.0.1",
			port: 12345,
			url: "ws://127.0.0.1:12345",
			token: "broker-token",
			startedAt: 1,
			heartbeatAt: Date.now(),
		});
		let globalCalls = 0;
		const fakeBrokerClient = {
			supportsCapability: () => false,
			global: async () => {
				globalCalls += 1;
				return { ok: true, result: { aborted: true, turn: "stopped" } };
			},
			close: async () => {},
		} as unknown as SdkClient;
		const connectSpy = spyOn(SdkClient, "connect").mockResolvedValue(fakeBrokerClient);
		const attached = new AttachedSession({
			agentDir,
			sessionId,
			pollIntervalMs: 0,
			controlMode: true,
			lifecycle: hostedChildLifecycle(repo, sessionId, endpointMtimeMs),
			routerDeps: {
				createIndex: () => attachRouterIndex(repo, sessionId, endpointMtimeMs),
				createClient: async () => attachRouterClient(sessionId, repo, "cmd-late:turn-late"),
				startupAttachBudgetMs: 250,
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
			},
		});
		try {
			await attached.start();
			await expect(attached.cancelActiveTurn("turn")).rejects.toMatchObject({
				code: "operator_control_unsupported",
			});
			expect(globalCalls).toBe(0);
		} finally {
			connectSpy.mockRestore();
			await attached.stop().catch(() => {});
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("refuses to reuse an unresolved cancellation key when the active run cannot be confirmed", async () => {
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		try {
			await attached.start();
			await attached.prompt(attached.handle, "first", "turn-a");
			transport.operatorAbortHandler = () => {
				throw new SdkClientError("timeout", "Cancellation response was lost.");
			};
			await expect(attached.cancelActiveTurn("turn")).rejects.toThrow("Cancellation response was lost.");
			expect(transport.operatorAborts).toHaveLength(1);
			transport.queryHandler = query => {
				if (query === "session.info") throw new Error("session info unavailable");
				return undefined;
			};
			await expect(attached.cancelActiveTurn("turn")).rejects.toMatchObject({
				code: "abort_target_unavailable",
			});
			expect(transport.operatorAborts).toHaveLength(1);
		} finally {
			await attached.stop();
		}
	});
});
