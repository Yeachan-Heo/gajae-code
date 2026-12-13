import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage, type AgentTool } from "@gajae-code/agent-core";
import type { Message, ToolCall } from "@gajae-code/ai";
import { createMockModel, type MockHandler, registerMockApi } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import {
	loadEntriesFromFile,
	SessionAppendPersistenceError,
	SessionManager,
} from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { z } from "zod";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { mulberry32 } from "./helpers/seeded-random";

registerMockApi();

type IrcRecord = Extract<AgentMessage, { role: "custom" }>;

function ircRecords(messages: readonly AgentMessage[]): IrcRecord[] {
	return messages.filter(
		(message): message is IrcRecord => message.role === "custom" && message.customType.startsWith("irc:"),
	);
}

/**
 * The question carried by an `irc:incoming` record. Inbound peer text is framed as
 * untrusted data (`frameUntrustedIrcInbound`), so the payload is the JSON envelope
 * on the last line; an unframed record keeps its bare last line.
 */
function incomingLabel(record: IrcRecord): string {
	const lastLine = String(record.content).split("\n").at(-1) ?? "";
	try {
		const parsed = JSON.parse(lastLine) as { message?: unknown };
		if (typeof parsed.message === "string") return parsed.message;
	} catch {
		// Not framed: the last line is the label itself.
	}
	return lastLine;
}

function incomingLabels(messages: readonly AgentMessage[]): string[] {
	return ircRecords(messages)
		.filter(record => record.customType === "irc:incoming")
		.map(record => incomingLabel(record));
}

const sessions: AgentSession[] = [];
const tempDirs: TempDir[] = [];

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for the re-armed exchange");
		await Bun.sleep(5);
	}
}

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const directory of tempDirs.splice(0)) await directory.remove();
});

interface HarnessOptions {
	/** Defaults to the agent default, `one-at-a-time`. */
	readonly steeringMode?: "all" | "one-at-a-time";
	/** Drives a real tool pause between two provider steps. */
	readonly pausedTool?: boolean;
	readonly sessionManager?: SessionManager;
	readonly backgroundReplies?: readonly MockHandler[];
	readonly getBackgroundApiKey?: () => Promise<string>;
}

interface Harness {
	readonly session: AgentSession;
	readonly agent: Agent;
	/** Messages handed to the provider, one snapshot per request. */
	readonly requests: AgentMessage[][];
	readonly modelRequests: Message[][];
	readonly providerCalls: () => number;
	/** First provider step opened. */
	readonly firstStream: Promise<void>;
	/** The paused tool started executing. */
	readonly toolStarted: Promise<void>;
	/** Second provider step opened (with a genuine delta before it ends). */
	readonly secondStream: Promise<void>;
	releaseFirstStream(): void;
	releaseTool(): void;
	releaseSecondStream(): void;
}

function createHarness(options: HarnessOptions = {}): Harness {
	// The agent loop runs on the scripted stream below; the mock provider answers
	// the ephemeral `respondAsBackground` reply generation.
	const model = createMockModel({ responses: options.backgroundReplies, handler: () => ({ content: ["pong"] }) });
	const requests: AgentMessage[][] = [];
	const modelRequests: Message[][] = [];
	const firstStream = Promise.withResolvers<void>();
	const toolStarted = Promise.withResolvers<void>();
	const secondStream = Promise.withResolvers<void>();
	const firstStreamGate = Promise.withResolvers<void>();
	const secondStreamGate = Promise.withResolvers<void>();
	const toolGate = Promise.withResolvers<void>();
	const toolCall: ToolCall = { type: "toolCall", id: "call_paused_probe", name: "paused_probe", arguments: {} };
	const tool: AgentTool = {
		name: "paused_probe",
		label: "Paused probe",
		description: "Blocks the turn between two provider steps.",
		parameters: z.object({}),
		execute: async () => {
			toolStarted.resolve();
			await toolGate.promise;
			return { content: [{ type: "text", text: "probe-result" }] };
		},
	};
	let providerCalls = 0;
	const agent = new Agent({
		getApiKey: () => "test-key",
		steeringMode: options.steeringMode,
		initialState: {
			model,
			systemPrompt: ["system prompt"],
			messages: [],
			tools: options.pausedTool ? [tool] : [],
		},
		convertToLlm: async (messages: AgentMessage[]) => {
			requests.push([...messages]);
			return convertToLlm(messages);
		},
		streamFn: (requestModel, context) => {
			modelRequests.push([...context.messages]);
			const call = ++providerCalls;
			const stream = new AssistantMessageEventStream();
			void (async () => {
				const { api, provider, id } = requestModel;
				const partial = { ...createAssistantMessage(""), api, provider, model: id };
				if (call === 1 && options.pausedTool) {
					partial.content = [toolCall];
					partial.stopReason = "toolUse";
				}
				stream.push({ type: "start", partial });
				if (call === 1) {
					if (options.pausedTool) {
						stream.push({ type: "toolcall_start", contentIndex: 0, partial });
						stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
					}
					firstStream.resolve();
					await firstStreamGate.promise;
					stream.push({
						type: "done",
						reason: options.pausedTool ? "toolUse" : "stop",
						message: partial,
					});
					return;
				}
				// A genuine delta while the second step streams: the session event it
				// produces is what retries an exchange that was queued between steps.
				if (!options.pausedTool) {
					stream.push({ type: "done", reason: "stop", message: partial });
					return;
				}
				stream.push({ type: "text_delta", contentIndex: 0, delta: "tick", partial });
				secondStream.resolve();
				await secondStreamGate.promise;
				stream.push({ type: "done", reason: "stop", message: partial });
			})();
			return stream;
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: {
			getApiKey: options.getBackgroundApiKey ?? (async () => "test-key"),
			getAll: () => [model],
			getAvailable: () => [model],
			withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
		} as never,
	});
	sessions.push(session);
	return {
		session,
		agent,
		requests,
		modelRequests,
		providerCalls: () => providerCalls,
		firstStream: firstStream.promise,
		toolStarted: toolStarted.promise,
		secondStream: secondStream.promise,
		releaseFirstStream: () => firstStreamGate.resolve(),
		releaseTool: () => toolGate.resolve(),
		releaseSecondStream: () => secondStreamGate.resolve(),
	};
}

/** The question and the reply the session already sent on the model's behalf. */
async function queuePair(session: AgentSession, question: string): Promise<void> {
	const result = await session.respondAsBackground({ from: "0-Main", message: question });
	if (result.replyText === null) throw new Error("Expected the background exchange to produce a reply");
}

function holdBackgroundReply(reply: string) {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	return {
		started: started.promise,
		release: gate.resolve,
		response: async () => {
			started.resolve();
			await gate.promise;
			return { content: [reply] };
		},
	};
}

describe("background IRC exchange delivery", () => {
	for (const outcome of ["succeeds", "fails"] as const) {
		it(`preserves exchanges accepted during the abort and flush when a clear ${outcome}`, async () => {
			const directory = await TempDir.create("@gjc-clear-irc-");
			tempDirs.push(directory);
			const manager = SessionManager.create(directory.path(), directory.join("sessions"));
			const abortReply = holdBackgroundReply("abort pong");
			const flushReply = holdBackgroundReply("flush pong");
			const { session, agent, firstStream, releaseFirstStream } = createHarness({
				sessionManager: manager,
				backgroundReplies: [{ content: ["pong"] }, abortReply.response, flushReply.response],
			});
			const { api, provider, id } = agent.state.model!;
			agent.emitExternalEvent({
				type: "message_end",
				message: { ...createAssistantMessage("earlier answer"), api, provider, model: id },
			});
			await session.awaitSessionSettlement();
			const sessionId = session.sessionId;
			const sessionFile = manager.getSessionFile()!;
			const expectHistory = (messages: readonly AgentMessage[]) => {
				expect(JSON.stringify(messages).includes("earlier answer")).toBe(outcome === "fails");
				expect(ircRecords(messages)).toMatchObject([
					{ customType: "irc:incoming", details: { message: "abort ping" } },
					{ customType: "irc:autoreply", details: { reply: "abort pong" } },
					{ customType: "irc:incoming", details: { message: "flush ping" } },
					{ customType: "irc:autoreply", details: { reply: "flush pong" } },
				]);
			};

			const abortEntered = Promise.withResolvers<void>();
			const releaseAbort = Promise.withResolvers<void>();
			const flushEntered = Promise.withResolvers<void>();
			const releaseFlush = Promise.withResolvers<void>();
			const turn = session.prompt("interrupted question");
			const operations: Promise<unknown>[] = [turn];
			try {
				await firstStream;
				// A run that refuses steering leaves the accepted pair in the session's pending queue.
				using _admission = vi
					.spyOn(agent, "steerCohort")
					.mockReturnValueOnce({ admitted: false, reason: "aborting" });
				await queuePair(session, "pre-clear ping");
				expect(ircRecords(agent.snapshotSteering())).toEqual([]);
				expect(ircRecords(agent.state.messages)).toEqual([]);

				// Start both replies before clear closes ingress. Their exchanges are accepted when the replies finish.
				const duringAbort = queuePair(session, "abort ping");
				operations.push(duringAbort);
				await abortReply.started;
				const duringFlush = queuePair(session, "flush ping");
				operations.push(duringFlush);
				await flushReply.started;

				const waitForIdle = agent.waitForIdle.bind(agent);
				using _abort = vi.spyOn(agent, "waitForIdle").mockImplementationOnce(async () => {
					abortEntered.resolve();
					await releaseAbort.promise;
					await waitForIdle();
				});
				const flush = manager.flush.bind(manager);
				using _flush = vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
					flushEntered.resolve();
					await releaseFlush.promise;
					if (outcome === "fails") throw new Error("fsync failed");
					await flush();
				});

				const clear = session.clearContext();
				operations.push(clear);
				await abortEntered.promise;
				abortReply.release();
				await duringAbort;
				releaseFirstStream();
				releaseAbort.resolve();
				await flushEntered.promise;
				flushReply.release();
				await duringFlush;
				releaseFlush.resolve();

				let clearResult: unknown;
				try {
					clearResult = await clear;
				} catch (error) {
					clearResult = error;
				}
				if (outcome === "fails") expect(clearResult).toMatchObject({ message: "fsync failed" });
				else expect(clearResult).toBe(true);

				// Start /new without yielding to a separate delivery or persistence drain.
				const liveAfterClear = agent.state.messages.slice();
				const transcriptAfterClear = session.buildDisplaySessionContext().messages;
				expect(await session.newSession()).toBe(true);
				expect(session.sessionId).not.toBe(sessionId);
				expect(ircRecords(agent.state.messages)).toEqual([]);
				expect(await session.switchSession(sessionFile)).toBe(true);
				expect(session.sessionId).toBe(sessionId);
				expectHistory(agent.state.messages);
				expectHistory(liveAfterClear);
				expectHistory(transcriptAfterClear);
				await turn;
			} finally {
				abortReply.release();
				flushReply.release();
				releaseFirstStream();
				releaseAbort.resolve();
				releaseFlush.resolve();
				await Promise.allSettled(operations);
			}
		});
	}

	for (const outcome of ["refused", "uncertain", "branch changed", "tail changed"] as const) {
		it(`reconciles an IRC append behind the physical tail: ${outcome}`, async () => {
			const directory = await TempDir.create("@gjc-branch-irc-append-");
			tempDirs.push(directory);
			const manager = SessionManager.create(directory.path(), directory.join("sessions"));
			try {
				const root = manager.appendContextClearEntry();
				const sibling = manager.appendCustomEntry("newer");
				await manager.ensureOnDisk();
				await manager.flush();
				manager.branch(root);
				const details = { observationId: "branch-reply", snapshotClearRootId: root, excludeFromContext: true };
				const error =
					outcome === "uncertain"
						? new SessionAppendPersistenceError("current_append", "unknown", new Error("unknown"))
						: new Error("transcript_busy");
				using append = vi.spyOn(manager, "appendCustomMessageEntry").mockImplementationOnce(() => {
					if (outcome === "branch changed") manager.branch(sibling);
					throw error;
				});
				const capture = manager.captureCommittedSnapshot.bind(manager);
				using _capture = vi.spyOn(manager, "captureCommittedSnapshot").mockImplementationOnce(async id => {
					const read = await capture(id);
					if (outcome !== "tail changed" || read.kind !== "snapshot") return read;
					return { kind: "snapshot", snapshot: { ...read.snapshot, entryIds: [root], leafId: root } };
				});
				const result = manager.appendIrcObservationDurably(
					{ role: "custom", customType: "irc:autoreply", content: "pong", display: true, details, timestamp: 1 },
					details.observationId,
				);
				if (outcome !== "refused") {
					await expect(result).rejects.toBe(error);
					expect(append).toHaveBeenCalledTimes(1);
					return;
				}
				const id = await result;
				expect(append).toHaveBeenCalledTimes(2);
				const entries = await loadEntriesFromFile(manager.getSessionFile()!);
				expect(entries.filter(entry => entry.type === "custom_message")).toMatchObject([
					{ id, parentId: root, customType: "irc:autoreply", details },
				]);
			} finally {
				await manager.close();
			}
		});
	}

	for (const outcome of [
		"refused once",
		"committed before error",
		"unreadable after error",
		"refused twice",
	] as const) {
		it(`reconciles a held IRC reply when its append is ${outcome}`, async () => {
			const directory = await TempDir.create("@gjc-clear-irc-append-");
			tempDirs.push(directory);
			const manager = SessionManager.create(directory.path(), directory.join("sessions"));
			const sessionFile = manager.getSessionFile()!;
			const reply = holdBackgroundReply("confirmed pong");
			const { session } = createHarness({ sessionManager: manager, backgroundReplies: [reply.response] });
			const flushEntered = Promise.withResolvers<void>();
			const releaseFlush = Promise.withResolvers<void>();
			const flush = manager.flush.bind(manager);
			using _flush = vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
				flushEntered.resolve();
				await releaseFlush.promise;
				await flush();
			});
			const append = manager.appendCustomMessageEntry.bind(manager);
			const uncertain = outcome === "committed before error" || outcome === "unreadable after error";
			let attempts = 0;
			using _append = vi.spyOn(manager, "appendCustomMessageEntry").mockImplementation((...args) => {
				if (args[0] !== "irc:autoreply") return append(...args);
				attempts++;
				if (outcome === "refused twice" || (outcome === "refused once" && attempts === 1)) {
					throw new Error("transcript_busy");
				}
				const entryId = append(...args);
				if (uncertain && attempts === 1) {
					throw new SessionAppendPersistenceError("current_append", entryId, new Error("append outcome unknown"));
				}
				return entryId;
			});
			const reconciliationEntered = Promise.withResolvers<void>();
			const releaseReconciliation = Promise.withResolvers<void>();
			const capture = manager.captureCommittedSnapshot.bind(manager);
			using _capture = vi.spyOn(manager, "captureCommittedSnapshot").mockImplementationOnce(async observationId => {
				reconciliationEntered.resolve();
				if (outcome === "committed before error") await releaseReconciliation.promise;
				if (outcome === "unreadable after error") return { kind: "unsupported", reason: "injected read failure" };
				return capture(observationId);
			});
			const observations: string[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "irc_message")
					observations.push((event.message.details as { observationId: string }).observationId);
			});

			const exchange = session.respondAsBackground({ from: "0-Main", message: "confirmed ping" });
			const operations: Promise<unknown>[] = [exchange];
			try {
				await reply.started;
				const clear = session.clearContext();
				operations.push(clear);
				await flushEntered.promise;
				reply.release();
				expect(await exchange).toEqual({ replyText: "confirmed pong" });
				releaseFlush.resolve();

				if (outcome === "committed before error") {
					const first = await Promise.race([
						reconciliationEntered.promise.then(() => "reconciling"),
						clear.then(
							() => "finished",
							() => "failed",
						),
					]);
					expect(first).toBe("reconciling");
					expect(() => session.newSession()).toThrow(/clear-context/);
					releaseReconciliation.resolve();
				}
				if (outcome === "refused twice" || outcome === "unreadable after error") {
					await expect(clear).rejects.toThrow("Could not save 1 IRC exchange");
				} else {
					expect(await clear).toBe(true);
				}
				expect(await session.newSession()).toBe(true);
				expect(await session.switchSession(sessionFile)).toBe(true);
				const records = ircRecords(session.buildDisplaySessionContext().messages);
				if (outcome === "refused twice") {
					expect(records).toMatchObject([{ customType: "irc:incoming", details: { message: "confirmed ping" } }]);
				} else {
					expect(records).toMatchObject([
						{ customType: "irc:incoming", details: { message: "confirmed ping" } },
						{ customType: "irc:autoreply", details: { reply: "confirmed pong" } },
					]);
				}
				expect(observations).toHaveLength(2);
				expect(records.map(record => (record.details as { observationId: string }).observationId)).toEqual(
					outcome === "refused twice" ? observations.slice(0, 1) : observations,
				);
				expect(attempts).toBe(uncertain ? 1 : 2);
			} finally {
				reply.release();
				releaseFlush.resolve();
				releaseReconciliation.resolve();
				await Promise.allSettled(operations);
				unsubscribe();
			}
		});
	}

	for (const clearOutcome of ["early reply", "late reply", "rollback"] as const) {
		it(`uses the actual reply snapshot to isolate IRC after a clear with ${clearOutcome}`, async () => {
			const directory = await TempDir.create("@gjc-clear-irc-snapshot-");
			tempDirs.push(directory);
			const manager = SessionManager.create(directory.path(), directory.join("sessions"));
			const oldText = "marker from the earlier conversation";
			const oldQuestion = "question for the first IRC reply";
			const oldReplyText = `first reply saw ${oldText}`;
			const freshQuestion = "question for the second IRC reply";
			const freshReplyText = "second reply had fresh context";
			const rollBack = clearOutcome === "rollback";
			const releaseFirstReply = Promise.withResolvers<void>();
			const firstSnapshot = Promise.withResolvers<boolean>();
			const secondCredentialEntered = Promise.withResolvers<void>();
			const releaseSecondCredential = Promise.withResolvers<void>();
			let credentials = 0;
			const { session, agent, modelRequests, releaseFirstStream } = createHarness({
				sessionManager: manager,
				getBackgroundApiKey: async () => {
					if (++credentials === 2) {
						secondCredentialEntered.resolve();
						await releaseSecondCredential.promise;
					}
					return "test-key";
				},
				backgroundReplies: [
					async context => {
						const sawOldText = JSON.stringify(context.messages).includes(oldText);
						firstSnapshot.resolve(sawOldText);
						await releaseFirstReply.promise;
						return { content: [sawOldText ? oldReplyText : "first reply had fresh context"] };
					},
					context => ({
						content: [
							JSON.stringify(context.messages).includes(oldText)
								? "second reply saw old context"
								: freshReplyText,
						],
					}),
				],
			});
			await agent.emitExternalEvent(
				{ type: "message_end", message: { role: "user", content: oldText, timestamp: Date.now() } },
				{ awaitCanonical: true },
			);
			const sessionFile = manager.getSessionFile()!;
			const flushEntered = Promise.withResolvers<void>();
			const releaseFlush = Promise.withResolvers<void>();
			const flush = manager.flush.bind(manager);
			using _flush = vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
				flushEntered.resolve();
				await releaseFlush.promise;
				if (rollBack) throw new Error("clear refused before the root");
				await flush();
			});
			const first = session.respondAsBackground({ from: "0-Main", message: oldQuestion });
			const operations: Promise<unknown>[] = [first];
			try {
				expect(await firstSnapshot.promise).toBe(true);
				const second = session.respondAsBackground({ from: "0-Main", message: freshQuestion });
				operations.push(second);
				await secondCredentialEntered.promise;
				const clear = session.clearContext();
				operations.push(clear);
				await flushEntered.promise;
				if (clearOutcome !== "late reply") {
					releaseFirstReply.resolve();
					await first;
				}
				releaseFlush.resolve();
				if (rollBack) await expect(clear).rejects.toThrow("clear refused before the root");
				else expect(await clear).toBe(true);
				releaseFirstReply.resolve();
				expect(await first).toEqual({ replyText: oldReplyText });
				releaseSecondCredential.resolve();
				const secondReply = rollBack ? "second reply saw old context" : freshReplyText;
				expect(await second).toEqual({ replyText: secondReply });
				if (clearOutcome === "late reply") {
					expect(await session.newSession()).toBe(true);
					expect(await session.switchSession(sessionFile)).toBe(true);
				}
				await session.awaitSessionSettlement();

				const expectStoredPair = () => {
					expect(ircRecords(session.buildDisplaySessionContext().messages)).toMatchObject([
						{ customType: "irc:incoming", details: { message: oldQuestion } },
						{ customType: "irc:autoreply", details: { reply: oldReplyText } },
						{ customType: "irc:incoming", details: { message: freshQuestion } },
						{ customType: "irc:autoreply", details: { reply: secondReply } },
					]);
				};
				const expectModelContext = async (prompt: string) => {
					await session.prompt(prompt);
					const input = JSON.stringify(modelRequests.at(-1));
					expect(input).toContain(prompt);
					expect(input).toContain(freshQuestion);
					expect(input).toContain(secondReply);
					for (const text of [oldText, oldQuestion, oldReplyText]) expect(input.includes(text)).toBe(rollBack);
				};
				expectStoredPair();
				releaseFirstStream();
				await expectModelContext("prompt after clear");
				expect(await session.newSession()).toBe(true);
				expect(await session.switchSession(sessionFile)).toBe(true);
				expectStoredPair();
				await expectModelContext("prompt after reload");
			} finally {
				releaseFirstReply.resolve();
				releaseSecondCredential.resolve();
				releaseFlush.resolve();
				releaseFirstStream();
				await Promise.allSettled(operations);
			}
		});
	}

	it("keeps a no-reply IRC message delivered after clear in model input on resume", async () => {
		const directory = await TempDir.create("@gjc-no-reply-irc-");
		tempDirs.push(directory);
		const manager = SessionManager.create(directory.path(), directory.join("sessions"));
		const { session, modelRequests, releaseFirstStream } = createHarness({ sessionManager: manager });
		releaseFirstStream();
		await session.prompt("seed history");
		expect(await session.clearContext()).toBe(true);
		const message = "fresh broadcast after clear";
		await session.respondAsBackground({ from: "0-Main", message, awaitReply: false });
		await manager.flush();
		const file = manager.getSessionFile()!;
		expect(await session.newSession()).toBe(true);
		expect(await session.switchSession(file)).toBe(true);
		await session.prompt("resumed prompt");
		const input = JSON.stringify(modelRequests.at(-1));
		expect(input).toContain("resumed prompt");
		expect(input).toContain(message);
		expect(input).not.toContain("seed history");
	});

	for (const cleared of [true, false]) {
		it(`recovers legacy IRC pairs as ${cleared ? "transcript-only after clear" : "model-visible without clear"}`, async () => {
			const directory = await TempDir.create("@gjc-legacy-irc-");
			tempDirs.push(directory);
			const manager = SessionManager.create(directory.path(), directory.join("sessions"));
			const { session, modelRequests, releaseFirstStream } = createHarness({ sessionManager: manager });
			releaseFirstStream();
			await session.prompt("seed history");
			if (cleared) expect(await session.clearContext()).toBe(true);
			const question = "legacy peer question";
			const reply = "legacy answer from prior history";
			manager.appendCustomMessageEntry("irc:incoming", question, true, { message: question }, "agent", "old-in");
			manager.appendCustomMessageEntry("irc:autoreply", reply, true, { reply }, "agent", "old-out");
			// Without object details the generic writer cannot backfill an observation ID.
			const incoming = "incoming without details";
			const autoreply = "autoreply without details";
			const incomingId = manager.appendCustomMessageEntry("irc:incoming", incoming, true);
			const autoreplyId = manager.appendCustomMessageEntry("irc:autoreply", autoreply, true);
			const sessionId = manager.getSessionId();
			const recovered = (content: string, id: string) => ({
				content,
				display: true,
				...(cleared && {
					details: { observationId: `session:${sessionId}:entry:${id}`, excludeFromContext: true },
				}),
			});
			await manager.flush();
			const file = manager.getSessionFile()!;
			expect(await session.newSession()).toBe(true);
			expect(await session.switchSession(file)).toBe(true);
			expect(ircRecords(session.buildDisplaySessionContext().messages)).toMatchObject([
				{ content: question, display: true, details: { observationId: "old-in" } },
				{ content: reply, display: true, details: { observationId: "old-out" } },
				recovered(incoming, incomingId),
				recovered(autoreply, autoreplyId),
			]);
			await session.prompt("resumed prompt");
			const input = JSON.stringify(modelRequests.at(-1));
			expect(input).toContain("resumed prompt");
			for (const text of [question, reply, incoming, autoreply]) expect(input.includes(text)).toBe(!cleared);
		});
	}

	for (const cleared of [true, false]) {
		it(`recovers IRC from a cold sidecar ${cleared ? "after a partial clear" : "without clear"}`, async () => {
			const directory = await TempDir.create("@gjc-cold-irc-");
			tempDirs.push(directory);
			const manager = SessionManager.create(directory.path(), directory.join("sessions"));
			const file = manager.getSessionFile()!;
			const legacy = "legacy reply without provenance";
			const fresh = "reply with matching provenance";
			try {
				manager.appendMessage({ role: "user", content: "earlier history", timestamp: Date.now() });
				// Persist exactly what remains when the clear root lands but its settings append fails.
				const snapshotClearRootId = cleared ? manager.appendContextClearEntry() : null;
				await manager.ensureOnDisk();
				await manager.flush();
				// Later settings survive compaction as synthetic provider state before the kept IRC rows.
				manager.appendThinkingLevelChange("high");
				const kept = manager.appendCustomMessageEntry("irc:autoreply", legacy, true);
				manager.appendCustomMessageEntry("irc:autoreply", fresh, true, { snapshotClearRootId }, "agent", "fresh");
				manager.appendCompaction("summary", undefined, kept, 100);
				await manager.flush();
			} finally {
				await manager.close();
			}

			const resumed = await SessionManager.open(file, undefined, undefined, "copy-retain", "enabled");
			try {
				const context = resumed.buildSessionContext();
				expect(resumed.getSessionMemoryStats().coldRetirementActive).toBe(true);
				expect(context.thinkingLevel).toBe("high");
				expect(ircRecords(context.messages)).toMatchObject([
					{ content: legacy, display: true },
					{ content: fresh, display: true },
				]);
				const input = JSON.stringify(convertToLlm(context.messages));
				expect(input.includes(legacy)).toBe(!cleared);
				expect(input).toContain(fresh);
			} finally {
				await resumed.close();
			}
		});
	}

	for (const destination of ["original", "cleared"] as const) {
		it(`uses the ${destination} history root when an IRC reply lands after /tree`, async () => {
			const directory = await TempDir.create("@gjc-tree-irc-snapshot-");
			tempDirs.push(directory);
			const manager = SessionManager.create(directory.path(), directory.join("sessions"));
			const originalText = "the original branch topic";
			const clearedText = "the cleared branch topic";
			const question = "question from the peer";
			const replyText = "answer based on the original context";
			const crossesClear = destination === "cleared";
			const snapshot = Promise.withResolvers<readonly Message[]>();
			const releaseReply = Promise.withResolvers<void>();
			const { session, agent, modelRequests, releaseFirstStream } = createHarness({
				sessionManager: manager,
				backgroundReplies: [
					async context => {
						snapshot.resolve(context.messages);
						await releaseReply.promise;
						return { content: [replyText] };
					},
				],
			});
			const { api, provider, id } = agent.state.model!;
			const seedBranch = async (text: string) => {
				await agent.emitExternalEvent(
					{ type: "message_end", message: { role: "user", content: text, timestamp: Date.now() } },
					{ awaitCanonical: true },
				);
				await agent.emitExternalEvent(
					{
						type: "message_end",
						message: { ...createAssistantMessage(`answer to ${text}`), api, provider, model: id },
					},
					{ awaitCanonical: true },
				);
				return manager.getLeafId()!;
			};
			if (crossesClear) expect(await session.clearContext()).toBe(true);
			const originalLeaf = await seedBranch(originalText);
			const sessionFile = manager.getSessionFile()!;
			const clear = async () => {
				expect(await session.clearContext()).toBe(true);
				expect(JSON.stringify(session.messages)).not.toContain(originalText);
				return await seedBranch(clearedText);
			};
			const clearedLeaf = crossesClear ? await clear() : undefined;
			if (crossesClear) expect((await session.navigateTree(originalLeaf)).cancelled).toBe(false);

			const exchange = session.respondAsBackground({ from: "0-Main", message: question });
			try {
				const replyInput = JSON.stringify(await snapshot.promise);
				expect(replyInput).toContain(originalText);
				expect(replyInput).not.toContain(clearedText);
				if (!crossesClear) await clear();
				expect((await session.navigateTree(clearedLeaf ?? originalLeaf)).cancelled).toBe(false);
				releaseReply.resolve();
				expect(await exchange).toEqual({ replyText });
				await session.awaitSessionSettlement();

				const expectDelivery = async (prompt: string) => {
					expect(ircRecords(session.buildDisplaySessionContext().messages)).toMatchObject([
						{ customType: "irc:incoming", display: true, details: { message: question } },
						{ customType: "irc:autoreply", display: true, details: { reply: replyText } },
					]);
					await session.prompt(prompt);
					const input = JSON.stringify(modelRequests.at(-1));
					expect(input).toContain(prompt);
					expect(input.includes(clearedText)).toBe(crossesClear);
					for (const text of [originalText, question, replyText]) expect(input.includes(text)).toBe(!crossesClear);
				};
				releaseFirstStream();
				await expectDelivery("prompt after navigation");
				expect(await session.newSession()).toBe(true);
				expect(await session.switchSession(sessionFile)).toBe(true);
				await expectDelivery("prompt after reopening");
			} finally {
				releaseReply.resolve();
				releaseFirstStream();
				await Promise.allSettled([exchange]);
			}
		});
	}

	it("keeps an exchange in one steering unit for the default one-at-a-time mode", async () => {
		const harness = createHarness();
		const prompt = harness.session.prompt("hello");
		await harness.firstStream;

		await queuePair(harness.session, "default-mode ping");
		expect(ircRecords(harness.agent.snapshotSteering()).map(record => record.customType)).toEqual([
			"irc:incoming",
			"irc:autoreply",
		]);

		harness.releaseFirstStream();
		await prompt;

		const committed = ircRecords(harness.agent.state.messages);
		expect(committed.map(record => record.customType)).toEqual(["irc:incoming", "irc:autoreply"]);
		// The model never sees the question in a request that lacks the reply this
		// session already sent for it.
		for (const request of harness.requests) {
			const records = ircRecords(request);
			expect(records.filter(record => record.customType === "irc:autoreply")).toHaveLength(
				records.filter(record => record.customType === "irc:incoming").length,
			);
		}
		expect(harness.requests.some(request => ircRecords(request).length === 2)).toBe(true);
	});

	it("keeps an exchange in one steering unit when the steering mode batches everything", async () => {
		const harness = createHarness({ steeringMode: "all" });
		const prompt = harness.session.prompt("hello");
		await harness.firstStream;

		await queuePair(harness.session, "all-mode ping");
		harness.releaseFirstStream();
		await prompt;

		expect(ircRecords(harness.agent.state.messages).map(record => record.customType)).toEqual([
			"irc:incoming",
			"irc:autoreply",
		]);
		expect(harness.requests.some(request => ircRecords(request).length === 2)).toBe(true);
	});

	it("delivers an exchange queued inside a real tool pause before the turn ends", async () => {
		const harness = createHarness({ pausedTool: true });
		const prompt = harness.session.prompt("hello");
		await harness.firstStream;
		harness.releaseFirstStream();
		await harness.toolStarted;

		// The run is executing a tool: a record queued here joins the live run and
		// waits for the loop's next boundary.
		await harness.session.respondAsBackground({ from: "0-Main", message: "between steps", awaitReply: false });
		expect(ircRecords(harness.agent.snapshotSteering())).toHaveLength(1);
		expect(ircRecords(harness.agent.state.messages)).toHaveLength(0);
		expect(harness.providerCalls()).toBe(1);

		harness.releaseTool();
		await harness.secondStream;
		harness.releaseSecondStream();
		await prompt;

		const committed = ircRecords(harness.agent.state.messages);
		expect(committed).toHaveLength(1);
		expect(committed[0]?.content).toContain("between steps");
		// The record reached a provider request inside the turn, not at its end.
		expect(
			harness.requests.some(request =>
				ircRecords(request).some(record => String(record.content).includes("between steps")),
			),
		).toBe(true);
	});

	it("carries an exchange queued before the run opens its first stream into that turn", async () => {
		const harness = createHarness();
		const prompt = harness.session.prompt("hello");
		// No run exists yet, so the session appends the record straight away.
		await harness.session.respondAsBackground({ from: "0-Main", message: "start of turn", awaitReply: false });
		expect(ircRecords(harness.agent.state.messages)).toHaveLength(1);

		await harness.firstStream;
		harness.releaseFirstStream();
		await prompt;

		const committed = ircRecords(harness.agent.state.messages);
		expect(committed).toHaveLength(1);
		expect(committed[0]?.content).toContain("start of turn");
		// It is part of the turn's history from the first provider request on.
		expect(harness.requests.some(request => ircRecords(request).length === 1)).toBe(true);
	});

	it("keeps an exchange together when an interrupt re-arms it as a follow-up", async () => {
		for (const steeringMode of ["one-at-a-time", "all"] as const) {
			const harness = createHarness({ steeringMode });
			const prompt = harness.session.prompt("hello");
			await harness.firstStream;

			await queuePair(harness.session, `${steeringMode} interrupted ping`);
			expect(ircRecords(harness.agent.snapshotSteering())).toHaveLength(2);

			// Esc while the pair still waits for its boundary: the run disowns the pair
			// and the session re-arms it as a follow-up of the next turn.
			await harness.session.abort({ cause: "user_interrupt" });
			await prompt.catch(() => undefined);
			expect(ircRecords(harness.agent.snapshotSteering())).toHaveLength(0);

			// The interrupt resumes into the re-armed pair, and the pair reaches one model
			// step as a unit: the request snapshot only shows that step once it starts.
			await waitFor(() => ircRecords(harness.agent.state.messages).length === 2);
			await waitFor(() => harness.requests.some(request => ircRecords(request).length === 2));

			const committed = ircRecords(harness.agent.state.messages);
			expect(committed.map(record => record.customType)).toEqual(["irc:incoming", "irc:autoreply"]);
			// The re-armed pair reaches the next turn as one unit: no request carries
			// the question without the reply this session already sent for it.
			for (const request of harness.requests) {
				for (let index = 0; index < request.length; index++) {
					const record = request[index];
					if (record?.role !== "custom" || record.customType !== "irc:incoming") continue;
					const next = request[index + 1];
					expect(next?.role === "custom" && next.customType === "irc:autoreply").toBe(true);
				}
			}
		}
	});

	it("persists an accepted exchange when the session switches before its boundary", async () => {
		const harness = createHarness();
		const prompt = harness.session.prompt("hello");
		await harness.firstStream;

		await queuePair(harness.session, "switch-away ping");
		// Admitted into the live run: the pair is steering, not history, yet.
		expect(ircRecords(harness.agent.snapshotSteering())).toHaveLength(2);
		expect(ircRecords(harness.agent.state.messages)).toHaveLength(0);

		// A session switch aborts the outgoing turn with the internal cause, whose
		// disposition drops unconsumed steering (switchSession calls abort() exactly
		// like this). Admission is not persistence, so the exchange still has to land
		// in the outgoing session's history.
		await harness.session.abort();
		await prompt.catch(() => undefined);

		const committed = ircRecords(harness.agent.state.messages);
		expect(committed.map(record => record.customType)).toEqual(["irc:incoming", "irc:autoreply"]);
	});

	it("conserves order, pairs, and count across generated queue schedules", async () => {
		const random = mulberry32(0x5eed_1234);
		for (let iteration = 0; iteration < 12; iteration++) {
			const harness = createHarness({
				pausedTool: true,
				steeringMode: iteration % 2 === 0 ? "one-at-a-time" : "all",
			});
			const queuedLabels: string[] = [];
			const queuedPairs = new Set<string>();
			let queuedRecords = 0;

			const prompt = harness.session.prompt("hello");
			await harness.firstStream;

			// Phase 1: queued while the first step streams (admitted straight away).
			const pairCount = 1 + Math.floor(random() * 2);
			for (let index = 0; index < pairCount; index++) {
				const label = `iter${iteration}-stream-${index}`;
				await queuePair(harness.session, label);
				queuedLabels.push(label);
				queuedPairs.add(label);
				queuedRecords += 2;
			}

			// Phase 2 boundary: the first step has ended and the run sits inside the tool,
			// so a record queued here has no open stream to join yet.
			harness.releaseFirstStream();
			await harness.toolStarted;

			// Phase 2: queued inside the tool pause (waits for the loop's next event).
			const singleCount = Math.floor(random() * 3);
			for (let index = 0; index < singleCount; index++) {
				const label = `iter${iteration}-pause-${index}`;
				await harness.session.respondAsBackground({ from: "0-Main", message: label, awaitReply: false });
				queuedLabels.push(label);
				queuedRecords += 1;
			}

			// Phase 3: the run streams again, then finishes.
			harness.releaseTool();
			await harness.secondStream;
			harness.releaseSecondStream();
			await prompt;

			const committed = ircRecords(harness.agent.state.messages);
			// Exactly once: nothing was dropped, duplicated, or committed twice.
			expect(committed).toHaveLength(queuedRecords);
			const labels = incomingLabels(harness.agent.state.messages);
			expect([...labels].sort()).toEqual([...queuedLabels].sort());
			// FIFO: the questions appear in the order they were queued.
			expect(labels).toEqual(queuedLabels);
			// Complete pairs: a question that already had a reply sent for it is
			// committed together with that reply, never on its own.
			for (let index = 0; index < committed.length; index++) {
				const record = committed[index];
				if (record?.customType !== "irc:incoming") continue;
				const label = incomingLabel(record);
				if (!queuedPairs.has(label)) continue;
				expect(committed[index + 1]?.customType).toBe("irc:autoreply");
				index += 1;
			}
			// No provider request ever carries a question whose reply exists without it.
			for (const request of harness.requests) {
				for (let index = 0; index < request.length; index++) {
					const record = request[index];
					if (record?.role !== "custom" || record.customType !== "irc:incoming") continue;
					const label = incomingLabel(record as IrcRecord);
					if (!queuedPairs.has(label)) continue;
					const next = request[index + 1];
					expect(next?.role === "custom" && next.customType === "irc:autoreply").toBe(true);
				}
			}
		}
	});
});
