import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@gajae-code/agent-core";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "@gajae-code/coding-agent/extensibility/extensions";
import {
	activeSnapshotPath,
	modeStatePath,
	sessionStateDir,
	sessionUltragoalDir,
} from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import { createUltragoalPlan, readUltragoalLedger } from "@gajae-code/coding-agent/gjc-runtime/ultragoal-runtime";
import { ExtensionUiController } from "@gajae-code/coding-agent/modes/controllers/extension-ui-controller";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import type { InheritedContextGate } from "@gajae-code/coding-agent/sdk/inherited-context";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { ToolChoiceQueue } from "@gajae-code/coding-agent/session/tool-choice-queue";
import {
	assertWorkflowMutationAllowed,
	WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE,
} from "@gajae-code/coding-agent/skill-state/workflow-mutation-guard";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { AstEditTool } from "@gajae-code/coding-agent/tools/ast-edit";
import { githubMutationTool } from "@gajae-code/coding-agent/tools/github-side-effect";
import { ToolAbortError, ToolError } from "@gajae-code/coding-agent/tools/tool-errors";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";
import { cancelUltragoalRun, registerUltragoalHumanStopSession } from "../src/gjc-runtime/ultragoal-human-stop-service";

const DENY_OPTION = "No — keep blocked";
const ALLOW_ONCE_OPTION = "Yes — allow once";

let tempDir: TempDir;
let sessionsToDispose: AgentSession[] = [];

interface SelectCall {
	title: string;
	options: string[];
	dialogOptions?: ExtensionUIDialogOptions;
}

function makeInteractiveCtx(
	selectImpl: (
		title: string,
		options: string[],
		dialogOptions?: ExtensionUIDialogOptions,
	) => Promise<string | undefined>,
): { ctx: AgentToolContext; selectCalls: SelectCall[] } {
	const selectCalls: SelectCall[] = [];
	const ui = {
		select: async (title: string, options: string[], dialogOptions?: ExtensionUIDialogOptions) => {
			selectCalls.push({ title, options, dialogOptions });
			return await selectImpl(title, options, dialogOptions);
		},
	} as unknown as ExtensionUIContext;
	return {
		ctx: { hasUI: true, ui } as AgentToolContext,
		selectCalls,
	};
}

function makeWriteTool(cwd: string): AgentTool & { executeCalls: number } {
	const tool = {
		name: "write",
		label: "Write",
		description: "Write file",
		parameters: z.object({ path: z.string(), content: z.string() }),
		executeCalls: 0,
		async execute(_id: string, args: unknown) {
			const record = args as { path: string; content: string };
			tool.executeCalls++;
			const target = path.isAbsolute(record.path) ? record.path : path.join(cwd, record.path);
			await fs.mkdir(path.dirname(target), { recursive: true });
			await Bun.write(target, record.content);
			return { content: [{ type: "text" as const, text: "written" }] };
		},
	};
	return tool;
}

function makeGithubRecheckTool(cwd: string, getSessionId: () => string): AgentTool & { executeCalls: number } {
	const tool = {
		name: "github",
		label: "GitHub",
		description: "GitHub recheck tool",
		parameters: z.object({ op: z.string() }).passthrough(),
		executeCalls: 0,
		async execute(_id: string, args: unknown) {
			await assertWorkflowMutationAllowed({
				cwd,
				sessionId: getSessionId(),
				tool: githubMutationTool,
				args,
			});
			tool.executeCalls++;
			return { content: [{ type: "text" as const, text: "pushed" }] };
		},
	};
	return tool;
}

function makeDebugTool(): AgentTool & { executeCalls: number } {
	const tool = {
		name: "debug",
		label: "Debug",
		description: "Debug tool",
		parameters: z.object({ action: z.string(), program: z.string().optional() }),
		executeCalls: 0,
		async execute() {
			tool.executeCalls++;
			return { content: [{ type: "text" as const, text: "launched" }] };
		},
	};
	return tool;
}

async function writeActiveSkill(
	cwd: string,
	skill: "deep-interview" | "ralplan" | "ultragoal" | "autoresearch",
	phase: string,
	sessionId: string,
): Promise<void> {
	const now = new Date().toISOString();
	await fs.mkdir(sessionStateDir(cwd, sessionId), { recursive: true });
	const activeState = {
		version: 1,
		active: true,
		skill,
		phase,
		updated_at: now,
		active_skills: [{ skill, phase, active: true, updated_at: now, session_id: sessionId }],
	};
	await Bun.write(activeSnapshotPath(cwd, sessionId), `${JSON.stringify(activeState, null, 2)}\n`);
	await Bun.write(
		modeStatePath(cwd, sessionId, skill),
		`${JSON.stringify({ active: true, current_phase: phase, session_id: sessionId }, null, 2)}\n`,
	);
}

async function createSession(
	cwd: string,
	tools: AgentTool[],
	options: {
		taskDepth?: number;
		confined?: boolean;
		inherited?: boolean;
		sessionManager?: SessionManager;
	} = {},
): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const settings = Settings.isolated({ "compaction.enabled": false });
	const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
	if (options.confined) {
		vi.spyOn(sessionManager, "isFilesystemConfined").mockReturnValue(true);
	}
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		streamFn: () => new AssistantMessageEventStream(),
	});
	const inheritedContext = options.inherited
		? ({
				installed: true,
				assertTool: () => {},
				onInstall: () => () => {},
			} as unknown as InheritedContextGate)
		: undefined;
	const sess = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: { withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body() } as never,
		toolRegistry: new Map(tools.map(entry => [entry.name, entry])),
		taskDepth: options.taskDepth,
		inheritedContext,
	});
	await sess.setActiveToolsByName(tools.map(entry => entry.name));
	sessionsToDispose.push(sess);
	return sess;
}

function getWrappedTool(sess: AgentSession, name: string): AgentTool {
	const found = sess.agent.state.tools.find(entry => entry.name === name);
	if (!found) throw new Error(`Expected wrapped tool ${name}`);
	return found;
}

beforeAll(async () => {
	await initTheme();
});

beforeEach(() => {
	tempDir = TempDir.createSync("@gjc-override-confirm-");
	sessionsToDispose = [];
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const sess of sessionsToDispose) {
		await sess.dispose();
	}
	sessionsToDispose = [];
	await tempDir.remove();
});

describe("workflow mutation guard interactive human-confirmation override", () => {
	it("allows once when the human selects Yes, prompts again on the next call, and passes inner github re-checks", async () => {
		const cwd = tempDir.path();
		const sessionManager = SessionManager.inMemory(cwd);
		const writeTool = makeWriteTool(cwd);
		const githubTool = makeGithubRecheckTool(cwd, () => sessionManager.getSessionId());
		const debugTool = makeDebugTool();
		const sess = await createSession(cwd, [writeTool, githubTool, debugTool], { sessionManager });
		await writeActiveSkill(cwd, "deep-interview", "interviewing", sessionManager.getSessionId());

		let callCount = 0;
		const { ctx, selectCalls } = makeInteractiveCtx(async () => {
			callCount++;
			return ALLOW_ONCE_OPTION;
		});

		const wrappedWrite = getWrappedTool(sess, "write");
		await wrappedWrite.execute("c1", { path: "src/app.ts", content: "v1\n" }, undefined, undefined, ctx);
		expect(writeTool.executeCalls).toBe(1);
		expect(await Bun.file(path.join(cwd, "src/app.ts")).text()).toBe("v1\n");
		expect(selectCalls).toHaveLength(1);
		expect(selectCalls[0]?.options).toEqual([DENY_OPTION, ALLOW_ONCE_OPTION]);
		expect(selectCalls[0]?.dialogOptions?.initialIndex).toBe(0);
		expect(selectCalls[0]?.dialogOptions?.signal).toBeInstanceOf(AbortSignal);

		// Second call MUST prompt again (strictly one-shot, never cached).
		await wrappedWrite.execute("c2", { path: "src/app.ts", content: "v2\n" }, undefined, undefined, ctx);
		expect(callCount).toBe(2);
		expect(writeTool.executeCalls).toBe(2);
		expect(await Bun.file(path.join(cwd, "src/app.ts")).text()).toBe("v2\n");

		// Inner `github` re-check succeeds under the single-call AsyncLocalStorage grant.
		const wrappedGithub = getWrappedTool(sess, "github");
		await wrappedGithub.execute("c3", { op: "pr_push", branch: "feat/x" }, undefined, undefined, ctx);
		expect(callCount).toBe(3);
		expect(githubTool.executeCalls).toBe(1);

		// `debug` launch uses the same interactive confirmation path.
		const wrappedDebug = getWrappedTool(sess, "debug");
		await wrappedDebug.execute("c4", { action: "launch", program: "src/app.ts" }, undefined, undefined, ctx);
		expect(callCount).toBe(4);
		expect(debugTool.executeCalls).toBe(1);
	});

	it("throws ToolError and leaves files unchanged when the human declines or cancels", async () => {
		const cwd = tempDir.path();
		const targetFile = path.join(cwd, "src/protected.ts");
		await fs.mkdir(path.dirname(targetFile), { recursive: true });
		await Bun.write(targetFile, "ORIGINAL\n");

		const writeTool = makeWriteTool(cwd);
		const sess = await createSession(cwd, [writeTool]);
		await writeActiveSkill(cwd, "ralplan", "planner", sess.sessionManager.getSessionId());
		const wrappedWrite = getWrappedTool(sess, "write");

		const declined = makeInteractiveCtx(async () => DENY_OPTION);
		await expect(
			wrappedWrite.execute(
				"decline",
				{ path: "src/protected.ts", content: "CHANGED\n" },
				undefined,
				undefined,
				declined.ctx,
			),
		).rejects.toBeInstanceOf(ToolError);
		expect(declined.selectCalls).toHaveLength(1);
		expect(writeTool.executeCalls).toBe(0);
		expect(await Bun.file(targetFile).text()).toBe("ORIGINAL\n");

		const cancelled = makeInteractiveCtx(async () => undefined);
		await expect(
			wrappedWrite.execute(
				"cancel",
				{ path: "src/protected.ts", content: "CHANGED\n" },
				undefined,
				undefined,
				cancelled.ctx,
			),
		).rejects.toBeInstanceOf(ToolError);
		expect(cancelled.selectCalls).toHaveLength(1);
		expect(writeTool.executeCalls).toBe(0);
		expect(await Bun.file(targetFile).text()).toBe("ORIGINAL\n");
	});

	it("fails closed without prompting for headless, taskDepth > 0, hosted child, SDK run, and confined sessions", async () => {
		const cwd = tempDir.path();

		// 1. Headless (hasUI: false)
		{
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool]);
			await writeActiveSkill(cwd, "deep-interview", "interviewing", sess.sessionManager.getSessionId());
			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			const headlessCtx = { ...ctx, hasUI: false } as AgentToolContext;
			await expect(
				getWrappedTool(sess, "write").execute(
					"h1",
					{ path: "src/x.ts", content: "x" },
					undefined,
					undefined,
					headlessCtx,
				),
			).rejects.toBeInstanceOf(ToolError);
			expect(selectCalls).toHaveLength(0);
		}

		// 2. Subagent (taskDepth > 0)
		{
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool], { taskDepth: 1 });
			await writeActiveSkill(cwd, "deep-interview", "interviewing", sess.sessionManager.getSessionId());
			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			await expect(
				getWrappedTool(sess, "write").execute("s1", { path: "src/x.ts", content: "x" }, undefined, undefined, ctx),
			).rejects.toBeInstanceOf(ToolError);
			expect(selectCalls).toHaveLength(0);
		}

		// 3. Hosted child (inheritedContext)
		{
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool], { inherited: true });
			await writeActiveSkill(cwd, "deep-interview", "interviewing", sess.sessionManager.getSessionId());
			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			await expect(
				getWrappedTool(sess, "write").execute("i1", { path: "src/x.ts", content: "x" }, undefined, undefined, ctx),
			).rejects.toBeInstanceOf(ToolError);
			expect(selectCalls).toHaveLength(0);
		}

		// 4. Active SDK run (isSdkRunActive)
		{
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool]);
			Object.defineProperty(sess, "isSdkRunActive", { configurable: true, get: () => true });
			try {
				await writeActiveSkill(cwd, "deep-interview", "interviewing", sess.sessionManager.getSessionId());
				const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
				await expect(
					getWrappedTool(sess, "write").execute(
						"sdk1",
						{ path: "src/x.ts", content: "x" },
						undefined,
						undefined,
						ctx,
					),
				).rejects.toBeInstanceOf(ToolError);
				expect(selectCalls).toHaveLength(0);
			} finally {
				delete (sess as unknown as { isSdkRunActive?: unknown }).isSdkRunActive;
			}
		}

		// 5. Confined session
		{
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool], { confined: true });
			await writeActiveSkill(cwd, "deep-interview", "interviewing", sess.sessionManager.getSessionId());
			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			await expect(
				getWrappedTool(sess, "write").execute("c1", { path: "src/x.ts", content: "x" }, undefined, undefined, ctx),
			).rejects.toBeInstanceOf(ToolError);
			expect(selectCalls).toHaveLength(0);
		}
	});

	it("fails closed without prompting during active durable Ultragoal (preserving refusal recording), unreadable Ultragoal state, active inline goal, and autoresearch", async () => {
		// 1. Active durable Ultragoal — blocks without prompting AND records ledger refusal!
		{
			const ugDir = TempDir.createSync("@gjc-override-ug-");
			try {
				const cwd = ugDir.path();
				const writeTool = makeWriteTool(cwd);
				const sess = await createSession(cwd, [writeTool]);
				const sessionId = sess.sessionManager.getSessionId();
				await createUltragoalPlan({
					cwd,
					sessionId,
					brief: "@goal Ship feature\nImplement the feature end to end and verify all tests pass.\n",
				});
				const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
				await expect(
					getWrappedTool(sess, "write").execute(
						"ug1",
						{ path: ".gjc/state/ralplan-state.json", content: "{}" },
						undefined,
						undefined,
						ctx,
					),
				).rejects.toThrow(/checkpoint clearing refusal/i);
				expect(selectCalls).toHaveLength(0);
				const ledger = await readUltragoalLedger(cwd, sessionId);
				expect(ledger.some(entry => entry.event === "guard_refusal")).toBe(true);
			} finally {
				await ugDir.remove();
			}
		}

		// 2. Unreadable durable Ultragoal state -> fail-closed, never prompts!
		{
			const badDir = TempDir.createSync("@gjc-override-ug-bad-");
			try {
				const cwd = badDir.path();
				const writeTool = makeWriteTool(cwd);
				const sess = await createSession(cwd, [writeTool]);
				const sessionId = sess.sessionManager.getSessionId();
				const ugPath = sessionUltragoalDir(cwd, sessionId);
				await fs.mkdir(ugPath, { recursive: true });
				await Bun.write(path.join(ugPath, "goals.json"), "{corrupt json");
				const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
				await expect(
					getWrappedTool(sess, "write").execute(
						"ug-bad",
						{ path: ".gjc/secrets.yml", content: "x" },
						undefined,
						undefined,
						ctx,
					),
				).rejects.toBeInstanceOf(ToolError);
				expect(selectCalls).toHaveLength(0);
			} finally {
				await badDir.remove();
			}
		}

		// 3. Active inline goal -> fail-closed, never prompts!
		{
			const cwd = tempDir.path();
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool]);
			vi.spyOn(sess, "getGoalModeState").mockReturnValue({
				goal: {
					id: "inline-1",
					objective: "Finish",
					status: "active",
					createdAt: Date.now(),
					updatedAt: Date.now(),
				},
			} as never);
			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			await expect(
				getWrappedTool(sess, "write").execute(
					"goal-active",
					{ path: ".gjc/secrets.yml", content: "x" },
					undefined,
					undefined,
					ctx,
				),
			).rejects.toBeInstanceOf(ToolError);
			expect(selectCalls).toHaveLength(0);
		}

		// 4. Active autoresearch -> fail-closed, never prompts!
		{
			const cwd = tempDir.path();
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool]);
			await writeActiveSkill(cwd, "autoresearch", "experimenting", sess.sessionManager.getSessionId());
			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			await expect(
				getWrappedTool(sess, "write").execute(
					"ar1",
					{ path: "src/app.ts", content: "x" },
					undefined,
					undefined,
					ctx,
				),
			).rejects.toBeInstanceOf(ToolError);
			expect(selectCalls).toHaveLength(0);
		}
	});

	it("offers interactive confirmation when inline goal is paused/dropped or Ultragoal was human-cancelled", async () => {
		// 1. Paused and dropped inline goals allow interactive confirmation
		for (const status of ["paused", "dropped"] as const) {
			const cwd = tempDir.path();
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool]);
			vi.spyOn(sess, "getGoalModeState").mockReturnValue({
				goal: {
					id: `inline-${status}`,
					objective: "Obj",
					status,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				},
			} as never);
			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			await getWrappedTool(sess, "write").execute(
				`goal-${status}`,
				{ path: ".gjc/secrets.yml", content: `ok-${status}\n` },
				undefined,
				undefined,
				ctx,
			);
			expect(selectCalls).toHaveLength(1);
			expect(writeTool.executeCalls).toBe(1);
		}

		// 2. Human-cancelled Ultragoal allows interactive confirmation
		const ugCancelDir = TempDir.createSync("@gjc-override-ug-cancel-");
		try {
			const cwd = ugCancelDir.path();
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool]);
			const sessionId = sess.sessionManager.getSessionId();
			await createUltragoalPlan({
				cwd,
				sessionId,
				brief: "@goal Ship feature\nImplement the feature end to end and verify all tests pass.\n",
			});
			registerUltragoalHumanStopSession(sess);
			await cancelUltragoalRun(
				sess,
				{ eventId: "evt-cancel-1", cancelledAt: new Date().toISOString(), audited: true },
				true,
				() => {},
			);
			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			await getWrappedTool(sess, "write").execute(
				"ug-cancelled",
				{ path: ".gjc/secrets.yml", content: "allowed-after-cancel\n" },
				undefined,
				undefined,
				ctx,
			);
			expect(selectCalls).toHaveLength(1);
			expect(writeTool.executeCalls).toBe(1);
		} finally {
			await ugCancelDir.remove();
		}
	});

	it("serializes concurrent confirmation prompts cleanly", async () => {
		const cwd = tempDir.path();
		const writeTool = makeWriteTool(cwd);
		const sess = await createSession(cwd, [writeTool]);
		await writeActiveSkill(cwd, "deep-interview", "interviewing", sess.sessionManager.getSessionId());
		const wrappedWrite = getWrappedTool(sess, "write");

		const events: string[] = [];
		const firstStarted = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<string | undefined>();
		const releaseSecond = Promise.withResolvers<string | undefined>();
		let activePrompts = 0;
		let maxConcurrentPrompts = 0;
		let promptIndex = 0;

		const { ctx } = makeInteractiveCtx(async () => {
			const idx = ++promptIndex;
			activePrompts++;
			maxConcurrentPrompts = Math.max(maxConcurrentPrompts, activePrompts);
			events.push(`start-${idx}`);
			if (idx === 1) firstStarted.resolve();
			if (idx === 2) secondStarted.resolve();
			const result = idx === 1 ? await releaseFirst.promise : await releaseSecond.promise;
			events.push(`end-${idx}`);
			activePrompts--;
			return result;
		});

		const p1 = wrappedWrite.execute("q1", { path: "src/a.ts", content: "a" }, undefined, undefined, ctx);
		const p2 = wrappedWrite.execute("q2", { path: "src/b.ts", content: "b" }, undefined, undefined, ctx);

		await firstStarted.promise;
		await Bun.sleep(15);
		expect(events).toEqual(["start-1"]);

		releaseFirst.resolve(ALLOW_ONCE_OPTION);
		await secondStarted.promise;
		expect(events).toEqual(["start-1", "end-1", "start-2"]);

		releaseSecond.resolve(ALLOW_ONCE_OPTION);
		await Promise.all([p1, p2]);
		expect(events).toEqual(["start-1", "end-1", "start-2", "end-2"]);
		expect(maxConcurrentPrompts).toBe(1);
		expect(writeTool.executeCalls).toBe(2);
	});

	it("throws ToolAbortError on AbortSignal mid-dialog and enforces the owner fence if session changes", async () => {
		// 1. Abort mid-dialog
		{
			const cwd = tempDir.path();
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool]);
			await writeActiveSkill(cwd, "deep-interview", "interviewing", sess.sessionManager.getSessionId());
			const wrappedWrite = getWrappedTool(sess, "write");

			const ac = new AbortController();
			const dialogOpened = Promise.withResolvers<void>();
			const { ctx } = makeInteractiveCtx(async (_title, _opts, dialogOptions) => {
				dialogOpened.resolve();
				const deferred = Promise.withResolvers<string | undefined>();
				dialogOptions?.signal?.addEventListener("abort", () => deferred.resolve(undefined), { once: true });
				return await deferred.promise;
			});

			const pending = wrappedWrite.execute("abort-1", { path: "src/a.ts", content: "x" }, ac.signal, undefined, ctx);
			await dialogOpened.promise;
			ac.abort();
			await expect(pending).rejects.toBeInstanceOf(ToolAbortError);
			expect(writeTool.executeCalls).toBe(0);
		}

		// 2. Owner/session changes mid-dialog -> fails owner fence, never executes tool
		{
			const cwd = tempDir.path();
			const writeTool = makeWriteTool(cwd);
			const sess = await createSession(cwd, [writeTool]);
			await writeActiveSkill(cwd, "deep-interview", "interviewing", sess.sessionManager.getSessionId());
			const wrappedWrite = getWrappedTool(sess, "write");

			const dialogOpened = Promise.withResolvers<void>();
			const releaseDialog = Promise.withResolvers<string | undefined>();
			const { ctx } = makeInteractiveCtx(async () => {
				dialogOpened.resolve();
				return await releaseDialog.promise;
			});

			const pending = wrappedWrite.execute("owner-1", { path: "src/a.ts", content: "x" }, undefined, undefined, ctx);
			await dialogOpened.promise;
			// Change the session identity mid-dialog (newSession rotates session identity generation).
			await sess.sessionManager.newSession();
			releaseDialog.resolve(ALLOW_ONCE_OPTION);
			await expect(pending).rejects.toThrow(/Tool session owner changed/i);
			expect(writeTool.executeCalls).toBe(0);
		}
	});

	it("ast_edit preview approved once applies exact paths and fails closed if a symlink swaps before apply", async () => {
		// 1. Approved preview applies cleanly once, and a second apply on the same handler fails closed
		{
			const cwd = tempDir.path();
			const file = path.join(cwd, "src/example.ts");
			await fs.mkdir(path.dirname(file), { recursive: true });
			await Bun.write(file, "legacyCall(a, b);\n");

			const queue = new ToolChoiceQueue();
			const sessionManager = SessionManager.inMemory(cwd);
			const toolSession: ToolSession = {
				cwd,
				hasUI: true,
				getSessionFile: () => null,
				getSessionId: () => sessionManager.getSessionId(),
				getSessionSpawns: () => "*",
				settings: Settings.isolated(),
				getToolChoiceQueue: () => queue,
				buildToolChoice: () => ({ type: "tool" as const, name: "resolve" }),
			};
			const astEditTool = new AstEditTool(toolSession) as unknown as AgentTool;
			const sess = await createSession(cwd, [astEditTool], { sessionManager });
			await writeActiveSkill(cwd, "deep-interview", "interviewing", sessionManager.getSessionId());

			const { ctx, selectCalls } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
			const wrappedAstEdit = getWrappedTool(sess, "ast_edit");
			const preview = await wrappedAstEdit.execute(
				"ast-1",
				{ ops: [{ pat: "legacyCall($A, $B)", out: "modernCall($A, $B)" }], paths: ["src/example.ts"] },
				undefined,
				undefined,
				ctx,
			);
			expect((preview.details as { totalReplacements?: number } | undefined)?.totalReplacements).toBe(1);
			expect(selectCalls).toHaveLength(1);

			queue.nextToolChoice();
			const invoker = queue.peekInFlightInvoker();
			expect(invoker).toBeDefined();
			await invoker!({ action: "apply", reason: "apply human-approved edit" });
			expect(await Bun.file(file).text()).toContain("modernCall(a, b)");

			// Re-invoking the same handler must fail closed because the one-shot receipt was consumed.
			await expect(invoker!({ action: "apply", reason: "replay apply" })).rejects.toBeInstanceOf(ToolError);
		}

		// 2. Symlink swap between approved preview and deferred apply fails closed
		{
			const swapDir = TempDir.createSync("@gjc-override-ast-swap-");
			try {
				const cwd = swapDir.path();
				const file = path.join(cwd, "src/example.ts");
				const secretTarget = path.join(cwd, ".gjc/state/secret.ts");
				await fs.mkdir(path.dirname(file), { recursive: true });
				await fs.mkdir(path.dirname(secretTarget), { recursive: true });
				await Bun.write(file, "legacyCall(a, b);\n");
				await Bun.write(secretTarget, "legacyCall(secret, value);\n");

				const queue = new ToolChoiceQueue();
				const sessionManager = SessionManager.inMemory(cwd);
				const toolSession: ToolSession = {
					cwd,
					hasUI: true,
					getSessionFile: () => null,
					getSessionId: () => sessionManager.getSessionId(),
					getSessionSpawns: () => "*",
					settings: Settings.isolated(),
					getToolChoiceQueue: () => queue,
					buildToolChoice: () => ({ type: "tool" as const, name: "resolve" }),
				};
				const astEditTool = new AstEditTool(toolSession) as unknown as AgentTool;
				const sess = await createSession(cwd, [astEditTool], { sessionManager });
				await writeActiveSkill(cwd, "deep-interview", "interviewing", sessionManager.getSessionId());

				const { ctx } = makeInteractiveCtx(async () => ALLOW_ONCE_OPTION);
				await getWrappedTool(sess, "ast_edit").execute(
					"ast-swap",
					{ ops: [{ pat: "legacyCall($A, $B)", out: "modernCall($A, $B)" }], paths: ["src/example.ts"] },
					undefined,
					undefined,
					ctx,
				);

				// Swap src/example.ts to symlink to .gjc/state/secret.ts before apply runs!
				await fs.unlink(file);
				await fs.symlink("../.gjc/state/secret.ts", file);

				queue.nextToolChoice();
				const invoker = queue.peekInFlightInvoker();
				expect(invoker).toBeDefined();
				await expect(invoker!({ action: "apply", reason: "apply after symlink swap" })).rejects.toThrow(
					WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE,
				);
				expect(await Bun.file(secretTarget).text()).toBe("legacyCall(secret, value);\n");
			} finally {
				await swapDir.remove();
			}
		}
	});

	it("ExtensionUiController.showHookConfirm forwards dialogOptions.signal to showHookSelector and cancels on abort", async () => {
		const ac = new AbortController();
		let mounted: unknown;
		const controller = new ExtensionUiController({
			isStopped: () => false,
			isBackgrounded: false,
			ui: {
				terminal: { rows: 40, columns: 100 },
				setTemporaryBottomChrome: () => {},
				requestRender: () => {},
			},
			mainRoot: {
				mountTransient: (component: unknown) => {
					mounted = component;
				},
				restoreComposer: () => {},
				focusComposer: () => {},
				requestRender: () => {},
			},
			editor: {
				getAutocompleteProvider: () => undefined,
			},
		} as unknown as InteractiveModeContext);

		const selectorSpy = vi.spyOn(controller, "showHookSelector");
		const confirmPromise = controller.showHookConfirm("Confirm", "Proceed?", { signal: ac.signal });
		expect(selectorSpy).toHaveBeenCalledWith("Confirm\nProceed?", ["Yes", "No"], { signal: ac.signal });
		expect(mounted).toBeDefined();

		ac.abort();
		expect(await confirmPromise).toBe(false);
	});
});
