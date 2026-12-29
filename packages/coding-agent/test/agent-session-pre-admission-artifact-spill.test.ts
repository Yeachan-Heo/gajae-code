import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import type { AssistantMessage, Context, ToolResultMessage } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai/models";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { SETTINGS_SCHEMA } from "@gajae-code/coding-agent/config/settings-schema";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@gajae-code/utils";

const SPILL_URI = /artifact:\/\/(\d+)/;

describe("AgentSession pre-admission artifact spill", () => {
	let tempDir: TempDir | undefined;
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	afterEach(async () => {
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
	});

	it("spills oversized UTF-8 tool results before provider admission and rehydrates byte-exactly", async () => {
		tempDir = TempDir.createSync("@gjc-pre-admission-spill-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");

		let providerContext: Context | undefined;
		let resolveWrite!: () => void;
		const writeGate = new Promise<void>(resolve => {
			resolveWrite = resolve;
		});
		let sessionRef: AgentSession | undefined;
		const agent = new Agent({
			initialState: {
				model: { ...model, contextWindow: 200_000, maxTokens: 128_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			transformContext: async messages => {
				await sessionRef?.awaitPendingContextTransformations();
				return messages;
			},
			streamFn: (_model, context) => {
				providerContext = context;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const message: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: "done" }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						stopReason: "stop",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						timestamp: Date.now(),
					};
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				});
				return stream;
			},
		});
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		const saveArtifact = sessionManager.saveArtifact.bind(sessionManager);
		(sessionManager as unknown as { saveArtifact: typeof sessionManager.saveArtifact }).saveArtifact = async (
			content,
			toolType,
		) => {
			await writeGate;
			return await saveArtifact(content, toolType);
		};
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "tools.preAdmissionArtifactSpill": true }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		sessionRef = session;

		const fullText = `${"h".repeat(4095)}😀${"middle\n".repeat(10_000)}😀${"t".repeat(4095)}`;
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "large-read",
			toolName: "read",
			content: [{ type: "text", text: fullText }],
			isError: false,
			timestamp: Date.now(),
		};
		agent.emitExternalEvent({ type: "message_end", message: toolResult });
		const prompt = session.prompt("continue without waiting for spill completion");
		await Bun.sleep(25);
		expect(providerContext).toBeUndefined();
		resolveWrite();
		await withTimeout(prompt, 1_000, "Provider did not resume after artifact spill");

		const preview = toolResult.content.find(block => block.type === "text");
		expect(preview?.type).toBe("text");
		if (preview?.type !== "text") throw new Error("Expected text preview");
		expect(preview.text).toStartWith("h".repeat(4095));
		expect(preview.text).toEndWith("t".repeat(4095));
		expect(Buffer.from(preview.text, "utf8").toString("utf8")).not.toContain("�");
		expect(preview.text).toContain(crypto.createHash("sha256").update(fullText).digest("hex"));
		const artifactId = preview.text.match(SPILL_URI)?.[1];
		expect(artifactId).toBeDefined();
		if (!artifactId) throw new Error("Expected artifact URI");
		expect(toolResult.details?.meta?.truncation?.artifactId).toBe(artifactId);
		expect(
			providerContext?.messages.some(message => JSON.stringify(message).includes(`artifact://${artifactId}`)),
		).toBe(true);

		const artifactPath = await sessionManager.getArtifactPath(artifactId);
		expect(artifactPath).not.toBeNull();
		if (!artifactPath) throw new Error("Expected artifact path");
		expect(await fs.readFile(artifactPath, "utf8")).toBe(fullText);
		const resumed = await SessionManager.open(sessionManager.getSessionFile()!);
		expect(await resumed.getArtifactPath(artifactId)).toBe(artifactPath);

		await session.dispose();
		session = undefined;
		await resumed.dropSession(sessionManager.getSessionFile()!);
		await resumed.close();
		expect(
			await fs.stat(path.dirname(artifactPath)).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	it("preserves canonical tool-result bytes when pre-admission spilling is disabled by default", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const agent = new Agent({
			initialState: {
				model: { ...model, contextWindow: 200_000, maxTokens: 128_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const sessionManager = SessionManager.inMemory();
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: {
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as never,
		});
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "default-off",
			toolName: "read",
			content: [{ type: "text", text: "😀".repeat(20_000) }],
			isError: false,
			timestamp: Date.now(),
		};
		const expectedBytes = Buffer.from(JSON.stringify(toolResult));

		agent.emitExternalEvent({ type: "message_end", message: toolResult });
		await session.awaitPendingContextTransformations();
		await Bun.sleep(0);

		const persisted = sessionManager.getBranch().at(-1);
		expect(persisted?.type).toBe("message");
		if (persisted?.type !== "message") throw new Error("Expected persisted tool result");
		expect(Buffer.from(JSON.stringify(persisted.message))).toEqual(expectedBytes);
		expect(JSON.stringify(persisted.message)).not.toContain("artifact://");
		expect(persisted.message).not.toHaveProperty("details");
	});

	it("defaults pre-admission spill off and preserves an explicit setting through the settings schema", () => {
		expect(SETTINGS_SCHEMA["tools.preAdmissionArtifactSpill"].default).toBe(false);
		expect(Settings.isolated().get("tools.preAdmissionArtifactSpill")).toBe(false);
		expect(
			Settings.isolated({ "tools.preAdmissionArtifactSpill": true }).get("tools.preAdmissionArtifactSpill"),
		).toBe(true);
	});

	it("keeps the canonical inline tool result when artifact writing fails", async () => {
		tempDir = TempDir.createSync("@gjc-pre-admission-spill-failure-");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const agent = new Agent({
			initialState: {
				model: { ...model, contextWindow: 200_000, maxTokens: 128_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		(sessionManager as unknown as { saveArtifact: typeof sessionManager.saveArtifact }).saveArtifact = async () => {
			throw new Error("simulated artifact write failure");
		};
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "tools.preAdmissionArtifactSpill": true }),
			modelRegistry: {
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as never,
		});
		const fullText = "💥".repeat(30_000);
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "write-failure",
			toolName: "read",
			content: [{ type: "text", text: fullText }],
			isError: false,
			timestamp: Date.now(),
		};

		agent.emitExternalEvent({ type: "message_end", message: toolResult });
		await session.awaitPendingContextTransformations();
		await Bun.sleep(0);

		const persisted = sessionManager.getBranch().at(-1);
		expect(persisted?.type).toBe("message");
		if (persisted?.type !== "message") throw new Error("Expected persisted tool result");
		expect(persisted.message).toEqual(toolResult);
		expect(JSON.stringify(persisted.message)).not.toContain("artifact://");
	});
	it("does not label a failed spill excerpt as the full output during admission", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const agent = new Agent({ initialState: { model: { ...model, contextWindow: 32_768 } } });
		const sessionManager = SessionManager.inMemory();
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "tools.preAdmissionArtifactSpill": true }),
			modelRegistry: { withConsumerLease: async <T>(body: () => Promise<T>) => await body() } as never,
		});
		const save = vi.spyOn(sessionManager, "saveArtifact").mockResolvedValue("100");
		const excerpt = "x".repeat(12 * 1024);
		const message: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "failed-spill",
			toolName: "probe",
			timestamp: Date.now(),
			isError: false,
			content: [{ type: "text", text: excerpt }],
			details: { meta: { truncation: { artifactFailureDiagnostic: "storage full", totalBytes: 100_000 } } },
		};
		try {
			agent.emitExternalEvent({ type: "message_end", message });
			await session.awaitPendingContextTransformations();
			expect(save).not.toHaveBeenCalled();
			expect(message.content).toEqual([{ type: "text", text: excerpt }]);
			expect(message.details?.meta.truncation).toEqual({
				artifactFailureDiagnostic: "storage full",
				totalBytes: 100_000,
			});
		} finally {
			save.mockRestore();
		}
	});

	it("keeps canonical admission live when the same message_end event object is emitted twice", async () => {
		tempDir = TempDir.createSync("@gjc-pre-admission-spill-duplicate-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const agent = new Agent({
			initialState: {
				model: { ...model, contextWindow: 200_000, maxTokens: 128_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "tools.preAdmissionArtifactSpill": true }),
			modelRegistry: new ModelRegistry(authStorage),
		});

		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "duplicate-emission",
			toolName: "read",
			content: [{ type: "text", text: "x".repeat(40_000) }],
			isError: false,
			timestamp: Date.now(),
		};

		// A host bridge or replay can hand the agent the same event object twice
		// before the first emission's spill finishes. The admission reservation
		// must stay owned by each emission's own handler, so both admissions run
		// and no later canonical admission is blocked forever.
		const duplicateEvent = { type: "message_end", message: toolResult } as const;
		agent.emitExternalEvent(duplicateEvent);
		agent.emitExternalEvent(duplicateEvent);

		await withTimeout(session.awaitSessionSettlement(), 5_000, "Duplicate emission deadlocked canonical admission");

		const persistedToolResults = sessionManager
			.getBranch()
			.filter(entry => entry.type === "message" && entry.message.role === "toolResult");
		expect(persistedToolResults).toHaveLength(2);
	});
	it("appends canonical messages synchronously when no admission is contended", async () => {
		tempDir = TempDir.createSync("@gjc-admission-sync-visibility-");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const agent = new Agent({
			initialState: {
				model: { ...model, contextWindow: 200_000, maxTokens: 128_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "tools.preAdmissionArtifactSpill": true }),
			modelRegistry: {
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as never,
		});

		// An uncontended message_end (predecessor already released) must not cost
		// a microtask: hosts emit external messages and read the persisted branch
		// immediately (issue #2261 flow). A regression to an unconditional await
		// breaks this contract even though the promise is already settled.
		agent.emitExternalEvent({
			type: "message_end",
			message: { role: "user", content: "sync visible", timestamp: Date.now() },
		});
		const lastEntry = sessionManager.getBranch().at(-1);
		expect(lastEntry?.type).toBe("message");
		expect(lastEntry?.type === "message" && (lastEntry.message as { content?: unknown }).content).toBe(
			"sync visible",
		);
	});

	it("preserves FIFO admission when a contended predecessor is still in flight", async () => {
		tempDir = TempDir.createSync("@gjc-admission-fifo-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");

		// Gate the spill so the first tool result's admission is still pending when
		// the assistant continuation is emitted; the continuation must wait for it.
		const spillGate = Promise.withResolvers<void>();
		const agent = new Agent({
			initialState: {
				model: { ...model, contextWindow: 200_000, maxTokens: 128_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		(sessionManager as unknown as { saveArtifact: typeof sessionManager.saveArtifact }).saveArtifact = async () => {
			await spillGate.promise;
			return { uri: "artifact://1", bytes: 4, sha256: "0".repeat(64) } as never;
		};
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "tools.preAdmissionArtifactSpill": true }),
			modelRegistry: new ModelRegistry(authStorage),
		});

		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "fifo-gated",
			toolName: "read",
			content: [{ type: "text", text: "y".repeat(40_000) }],
			isError: false,
			timestamp: Date.now(),
		};
		agent.emitExternalEvent({ type: "message_end", message: toolResult });
		agent.emitExternalEvent({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "continuation after gated spill" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			} as AssistantMessage,
		});

		await Bun.sleep(25);
		// While the spill is gated, neither message may have appended out of order;
		// the continuation is blocked behind the tool result's pending admission.
		const rolesSoFar = sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" ? [entry.message.role] : []));
		expect(rolesSoFar).toEqual([]);

		spillGate.resolve();
		await withTimeout(session.awaitSessionSettlement(), 5_000, "Gated spill admission deadlocked");
		const rolesAfter = sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" ? [entry.message.role] : []));
		expect(rolesAfter).toEqual(["toolResult", "assistant"]);
	});

	for (const lateOutcome of ["resolve", "reject"] as const) {
		it(`admits queued results before a stalled spill settles (late ${lateOutcome})`, async () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled Anthropic model");
			const agent = new Agent({
				initialState: {
					model: { ...model, contextWindow: 200_000, maxTokens: 128_000 },
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			});
			const sessionManager = SessionManager.inMemory();
			const pendingSave = Promise.withResolvers<string | undefined>();
			const saveArtifact = vi.spyOn(sessionManager, "saveArtifact").mockImplementation(() => pendingSave.promise);
			try {
				session = new AgentSession({
					agent,
					sessionManager,
					settings: Settings.isolated({ "tools.preAdmissionArtifactSpill": true }),
					modelRegistry: {
						withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
					} as never,
				});

				const toolResult: ToolResultMessage = {
					role: "toolResult",
					toolCallId: "bounded-spill-pending",
					toolName: "read",
					content: [{ type: "text", text: "x".repeat(40_000) }],
					isError: lateOutcome === "reject",
					timestamp: Date.now(),
				};
				const followUp: ToolResultMessage = {
					...toolResult,
					toolCallId: "short-follow-up",
					content: [{ type: "text", text: "short follow-up" }],
					isError: false,
				};
				const expected = JSON.stringify([toolResult, followUp]);
				agent.emitExternalEvent({ type: "message_end", message: toolResult });
				agent.emitExternalEvent({ type: "message_end", message: followUp });
				await withTimeout(
					session.awaitPendingContextTransformations(),
					3_000,
					`Pending ${lateOutcome} spill blocked context transformations`,
				);

				await withTimeout(
					session.awaitSessionSettlement(),
					3_000,
					`Pending ${lateOutcome} spill blocked session settlement`,
				);

				const persistedMessages = sessionManager
					.getBranch()
					.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
				expect(JSON.stringify(persistedMessages)).toBe(expected);
				expect(JSON.stringify(sessionManager.getBranch())).not.toContain("artifact://");
				expect(saveArtifact).toHaveBeenCalledTimes(1);

				const settledBranchBytes = Buffer.from(JSON.stringify(sessionManager.getBranch()));
				if (lateOutcome === "resolve") pendingSave.resolve("100");
				else pendingSave.reject(new Error("late artifact save rejection"));
				await Bun.sleep(0);
				await withTimeout(session.awaitSessionSettlement(), 3_000, `Late ${lateOutcome} did not settle session`);

				expect(saveArtifact).toHaveBeenCalledTimes(1);
				expect(Buffer.from(JSON.stringify(sessionManager.getBranch()))).toEqual(settledBranchBytes);
				expect(JSON.stringify([toolResult, followUp])).toBe(expected);
				expect(JSON.stringify(sessionManager.getBranch())).not.toContain("artifact://");
			} finally {
				pendingSave.resolve(undefined);
				saveArtifact.mockRestore();
			}
		});
	}
});
