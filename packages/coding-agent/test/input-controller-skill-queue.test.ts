/**
 * Phase 6 — E layer.
 *
 * Tests the skill-queue + custom-role dequeue contract that ties together:
 *   - InputController.#invokeSkillCommand (tag generation when streaming);
 *   - AgentSession.enqueueCustomMessageDisplay + #handleAgentEvent's
 *     custom-role `message_start` dequeue;
 *   - UiHelpers.updatePendingMessagesDisplay (compact slash-form rendering);
 *   - InputController.restoreQueuedMessagesToEditor (recovery of the slash-form
 *     into the editor).
 *
 * Tests split into:
 *   - E1-E3: InputController-side tag generation, stubbed session;
 *   - E4-E7: Real AgentSession driving synthetic `message_start` events
 *            for the tag-based custom-role dequeue;
 *   - E8: real UiHelpers render against a queued-display entry;
 *   - E9: real InputController.restoreQueuedMessagesToEditor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai/models";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { getEmbeddedDefaultGjcSkills } from "@gajae-code/coding-agent/defaults/gjc-defaults";
import { resolveSkillSlashCommands, type Skill } from "@gajae-code/coding-agent/extensibility/skills";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { InputController } from "@gajae-code/coding-agent/modes/controllers/input-controller";
import { setThemeInstance } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import {
	isExplicitUserSkillPrompt,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
} from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { Container } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { loadTestTheme } from "./helpers/test-theme";

// ============================================================================
// Shared helpers
// ============================================================================

function writeSkillFile(dir: string, skillName: string, body: string): string {
	const skillPath = path.join(dir, `${skillName}.md`);
	fs.writeFileSync(skillPath, `---\nname: ${skillName}\n---\n${body}\n`);
	return skillPath;
}

function isBusyRmError(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "EBUSY";
}

async function removeTempDirWithRetry(tempDir: TempDir): Promise<void> {
	for (let attempt = 0; attempt < 10; attempt += 1) {
		try {
			await fs.promises.rm(tempDir.path(), { recursive: true, force: true });
			return;
		} catch (error) {
			if (!isBusyRmError(error)) {
				throw error;
			}
			if (attempt === 9) {
				// Windows can keep the SQLite temp directory busy after close; do
				// not fail queue-behavior assertions on best-effort cleanup.
				return;
			}
			await Bun.sleep(100);
		}
	}
}

// ============================================================================
// E1-E3: InputController tag generation with a stubbed session.
// ============================================================================

type StubEditor = {
	setText: (text: string) => void;
	getText: () => string;
	addToHistory: ReturnType<typeof vi.fn>;
	onSubmit?: (text: string) => Promise<void>;
};

function createStubInputControllerContext(opts: {
	skillCommands: Map<string, Skill>;
	isStreaming: boolean;
	busyPromptMode?: "steer" | "queue";
	isBashRunning?: boolean;
	isEvalRunning?: boolean;
}) {
	let editorText = "";
	const editor: StubEditor = {
		setText(text) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		addToHistory: vi.fn(),
	};
	const enqueueCustomMessageDisplay = vi.fn((_text: string, _mode: "steer" | "followUp") => "sk-test-0");
	// Annotate parameters so `mock.calls[N]` is typed as a tuple (not `[]`) and
	// `message` carries required skill prompt details for assertion below.
	const promptCustomMessage = vi.fn(
		async (_message: { content: string; details: SkillPromptDetails }, _options?: unknown) => {},
	);
	const sendCustomMessage = vi.fn(async (_message: { content: string; details: SkillPromptDetails }) => {});
	const prompt = vi.fn(async (_text: string, _options?: { streamingBehavior?: "steer" | "followUp" }) => {});
	const updatePendingMessagesDisplay = vi.fn();
	const requestRender = vi.fn();
	const showError = vi.fn();

	const ctx = {
		editor,
		ui: { requestRender },
		skillCommands: opts.skillCommands,
		session: {
			sessionId: "stub-session",
			collectQueuedMessages: vi.fn((_owned: Set<unknown>, fn: () => unknown) => fn()),
			dropQueuedUserInput: vi.fn(),
			isStreaming: opts.isStreaming,
			isCompacting: false,
			isBashRunning: opts.isBashRunning ?? false,
			isEvalRunning: opts.isEvalRunning ?? false,
			extensionRunner: undefined,
			enqueueCustomMessageDisplay,
			sendCustomMessage,
			promptCustomMessage,
			prompt,
		},
		settings: {
			get: (key: string) => (key === "busyPromptMode" ? opts.busyPromptMode : undefined),
		},
		sessionManager: {
			getCwd: () => process.cwd(),
			isFilesystemConfined: () => false,
			getSessionId: () => "test-session-id",
			getBranchGeneration: () => 0,
		},
		showError,
		updatePendingMessagesDisplay,
		// Defaults that InputController touches on submit but don't matter here.
		isBashMode: false,
		isPythonMode: false,
		pendingImages: [],
		isBackgrounded: false,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		withLocalSubmission: async (_text: string, fn: () => unknown) => fn(),
		hasActiveBtw: () => false,
	} as unknown as InteractiveModeContext;

	return { ctx, editor, enqueueCustomMessageDisplay, promptCustomMessage, sendCustomMessage, prompt };
}

describe("InputController #invokeSkillCommand (E1-E3)", () => {
	let tempDir: TempDir;
	let skillCommands: Map<string, Skill>;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-skill-queue-stub-");
		const skillPath = writeSkillFile(tempDir.path(), "test-skill", "Do the thing.");
		skillCommands = new Map<string, Skill>([
			[
				"skill:test-skill",
				{
					name: "test-skill",
					description: "Test skill",
					filePath: skillPath,
					baseDir: tempDir.path(),
					source: "test",
				},
			],
		]);
		const skill = skillCommands.get("skill:test-skill");
		if (!skill) throw new Error("expected test skill");
		skillCommands.set("test-skill", skill);
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	it("E1: streaming + explicit steer setting -> enqueueCustomMessageDisplay called and details.__pendingDisplayTag set", async () => {
		const { ctx, editor, enqueueCustomMessageDisplay, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: true,
			busyPromptMode: "steer",
		});

		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill arg1 arg2");
		await editor.onSubmit?.("/skill:test-skill arg1 arg2");

		expect(enqueueCustomMessageDisplay).toHaveBeenCalledTimes(1);
		expect(enqueueCustomMessageDisplay).toHaveBeenCalledWith("/skill:test-skill arg1 arg2", "steer");

		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		const firstCall = promptCustomMessage.mock.calls[0];
		expect(firstCall).toBeDefined();
		if (!firstCall) {
			throw new Error("expected promptCustomMessage to be called");
		}
		const messageArg = firstCall[0];
		expect(messageArg.details.__pendingDisplayTag).toBe("sk-test-0");
	});

	it("E2: streaming + followUp -> enqueueCustomMessageDisplay called with mode 'followUp', tag embedded", async () => {
		const { ctx, editor, enqueueCustomMessageDisplay, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: true,
		});

		const controller = new InputController(ctx);
		editor.setText("/skill:test-skill arg1 arg2");
		// `handleFollowUp` is the Ctrl+Enter dispatcher; it routes through the same
		// `#invokeSkillCommand` helper with mode "followUp".
		await controller.handleFollowUp();

		expect(enqueueCustomMessageDisplay).toHaveBeenCalledWith("/skill:test-skill arg1 arg2", "followUp");

		const firstCall = promptCustomMessage.mock.calls[0];
		expect(firstCall).toBeDefined();
		if (!firstCall) {
			throw new Error("expected promptCustomMessage to be called");
		}
		const messageArg = firstCall[0];
		expect(messageArg.details.__pendingDisplayTag).toBe("sk-test-0");
	});

	it("E3b: embedded default skill command does not require .gjc on disk", async () => {
		const embedded = getEmbeddedDefaultGjcSkills().find(skill => skill.name === "deep-interview");
		if (!embedded) throw new Error("expected embedded deep-interview skill");
		const { ctx, editor, promptCustomMessage } = createStubInputControllerContext({
			skillCommands: new Map<string, Skill>([["skill:deep-interview", embedded]]),
			isStreaming: false,
		});

		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("/skill:deep-interview clarify this");
		await editor.onSubmit?.("/skill:deep-interview clarify this");

		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		const firstCall = promptCustomMessage.mock.calls[0];
		expect(firstCall).toBeDefined();
		if (!firstCall) throw new Error("expected promptCustomMessage to be called");
		const messageArg = firstCall[0];
		expect(messageArg.content).toContain("Deep Interview");
		expect(messageArg.details.path).toBe("embedded:gjc/skills/deep-interview/SKILL.md");
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("E3c: compaction queue flush replays /skill entries through the skill custom-message path", async () => {
		const { ctx, prompt, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
		});
		ctx.compactionQueuedMessages.push({ text: "/skill:test-skill from compaction", mode: "followUp" });

		const uiHelpers = new UiHelpers(ctx);
		await uiHelpers.flushCompactionQueue();

		expect(prompt).not.toHaveBeenCalled();
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		const firstCall = promptCustomMessage.mock.calls[0];
		expect(firstCall).toBeDefined();
		if (!firstCall) {
			throw new Error("expected promptCustomMessage to be called");
		}
		const messageArg = firstCall[0];
		expect(messageArg.content).toContain("Do the thing.");
		expect(messageArg.content).toContain("User: from compaction");
		expect(firstCall[1]).toEqual({
			streamingBehavior: "followUp",
			followUpQueuePolicy: "sequential",
			onPreflightAccepted: expect.any(Function),
		});
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	it.each([
		{ enter: false, rewrite: false },
		{ enter: false, rewrite: true },
		{ enter: true, rewrite: false },
		{ enter: true, rewrite: true },
	])("preserves input provenance across compaction replay %j", async ({ enter, rewrite }) => {
		const { ctx, promptCustomMessage } = createStubInputControllerContext({ skillCommands, isStreaming: false });
		const ui = new UiHelpers(ctx);
		Object.assign(ctx, { showStatus: vi.fn(), queueCompactionMessage: ui.queueCompactionMessage.bind(ui) });
		Object.assign(ctx.sessionManager, { getSessionName: () => "existing title" });
		Object.assign(ctx.session, {
			isCompacting: true,
			extensionRunner: {
				hasHandlers: () => true,
				emitInput: async (text: string) => ({ text: rewrite ? "/skill:test-skill changed" : text }),
			},
		});
		const draft = enter && rewrite ? "ordinary draft" : "/skill:test-skill original";
		ctx.editor.setText(draft);
		const controller = new InputController(ctx);
		if (enter) {
			// Enter dispatches known skills immediately, but plugin refresh may register one before replay.
			Object.assign(ctx, { skillCommands: new Map() });
			await controller.submitText(draft, { ownsComposer: true, editor: ctx.editor });
			Object.assign(ctx, { skillCommands });
		} else {
			await controller.handleFollowUp();
		}
		expect(promptCustomMessage).not.toHaveBeenCalled();
		expect(ctx.compactionQueuedMessages).toHaveLength(1);
		Object.assign(ctx.session, { isCompacting: false });
		await ui.flushCompactionQueue();
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		const message = promptCustomMessage.mock.calls[0]![0];
		expect(message.details.args).toBe(rewrite ? "changed" : "original");
		expect(isExplicitUserSkillPrompt(message)).toBe(!rewrite);
	});

	it("E3d: compaction replay keeps composer steers one per poll", async () => {
		// A composer steer parked during compaction must keep its sequential
		// delivery across the park/replay round trip: under steeringMode "all" an
		// unmarked replay would batch the remaining steers into one poll.
		const { ctx, prompt, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
		});
		// The stub context omits a few surfaces the compaction flush touches.
		(ctx as unknown as { showStatus: (text: string) => void }).showStatus = () => {};
		(ctx as unknown as { recordLocalSubmission: (text: string) => () => void }).recordLocalSubmission =
			() => () => {};
		const uiHelpers = new UiHelpers(ctx);
		// Queue through the production entry point so the mark is recorded, not
		// hand-written into the queue.
		uiHelpers.queueCompactionMessage("plain steer one", "steer");
		uiHelpers.queueCompactionMessage("/skill:test-skill from compaction", "steer");
		uiHelpers.queueCompactionMessage("plain steer two", "steer");
		expect(ctx.compactionQueuedMessages.map(entry => entry.steerQueuePolicy)).toEqual([
			"sequential",
			"sequential",
			"sequential",
		]);

		await uiHelpers.flushCompactionQueue();

		// The first entry opens the turn; every later steer carries the sequential
		// mark so it occupies its own poll.
		const steerPromptOptions = prompt.mock.calls
			.filter(call => (call[1] as { streamingBehavior?: string } | undefined)?.streamingBehavior === "steer")
			.map(call => call[1]);
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(steerPromptOptions.length).toBeGreaterThanOrEqual(2);
		for (const options of steerPromptOptions) {
			expect(options).toMatchObject({ streamingBehavior: "steer", steerQueuePolicy: "sequential" });
		}
		// The skill entry replays through the custom-message path with the same mark.
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(promptCustomMessage.mock.calls[0]?.[1]).toEqual({
			streamingBehavior: "steer",
			steerQueuePolicy: "sequential",
			onPreflightAccepted: expect.any(Function),
		});
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	it("E3: not streaming -> enqueueCustomMessageDisplay NOT called and tag absent", async () => {
		const { ctx, editor, enqueueCustomMessageDisplay, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
		});

		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill arg1 arg2");
		await editor.onSubmit?.("/skill:test-skill arg1 arg2");

		expect(enqueueCustomMessageDisplay).not.toHaveBeenCalled();
		const firstCall = promptCustomMessage.mock.calls[0];
		expect(firstCall).toBeDefined();
		if (!firstCall) {
			throw new Error("expected promptCustomMessage to be called");
		}
		const messageArg = firstCall[0];
		expect(messageArg.details.__pendingDisplayTag).toBeUndefined();
	});

	it("dispatches inline canonical skill commands with surrounding prompt text as args", async () => {
		const { ctx, editor, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
		});

		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("please use /skill:test-skill for this plan");
		await editor.onSubmit?.("please use /skill:test-skill for this plan");

		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(promptCustomMessage.mock.calls[0]?.[0].content).toContain("Do the thing.");
		expect(promptCustomMessage.mock.calls[0]?.[0].content).toContain("User: please use for this plan");
	});

	it("dispatches chained canonical skill commands in order while idle", async () => {
		const secondSkillPath = writeSkillFile(tempDir.path(), "second-skill", "Do the second thing.");
		skillCommands.set("skill:second-skill", {
			name: "second-skill",
			description: "Second skill",
			filePath: secondSkillPath,
			baseDir: tempDir.path(),
			source: "test",
		});
		const { ctx, editor, sendCustomMessage, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
		});

		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill alpha /skill:second-skill beta gamma");
		await editor.onSubmit?.("/skill:test-skill alpha /skill:second-skill beta gamma");

		expect(sendCustomMessage).toHaveBeenCalledTimes(1);
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(sendCustomMessage.mock.calls[0]?.[0].content).toContain("Do the thing.");
		expect(sendCustomMessage.mock.calls[0]?.[0].content).toContain("User: alpha");
		expect(promptCustomMessage.mock.calls[0]?.[0].content).toContain("Do the second thing.");
		expect(promptCustomMessage.mock.calls[0]?.[0].content).toContain("User: beta gamma");
	});

	it.each([
		"Enter",
		"Alt+Enter",
	])("%s preserves sequential follow-up delivery and display order for a chain during prompt admission", async key => {
		const secondSkillPath = writeSkillFile(tempDir.path(), "second-skill", "Do the second thing.");
		skillCommands.set("skill:second-skill", {
			name: "second-skill",
			description: "Second skill",
			filePath: secondSkillPath,
			baseDir: tempDir.path(),
			source: "test",
		});
		const { ctx, editor, enqueueCustomMessageDisplay, sendCustomMessage, promptCustomMessage, prompt } =
			createStubInputControllerContext({
				skillCommands,
				isStreaming: false,
				busyPromptMode: "steer",
			});
		Object.assign(ctx.session, { hasPromptAdmission: true });
		enqueueCustomMessageDisplay.mockReturnValueOnce("sk-first").mockReturnValueOnce("sk-second");
		const streamingAtDispatch: boolean[] = [];
		promptCustomMessage.mockImplementation(async () => {
			streamingAtDispatch.push(ctx.session.isStreaming);
			Object.assign(ctx.session, { isStreaming: true });
		});

		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		const text = "/skill:test-skill alpha /skill:second-skill beta gamma";
		editor.setText(text);
		if (key === "Enter") {
			await editor.onSubmit?.(text);
		} else {
			await controller.handleFollowUp();
		}

		expect(ctx.showError).not.toHaveBeenCalled();
		expect(sendCustomMessage).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
		expect(streamingAtDispatch).toEqual([false, true]);
		expect(enqueueCustomMessageDisplay.mock.calls).toEqual([
			["/skill:test-skill alpha", "followUp"],
			["/skill:second-skill beta gamma", "followUp"],
		]);
		expect(promptCustomMessage.mock.calls.map(([message]) => message.details)).toEqual([
			expect.objectContaining({ name: "test-skill", args: "alpha", __pendingDisplayTag: "sk-first" }),
			expect.objectContaining({ name: "second-skill", args: "beta gamma", __pendingDisplayTag: "sk-second" }),
		]);
		expect(promptCustomMessage.mock.calls.map(([, options]) => options)).toEqual([
			{
				streamingBehavior: "followUp",
				followUpQueuePolicy: "sequential",
				onPreflightAccepted: expect.any(Function),
			},
			{
				streamingBehavior: "followUp",
				followUpQueuePolicy: "sequential",
				onPreflightAccepted: expect.any(Function),
			},
		]);
	});
});

describe("InputController busyPromptMode + skill commands (issue #434)", () => {
	let tempDir: TempDir;
	let skillCommands: Map<string, Skill>;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-busy-prompt-mode-");
		const skillPath = writeSkillFile(tempDir.path(), "test-skill", "Do the thing.");
		const skill: Skill = {
			name: "test-skill",
			description: "Test skill",
			filePath: skillPath,
			baseDir: tempDir.path(),
			source: "test",
		};
		skillCommands = new Map<string, Skill>([
			["skill:test-skill", skill],
			["test-skill", skill],
		]);
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	// Skill-command-specific routing. Free-text Enter routing and the Ctrl+Enter
	// keybinding are covered in input-controller-busy-prompt-mode.test.ts; the
	// E1 case above already covers the default (steer) skill path.
	it("queue: Enter on a skill command while streaming queues it as followUp", async () => {
		const { ctx, editor, enqueueCustomMessageDisplay } = createStubInputControllerContext({
			skillCommands,
			isStreaming: true,
			busyPromptMode: "queue",
		});
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill go");
		await editor.onSubmit?.("/skill:test-skill go");

		expect(enqueueCustomMessageDisplay).toHaveBeenCalledWith("/skill:test-skill go", "followUp");
	});
});

describe("skill slash command resolution", () => {
	it("enables namespaced skill commands by default", () => {
		expect(Settings.isolated().get("skills.enableSkillCommands")).toBe(true);
	});

	it("exposes only namespaced skill commands", () => {
		const deepInterview = getEmbeddedDefaultGjcSkills().find(skill => skill.name === "deep-interview");
		if (!deepInterview) throw new Error("expected embedded deep-interview skill");

		const withFileCollision = resolveSkillSlashCommands([deepInterview], new Set(["deep-interview"]));
		expect(withFileCollision.map(command => command.name)).toEqual(["skill:deep-interview"]);

		const afterCollisionRemoved = resolveSkillSlashCommands([deepInterview], new Set());
		expect(afterCollisionRemoved.map(command => command.name)).toEqual(["skill:deep-interview"]);
		expect(afterCollisionRemoved.every(command => command.skill === deepInterview)).toBe(true);
	});
});

// ============================================================================
// E4-E7: Real AgentSession driving synthetic `message_start` events.
// ============================================================================

interface SessionFixture {
	tempDir: TempDir;
	authStorage: AuthStorage;
	session: AgentSession;
}

async function createRealSession(): Promise<SessionFixture> {
	const tempDir = TempDir.createSync("@pi-skill-queue-real-");
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");

	const agent = new Agent({
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools: [],
			messages: [],
		},
	});

	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry,
	});

	return { tempDir, authStorage, session };
}

/** Emit a `message_start` for a custom message whose `details` carries the supplied tag. */
function emitCustomMessageStart(session: AgentSession, content: string, tag?: string): void {
	const details: { __pendingDisplayTag?: string } | undefined =
		tag === undefined ? undefined : { __pendingDisplayTag: tag };
	session.agent.emitExternalEvent({
		type: "message_start",
		message: {
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content,
			display: true,
			details,
			timestamp: Date.now(),
		},
	});
}

describe("AgentSession custom-role tag dequeue (E4-E7)", () => {
	let fixture: SessionFixture | undefined;

	afterEach(async () => {
		if (fixture) {
			await fixture.session.dispose();
			fixture.authStorage.close();
			await removeTempDirWithRetry(fixture.tempDir);
			fixture = undefined;
		}
		vi.restoreAllMocks();
	});

	it("E4: message_start with role=custom + matching tag removes the tagged display entry", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		const tag = session.enqueueCustomMessageDisplay("/skill:foo bar", "steer");
		expect(tag).not.toBe("");
		expect(session.getQueuedMessages().steering).toEqual(["/skill:foo bar"]);

		emitCustomMessageStart(session, "irrelevant content", tag);
		await Promise.resolve();
		await Promise.resolve();

		expect(session.getQueuedMessages().steering).toEqual([]);
		// And internal queue counters reflect the empty steer/followUp arrays. The
		// pending-next-turn store stays at zero too because this test never queued one.
		expect(session.queuedMessageCount).toBe(0);
	});

	it("E5: message_start with role=custom but no tag is a no-op", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		session.enqueueCustomMessageDisplay("/skill:foo bar", "steer");
		const beforeCount = session.queuedMessageCount;
		expect(beforeCount).toBe(1);

		emitCustomMessageStart(session, "irrelevant content"); // no tag
		await Promise.resolve();
		await Promise.resolve();

		expect(session.getQueuedMessages().steering).toEqual(["/skill:foo bar"]);
		expect(session.queuedMessageCount).toBe(beforeCount);
	});

	it("E6: two queued skills with identical args text are dequeued independently by tag", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		const tag1 = session.enqueueCustomMessageDisplay("/skill:foo bar", "steer");
		const tag2 = session.enqueueCustomMessageDisplay("/skill:foo bar", "steer");
		expect(tag1).not.toBe(tag2);
		expect(session.getQueuedMessages().steering).toEqual(["/skill:foo bar", "/skill:foo bar"]);

		// Consume the SECOND-enqueued tag. After dequeue, the SURVIVING entry must be
		// the one that was added FIRST — proves the dequeue keys off `tag`, not off
		// `indexOf(text)` (which would always have removed the first match).
		emitCustomMessageStart(session, "any", tag2);
		await Promise.resolve();
		await Promise.resolve();

		expect(session.getQueuedMessages().steering).toEqual(["/skill:foo bar"]);

		// Now dequeue the first; nothing left.
		emitCustomMessageStart(session, "any", tag1);
		await Promise.resolve();
		await Promise.resolve();

		expect(session.getQueuedMessages().steering).toEqual([]);
	});

	it("E6b: a hidden custom steer ahead of a visible chip cannot be misaddressed by chip removal", async () => {
		// Tagged chips are removed by IDENTITY, not by queue position: a hidden
		// display:false custom steer occupying an earlier Agent queue slot must not
		// make the visible chip's removal delete the hidden message instead.
		fixture = await createRealSession();
		const { session } = fixture;
		// Hidden internal message first (no chip of its own), then a visible chip.
		await session.sendCustomMessage(
			{ customType: "resolve-reminder", content: "hidden reminder", display: false, attribution: "agent" },
			{ deliverAs: "steer" },
		);
		const visibleTag = session.enqueueCustomMessageDisplay("/skill:foo bar", "steer");
		await session.sendCustomMessage(
			{
				customType: "skill-prompt",
				content: "/skill:foo bar",
				display: false,
				attribution: "user",
				details: { __pendingDisplayTag: visibleTag },
			},
			{ deliverAs: "steer" },
		);
		const queuedBefore = session.agent.snapshotQueues();
		const executable = [...queuedBefore.steering, ...queuedBefore.followUp];
		expect(executable).toHaveLength(2);

		// The chip must describe where the executable message actually landed: an
		// idle session reroutes the steer to follow-up work, so a chip still shown
		// as "Steer" would mislabel it.
		const [entry] = session.getQueuedMessageEntries();
		expect(entry?.text).toBe("/skill:foo bar");
		expect(entry?.mode).toBe("followUp");
		expect(session.getQueuedMessages().steering).toEqual([]);
		expect(session.removeQueuedMessageForEditing(entry?.id ?? "")).toBe("/skill:foo bar");

		// The VISIBLE chip's executable message is gone; the hidden reminder is not.
		const queuedAfter = session.agent.snapshotQueues();
		const remaining = [...queuedAfter.steering, ...queuedAfter.followUp];
		expect(remaining).toHaveLength(1);
		expect(JSON.stringify(remaining[0])).toContain("hidden reminder");
	});

	it("E6c: reordering a visible chip past a hidden message moves the right executable message", async () => {
		// A display index is not an Agent queue index: with a hidden display:false
		// message occupying an executable slot, a positional reorder would move the
		// hidden message while the UI moved the chip.
		fixture = await createRealSession();
		const { session } = fixture;
		await session.sendCustomMessage(
			{ customType: "resolve-reminder", content: "hidden reminder", display: false, attribution: "agent" },
			{ deliverAs: "steer" },
		);
		for (const text of ["chip one", "chip two"]) {
			const tag = session.enqueueCustomMessageDisplay(text, "steer");
			await session.sendCustomMessage(
				{
					customType: "skill-prompt",
					content: text,
					display: false,
					attribution: "user",
					details: { __pendingDisplayTag: tag },
				},
				{ deliverAs: "steer" },
			);
		}
		const executableTextOf = (message: unknown): string => JSON.stringify(message);
		const before = session.agent.snapshotFollowUp().map(executableTextOf);
		expect(before[0]).toContain("hidden reminder");
		expect(before[1]).toContain("chip one");
		expect(before[2]).toContain("chip two");

		const entries = session.getQueuedMessageEntries();
		expect(entries.map(entry => entry.text)).toEqual(["chip one", "chip two"]);
		expect(session.moveQueuedMessageForEditing(entries[1]?.id ?? "", "up")).toBe(true);

		// The two chips swapped; the hidden reminder kept its slot.
		const after = session.agent.snapshotFollowUp().map(executableTextOf);
		expect(after[0]).toContain("hidden reminder");
		expect(after[1]).toContain("chip two");
		expect(after[2]).toContain("chip one");
		expect(session.getQueuedMessageEntries().map(entry => entry.text)).toEqual(["chip two", "chip one"]);
	});

	it("E7: popLastQueuedMessage on a tagged entry leaves no orphan tag state", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		const firstTag = session.enqueueCustomMessageDisplay("/skill:foo bar", "steer");
		const popped = session.popLastQueuedMessage();
		expect(popped).toBe("/skill:foo bar");
		expect(session.getQueuedMessages().steering).toEqual([]);

		// Push a NEW tagged entry with the same text. Emitting `message_start` for the
		// FIRST (popped) tag must be a no-op — the dequeue cannot reach into the new
		// entry because the popped tag died with its record.
		const secondTag = session.enqueueCustomMessageDisplay("/skill:foo bar", "steer");
		expect(secondTag).not.toBe(firstTag);

		emitCustomMessageStart(session, "any", firstTag);
		await Promise.resolve();
		await Promise.resolve();
		expect(session.getQueuedMessages().steering).toEqual(["/skill:foo bar"]);

		// Sanity: the second tag still works.
		emitCustomMessageStart(session, "any", secondTag);
		await Promise.resolve();
		await Promise.resolve();
		expect(session.getQueuedMessages().steering).toEqual([]);
	});
	it("E7b: popLastQueuedMessage follows newest cross-queue insertion order", async () => {
		fixture = await createRealSession();
		const { session } = fixture;

		// Idle session: a steer has no live run to be admitted into, so it lands in
		// the follow-up queue too; pop order still follows newest insertion.
		await session.steer("first steer");
		await session.followUp("latest follow-up");

		expect(session.popLastQueuedMessage()).toBe("latest follow-up");
		expect(session.getQueuedMessages().steering).toEqual([]);
		expect(session.getQueuedMessages().followUp).toEqual(["first steer"]);

		expect(session.popLastQueuedMessage()).toBe("first steer");
		expect(session.getQueuedMessages().steering).toEqual([]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
	});
});

// ============================================================================
// E8-E9: Real UiHelpers / InputController against a session populated through
// enqueueCustomMessageDisplay.
// ============================================================================

function createStubInteractiveModeContextForUiHelpers(session: AgentSession, dequeueDisplay = "Alt+Up") {
	let editorText = "";
	const editor: StubEditor = {
		setText(text) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		addToHistory: vi.fn(),
	};
	const pendingMessagesContainer = new Container();
	const requestRender = vi.fn();
	const updatePendingMessagesDisplay = vi.fn();

	const ctx = {
		editor,
		ui: { requestRender },
		pendingMessagesContainer,
		pendingBashComponents: [],
		pendingPythonComponents: [],
		session,
		compactionQueuedMessages: [],
		pendingImages: [],
		keybindings: {
			getDisplayString: (_action: string) => dequeueDisplay,
		},
		updatePendingMessagesDisplay,
		locallySubmittedUserSignatures: new Set<string>(),
		hasActiveBtw: () => false,
	} as unknown as InteractiveModeContext;

	return { ctx, editor, pendingMessagesContainer };
}

describe("UiHelpers / InputController against the queued-display layer (E8-E9)", () => {
	let fixture: SessionFixture | undefined;

	beforeEach(async () => {
		// E8 invokes the real `theme.fg(...)` codepath inside
		// updatePendingMessagesDisplay; without an initialized theme module the
		// global `theme` variable is undefined. Installs `dark` per-test —
		// matches the established suite convention used by other test files
		// (bash-execution-clamp.test.ts, bash-execution-sixel.test.ts) where
		// `dark` is the agreed default for every test that needs a theme.
		// No `afterEach` restore is required by that convention; the theme
		// module exposes no reset API, and `dark` is the suite-wide assumed
		// post-state.
		const themeInstance = await loadTestTheme();
		expect(themeInstance).toBeDefined();
		setThemeInstance(themeInstance!);
	});

	afterEach(async () => {
		if (fixture) {
			await fixture.session.dispose();
			fixture.authStorage.close();
			await removeTempDirWithRetry(fixture.tempDir);
			fixture = undefined;
		}
		vi.restoreAllMocks();
	});

	it("E8: updatePendingMessagesDisplay renders the compact slash form for queued skills", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		session.enqueueCustomMessageDisplay("/skill:test-skill arg1 arg2", "steer");

		const { ctx, pendingMessagesContainer } = createStubInteractiveModeContextForUiHelpers(session);
		const uiHelpers = new UiHelpers(ctx);
		uiHelpers.updatePendingMessagesDisplay();

		// Render the container at a generous width and assert the compact slash-form
		// chip appears verbatim. Matches the user-facing "Steer: /skill:..." format.
		const rendered = pendingMessagesContainer.render(120).join("\n");
		expect(rendered).toMatch(/Steer: \/skill:test-skill arg1 arg2/);
	});
	it("E8a: dequeue guidance uses effective display text and omits unbound controls", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		await session.followUp("queue this message");

		const darwin = createStubInteractiveModeContextForUiHelpers(session, "⌥↑/⌥↓");
		new UiHelpers(darwin.ctx).updatePendingMessagesDisplay();
		expect(darwin.pendingMessagesContainer.render(120).join("\n")).toContain("⌥↑/⌥↓ to select/edit/reorder");

		const textual = createStubInteractiveModeContextForUiHelpers(session, "Alt+Up/Alt+Down");
		new UiHelpers(textual.ctx).updatePendingMessagesDisplay();
		expect(textual.pendingMessagesContainer.render(120).join("\n")).toContain(
			"Alt+Up/Alt+Down to select/edit/reorder",
		);

		const unbound = createStubInteractiveModeContextForUiHelpers(session, "");
		new UiHelpers(unbound.ctx).updatePendingMessagesDisplay();
		const unboundRendered = unbound.pendingMessagesContainer.render(120).join("\n");
		expect(unboundRendered).not.toContain("to select/edit/reorder");
		expect(unboundRendered).not.toContain("Alt+Up/Alt+Down");
	});

	it("E8b: updatePendingMessagesDisplay labels normal follow-up prompts as queued", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		await session.followUp("queue this normal message");

		const { ctx, pendingMessagesContainer } = createStubInteractiveModeContextForUiHelpers(session);
		const uiHelpers = new UiHelpers(ctx);
		uiHelpers.updatePendingMessagesDisplay();

		const rendered = pendingMessagesContainer.render(120).join("\n");
		expect(rendered).toMatch(/Queued: queue this normal message/);
		expect(rendered).not.toMatch(/Follow-up: queue this normal message/);
	});

	it("E9: restoreQueuedMessagesToEditor recovers the compact slash form into the editor and clears the queue", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		session.enqueueCustomMessageDisplay("/skill:test-skill arg1 arg2", "steer");

		const { ctx, editor } = createStubInteractiveModeContextForUiHelpers(session);
		const controller = new InputController(ctx);
		const count = controller.restoreQueuedMessagesToEditor();
		expect(count).toBe(1);
		expect(editor.getText()).toBe("/skill:test-skill arg1 arg2");
		// Queue cleared on both arrays.
		const { steering, followUp } = session.getQueuedMessages();
		expect(steering).toEqual([]);
		expect(followUp).toEqual([]);
	});
});

// ============================================================================
// E10: EventController refreshes the pending-messages bar on tagged custom
// dequeue.
//
// Regression guard for the OpenAI code backend P2 review finding on PR #1043: the
// custom-role `message_start` branch in AgentSession.#handleAgentEvent spliced
// the matching entry out of #steeringMessages / #followUpMessages correctly,
// but EventController.#handleMessageStart only called updatePendingMessagesDisplay
// from the `role === "user"` branch. The custom branch — which is where queued
// /skill: invocations flow — never rebuilt `pendingMessagesContainer`, so the
// chip kept painting until an unrelated trigger fired a refresh.
//
// The fix: in EventController's custom branch, when the dequeued message
// carries the `__pendingDisplayTag` (proof it was queued via
// enqueueCustomMessageDisplay), call updatePendingMessagesDisplay() before
// requestRender(). E10 covers both gate branches:
//   - positive: tagged custom -> refresh fires once
//   - negative: untagged custom (ttsr-injection, irc:*, async-result, hookMessage)
//     -> refresh NOT fired (over-refresh guard)
// ============================================================================

function createEventControllerFixtureForE10() {
	const updatePendingMessagesDisplay = vi.fn();
	const addMessageToChat = vi.fn();
	const requestRender = vi.fn();
	const ctx = {
		isInitialized: true,
		init: vi.fn(async () => {}),
		ui: { requestRender },
		statusLine: { invalidate: vi.fn() },
		updateEditorTopBorder: vi.fn(),
		addMessageToChat,
		updatePendingMessagesDisplay,
		session: {},
		hasActiveBtw: () => false,
	} as unknown as InteractiveModeContext;

	const controller = new EventController(ctx);
	return { controller, updatePendingMessagesDisplay, addMessageToChat };
}

describe("EventController custom-role dequeue refresh (E10)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("E10: message_start with role=custom refreshes pending bar ONLY when __pendingDisplayTag is present", async () => {
		const { controller, updatePendingMessagesDisplay, addMessageToChat } = createEventControllerFixtureForE10();

		// Positive case: tagged custom => refresh fires exactly once. The tag is the
		// unambiguous signal "this message was queued via enqueueCustomMessageDisplay";
		// AgentSession.#handleAgentEvent has already spliced the matching entry out of
		// the display arrays (ran before this emit), so the rebuild repaints the now-
		// correct queue state.
		const taggedEvent: Extract<AgentSessionEvent, { type: "message_start" }> = {
			type: "message_start",
			message: {
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "first",
				display: true,
				details: {
					__pendingDisplayTag: "sk-test-0",
					name: "foo",
					path: "/s.md",
					args: "bar",
					lineCount: 1,
				} satisfies SkillPromptDetails,
				timestamp: Date.now(),
			},
		};
		await controller.handleEvent(taggedEvent);
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		// Chat rendering still ran — refresh is additive, not a replacement for the
		// chat path.
		expect(addMessageToChat).toHaveBeenCalledTimes(1);

		// Negative case: untagged custom => refresh NOT fired. Over-refresh guard.
		// Non-queued customs (ttsr-injection, irc:*, async-result, hookMessage) never
		// registered a pending chip, so rebuilding pendingMessagesContainer for them
		// would be pure waste. Distinct timestamp avoids the #renderedCustomMessages
		// signature-dedup early-return.
		const untaggedEvent: Extract<AgentSessionEvent, { type: "message_start" }> = {
			type: "message_start",
			message: {
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "second",
				display: true,
				details: undefined,
				timestamp: Date.now() + 1,
			},
		};
		await controller.handleEvent(untaggedEvent);
		// Still exactly 1 — no additional call from the untagged path.
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		// Chat rendering still ran for the untagged custom (the chat-add path is
		// unconditional inside the custom branch; only the pending-bar refresh is
		// tag-gated).
		expect(addMessageToChat).toHaveBeenCalledTimes(2);
	});
});
