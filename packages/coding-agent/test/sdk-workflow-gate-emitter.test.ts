import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { validateToolArguments } from "@gajae-code/ai/utils/validation";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { registerAskAnswerSource } from "@gajae-code/coding-agent/tools/ask-answer-registry";
import { Settings } from "../src/config/settings";
import {
	enrichDeepInterviewRoundScoring,
	readDeepInterviewStateCompact,
} from "../src/gjc-runtime/deep-interview-recorder";
import { runNativeDeepInterviewCommand } from "../src/gjc-runtime/deep-interview-runtime";
import type { DeepInterviewStateEnvelope } from "../src/gjc-runtime/deep-interview-state";
import { createDeepInterviewIntentManifest } from "../src/gjc-runtime/deep-interview-state";
import { activeEntryPath, modeStatePath, sessionStateDir } from "../src/gjc-runtime/session-layout";
import { ensureWorkflowSkillActivationState } from "../src/hooks/skill-state";
import {
	BrokerWorkflowGateEmitter,
	FileGateStore,
	GateStoreWriteError,
	MemoryGateStore,
	NotificationGatePolicyChangedError,
	type OpenGateInput,
	type WorkflowGateEmitter,
} from "../src/modes/shared/agent-wire/workflow-gate-broker";
import type { WorkflowGate } from "../src/modes/shared/agent-wire/workflow-gate-types";
import { initTheme } from "../src/modes/theme/theme";
import { SDK_BROKER_AUTOSTART_ENV } from "../src/sdk/broker/ensure";
import { isCurrentWorkflowGateContinuation } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { getSkillActiveStatePaths, syncSkillActiveState } from "../src/skill-state/active-state";
import { registerWorkflowGateEmitterListener } from "../src/tools/ask-answer-registry";

// Sessions here start SDK hosts that register with the broker for their agent
// dir, which autostarts a detached broker that outlives this file. Nothing here
// uses the broker, so run in attach-only mode where registration is a logged no-op.
const previousBrokerAutostart = process.env[SDK_BROKER_AUTOSTART_ENV];
beforeAll(() => {
	process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
});
afterAll(() => {
	if (previousBrokerAutostart === undefined) delete process.env[SDK_BROKER_AUTOSTART_ENV];
	else process.env[SDK_BROKER_AUTOSTART_ENV] = previousBrokerAutostart;
});

function attachTerminalController(emitter: WorkflowGateEmitter): void {
	emitter.registerGateTerminalController?.({
		completeGateInteractions: () => "already_terminal",
		cancelGateInteractions: () => {},
	});
}

it("does not count passive gate listeners as answer channels but tracks polling responders", () => {
	const emitter = new BrokerWorkflowGateEmitter("run-answer-channel", new MemoryGateStore());
	expect(emitter.hasRemoteGateAnswerChannel()).toBe(false);
	const disposeObserver = emitter.onGateEmitted(() => {});
	expect(emitter.hasRemoteGateAnswerChannel()).toBe(false);

	const disposeResponder = emitter.registerRemoteGateAnswerChannel();
	expect(emitter.hasRemoteGateAnswerChannel()).toBe(true);
	disposeResponder();
	expect(emitter.hasRemoteGateAnswerChannel()).toBe(false);
	disposeObserver();
});

it("does not settle a non-matching workflow-gate emitter after continuation loss", () => {
	const expectedEmitter = {} as WorkflowGateEmitter;
	const successorEmitter = {} as WorkflowGateEmitter;
	expect(isCurrentWorkflowGateContinuation("session-b", "session-a", successorEmitter, expectedEmitter)).toBe(false);
	expect(isCurrentWorkflowGateContinuation("session-a", "session-a", successorEmitter, expectedEmitter)).toBe(false);
	expect(isCurrentWorkflowGateContinuation("session-a", "session-a", expectedEmitter, expectedEmitter)).toBe(true);
});

/**
 * The SDK-built ToolSession must forward getWorkflowGateEmitter from AgentSession
 * so the real ask tool can emit SDK workflow gates in headless sessions.
 */
describe("SDK ToolSession forwards getWorkflowGateEmitter", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	});

	it("rejects the incident before emission and persists Round 0 through Round 1 scoring", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-ask-integrity-"));
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.create(tempDir, tempDir);
		await sessionManager.ensureOnDisk();
		const sessionId = sessionManager.getSessionId();
		await ensureWorkflowSkillActivationState({ cwd: tempDir, skill: "deep-interview", sessionId });
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager,
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const emitGate = vi.fn(async (input: OpenGateInput) => ({ selected: [input.options?.[0]?.label ?? ""] }));
			session.setWorkflowGateEmitter({
				supportsRemoteGateAnswers: () => true,
				hasRemoteGateAnswerChannel: () => true,
				emitGate,
			});
			const ask = session.getToolByName("ask");
			if (!ask) throw new Error("Expected real SDK ask tool");
			expect(session.getDeepInterviewAskStage()).toBe("topology");
			const statePath = modeStatePath(tempDir, sessionId, "deep-interview");
			const initialState = await Bun.file(statePath).text();
			const missing = {
				id: "dot-gjc-topology",
				question: "Round 0 | Topology confirmation\n\n범위와 의도가 맞습니까?",
				options: [{ label: "이 범위와 의도가 맞음" }],
				workflowGate: { stage: "deep-interview", kind: "question" },
			};
			for (const questions of [
				[missing],
				[missing, { id: "metadata", question: "", options: [] }],
				JSON.stringify([missing]),
				JSON.stringify([{ ...missing, deepInterview: null }]),
				JSON.stringify([missing, { id: "metadata", question: " \t\n", options: [] }]),
			]) {
				const call = { type: "toolCall" as const, id: "incident", name: "ask", arguments: { questions } };
				expect(() => validateToolArguments(ask, call)).toThrow("raw arguments rejected before coercion");
				await expect(ask.execute("incident", { questions })).rejects.toThrow(
					"raw arguments rejected before coercion",
				);
			}
			expect(emitGate).not.toHaveBeenCalled();
			expect(await Bun.file(statePath).text()).toBe(initialState);

			const topologyQuestion = {
				...missing,
				deepInterview: {
					round: 0,
					component: "review-topology",
					dimension: "topology",
					ambiguity: 1,
					intent_contract: {
						items: [
							{ id: "artifact:dot-skill", category: "artifact", statement: "Dot에서 사용하는 세션 관리 스킬" },
						],
						confirmation_options: ["이 범위와 의도가 맞음"],
					},
				},
			};
			const validated = validateToolArguments(ask, {
				type: "toolCall",
				id: "round-zero",
				name: "ask",
				arguments: { questions: [topologyQuestion] },
			});
			await initTheme(false);
			const abort = vi.fn();
			await expect(
				ask.execute("cancel-round-zero", validated, undefined, undefined, {
					hasUI: true,
					ui: { select: async () => undefined },
					abort,
				} as unknown as AgentToolContext),
			).rejects.toThrow("cancelled");
			expect(abort).toHaveBeenCalledTimes(1);
			expect(emitGate).not.toHaveBeenCalled();
			expect(await Bun.file(statePath).text()).toBe(initialState);
			const zeroResult = await ask.execute("round-zero", validated);
			expect(zeroResult.content[0]).toMatchObject({ type: "text", text: "User selected: 이 범위와 의도가 맞음" });
			const locked = (await Bun.file(statePath).json()) as DeepInterviewStateEnvelope;
			expect(locked.state?.intent_contract).toMatchObject({
				version: 1,
				confirmation_round: 0,
				items: topologyQuestion.deepInterview.intent_contract.items,
			});
			expect(session.getDeepInterviewAskStage()).toBe("post-topology");
			expect(() =>
				validateToolArguments(ask, {
					type: "toolCall",
					id: "stale-round-zero",
					name: "ask",
					arguments: { questions: [topologyQuestion] },
				}),
			).toThrow('Validation failed for tool "ask"');
			const roundOne = {
				id: "constraints",
				question: "Which execution boundary matters most?",
				options: [{ label: "SDK only" }, { label: "Shell commands" }],
				deepInterview: { round: 1, component: "session-orchestration", dimension: "constraints", ambiguity: 0.7 },
			};
			await ask.execute(
				"round-one",
				validateToolArguments(ask, {
					type: "toolCall",
					id: "round-one",
					name: "ask",
					arguments: { questions: [roundOne] },
				}),
			);
			expect(emitGate).toHaveBeenCalledTimes(2);
			expect((await readDeepInterviewStateCompact(statePath)).pending_shells).toEqual([
				expect.objectContaining({ round: 0, selected_options: ["이 범위와 의도가 맞음"], lifecycle: "answered" }),
				expect.objectContaining({ round: 1, selected_options: ["SDK only"], lifecycle: "answered" }),
			]);
			await enrichDeepInterviewRoundScoring(
				tempDir,
				statePath,
				{
					round: 1,
					questionId: "constraints",
					scores: { goal: 0.8, constraints: 0.8, criteria: 0.8 },
					ambiguity: 0.2,
				},
				{ sessionId },
			);
			const scored = await readDeepInterviewStateCompact(statePath);
			expect(scored.recent_scored_rounds).toEqual([
				expect.objectContaining({ round: 1, lifecycle: "scored", selected_options: ["SDK only"] }),
			]);
			expect(scored.pending_shells).toHaveLength(1);
			expect(((await Bun.file(statePath).json()) as DeepInterviewStateEnvelope).state?.intent_contract).toEqual(
				locked.state?.intent_contract,
			);
			const finalSpec = await runNativeDeepInterviewCommand(
				[
					"--write",
					"--stage",
					"final",
					"--slug",
					"ask-integrity",
					"--spec",
					"# Dot session skill\n\nPreserve artifact:dot-skill with SDK-only execution.\n",
					"--session-id",
					sessionId,
					"--json",
				],
				tempDir,
				{ agentDir: tempDir },
			);
			expect(finalSpec.status).toBe(0);
			expect(session.getDeepInterviewAskStage()).toBeUndefined();
			const handoffCall = {
				type: "toolCall" as const,
				id: "handoff-choice",
				name: "ask",
				arguments: {
					questions: [
						{
							id: "next-workflow",
							question: "Which refinement path should follow this spec?",
							options: [{ label: "Refine with ralplan" }, { label: "Keep spec only" }],
						},
					],
				},
			};
			await ask.execute("handoff-choice", validateToolArguments(ask, handoffCall));
			expect(emitGate).toHaveBeenCalledTimes(3);
			expect(await readDeepInterviewStateCompact(statePath)).toMatchObject({
				recent_scored_rounds: scored.recent_scored_rounds,
				pending_shells: scored.pending_shells,
			});
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("makes the real ask tool emit a workflow_gate when an emitter is attached to the session", async () => {
		await initTheme(false);
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const received: OpenGateInput[] = [];
			let publishedEmitter: WorkflowGateEmitter | undefined;
			const disposeEmitterListener = registerWorkflowGateEmitterListener(session.sessionId, emitter => {
				publishedEmitter = emitter;
			});
			const emitter: WorkflowGateEmitter = {
				supportsRemoteGateAnswers: () => true,
				hasRemoteGateAnswerChannel: () => true,
				emitGate: input => {
					received.push(input);
					return Promise.resolve({ selected: ["JWT"], other: false });
				},
			};
			session.setWorkflowGateEmitter(emitter);
			expect(publishedEmitter).toBe(emitter);
			disposeEmitterListener();
			expect(session.getWorkflowGateEmitter()).toBe(emitter);

			const askTool = session.getToolByName("ask");
			expect(askTool).toBeDefined();

			const ctx = {
				hasUI: false,
				abort: () => {},
			} as unknown as AgentToolContext;

			const result = await askTool!.execute(
				"call-1",
				{ questions: [{ id: "auth", question: "Which auth?", options: [{ label: "JWT" }, { label: "OAuth2" }] }] },
				undefined,
				undefined,
				ctx,
			);
			// The real SDK toolSession forwarded the emitter -> the ask tool emitted a gate.
			expect(received).toHaveLength(1);
			expect(received[0].stage).toBe("deep-interview");
			expect(JSON.stringify(result.details)).toContain("JWT");
		} finally {
			await session.dispose();
		}
	}, 15_000);
	it("late-registers ask when a headless session receives a workflow gate emitter", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-headless-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			expect(session.getWorkflowGateEmitter()).toBeDefined();
			await Bun.sleep(0);
			expect(session.getToolByName("ask")).toBeDefined();

			const received: OpenGateInput[] = [];
			const emitter: WorkflowGateEmitter = {
				supportsRemoteGateAnswers: () => true,
				hasRemoteGateAnswerChannel: () => true,
				emitGate: input => {
					received.push(input);
					return Promise.resolve({ selected: ["JWT"], other: false });
				},
			};
			session.setWorkflowGateEmitter(emitter);

			expect(session.getWorkflowGateEmitter()).toBe(emitter);
			const askTool = session.getToolByName("ask");
			expect(askTool).toBeDefined();
			// Registered-not-attached contract: ask is registered for gate use but not resident by default.
			expect(session.getActiveToolNames()).not.toContain("ask");

			const ctx = {
				hasUI: false,
				abort: () => {},
			} as unknown as AgentToolContext;

			const ask = (id: string) =>
				askTool!.execute(
					id,
					{
						questions: [
							{ id: "auth", question: "Which auth?", options: [{ label: "JWT" }, { label: "OAuth2" }] },
						],
					},
					undefined,
					undefined,
					ctx,
				);
			const result = await ask("call-headless");

			expect(received).toHaveLength(1);
			expect(received[0].options).toEqual([
				{ value: { selected: ["JWT"] }, label: "JWT", description: undefined },
				{ value: { selected: ["OAuth2"] }, label: "OAuth2", description: undefined },
			]);
			expect(JSON.stringify(result.details)).toContain("JWT");
			// A plain interactive source has no gate bridge; its own answer path stays authoritative.
			const interactive = { awaitAnswer: vi.fn(async () => "OAuth2") };
			let off = registerAskAnswerSource(session.sessionId, interactive, "interactive");
			try {
				expect(JSON.stringify((await ask("call-interactive")).details)).toContain("OAuth2");
				expect(interactive.awaitAnswer).toHaveBeenCalledTimes(1);
				expect(received).toHaveLength(1);
			} finally {
				off();
			}
			// Notification bindings present the gate themselves; don't ask chat twice (#7524).
			const bridgingInteractive = {
				bridgesWorkflowGates: () => true,
				awaitAnswer: vi.fn(async () => "OAuth2"),
			};
			off = registerAskAnswerSource(session.sessionId, bridgingInteractive, "interactive");
			try {
				expect(JSON.stringify((await ask("call-notify")).details)).toContain("JWT");
				expect(received).toHaveLength(2);
				expect(bridgingInteractive.awaitAnswer).not.toHaveBeenCalled();
				const protocol = { awaitAnswer: vi.fn(async () => "OAuth2") };
				const disconnect = registerAskAnswerSource(session.sessionId, protocol, "protocol");
				try {
					expect(JSON.stringify((await ask("call-protocol")).details)).toContain("OAuth2");
					expect(protocol.awaitAnswer).toHaveBeenCalledTimes(1);
					expect(received).toHaveLength(2);
				} finally {
					disconnect();
				}
			} finally {
				off();
			}
		} finally {
			await session.dispose();
		}
	}, 15_000);
	it("attaches ask when a newly registered emitter reports a pending gate", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-pending-gate-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const pendingGate: WorkflowGate = {
				type: "workflow_gate",
				gate_id: "pending-gate",
				stage: "ralplan",
				kind: "approval",
				schema: { type: "string" },
				schema_hash: "test",
				context: {},
				created_at: new Date().toISOString(),
				required: true,
			};
			const emitter: WorkflowGateEmitter = {
				supportsRemoteGateAnswers: () => true,
				emitGate: () => Promise.resolve(undefined),
				listPendingGates: () => [pendingGate],
			};

			session.setWorkflowGateEmitter(emitter);

			expect(session.getActiveToolNames()).toContain("ask");
		} finally {
			await session.dispose();
		}
	});
	it("conservatively attaches ask when pending-gate introspection throws", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-throwing-pending-gates-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const emitter: WorkflowGateEmitter = {
				supportsRemoteGateAnswers: () => true,
				emitGate: () => Promise.resolve(undefined),
				listPendingGates: () => {
					throw new Error("pending gate lookup failed");
				},
			};

			expect(() => session.setWorkflowGateEmitter(emitter)).not.toThrow();
			expect(session.getToolByName("ask")).toBeDefined();
			expect(session.getActiveToolNames()).toContain("ask");
		} finally {
			await session.dispose();
		}
	});
	it("attaches ask when a canonical workflow skill prompt starts", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-workflow-skill-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			expect(session.getActiveToolNames()).not.toContain("ask");
			session.agent.emitExternalEvent({
				type: "message_start",
				message: {
					role: "custom",
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: "# Ultragoal",
					display: true,
					details: { name: "ultragoal" },
					attribution: "agent",
					timestamp: Date.now(),
				},
			});
			for (let attempt = 0; attempt < 20 && !session.getActiveToolNames().includes("ask"); attempt += 1)
				await Bun.sleep(1);
			expect(session.getActiveToolNames()).toContain("ask");
		} finally {
			await session.dispose();
		}
	});
	it("restores ask for durable workflow state without carrying it into a fresh session", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-workflow-resume-"));
		tempDirs.push(tempDir);
		const settings = Settings.isolated({ "mcp.discoveryMode": "mcp-only" });
		const sessionManager = SessionManager.create(tempDir, tempDir);
		await sessionManager.ensureOnDisk();
		const originalSessionFile = sessionManager.getSessionFile();
		if (!originalSessionFile) throw new Error("Expected persisted workflow session");
		// Switch-back re-resolves the recorded session model with auth; a runtime
		// key keeps that deterministic on hosts without OpenAI credentials.
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.setRuntimeApiKey("openai", "test-key");
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager,
			settings,
			authStorage,
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const { promise: skillActivation, resolve: markSkillActivated } = Promise.withResolvers<void>();
			const unsubscribe = session.subscribe(event => {
				if (
					event.type === "message_start" &&
					event.message.role === "custom" &&
					event.message.customType === SKILL_PROMPT_MESSAGE_TYPE
				)
					markSkillActivated();
			});
			session.agent.emitExternalEvent({
				type: "message_start",
				message: {
					role: "custom",
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: "# Deep Interview",
					display: true,
					details: { name: "deep-interview" },
					attribution: "agent",
					timestamp: Date.now(),
				},
			});
			await skillActivation;
			unsubscribe();
			expect(session.getActiveToolNames()).toContain("ask");
			expect(session.getActiveSkillState()).toMatchObject({ skill: "deep-interview" });

			await expect(session.newSession()).resolves.toBe(true);
			expect(session.getActiveToolNames()).not.toContain("ask");
			await expect(session.switchSession(originalSessionFile)).resolves.toBe(true);
			expect(session.getActiveToolNames()).toContain("ask");
		} finally {
			await session.dispose();
			authStorage.close();
		}

		const resumedManager = await SessionManager.open(originalSessionFile, tempDir);
		const resumedAuthStorage = await AuthStorage.create(path.join(tempDir, "testauth-resume.db"));
		resumedAuthStorage.setRuntimeApiKey("openai", "test-key");
		const { session: resumedSession } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: resumedManager,
			settings: Settings.isolated({ "mcp.discoveryMode": "mcp-only" }),
			authStorage: resumedAuthStorage,
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			// Deterministic readiness contract: createAgentSession awaits
			// workflowGateToolRestoration, so ask must be resident immediately.
			expect(resumedSession.getActiveToolNames()).toContain("ask");
			const askTool = resumedSession.agent.state.tools.find(tool => tool.name === "ask");
			if (!askTool) throw new Error("Expected restored AskTool");
			const topologyCall = {
				type: "toolCall" as const,
				id: "resumed-round-zero-contract",
				name: "ask",
				arguments: {
					questions: [
						{
							id: "topology",
							question: "Confirm?",
							options: [{ label: "Confirm" }],
							deepInterview: {
								round: 0,
								component: "review-topology",
								dimension: "topology",
								ambiguity: 0.2,
								intent_contract: {
									items: [{ id: "artifact:report", category: "artifact", statement: "Produce report" }],
									confirmation_options: ["Confirm"],
								},
							},
						},
					],
				},
			};
			expect(validateToolArguments(askTool, topologyCall)).toMatchObject({
				questions: [{ deepInterview: { intent_contract: { confirmation_options: ["Confirm"] } } }],
			});
			const reviewCall = {
				type: "toolCall" as const,
				id: "resumed-round-zero-review",
				name: "ask",
				arguments: {
					questions: [
						{
							id: "topology",
							question: "Confirm?",
							options: [{ label: "Confirm" }],
							deepInterview: {
								round: 1,
								component: "locked-intent",
								dimension: "constraints",
								ambiguity: 0.2,
								intent_review: {
									observed_items: [
										{ id: "artifact:report", category: "artifact", statement: "Produce report" },
									],
									supporting_substitutions: [],
									approval_options: ["Confirm"],
								},
							},
						},
					],
				},
			};
			expect(() => validateToolArguments(askTool, reviewCall)).toThrow('Validation failed for tool "ask"');

			const statePath = modeStatePath(tempDir, resumedSession.sessionId, "deep-interview");
			const modeState = JSON.parse(await Bun.file(statePath).text());
			modeState.state = { ...(modeState.state ?? {}), intent_contract: {} };
			await Bun.write(statePath, JSON.stringify(modeState));
			expect(validateToolArguments(askTool, topologyCall).questions[0]).not.toHaveProperty("deepInterview");
			expect(validateToolArguments(askTool, reviewCall).questions[0]).not.toHaveProperty("deepInterview");

			modeState.state.intent_contract = createDeepInterviewIntentManifest(
				[{ id: "artifact:report", category: "artifact", statement: "Produce report" }],
				{ round: 0, answer_hash: "a".repeat(64) },
			);
			await Bun.write(statePath, JSON.stringify(modeState));
			expect(validateToolArguments(askTool, reviewCall)).toMatchObject({
				questions: [{ deepInterview: { intent_review: { approval_options: ["Confirm"] } } }],
			});
		} finally {
			await resumedSession.dispose();
			resumedAuthStorage.close();
		}
	}, 60_000);
	it("does not restore deep-interview authority from a stale top-level snapshot", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-stale-workflow-snapshot-"));
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.create(tempDir, tempDir);
		await sessionManager.ensureOnDisk();
		const sessionId = sessionManager.getSessionId();
		await syncSkillActiveState({
			cwd: tempDir,
			skill: "ralplan",
			active: true,
			phase: "planner",
			sessionId,
		});
		const { sessionPath } = getSkillActiveStatePaths(tempDir, sessionId);
		const snapshot = JSON.parse(await Bun.file(sessionPath).text());
		snapshot.skill = "deep-interview";
		snapshot.phase = "interviewing";
		await Bun.write(sessionPath, JSON.stringify(snapshot));

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager,
			settings: Settings.isolated({ "mcp.discoveryMode": "mcp-only" }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const askTool = session.getToolByName("ask");
			expect(askTool).toBeDefined();
			expect(session.getDeepInterviewAskStage()).toBeUndefined();
			const parsed = validateToolArguments(askTool!, {
				type: "toolCall",
				id: "inactive-deep-interview-contract",
				name: "ask",
				arguments: {
					questions: [
						{
							id: "hidden-contract",
							question: "Approve?",
							options: [{ label: "Approve" }],
							deepInterview: {
								round: 0,
								component: "review-topology",
								dimension: "topology",
								ambiguity: 0,
								intent_contract: {
									items: [{ id: "artifact:hidden", category: "artifact", statement: "Hidden" }],
									confirmation_options: ["Approve"],
								},
							},
						},
					],
				},
			});
			expect(parsed).not.toHaveProperty("questions.0.deepInterview");
		} finally {
			await session.dispose();
		}
	}, 60_000);
	it("does not restore deep-interview authority from a sessionless durable entry", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-sessionless-workflow-entry-"));
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.create(tempDir, tempDir);
		await sessionManager.ensureOnDisk();
		const sessionId = sessionManager.getSessionId();
		await syncSkillActiveState({
			cwd: tempDir,
			skill: "deep-interview",
			active: true,
			phase: "interviewing",
			sessionId,
		});

		const { sessionPath } = getSkillActiveStatePaths(tempDir, sessionId);
		const snapshot = JSON.parse(await Bun.file(sessionPath).text());
		delete snapshot.session_id;
		delete snapshot.active_skills[0].session_id;
		await Bun.write(sessionPath, JSON.stringify(snapshot));
		const entryPath = activeEntryPath(tempDir, sessionId, "deep-interview");
		const entry = JSON.parse(await Bun.file(entryPath).text());
		delete entry.session_id;
		await Bun.write(entryPath, JSON.stringify(entry));

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager,
			settings: Settings.isolated({ "mcp.discoveryMode": "mcp-only" }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			expect(session.getDeepInterviewAskStage()).toBeUndefined();
			expect(session.getActiveToolNames()).not.toContain("ask");
		} finally {
			await session.dispose();
		}
	}, 60_000);
	it("keeps workflow-gate restoration settled after factory return and dispose", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-restoration-settlement-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			// createAgentSession returned, so the readiness promise must already
			// be settled (resolved) — awaiting it again must not hang or reject.
			await expect(session.workflowGateToolRestoration).resolves.toBeUndefined();
		} finally {
			await session.dispose();
		}
		// Restoration observed after dispose remains settled (no hang, no
		// late rejection surfacing from the already-completed microtask).
		await expect(session.workflowGateToolRestoration).resolves.toBeUndefined();
	}, 60_000);
	it("attaches ask for a canonical workflow skill even when state sync fails", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-workflow-skill-statefail-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			// Poison the durable skill-state location AFTER session boot: `.gjc`
			// replaced by a FILE makes the observational state-sync writes throw
			// while attach must still succeed.
			fs.rmSync(path.join(tempDir, ".gjc"), { recursive: true, force: true });
			fs.writeFileSync(path.join(tempDir, ".gjc"), "not-a-directory");
			expect(session.getActiveToolNames()).not.toContain("ask");
			session.agent.emitExternalEvent({
				type: "message_start",
				message: {
					role: "custom",
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: "# Ultragoal",
					display: true,
					details: { name: "ultragoal" },
					attribution: "agent",
					timestamp: Date.now(),
				},
			});
			for (let attempt = 0; attempt < 20 && !session.getActiveToolNames().includes("ask"); attempt += 1)
				await Bun.sleep(1);
			expect(session.getActiveToolNames()).toContain("ask");
		} finally {
			await session.dispose();
		}
	}, 60_000);
	it("provides a durable SDK-native emitter without extension injection", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-production-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const emitter = session.getWorkflowGateEmitter();
			expect(emitter).toBeDefined();
			attachTerminalController(emitter!);
			const disposeAnswerChannel = emitter!.registerRemoteGateAnswerChannel!();
			await Bun.sleep(0);
			expect(session.getToolByName("ask")).toBeDefined();
			let gate: { gate_id: string } | undefined;
			const dispose = emitter!.onGateEmitted!(emitted => {
				gate = emitted;
			});
			const ask = session.getToolByName("ask")!;
			const result = ask.execute(
				"production-gate",
				{ questions: [{ id: "auth", question: "Which auth?", options: [{ label: "JWT" }, { label: "OAuth2" }] }] },
				undefined,
				undefined,
				{ hasUI: false, abort: () => {} } as unknown as AgentToolContext,
			);
			for (let i = 0; i < 20 && !gate; i += 1) await Bun.sleep(1);
			expect(gate).toBeDefined();
			const response = {
				gate_id: gate!.gate_id,
				answer: { selected: ["JWT"], other: false },
				idempotency_key: "sdk-answer",
			};
			expect(await emitter!.resolveGate!(response)).toMatchObject({ status: "accepted" });
			expect(await emitter!.resolveGate!(response)).toMatchObject({ status: "accepted" });
			expect(JSON.stringify((await result).details)).toContain("JWT");
			dispose();
			disposeAnswerChannel();
		} finally {
			await session.dispose();
		}
	});
	it("keeps in-memory gates ephemeral while persistent sessions use the durable store", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-store-boundary-"));
		tempDirs.push(tempDir);

		const { session: inMemorySession } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		const inMemoryGatePath = path.join(sessionStateDir(tempDir, inMemorySession.sessionId), "workflow-gates.json");
		try {
			expect(fs.existsSync(inMemoryGatePath)).toBe(false);
		} finally {
			await inMemorySession.dispose();
		}

		const persistentManager = SessionManager.create(tempDir, tempDir);
		const { session: persistentSession } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: persistentManager,
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		const persistentGatePath = path.join(
			sessionStateDir(tempDir, persistentSession.sessionId),
			"workflow-gates.json",
		);
		try {
			// #4568: construction must not mkdir under the cwd; the durable store
			// materializes on the first persisted gate, proving the persistent
			// session still uses the file-backed store.
			expect(fs.existsSync(persistentGatePath)).toBe(false);
			const gatePromise = persistentSession.getWorkflowGateEmitter()!.emitGate(
				{
					stage: "deep-interview",
					kind: "question",
					schema: { type: "string" },
				},
				{ signal: new AbortController().signal },
			);
			gatePromise.catch(() => {});
			expect(fs.existsSync(persistentGatePath)).toBe(true);
		} finally {
			await persistentSession.dispose();
		}
	});
	it("keeps a canonical subagent emitter local without publishing or persisting it", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-local-subagent-emitter-"));
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.create(tempDir, tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager,
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			parentTaskPrefix: "0-Subagent",
			currentAgentType: "planner",
		});
		const gatePath = path.join(sessionStateDir(tempDir, session.sessionId), "workflow-gates.json");
		const publications: Array<WorkflowGateEmitter | undefined> = [];
		const stopListening = registerWorkflowGateEmitterListener(session.sessionId, emitter => {
			publications.push(emitter);
		});
		try {
			const emitter = session.getWorkflowGateEmitter();
			expect(emitter).toBeDefined();
			expect(publications).toEqual([undefined]);
			expect(fs.existsSync(gatePath)).toBe(false);
			await Bun.sleep(0);
			expect(session.getToolByName("ask")).toBeDefined();

			attachTerminalController(emitter!);
			let gate: { gate_id: string } | undefined;
			const detachGateListener = emitter!.onGateEmitted!(emitted => {
				gate = emitted;
			});
			const advance = emitter!.emitGate(
				{
					stage: "ralplan",
					kind: "approval",
					schema: { type: "string", enum: ["approve"] },
				},
				{ signal: new AbortController().signal },
			);
			await Promise.resolve();
			expect(gate).toBeDefined();
			expect(fs.existsSync(gatePath)).toBe(false);
			expect(
				await emitter!.resolveGate!({
					gate_id: gate!.gate_id,
					answer: "approve",
					idempotency_key: "local-subagent-gate",
				}),
			).toMatchObject({ status: "accepted" });
			await expect(advance).resolves.toBe("approve");
			detachGateListener();
		} finally {
			await session.dispose();
			expect(publications).toEqual([undefined]);
			stopListening();
		}
	});
	// Real persisted-session rotation performs disk load, emitter fencing, and authority reminting; keep a local budget without weakening the suite default.
	it("fences old workflow gates and remints authority after a session switch", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-session-switch-"));
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.create(tempDir, tempDir);
		const targetSessionManager = SessionManager.create(tempDir, tempDir);
		await targetSessionManager.ensureOnDisk();
		const targetSessionFile = targetSessionManager.getSessionFile();
		await targetSessionManager.close();
		if (!targetSessionFile) throw new Error("Expected persisted successor session");
		const settings = await Settings.loadForScope({ cwd: tempDir, agentDir: tempDir });
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const previousSessionId = session.sessionId;
			const previousEmitter = session.getWorkflowGateEmitter()!;
			let oldGate: { gate_id: string } | undefined;
			previousEmitter.onGateEmitted!(gate => {
				oldGate = gate;
			});
			const oldContinuation = previousEmitter.emitGate(
				{
					stage: "ralplan",
					kind: "approval",
					schema: { type: "string", enum: ["approve"] },
				},
				{ signal: new AbortController().signal },
			);
			// Keep the fenced continuation handled while the switch rotates authority.
			void oldContinuation.catch(() => {});
			await Promise.resolve();
			expect(oldGate).toBeDefined();

			let oldEndpointEmitter: WorkflowGateEmitter | undefined = previousEmitter;
			const stopListening = registerWorkflowGateEmitterListener(previousSessionId, emitter => {
				oldEndpointEmitter = emitter;
			});
			expect(await session.switchSession(targetSessionFile)).toBe(true);
			stopListening();

			const successorEmitter = session.getWorkflowGateEmitter()!;
			attachTerminalController(successorEmitter);
			expect(session.sessionId).not.toBe(previousSessionId);
			expect(successorEmitter).not.toBe(previousEmitter);
			expect(oldEndpointEmitter).toBeUndefined();
			expect(previousEmitter.listPendingGates!()).toEqual([]);
			await expect(oldContinuation).rejects.toThrow("continuation was fenced");
			await expect(
				successorEmitter.resolveGate!({ gate_id: oldGate!.gate_id, answer: "approve", idempotency_key: "old" }),
			).rejects.toThrow("no live pending gate");

			let successorGate: { gate_id: string } | undefined;
			successorEmitter.onGateEmitted!(gate => {
				successorGate = gate;
			});
			const successorContinuation = successorEmitter.emitGate(
				{
					stage: "ralplan",
					kind: "approval",
					schema: { type: "string", enum: ["approve"] },
				},
				{ signal: new AbortController().signal },
			);
			await Promise.resolve();
			expect(successorGate).toBeDefined();
			expect(successorGate!.gate_id).not.toBe(oldGate!.gate_id);
			expect(
				await successorEmitter.resolveGate!({
					gate_id: successorGate!.gate_id,
					answer: "approve",
					idempotency_key: "successor",
				}),
			).toMatchObject({ status: "accepted" });
			await expect(successorContinuation).resolves.toBe("approve");
		} finally {
			await session.dispose();
		}
	}, 15_000);
	it("restores suspended predecessor gate authority when a session switch rolls back", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-switch-rollback-"));
		tempDirs.push(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir, tempDir),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			hasUI: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		try {
			const emitter = session.getWorkflowGateEmitter()!;
			attachTerminalController(emitter);
			let gate: { gate_id: string } | undefined;
			emitter.onGateEmitted!(emitted => {
				gate = emitted;
			});
			const continuation = emitter.emitGate(
				{ stage: "ralplan", kind: "approval", schema: { type: "string" } },
				{ signal: new AbortController().signal },
			);
			await Promise.resolve();
			await expect(session.switchSession(tempDir)).rejects.toThrow();
			expect(session.getWorkflowGateEmitter()).toBe(emitter);
			expect(emitter.listPendingGates!()).toMatchObject([{ gate_id: gate!.gate_id }]);
			await expect(emitter.resolveGate!({ gate_id: gate!.gate_id, answer: "approve" })).resolves.toMatchObject({
				status: "accepted",
			});
			await expect(continuation).resolves.toBe("approve");
		} finally {
			await session.dispose();
		}
	});

	it("fences accepted-unadvanced gates and settles every shutdown waiter", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-fence-"));
		tempDirs.push(tempDir);
		const emitter = new BrokerWorkflowGateEmitter(
			"emitter-fence",
			new FileGateStore(path.join(tempDir, "gates.json")),
			{
				advance: () => {
					throw new Error("advance interrupted");
				},
			},
		);
		let gate: { gate_id: string } | undefined;
		emitter.onGateEmitted!(emitted => {
			gate = emitted;
		});
		const acceptedUnadvanced = emitter.emitGate({ stage: "ralplan", kind: "approval", schema: { type: "string" } });
		emitter.registerGateTerminalController({
			completeGateInteractions: () => "already_terminal",
			cancelGateInteractions: () => {},
		});
		void acceptedUnadvanced.catch(() => {});
		await expect(emitter.resolveGate({ gate_id: gate!.gate_id, answer: "approve" })).rejects.toThrow(
			"advance interrupted",
		);
		const pending = emitter.emitGate({ stage: "deep-interview", kind: "question", schema: { type: "string" } });
		void pending.catch(() => {});
		emitter.fence();
		await expect(acceptedUnadvanced).rejects.toThrow("continuation was fenced");
		await expect(pending).rejects.toThrow("continuation was fenced");
		expect(emitter.listPendingGates()).toEqual([]);
		expect(await emitter.recoverAcceptedGates()).toEqual([]);
		await expect(
			emitter.emitGate({ stage: "ralplan", kind: "approval", schema: { type: "string" } }),
		).rejects.toThrow("unavailable");
	});
	it("recovers an accepted same-process gate through the emitter recovery hook", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-recovery-"));
		tempDirs.push(tempDir);
		let failAdvance = true;
		const store = new FileGateStore(path.join(tempDir, "recovery.json"));
		const emitter = new BrokerWorkflowGateEmitter("emitter-recovery", store, {
			advance: () => {
				if (failAdvance) throw new Error("temporary advance failure");
			},
		});
		const terminalized: string[] = [];
		emitter.registerGateTerminalController!({
			completeGateInteractions: gateId => {
				expect(store.get(gateId)).toMatchObject({ status: "accepted", advanced: false });
				terminalized.push(gateId);
				return "retired";
			},
			cancelGateInteractions: () => {},
		});
		let gate: { gate_id: string } | undefined;
		emitter.onGateEmitted!(emitted => {
			if (!gate) gate = emitted;
		});
		const pending = emitter.emitGate({ stage: "ralplan", kind: "approval", schema: { type: "string" } });
		await expect(
			emitter.resolveGate({ gate_id: gate!.gate_id, answer: "approve", idempotency_key: "recovery" }),
		).rejects.toThrow("temporary advance failure");
		const queued = emitter.emitGate({ stage: "deep-interview", kind: "question", schema: { type: "string" } });
		void queued.catch(() => {});
		expect(terminalized).toEqual([gate!.gate_id]);
		failAdvance = false;
		expect(await emitter.recoverAcceptedGates()).toEqual([gate!.gate_id]);
		expect(terminalized).toEqual([gate!.gate_id]);
		await expect(pending).resolves.toBe("approve");
		expect(emitter.listPendingGates()).toHaveLength(1);
	});
	it("quarantines a terminalization failure before advancement and settles its presentation waiter", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-terminalization-failure-"));
		tempDirs.push(tempDir);
		const store = new FileGateStore(path.join(tempDir, "gates.json"));
		let advances = 0;
		let terminalizations = 0;
		const cancelled: string[] = [];
		const emitted: string[] = [];
		const emitter = new BrokerWorkflowGateEmitter("emitter-terminalization-failure", store, {
			advance: () => {
				advances++;
			},
		});
		emitter.onGateEmitted!(gate => emitted.push(gate.gate_id));
		let gate: { gate_id: string } | undefined;
		emitter.onGateEmitted!(emittedGate => {
			gate = emittedGate;
		});
		emitter.registerGateTerminalController!({
			completeGateInteractions: () => {
				terminalizations++;
				throw new Error("presentation terminalization interrupted");
			},
			cancelGateInteractions: gateId => {
				cancelled.push(gateId);
			},
		});
		const continuation = emitter.emitGate({ stage: "ralplan", kind: "approval", schema: { type: "string" } });
		void continuation.catch(() => {});
		await expect(emitter.resolveGate({ gate_id: gate!.gate_id, answer: "approve" })).rejects.toThrow(
			"presentation terminalization interrupted",
		);
		await expect(continuation).rejects.toThrow("continuation was fenced");
		expect(terminalizations).toBe(1);
		expect(cancelled).toEqual([gate!.gate_id]);
		expect(advances).toBe(0);
		expect(emitted).toEqual([gate!.gate_id]);
		expect(emitter.listPendingGates()).toEqual([]);
		expect(store.get(gate!.gate_id)).toMatchObject({
			status: "quarantined",
			advanced: false,
			lifecycle: { reason: "continuation_owner_lost" },
		});
	});
	it("rejects the original waiter when an uncertain accepted write quarantines its continuation", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-uncertain-waiter-"));
		tempDirs.push(tempDir);
		let syncs = 0;
		const store = new FileGateStore(path.join(tempDir, "gates.json"), () => {
			syncs++;
			if (syncs === 8) throw new Error("parent fsync failed after accepted rename");
		});
		const emitter = new BrokerWorkflowGateEmitter("emitter-uncertain-waiter", store, { advance: () => {} });
		let gate: { gate_id: string } | undefined;
		emitter.onGateEmitted!(emitted => {
			gate = emitted;
		});
		const continuation = emitter.emitGate({ stage: "ralplan", kind: "approval", schema: { type: "string" } });
		let settlements = 0;
		void continuation.then(
			() => {
				settlements++;
			},
			() => {
				settlements++;
			},
		);

		await expect(emitter.resolveGate!({ gate_id: gate!.gate_id, answer: "approve" })).rejects.toMatchObject({
			certainty: "uncertain",
		});
		await expect(continuation).rejects.toThrow("continuation was fenced");
		expect(settlements).toBe(1);
		expect(emitter.listPendingGates!()).toEqual([]);
		expect(store.get(gate!.gate_id)).toMatchObject({
			status: "quarantined",
			lifecycle: { reason: "continuation_owner_lost" },
		});
	});
	it("quarantines instead of advancing when no terminal controller is attached", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-no-terminal-controller-"));
		tempDirs.push(tempDir);
		const store = new FileGateStore(path.join(tempDir, "gates.json"));
		let advances = 0;
		const emitter = new BrokerWorkflowGateEmitter("emitter-no-terminal-controller", store, {
			advance: () => {
				advances++;
			},
		});
		let gate: { gate_id: string } | undefined;
		emitter.onGateEmitted!(emitted => {
			gate = emitted;
		});
		const continuation = emitter.emitGate({ stage: "ralplan", kind: "approval", schema: { type: "string" } });
		void continuation.catch(() => {});
		await expect(emitter.resolveGate({ gate_id: gate!.gate_id, answer: "approve" })).rejects.toThrow(
			"has no terminal controller",
		);
		await expect(continuation).rejects.toThrow("continuation was fenced");
		expect(advances).toBe(0);
		expect(store.get(gate!.gate_id)).toMatchObject({ status: "quarantined", advanced: false });
	});

	it("cancels the bounded recovery grace timer when the emitter is fenced", () => {
		vi.useFakeTimers();
		try {
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-recovery-dispose-"));
			tempDirs.push(tempDir);
			const emitter = new BrokerWorkflowGateEmitter(
				"emitter-recovery-dispose",
				new FileGateStore(path.join(tempDir, "gates.json")),
			);

			emitter.setAckRecoveryParticipant!(null);
			expect(vi.getTimerCount()).toBe(1);
			emitter.fence();
			expect(vi.getTimerCount()).toBe(0);
			emitter.setAckRecoveryParticipant!(null);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
	it("quarantines restart records instead of replaying them to listeners", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-g011-restart-"));
		tempDirs.push(tempDir);
		const store = path.join(tempDir, "workflow-gates.json");
		const first = new BrokerWorkflowGateEmitter("durable-session", new FileGateStore(store));
		void first.emitGate({ stage: "deep-interview", kind: "question", schema: { type: "string" } });
		const restarted = new BrokerWorkflowGateEmitter("durable-session", new FileGateStore(store));
		const replayed: string[] = [];
		restarted.onGateEmitted!(gate => replayed.push(gate.gate_id));
		expect(restarted.listPendingGates!()).toEqual([]);
		expect(replayed).toEqual([]);
		expect(restarted.listGateDiagnostics!()).toMatchObject([
			{ tag: "quarantined", lifecycle: { reason: "orphaned_after_process_restart" } },
		]);
		expect(restarted.listWorkflowGateQueryRecords!()).toMatchObject([
			{ id: expect.stringMatching(/^diagnostic:/), tag: "quarantined" },
		]);
	});
	it("opens no gate for an aborted emit signal and revokes the gate when the signal aborts later", async () => {
		const store = new MemoryGateStore();
		const emitter = new BrokerWorkflowGateEmitter("emit-signal-session", store);
		const input = { stage: "deep-interview", kind: "question", schema: { type: "string" } } as const;

		const settle = (promise: Promise<unknown>) =>
			Promise.race([
				promise.then(
					() => "resolved",
					(error: unknown) => (error instanceof Error ? error.message : "rejected"),
				),
				Bun.sleep(1_000).then(() => "hung"),
			]);
		expect(await settle(emitter.emitGate(input, { signal: AbortSignal.abort() }))).not.toMatch(/^(resolved|hung)$/);
		expect(store.list()).toEqual([]);

		const controller = new AbortController();
		const advance = emitter.emitGate(input, { signal: controller.signal });
		const [gate] = emitter.listPendingGates!();
		controller.abort();

		expect(await settle(advance)).toContain("continuation was fenced");
		expect(store.get(gate!.gate_id)?.status).toBe("quarantined");
		await expect(
			emitter.resolveGate!({ gate_id: gate!.gate_id, answer: "late", idempotency_key: "late-answer" }),
		).rejects.toThrow();
	});
	it("revokes the gate when a gate listener aborts the emit signal during emission", async () => {
		const store = new MemoryGateStore();
		const emitter = new BrokerWorkflowGateEmitter("emit-signal-listener-session", store);
		const controller = new AbortController();
		emitter.onGateEmitted!(() => controller.abort());

		const outcome = await Promise.race([
			emitter
				.emitGate(
					{ stage: "deep-interview", kind: "question", schema: { type: "string" } },
					{ signal: controller.signal },
				)
				.then(
					() => "resolved",
					(error: unknown) => (error instanceof Error ? error.message : "rejected"),
				),
			Bun.sleep(1_000).then(() => "hung"),
		]);

		expect(outcome).toContain("continuation was fenced");
		expect(store.list().map(record => record.status)).toEqual(["quarantined"]);
	});
	it("rejects the emit and keeps the host alive when persisting a signal revocation fails", async () => {
		class QuarantineWriteFailingStore extends MemoryGateStore {
			override put(record: Parameters<MemoryGateStore["put"]>[0]): void {
				if (record.status === "quarantined") throw new GateStoreWriteError("not_committed", new Error("disk full"));
				super.put(record);
			}
		}
		let advances = 0;
		const emitter = new BrokerWorkflowGateEmitter("emit-signal-store-failure", new QuarantineWriteFailingStore(), {
			advance: () => {
				advances++;
			},
		});
		const input = { stage: "deep-interview", kind: "question", schema: { type: "string" } } as const;
		const settle = (promise: Promise<unknown>) =>
			Promise.race([
				promise.then(
					() => "resolved",
					(error: unknown) => (error instanceof Error ? error.message : "rejected"),
				),
				Bun.sleep(1_000).then(() => "hung"),
			]);
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		try {
			const later = new AbortController();
			const abortedLater = emitter.emitGate(input, { signal: later.signal });
			const [laterGate] = emitter.listPendingGates!();
			later.abort();
			expect(await settle(abortedLater)).toContain("continuation was fenced");

			const during = new AbortController();
			const stopAborting = emitter.onGateEmitted!(() => during.abort());
			const abortedDuring = emitter.emitGate(input, { signal: during.signal });
			stopAborting();
			expect(await settle(abortedDuring)).toContain("continuation was fenced");

			expect(uncaught).toEqual([]);
			expect(emitter.listPendingGates!()).toEqual([]);
			await expect(
				emitter.resolveGate!({ gate_id: laterGate!.gate_id, answer: "late", idempotency_key: "late-answer" }),
			).rejects.toThrow();
			expect(advances).toBe(0);
		} finally {
			process.off("uncaughtException", onUncaught);
		}
	});
	it("does not advance a notification gate when policy changes during selected acknowledgement", async () => {
		let advances = 0;
		const emitter = new BrokerWorkflowGateEmitter("policy-change", new MemoryGateStore(), {
			advance: () => {
				advances++;
			},
		});
		let gateId = "";
		emitter.onGateEmitted!(gate => {
			gateId = gate.gate_id;
		});
		const continuation = emitter.emitGate({
			stage: "ralplan",
			kind: "approval",
			schema: { type: "string", enum: ["approve"] },
		});
		void continuation.catch(() => {});
		await Promise.resolve();
		let resolvedClaims = 0;

		await expect(
			emitter.resolveGateFromNotification!(
				{ gate_id: gateId, answer: "approve", idempotency_key: "policy-change" },
				{
					interactionActionId: "action-1",
					replyReceiptId: "receipt-1",
					answerJson: JSON.stringify("approve"),
					requestSelectedAck: async () => {
						throw new NotificationGatePolicyChangedError();
					},
					resolveClaim: () => {
						resolvedClaims++;
					},
					closeClaimInvalid: () => {},
				},
			),
		).rejects.toBeInstanceOf(NotificationGatePolicyChangedError);
		expect(resolvedClaims).toBe(0);
		expect(advances).toBe(0);
		await Bun.sleep(100);
		expect(advances).toBe(0);
		expect(emitter.listGateDiagnostics!()).toEqual(
			expect.arrayContaining([expect.objectContaining({ tag: "quarantined" })]),
		);

		const throwingEmitter = new BrokerWorkflowGateEmitter("policy-close-failure", new MemoryGateStore());
		let throwingGateId = "";
		throwingEmitter.onGateEmitted!(gate => {
			throwingGateId = gate.gate_id;
		});
		void throwingEmitter
			.emitGate({ stage: "ralplan", kind: "approval", schema: { type: "string", enum: ["approve"] } })
			.catch(() => {});
		await Promise.resolve();
		await expect(
			throwingEmitter.resolveGateFromNotification!(
				{ gate_id: throwingGateId, answer: "approve", idempotency_key: "policy-close-failure" },
				{
					interactionActionId: "action-2",
					replyReceiptId: "receipt-2",
					answerJson: JSON.stringify("approve"),
					requestSelectedAck: async () => {
						throw new NotificationGatePolicyChangedError();
					},
					resolveClaim: () => {},
					closeClaimInvalid: () => {
						throw new Error("native close failed");
					},
				},
			),
		).rejects.toThrow("native close failed");
		expect(throwingEmitter.listGateDiagnostics!()).toEqual(
			expect.arrayContaining([expect.objectContaining({ tag: "quarantined" })]),
		);
	});
});
