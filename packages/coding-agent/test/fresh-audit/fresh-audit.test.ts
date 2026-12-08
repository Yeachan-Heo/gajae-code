import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@gajae-code/ai/core";
import {
	type CriticRunner,
	FRESH_AUDIT_BASH_PREFIXES,
	FRESH_AUDIT_OUTPUT_SCHEMA,
	type FreshAuditVerdict,
	isolateCriticForPremiseAudit,
	loadFreshAuditRecord,
	parseFreshAuditArgs,
	runFreshAudit,
} from "../../src/fresh-audit/audit";
import {
	FRESH_AUDIT_ENTRY_TYPE,
	FRESH_AUDIT_RESTART_MESSAGE_TYPE,
	type FreshAuditEntryData,
} from "../../src/fresh-audit/evidence";
import { restartFromAudit, restartFromAuditArtifact } from "../../src/fresh-audit/restart";
import { modeStatePath } from "../../src/gjc-runtime/session-layout";
import { runNativeStateCommand } from "../../src/gjc-runtime/state-runtime";
import { ArtifactProtocolHandler } from "../../src/internal-urls/artifact-protocol";
import type { InternalUrl } from "../../src/internal-urls/types";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "../../src/sdk";
import * as sdkModule from "../../src/sdk";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";
import type { CustomMessage } from "../../src/session/messages";
import { listActiveSkills, readVisibleSkillActiveState } from "../../src/skill-state/active-state";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	lookupBuiltinSlashCommand,
	type SlashCommandRuntime,
} from "../../src/slash-commands/builtin-registry";
import { getBundledAgent } from "../../src/task/agents";
import type { ExecutorOptions } from "../../src/task/executor";
import * as executorModule from "../../src/task/executor";
import type { AgentDefinition, SingleResult } from "../../src/task/types";
import { checkBashAllowedPrefixes } from "../../src/tools/bash-allowed-prefixes";
import { EventBus } from "../../src/utils/event-bus";
import { createTestSession, type TestSessionContext, userMsg } from "../utilities";

const VERDICT: FreshAuditVerdict = {
	verdict: "REJECT",
	goal: "Render the chart correctly",
	premise_assessment: "Patching the test harness instead of the renderer",
	hidden_assumptions: ["The blank chart is a test flake"],
	goal_mismatches: ["Edits target tests, not the renderer"],
	alternative_strategy: "Reproduce the blank render directly and fix the renderer",
	repeats_prior_audit: false,
	evidence_refs: ["bash: bun test export"],
};

function assistantWithTool(): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "ANCHORED_THOUGHT just one more gate" },
			{ type: "text", text: "ANCHORED_PROSE almost there" },
			{
				type: "toolCall",
				id: "call-1",
				name: "bash",
				arguments: { _i: "ANCHORED_INTENT one more gate", command: "bun test export" },
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	} as AssistantMessage;
}

function criticResult(options: ExecutorOptions, output: string, exitCode = 0): SingleResult {
	return {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		exitCode,
		output,
		stderr: exitCode === 0 ? "" : "critic crashed",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		...(exitCode === 0 ? {} : { error: "critic crashed" }),
	};
}

function recordingRunner(output = JSON.stringify(VERDICT), exitCode = 0) {
	const calls: ExecutorOptions[] = [];
	const runner: CriticRunner = async options => {
		calls.push(options);
		return criticResult(options, output, exitCode);
	};
	return { calls, runner };
}

/** Critic as #8289 ships it: fork context allowed and IRC available. */
function forkAllowedCritic(): AgentDefinition {
	const bundled = getBundledAgent("critic");
	if (!bundled) throw new Error("bundled critic missing");
	return { ...bundled, forkContext: "allowed", tools: [...(bundled.tools ?? []), "irc", "task"], spawns: "*" };
}

async function readArtifact(session: TestSessionContext["session"], uri: string): Promise<string> {
	const handler = new ArtifactProtocolHandler();
	const url = new URL(uri) as InternalUrl;
	const resource = await handler.resolve(url, { getArtifactsDir: () => session.sessionManager.getArtifactsDir() });
	return resource.content;
}

function auditEntries(session: TestSessionContext["session"]): FreshAuditEntryData[] {
	return session.sessionManager
		.getBranch()
		.filter(entry => entry.type === "custom" && entry.customType === FRESH_AUDIT_ENTRY_TYPE)
		.map(entry => (entry as { data: FreshAuditEntryData }).data);
}

describe("parseFreshAuditArgs", () => {
	it("parses zero args, model overrides, focus text, and restart", () => {
		expect(parseFreshAuditArgs("")).toEqual({ kind: "audit" });
		expect(parseFreshAuditArgs("--model openai/gpt-5")).toEqual({ kind: "audit", model: "openai/gpt-5" });
		expect(parseFreshAuditArgs("--model=openai/gpt-5 check the renderer  premise")).toEqual({
			kind: "audit",
			model: "openai/gpt-5",
			focus: "check the renderer  premise",
		});
		expect(parseFreshAuditArgs("is the retry loop the real problem?")).toEqual({
			kind: "audit",
			focus: "is the retry loop the real problem?",
		});
		expect(parseFreshAuditArgs("restart")).toEqual({ kind: "restart" });
		expect(parseFreshAuditArgs("restart artifact://12")).toEqual({ kind: "restart", artifact: "artifact://12" });
	});

	it("rejects unknown flags, a missing model, duplicates, and bad restart references", () => {
		expect(parseFreshAuditArgs("--fast").kind).toBe("error");
		expect(parseFreshAuditArgs("--model").kind).toBe("error");
		expect(parseFreshAuditArgs("--model a --model b").kind).toBe("error");
		expect(parseFreshAuditArgs("--model --foo").kind).toBe("error");
		expect(parseFreshAuditArgs("restart artifact://x").kind).toBe("error");
	});

	it("treats focus text that merely starts with restart as focus", () => {
		expect(parseFreshAuditArgs("restart everything from scratch?")).toEqual({
			kind: "audit",
			focus: "restart everything from scratch?",
		});
		expect(parseFreshAuditArgs("restarting")).toEqual({ kind: "audit", focus: "restarting" });
	});
});

describe("isolateCriticForPremiseAudit", () => {
	it("forbids fork context and strips parent-reaching tools and mutating bash even when the critic allows them", () => {
		const isolated = isolateCriticForPremiseAudit(forkAllowedCritic());
		expect(isolated.name).toBe("critic");
		expect(isolated.forkContext).toBe("forbidden");
		expect(isolated.spawns).toBeUndefined();
		expect(isolated.tools).not.toContain("irc");
		expect(isolated.tools).not.toContain("task");
		expect(isolated.tools).toContain("read");
		expect(isolated.tools).toContain("yield");
		expect(isolated.tools).not.toContain("lsp");
		expect(isolated.bashAllowedPrefixes).toEqual([...FRESH_AUDIT_BASH_PREFIXES]);
	});

	it("never falls back to the default tool set or unrestricted bash for an overriding critic", () => {
		const override: AgentDefinition = {
			name: "critic",
			description: "project critic",
			systemPrompt: "x",
			source: "project",
		};
		const isolated = isolateCriticForPremiseAudit(override);
		expect(isolated.tools).toEqual(["read", "search", "find", "ast_grep", "web_search", "bash", "yield"]);
		expect(isolated.bashAllowedPrefixes).toEqual([...FRESH_AUDIT_BASH_PREFIXES]);

		const writer = isolateCriticForPremiseAudit({
			...override,
			tools: ["read", "write", "edit", "lsp", "irc", "task"],
		});
		expect(writer.tools).toEqual(["read", "yield"]);
		expect(() => isolateCriticForPremiseAudit({ ...override, tools: ["write", "irc"] })).toThrow(
			"no read-only tools",
		);
	});
});

describe("/fresh-audit runtime", () => {
	let ctx: TestSessionContext;
	const priorSessionEnv = process.env.GJC_SESSION_ID;

	beforeEach(async () => {
		ctx = await createTestSession();
		ctx.sessionManager.appendMessage(userMsg("Make the export render the chart correctly"));
		ctx.sessionManager.appendMessage(assistantWithTool());
		ctx.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "1 fail" }],
			isError: true,
			timestamp: Date.now(),
		});
	});

	afterEach(async () => {
		if (priorSessionEnv === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = priorSessionEnv;
		await ctx.cleanup();
	});

	it("runs the existing critic one-shot and isolated, and persists the audit as a session artifact", async () => {
		const { calls, runner } = recordingRunner();
		const modelBefore = ctx.session.model;
		const messagesBefore = ctx.session.agent.state.messages.length;

		const result = await runFreshAudit(ctx.session, {
			model: "openai/gpt-5",
			focus: "is the premise wrong?",
			runCritic: runner,
			resolveCritic: async () => forkAllowedCritic(),
		});

		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(call.agent.name).toBe("critic");
		expect(call.agent.forkContext).toBe("forbidden");
		expect(call.agent.tools).not.toContain("irc");
		expect(call.runMode).toBe("initial");
		expect(call.forkContextSeed).toBeUndefined();
		expect(call.contextFile).toBeUndefined();
		expect(call.resumeMessage).toBeUndefined();
		expect(call.ircAvailable).toBe(false);
		expect(call.agentRegistry).toBeInstanceOf(AgentRegistry);
		expect(call.agentRegistry).not.toBe(AgentRegistry.global());
		expect(call.sessionFile).toBeNull();
		expect(call.modelOverride).toEqual(["openai/gpt-5"]);
		expect(call.outputSchema).toBe(FRESH_AUDIT_OUTPUT_SCHEMA);
		expect(call.task).toContain("Make the export render the chart correctly");
		expect(call.task).toContain("bun test export");
		expect(call.task).toContain("<user_focus>\nis the premise wrong?\n</user_focus>");
		expect(call.task).not.toContain("ANCHORED_THOUGHT");
		expect(call.task).not.toContain("ANCHORED_PROSE");
		expect(call.task).not.toContain("ANCHORED_INTENT");

		// The parent session's model and model context are untouched.
		expect(ctx.session.model).toBe(modelBefore);
		expect(ctx.session.agent.state.messages.length).toBe(messagesBefore);

		expect(result.artifact).toMatch(/^artifact:\/\/\d+$/);
		const stored = JSON.parse(await readArtifact(ctx.session, result.artifact));
		expect(stored).toMatchObject({
			schema: "gjc.fresh_audit.v1",
			role: "critic",
			mode: "premise-audit",
			sourceSessionId: ctx.session.sessionId,
			model: { requested: ["openai/gpt-5"] },
			bundleHash: result.record.bundleHash,
			evidenceHash: result.record.evidenceHash,
			verdict: VERDICT,
			criticOutput: JSON.stringify(VERDICT),
		});
		expect(stored.bundle.userFocus).toBe("is the premise wrong?");
		expect(typeof stored.createdAt).toBe("string");
		expect(auditEntries(ctx.session).map(entry => entry.artifact)).toEqual([result.artifact]);
		const loaded = await loadFreshAuditRecord(ctx.session, result.artifact);
		expect(loaded.bundleHash).toBe(result.record.bundleHash);
	});

	it("defaults the critic model to the role binding chain without an explicit --model", async () => {
		const { calls, runner } = recordingRunner();
		await runFreshAudit(ctx.session, { runCritic: runner, resolveCritic: async () => forkAllowedCritic() });
		expect(Array.isArray(calls[0].modelOverride)).toBe(true);
		expect((calls[0].modelOverride as string[]).length).toBeGreaterThan(0);
		expect(calls[0].modelOverride).not.toContain(undefined);
	});

	it("links a repeated audit to the prior artifact and reports unchanged evidence", async () => {
		const first = await runFreshAudit(ctx.session, {
			runCritic: recordingRunner().runner,
			resolveCritic: async () => forkAllowedCritic(),
		});
		const { calls, runner } = recordingRunner();
		const second = await runFreshAudit(ctx.session, {
			runCritic: runner,
			resolveCritic: async () => forkAllowedCritic(),
		});
		expect(second.record.priorAudit).toEqual({ artifact: first.artifact, bundleHash: first.record.bundleHash });
		expect(second.record.bundle.priorAudit?.delta).toEqual({
			evidenceChanged: false,
			changedSections: [],
			newTraceEntries: 0,
		});
		expect(calls[0].task).toContain(first.artifact);
	});

	it("fails closed without persisting when the critic fails or breaks the output contract", async () => {
		await expect(
			runFreshAudit(ctx.session, {
				runCritic: recordingRunner("", 1).runner,
				resolveCritic: async () => forkAllowedCritic(),
			}),
		).rejects.toThrow("critic crashed");
		await expect(
			runFreshAudit(ctx.session, {
				runCritic: recordingRunner(JSON.stringify({ verdict: "MAYBE" })).runner,
				resolveCritic: async () => forkAllowedCritic(),
			}),
		).rejects.toThrow("premise-audit contract");
		expect(auditEntries(ctx.session)).toEqual([]);
	});

	it("refuses to audit a session without a user request", async () => {
		const empty = await createTestSession();
		try {
			await expect(
				runFreshAudit(empty.session, {
					runCritic: recordingRunner().runner,
					resolveCritic: async () => forkAllowedCritic(),
				}),
			).rejects.toThrow("Nothing to audit");
		} finally {
			await empty.cleanup();
		}
	});

	it("restarts into a clean session seeded only by the verbatim goal and a readable audit artifact", async () => {
		const audit = await runFreshAudit(ctx.session, {
			runCritic: recordingRunner().runner,
			resolveCritic: async () => forkAllowedCritic(),
		});
		const sourceBytes = await readArtifact(ctx.session, audit.artifact);
		const previousSessionId = ctx.session.sessionId;

		const restarted = await restartFromAudit(ctx.session, audit.record, audit.artifact);
		expect(restarted).toBeDefined();
		if (!restarted) throw new Error("unreachable");
		expect(restarted.previousSessionId).toBe(previousSessionId);
		expect(ctx.session.sessionId).not.toBe(previousSessionId);
		expect(restarted.sessionId).toBe(ctx.session.sessionId);
		expect(restarted.superseded).toEqual([]);
		expect(restarted.failed).toEqual([]);

		// The old transcript is gone; only the seed message is in model context.
		const messages = ctx.session.agent.state.messages;
		expect(messages).toHaveLength(1);
		const seed = messages[0] as CustomMessage;
		expect(seed.role).toBe("custom");
		expect(seed.customType).toBe(FRESH_AUDIT_RESTART_MESSAGE_TYPE);
		const seedText = seed.content as string;
		expect(seedText).toContain("Make the export render the chart correctly");
		expect(seedText).toContain(restarted.artifact);
		expect(seedText).not.toContain("ANCHORED_PROSE");
		expect(seedText).not.toContain("bun test export");

		// The artifact resolves in the new session with identical, hash-verified content.
		expect(await readArtifact(ctx.session, restarted.artifact)).toBe(sourceBytes);
		const reloaded = await loadFreshAuditRecord(ctx.session, restarted.artifact);
		expect(reloaded.bundleHash).toBe(audit.record.bundleHash);
		expect(auditEntries(ctx.session)).toEqual([
			expect.objectContaining({
				artifact: restarted.artifact,
				bundleHash: audit.record.bundleHash,
				copiedFrom: { sessionId: previousSessionId, artifact: audit.artifact },
			}),
		]);

		// The next audit in the restarted session still sees the original goal, carried verbatim.
		const next = await runFreshAudit(ctx.session, {
			runCritic: recordingRunner().runner,
			resolveCritic: async () => forkAllowedCritic(),
		});
		expect(next.record.bundle.userRequests.entries).toEqual([
			{ index: 1, carried: true, text: "Make the export render the chart correctly" },
		]);
		expect(next.record.bundle.priorAudit?.artifact).toBe(restarted.artifact);
		expect(next.record.evidenceHash).not.toBe(audit.record.evidenceHash);
	});

	for (const mode of ["ralplan", "ultragoal"] as const) {
		it(`closes the previous session's live ${mode} run so no plan or ledger is stacked`, async () => {
			const audit = await runFreshAudit(ctx.session, {
				runCritic: recordingRunner().runner,
				resolveCritic: async () => forkAllowedCritic(),
			});
			const cwd = ctx.sessionManager.getCwd();
			const sessionId = ctx.session.sessionId;
			const write = await runNativeStateCommand(
				["write", "--mode", mode, "--session-id", sessionId, "--input", JSON.stringify({ active: true })],
				cwd,
			);
			expect(write.status).toBe(0);
			const before = listActiveSkills(await readVisibleSkillActiveState(cwd, sessionId));
			expect(before.map(entry => entry.skill)).toEqual([mode]);

			const restarted = await restartFromAuditArtifact(ctx.session, audit.artifact);
			expect(restarted?.superseded).toEqual([
				{
					skill: mode,
					phase: before[0]?.phase,
					sessionId,
					reason: `superseded by restart from audit ${audit.artifact}`,
				},
			]);
			expect(listActiveSkills(await readVisibleSkillActiveState(cwd, sessionId))).toEqual([]);
			const seed = ctx.session.agent.state.messages[0] as CustomMessage<{ superseded: unknown[] }>;
			expect(seed.details?.superseded).toHaveLength(1);
		});
	}

	it("reports a live run that cannot be closed after switching, without claiming it closed", async () => {
		const audit = await runFreshAudit(ctx.session, {
			runCritic: recordingRunner().runner,
			resolveCritic: async () => forkAllowedCritic(),
		});
		const cwd = ctx.sessionManager.getCwd();
		const sessionId = ctx.session.sessionId;
		const write = await runNativeStateCommand(
			["write", "--mode", "ralplan", "--session-id", sessionId, "--input", JSON.stringify({ active: true })],
			cwd,
		);
		expect(write.status).toBe(0);
		// A corrupt mode-state file makes `gjc state ralplan clear` refuse without --force.
		await Bun.write(modeStatePath(cwd, sessionId, "ralplan"), "{not json");

		const restarted = await restartFromAuditArtifact(ctx.session, audit.artifact);
		expect(ctx.session.sessionId).not.toBe(sessionId);
		expect(restarted?.superseded).toEqual([]);
		expect(restarted?.failed).toEqual([expect.objectContaining({ skill: "ralplan", sessionId })]);
		const seed = ctx.session.agent.state.messages[0] as CustomMessage;
		expect(seed.content as string).toContain("could not close the previous session's live ralplan run");
	});

	it("leaves the session and live workflow state untouched when the session switch is cancelled", async () => {
		const audit = await runFreshAudit(ctx.session, {
			runCritic: recordingRunner().runner,
			resolveCritic: async () => forkAllowedCritic(),
		});
		const cwd = ctx.sessionManager.getCwd();
		const sessionId = ctx.session.sessionId;
		const write = await runNativeStateCommand(
			["write", "--mode", "ralplan", "--session-id", sessionId, "--input", JSON.stringify({ active: true })],
			cwd,
		);
		expect(write.status).toBe(0);
		const newSession = vi.spyOn(ctx.session, "newSession").mockResolvedValue(false);
		try {
			expect(await restartFromAuditArtifact(ctx.session, audit.artifact)).toBeUndefined();
		} finally {
			newSession.mockRestore();
		}
		expect(ctx.session.sessionId).toBe(sessionId);
		expect(listActiveSkills(await readVisibleSkillActiveState(cwd, sessionId)).map(entry => entry.skill)).toEqual([
			"ralplan",
		]);
	});

	it("restarts from the latest recorded audit when no artifact is given, and refuses without one", async () => {
		await expect(restartFromAuditArtifact(ctx.session)).rejects.toThrow("No fresh audit");
		const audit = await runFreshAudit(ctx.session, {
			runCritic: recordingRunner().runner,
			resolveCritic: async () => forkAllowedCritic(),
		});
		const restarted = await restartFromAuditArtifact(ctx.session);
		expect(restarted?.sourceArtifact).toBe(audit.artifact);
	});

	it("rejects a tampered audit artifact on restart", async () => {
		const audit = await runFreshAudit(ctx.session, {
			runCritic: recordingRunner().runner,
			resolveCritic: async () => forkAllowedCritic(),
		});
		const artifactPath = await ctx.sessionManager.getArtifactPath(audit.artifact.slice("artifact://".length));
		if (!artifactPath) throw new Error("artifact path missing");
		const tampered = JSON.parse(await Bun.file(artifactPath).text());
		tampered.bundle.userRequests.entries[0].text = "Do something else entirely";
		await Bun.write(artifactPath, JSON.stringify(tampered));
		const previousSessionId = ctx.session.sessionId;
		await expect(restartFromAuditArtifact(ctx.session, audit.artifact)).rejects.toThrow("hash check");
		expect(ctx.session.sessionId).toBe(previousSessionId);

		// A forged evidence hash is rejected even when the bundle itself is intact.
		const forged = JSON.parse(await Bun.file(artifactPath).text());
		forged.bundle.userRequests.entries[0].text = audit.record.bundle.userRequests.entries[0].text;
		forged.evidenceHash = "0".repeat(64);
		await Bun.write(artifactPath, JSON.stringify(forged));
		await expect(restartFromAuditArtifact(ctx.session, audit.artifact)).rejects.toThrow("hash check");
	});
});

function yieldingChildSession(data: unknown): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	return {
		state: { messages: [] },
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read", "yield"],
		setActiveToolsByName: async () => {},
		setConfiguredModelChain: () => {},
		getConfiguredModelChain: () => undefined,
		seedDefaultFallbackResolution: () => {},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async () => {
			for (const listener of listeners) {
				listener({
					type: "tool_execution_end",
					toolCallId: "yield-1",
					toolName: "yield",
					result: { content: [{ type: "text", text: "Result submitted." }], details: { status: "success", data } },
					isError: false,
				} as AgentSessionEvent);
			}
		},
		sendCustomMessage: async () => {},
		waitForIdle: async () => {},
		getLastAssistantMessage: () => undefined,
		abort: async () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
}

describe("/fresh-audit through the real task executor", () => {
	let ctx: TestSessionContext;

	beforeEach(async () => {
		ctx = await createTestSession();
		ctx.sessionManager.appendMessage(userMsg("Make the export render the chart correctly"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await ctx.cleanup();
	});

	it("creates the critic child session with no parent context, a private registry, and read-only tools", async () => {
		const captured: CreateAgentSessionOptions[] = [];
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async (options?: CreateAgentSessionOptions) => {
			if (options) captured.push(options);
			const result: CreateAgentSessionResult = {
				session: yieldingChildSession(VERDICT),
				extensionsResult: {} as CreateAgentSessionResult["extensionsResult"],
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			};
			return result;
		});
		const runSubprocess = vi.spyOn(executorModule, "runSubprocess");

		const result = await runFreshAudit(ctx.session, {
			model: "anthropic/claude-sonnet-4-5",
			resolveCritic: async () => forkAllowedCritic(),
			// The test registry has no authenticated models; model routing is covered above, this test is
			// about what the real executor hands the child session.
			runCritic: options =>
				executorModule.runSubprocess({
					...options,
					modelOverride: undefined,
					agent: { ...options.agent, model: undefined },
				}),
		});

		expect(runSubprocess).toHaveBeenCalledTimes(1);
		expect(captured).toHaveLength(1);
		const child = captured[0];
		expect(child.forkContextSeed).toBeUndefined();
		expect(child.parentHindsightSessionState).toBeUndefined();
		expect(child.agentRegistry).toBeInstanceOf(AgentRegistry);
		expect(child.agentRegistry).not.toBe(AgentRegistry.global());
		expect(child.toolNames).toBeDefined();
		for (const tool of child.toolNames ?? []) {
			expect(["read", "search", "find", "ast_grep", "web_search", "bash", "yield"]).toContain(tool);
		}
		expect(child.toolNames).not.toContain("irc");
		expect(child.toolNames).not.toContain("task");
		expect(child.alwaysActiveToolNames).toBeUndefined();
		expect(child.toolNames).toContain("yield");
		expect(child.toolNames).toContain("bash");
		expect(child.bashAllowedPrefixes).toEqual([...FRESH_AUDIT_BASH_PREFIXES]);
		// The child's bash gate admits git inspection and nothing that writes.
		const gate = (command: string) =>
			checkBashAllowedPrefixes(command, child.bashAllowedPrefixes, {
				profile: child.bashRestrictionProfile,
			}).allowed;
		expect(gate("git diff HEAD")).toBe(true);
		expect(gate("git log --oneline")).toBe(true);
		expect(gate("git commit -m x")).toBe(false);
		expect(gate("git checkout -- .")).toBe(false);
		expect(gate("rm -rf src")).toBe(false);
		expect(gate("gjc state clear --mode ralplan")).toBe(false);
		expect(result.record.verdict).toEqual(VERDICT);
	});
});

describe("/fresh-audit slash command", () => {
	it("is registered as a builtin that accepts arguments", () => {
		expect(BUILTIN_SLASH_COMMAND_DEFS.some(command => command.name === "fresh-audit")).toBe(true);
		const spec = lookupBuiltinSlashCommand("fresh-audit");
		expect(spec?.allowArgs).toBe(true);
		expect(typeof spec?.handle).toBe("function");
		expect(typeof spec?.handleTui).toBe("function");
	});

	it("reports argument errors without running an audit", async () => {
		const spec = lookupBuiltinSlashCommand("fresh-audit");
		const outputs: string[] = [];
		const runtime = { output: (text: string) => void outputs.push(text) } as unknown as SlashCommandRuntime;
		const result = await spec?.handle?.(
			{ name: "fresh-audit", args: "--bogus", text: "/fresh-audit --bogus" },
			runtime,
		);
		expect(result).toEqual({ consumed: true });
		expect(outputs.join("\n")).toContain("Unknown option --bogus");
	});
});
