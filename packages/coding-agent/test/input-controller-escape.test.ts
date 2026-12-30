import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage, ThinkingLevel } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AsyncJobManager } from "@gajae-code/coding-agent/async";
import { KEYBINDINGS } from "@gajae-code/coding-agent/config/keybindings";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@gajae-code/coding-agent/config/settings";
import { submitInteractiveInput } from "@gajae-code/coding-agent/main";
import { ExtensionUiController } from "@gajae-code/coding-agent/modes/controllers/extension-ui-controller";
import {
	AVAILABILITY_GATED_NAV_PALETTE_ACTIONS,
	InputController,
} from "@gajae-code/coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import { PromptSuggestionController } from "@gajae-code/coding-agent/modes/prompt-suggestion-controller";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type {
	ComposerSubmissionOptions,
	InteractiveModeContext,
	SubmittedUserInput,
} from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import {
	associateSessionMessageViewportAnchorId,
	SessionManager,
} from "@gajae-code/coding-agent/session/session-manager";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { SubagentTool } from "@gajae-code/coding-agent/tools/implementations";
import { Container, type KeyId, matchesKey, type SlashCommand, setKittyProtocolActive } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { ExtensionRuntime } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "../src/session/messages";
import { SessionHeldError } from "../src/session/session-owner-holder";
import { imageReferenceNumbers } from "../src/utils/pasted-image-path";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	// Palette entries that open themed overlays (queue pane) construct real
	// components, which read the theme.
	await initTheme(false);
});

afterAll(() => {
	resetSettingsForTest();
});
afterEach(() => {
	settings.set("doubleEscapeAction", "tree");
});

type FakeEditor = {
	onEscape?: () => void;
	onSubmit?: (text: string) => Promise<void>;
	onClear?: () => void;
	onExit?: () => void;
	onSuspend?: () => void;
	onCycleThinkingLevel?: () => void;
	onCycleModelForward?: () => void;
	onCycleModelBackward?: () => void;
	onSelectModelTemporary?: () => void;
	onSelectModel?: () => void;
	onHistorySearch?: () => void;
	onShowHotkeys?: () => void;
	onPasteImage?: () => void;
	onCopyPrompt?: () => void;
	onExpandTools?: () => void;
	onToggleThinking?: () => void;
	onExternalEditor?: () => void;
	onDequeue?: () => void;
	onChange?: (text: string) => void;
	setText(text: string): void;
	getText(): string;
	getCursor(): { line: number; col: number };
	setCursor(line: number, col: number): void;
	addToHistory(text: string): void;
	setActionKeys(action: string, keys: string[]): void;
	setCustomKeyHandler(key: string, handler: () => void): void;
	clearCustomKeyHandlers(): void;
	isShowingAutocomplete: Mock<() => boolean>;
};

type FakeInputListenerResult = { consume?: boolean; data?: string } | undefined;
type FakeInputListener = (data: string) => FakeInputListenerResult;

/**
 * Set the fake session's queue accounting the way AgentSession derives it:
 * `queuedMessageCount` aggregates all three queues while
 * `drainableQueuedMessageCount` counts only the steering/follow-up entries the
 * restore/clear handlers can actually return. Tests must never set them
 * independently, or a guard reading the wrong one would still look correct.
 */
function setQueueCounts(
	ctx: InteractiveModeContext,
	counts: { steering?: number; followUp?: number; nextTurn?: number },
): void {
	const steering = counts.steering ?? 0;
	const followUp = counts.followUp ?? 0;
	const nextTurn = counts.nextTurn ?? 0;
	Object.assign(ctx.session as unknown as Record<string, unknown>, {
		queuedMessageCount: steering + followUp + nextTurn,
		drainableQueuedMessageCount: steering + followUp,
		pendingMessageCounts: { steering, followUp, nextTurn },
	});
}

function createSubmission(input: {
	text: string;
	images?: InteractiveModeContext["pendingImages"];
}): SubmittedUserInput {
	return {
		text: input.text,
		images: input.images,
		cancelled: false,
		started: false,
	};
}

function createContext(options: { interruptKeys?: string[]; clearKeys?: string[] } = {}): {
	ctx: InteractiveModeContext;
	editor: FakeEditor;
	inputListeners: FakeInputListener[];
	emitSessionEvent: (event: AgentSessionEvent) => void;
	spies: {
		abort: ReturnType<typeof vi.fn>;
		abortBash: ReturnType<typeof vi.fn>;
		abortEval: ReturnType<typeof vi.fn>;
		addMessageToChat: ReturnType<typeof vi.fn>;
		cancelPendingSubmission: ReturnType<typeof vi.fn>;
		clearQueue: ReturnType<typeof vi.fn>;
		ensureLoadingAnimation: ReturnType<typeof vi.fn>;
		stopLoadingAnimation: Mock<() => void>;
		hasPendingSubmission: Mock<() => boolean>;
		handleBtwCommand: ReturnType<typeof vi.fn>;
		handleBtwEscape: ReturnType<typeof vi.fn>;
		hasActiveBtw: ReturnType<typeof vi.fn>;
		onInputCallback: ReturnType<typeof vi.fn>;
		prompt: ReturnType<typeof vi.fn>;
		requestRender: ReturnType<typeof vi.fn>;
		startPendingSubmission: ReturnType<typeof vi.fn>;
		clearEditor: ReturnType<typeof vi.fn>;
		shutdown: ReturnType<typeof vi.fn>;
		abortCompaction: ReturnType<typeof vi.fn>;
		abortHandoff: ReturnType<typeof vi.fn>;
		abortRetry: ReturnType<typeof vi.fn>;
		retryNow: ReturnType<typeof vi.fn>;
		showStatus: ReturnType<typeof vi.fn>;
		getFocusedComponent: Mock<() => unknown>;
	};
} {
	let editorText = "";
	let editorCursor = { line: 0, col: 0 };
	const abort = vi.fn(() => Promise.resolve());
	const abortBash = vi.fn();
	const abortEval = vi.fn();
	const abortCompaction = vi.fn();
	const abortHandoff = vi.fn();
	const abortRetry = vi.fn(() => true);
	const retryNow = vi.fn();
	const addMessageToChat = vi.fn();
	const cancelPendingSubmission = vi.fn(() => false);
	const hasPendingSubmission = vi.fn(() => false);
	const clearQueue = vi.fn(() => ({ steering: [], followUp: [] }));
	const onInputCallback = vi.fn();
	const prompt = vi.fn();
	const requestRender = vi.fn();
	const showStatus = vi.fn();
	const handleBtwCommand = vi.fn(async () => {});
	const handleBtwEscape = vi.fn(() => true);
	const hasActiveBtw = vi.fn(() => false);
	const inputListeners: FakeInputListener[] = [];
	const sessionListeners = new Set<(event: AgentSessionEvent) => void>();
	const subscribe = (listener: (event: AgentSessionEvent) => void) => {
		sessionListeners.add(listener);
		return () => {
			sessionListeners.delete(listener);
		};
	};
	const emitSessionEvent = (event: AgentSessionEvent) => {
		for (const listener of [...sessionListeners]) listener(event);
	};
	const addInputListener = vi.fn((listener: FakeInputListener) => {
		inputListeners.push(listener);
		return () => {
			const index = inputListeners.indexOf(listener);
			if (index >= 0) inputListeners.splice(index, 1);
		};
	});
	const startPendingSubmission = vi.fn(
		(
			input: { text: string; images?: InteractiveModeContext["pendingImages"] },
			_options?: ComposerSubmissionOptions,
		) => {
			ensureLoadingAnimation();
			return createSubmission(input);
		},
	);
	const editor: FakeEditor = {
		setText(text: string) {
			editorText = text;
			editorCursor = { line: 0, col: text.length };
			editor.onChange?.(text);
		},
		getText() {
			return editorText;
		},
		getCursor() {
			return editorCursor;
		},
		setCursor(line: number, col: number) {
			editorCursor = { line, col };
		},
		addToHistory: vi.fn(),
		setActionKeys: vi.fn(),
		setCustomKeyHandler: vi.fn(),
		clearCustomKeyHandlers: vi.fn(),
		isShowingAutocomplete: vi.fn(() => false),
	};
	const getFocusedComponent = vi.fn((): unknown => editor);

	let ctx!: InteractiveModeContext;
	const clearEditor = vi.fn(() => {
		editor.setText("");
		ctx.pendingImages = [];
	});
	const shutdown = vi.fn(() => Promise.resolve());
	const ensureLoadingAnimation = vi.fn(() => {
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
	});

	const stopLoadingAnimation = vi.fn(() => {
		ctx.loadingAnimation = undefined;
	});
	ctx = {
		settings: { get: () => undefined } as unknown as InteractiveModeContext["settings"],
		editor: editor as unknown as InteractiveModeContext["editor"],
		ui: { requestRender, addInputListener, getFocusedComponent } as unknown as InteractiveModeContext["ui"],
		loadingAnimation: undefined,
		autoCompactionLoader: undefined,
		retryLoader: undefined,
		autoCompactionEscapeHandler: undefined,
		session: {
			isStreaming: false,
			isCompacting: false,
			isGeneratingHandoff: false,
			isRetrying: false,
			isBashRunning: false,
			isEvalRunning: false,
			queuedMessageCount: 0,
			drainableQueuedMessageCount: 0,
			pendingMessageCounts: { steering: 0, followUp: 0, nextTurn: 0 },
			getQueuedMessageEntries: () => [],
			hasQueuedSteering: false,
			messages: [],
			extensionRunner: undefined,
			abort,
			abortBash,
			abortEval,
			abortCompaction,
			abortHandoff,
			abortRetry,
			retryNow,
			clearQueue,
			prompt,
			subscribe,
		} as unknown as InteractiveModeContext["session"],
		sessionManager: {
			getSessionName: () => "existing session",
			getSessionId: () => "existing-session-id",
			getBranchGeneration: () => 0,
		} as unknown as InteractiveModeContext["sessionManager"],
		keybindings: {
			getKeys: (action: string) =>
				action === "app.interrupt"
					? (options.interruptKeys ?? ["escape"])
					: action === "app.clear"
						? (options.clearKeys ?? ["ctrl+c"])
						: [],
			getDisplayString: () => "",
			hasAnyMatch: (data: string) => {
				const keys = [...(options.interruptKeys ?? ["escape"]), ...(options.clearKeys ?? ["ctrl+c"])] as KeyId[];
				return keys.some(key => matchesKey(data, key));
			},
		} as unknown as InteractiveModeContext["keybindings"],
		pendingImages: [],
		lastEscapeTime: 0,
		lastComposerClearEscapeTime: 0,
		lastSigintTime: 0,
		clearEditor,
		shutdown,
		isBashMode: false,
		isPythonMode: false,
		optimisticUserMessageSignature: undefined,
		locallySubmittedUserSignatures: new Set<string>(),
		onInputCallback,
		addMessageToChat,
		cancelPendingSubmission,
		hasPendingSubmission,
		ensureLoadingAnimation,
		stopLoadingAnimation,
		finishPendingSubmission: vi.fn(),
		flushPendingBashComponents: vi.fn(),
		markPendingSubmissionStarted: vi.fn(() => true),
		startPendingSubmission,
		updatePendingMessagesDisplay: vi.fn(),
		updateEditorBorderColor: vi.fn(),
		showDebugSelector: vi.fn(),
		toggleTodoExpansion: vi.fn(),
		handleHotkeysCommand: vi.fn(),
		handleSTTToggle: vi.fn(),
		handleBtwEscape,
		handleBtwCommand,
		hasActiveBtw,
		showTreeSelector: vi.fn(),
		showUserMessageSelector: vi.fn(),
		showStatus,
		showSessionSelector: vi.fn(),
	} as unknown as InteractiveModeContext;

	return {
		ctx,
		editor,
		inputListeners,
		emitSessionEvent,
		spies: {
			abort,
			abortBash,
			abortEval,
			abortCompaction,
			abortHandoff,
			abortRetry,
			retryNow,
			addMessageToChat,
			cancelPendingSubmission,
			hasPendingSubmission,
			clearQueue,
			ensureLoadingAnimation,
			stopLoadingAnimation,
			handleBtwCommand,
			handleBtwEscape,
			hasActiveBtw,
			onInputCallback,
			prompt,
			requestRender,
			startPendingSubmission,
			clearEditor,
			shutdown,
			showStatus,
			getFocusedComponent,
		},
	};
}

function createFakeClock(start = 10_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("pending model switch submissions (#8340)", () => {
	const sentinel = "pending-switch-sentinel";
	let cleanup: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await cleanup?.();
		cleanup = undefined;
		vi.restoreAllMocks();
	});

	async function start(mode: "queue" | "steer" = "queue", blockPreflight = false, blockSelection = false) {
		const temp = TempDir.createSync("@gjc-pending-model-switch-");
		const auth = await AuthStorage.create(path.join(temp.path(), "auth.db"));
		auth.setRuntimeApiKey("anthropic", "test-key");
		const registry = new ModelRegistry(auth);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Missing bundled test model");
		const target = { ...model, id: "switch-target", name: "Switch target" };
		const validationEntered = Promise.withResolvers<void>();
		const releaseValidation = Promise.withResolvers<void>();
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const preflightEntered = Promise.withResolvers<void>();
		const releasePreflight = Promise.withResolvers<void>();
		const submitted = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory(temp.path());
		const runner = new ExtensionRunner([], new ExtensionRuntime(), temp.path(), sessionManager, registry);
		vi.spyOn(runner, "emitBeforeAgentStart").mockImplementation(async (text: string) => {
			if (blockPreflight && text.startsWith(sentinel)) {
				preflightEntered.resolve();
				await releasePreflight.promise;
			}
			return {};
		});
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", name: "blocks", arguments: {} }] },
				{ content: ["done"] },
				{ content: ["first accepted"] },
				{ content: ["second accepted"] },
			],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			// Agent's default converter drops custom messages, including skill steers.
			convertToLlm,
			initialState: {
				model,
				systemPrompt: ["Test"],
				messages: [],
				tools: [
					{
						name: "blocks",
						description: "Wait for the test gate",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							toolStarted.resolve();
							await releaseTool.promise;
							return { content: [{ type: "text", text: "released" }] };
						},
					} as never,
				],
			},
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({ "compaction.enabled": false, busyPromptMode: mode });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		sessionManager.setSessionName("test session");
		const live = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: registry,
			extensionRunner: runner,
		});
		let first: Promise<void> | undefined;
		let selection: Promise<unknown> | undefined;
		cleanup = async () => {
			releaseTool.resolve();
			releasePreflight.resolve();
			releaseValidation.resolve();
			await live.abort();
			await Promise.allSettled([first, selection]);
			await live.dispose();
			await registry.dispose();
			auth.close();
			temp.removeSync();
		};
		const { ctx, editor, spies } = createContext();
		Object.assign(ctx, {
			session: live,
			sessionManager,
			settings,
			onInputCallback: undefined,
			compactionQueuedMessages: [],
			skillCommands: new Map(),
			pendingMessagesContainer: new Container(),
			pendingBashComponents: [],
			pendingPythonComponents: [],
			showError: vi.fn(),
			showWarning: vi.fn(),
			withLocalSubmission: async (_text: string, fn: () => Promise<void>) => {
				const result = fn();
				submitted.resolve();
				return result;
			},
		});
		const helpers = new UiHelpers(ctx);
		ctx.updatePendingMessagesDisplay = () => helpers.updatePendingMessagesDisplay();
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.setupEditorSubmitHandler();
		first = live.prompt("run blocking tool");
		await Promise.race([
			toolStarted.promise,
			first.then(() => {
				throw new Error("Initial turn finished before tool gate");
			}),
		]);
		// setDefaultModelSelection establishes its fence synchronously, before returning.
		selection = live
			.setDefaultModelSelection(target, ThinkingLevel.Off, {
				onBeforeMutationAdmissionForTests: blockSelection
					? async () => {
							validationEntered.resolve();
							await releaseValidation.promise;
						}
					: undefined,
			})
			.catch(() => {});
		const submit = (text = sentinel) => {
			// Reproduce Editor's real submit boundary, which clears before invoking onSubmit.
			editor.setText("");
			return editor.onSubmit!(text);
		};
		return {
			ctx,
			editor,
			spies,
			controller,
			live,
			registry,
			runner,
			mock,
			agent,
			model,
			target,
			first,
			selection,
			releaseTool,
			preflightEntered,
			releasePreflight,
			validationEntered,
			releaseValidation,
			submitted,
			submit,
		};
	}

	it("distinguishes selection metadata appends from navigating away from the selected leaf", async () => {
		const manager = SessionManager.inMemory(process.cwd());
		const generation = manager.getBranchGeneration();
		const stage = await manager.stageDefaultModelSelection("anthropic/switch-target", "off");
		expect(manager.promoteDefaultModelSelection(stage).kind).toBe("promoted");
		expect(manager.getLeafId()).not.toBeNull();
		expect(manager.getBranchGeneration()).toBe(generation);
		manager.resetLeaf();
		expect(manager.getBranchGeneration()).toBeGreaterThan(generation);
	});

	for (const mode of ["queue", "steer"] as const) {
		async function startSkill(holdDispatch?: Promise<void>) {
			const h = await start(mode);
			const baseDir = h.ctx.sessionManager.getCwd();
			const filePath = path.join(baseDir, "SKILL.md");
			await Bun.write(filePath, "---\nname: fenced\ndescription: Test skill\n---\nFollow these instructions.");
			h.ctx.skillCommands.set("skill:fenced", {
				name: "fenced",
				description: "Test skill",
				filePath,
				baseDir,
				source: "test",
			});
			const entered = Promise.withResolvers<void>();
			const wait = h.live.waitForModelSelection.bind(h.live);
			vi.spyOn(h.live, "waitForModelSelection").mockImplementation(() => {
				entered.resolve();
				return holdDispatch ? wait().then(() => holdDispatch) : wait();
			});
			const dispatch = vi.spyOn(h.live, "promptCustomMessage");
			return { h, entered, dispatch };
		}

		for (const cancel of ["Esc", "newSession"] as const) {
			it(`${cancel} revokes a ${mode} skill wait and restores both image drafts once`, async () => {
				const { h, entered, dispatch } = await startSkill();
				const image = { type: "image" as const, data: "skill-image", mimeType: "image/png" };
				const newer = { ...image, data: "new-image" };
				h.ctx.pendingImages = [image];
				const sending = h.submit(`/skill:fenced ${sentinel} [image 1]`);
				try {
					await Promise.race([entered.promise, sending]);
					expect(h.live.getQueuedMessageEntries()).toHaveLength(1);
					h.editor.setText("newer [image 1]");
					h.ctx.pendingImages = [newer];
					if (cancel === "Esc") h.editor.onEscape?.();
					const transition = cancel === "newSession" ? h.live.newSession() : undefined;
					await sending;
					h.releaseTool.resolve();
					await transition;
					expect(h.editor.getText()).toBe(`/skill:fenced ${sentinel} [image 2]\n\nnewer [image 1]`);
					expect(h.ctx.pendingImages).toEqual([newer, image]);
					expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
				} finally {
					h.releaseTool.resolve();
					await Promise.all([sending, h.first, h.selection]);
				}
				expect(dispatch).not.toHaveBeenCalled();
			});
		}

		for (const navigate of [false, true]) {
			it(`${mode} skill survives a sibling root but respects navigation (navigate=${navigate})`, async () => {
				const release = Promise.withResolvers<void>();
				const { h, entered, dispatch } = await startSkill(release.promise);
				const sending = h.submit(`/skill:fenced ${sentinel}`);
				try {
					await Promise.race([entered.promise, sending]);
					const plain = h.live.prompt("plain sibling", { streamingBehavior: "followUp" });
					h.releaseTool.resolve();
					await Promise.all([h.first, h.selection, plain]);
					expect(JSON.stringify(h.agent.state.messages)).toContain("plain sibling");
					if (navigate) h.ctx.sessionManager.resetLeaf();
				} finally {
					h.releaseTool.resolve();
					release.resolve();
					await Promise.all([sending, h.first, h.selection]);
				}
				expect(dispatch).toHaveBeenCalledTimes(navigate ? 0 : 1);
				expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
			});
		}

		it(`send-now steers a ${mode} skill with its image before selection settles`, async () => {
			const { h, entered, dispatch } = await startSkill();
			let payload: (typeof dispatch.mock.calls)[number][0];
			const image = { type: "image" as const, data: "skill-image", mimeType: "image/png" };
			h.ctx.pendingImages = [image];
			const sending = h.submit(`/skill:fenced ${sentinel} [image 1]`);
			try {
				await Promise.race([entered.promise, sending]);
				const run = h.live.activePromptHandle;
				await h.controller.sendNow();
				expect(h.live.isModelSelectionPending).toBe(true);
				expect(h.live.activePromptHandle).toBe(run);
				expect(h.agent.snapshotFollowUp()).toHaveLength(0);
				payload = structuredClone(dispatch.mock.calls[0]![0]);
				expect(structuredClone(h.agent.snapshotSteering())).toMatchObject([
					{
						role: "custom",
						customType: SKILL_PROMPT_MESSAGE_TYPE,
						attribution: "user",
						content: [
							{ type: "text", text: expect.stringContaining(`User: ${sentinel} [image 1]`) },
							{ type: "text", text: "[image 1]" },
							image,
						],
					},
				]);
			} finally {
				h.releaseTool.resolve();
				await Promise.all([sending, h.first, h.selection]);
			}
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(h.live.getQueuedMessageEntries()).toEqual([]);
			expect(JSON.stringify(payload.content)).toContain("Follow these instructions.");
			const committed = h.agent.state.messages.filter(
				m => m.role === "custom" && m.customType === SKILL_PROMPT_MESSAGE_TYPE,
			);
			expect(committed).toEqual([expect.objectContaining({ ...payload, role: "custom" })]);
			expect(h.mock.calls).toHaveLength(2);
			const delivered = h.mock.calls[1]!.context.messages.filter(m => JSON.stringify(m.content).includes(sentinel));
			expect(delivered).toEqual([expect.objectContaining({ role: "user", content: payload.content })]);
		});

		it(`fences ${mode} skill Enter until selection and delivers the custom message once`, async () => {
			const { h, entered, dispatch } = await startSkill();
			const sending = h.submit(`/skill:fenced ${sentinel}`);
			try {
				await Promise.race([entered.promise, sending]);
				expect(h.ctx.showError).not.toHaveBeenCalled();
				expect(h.live.waitForModelSelection).toHaveBeenCalled();
				expect(dispatch).not.toHaveBeenCalled();
				expect(h.live.getQueuedMessageEntries()).toMatchObject([
					{
						text: `/skill:fenced ${sentinel}`,
						label: "Waiting for model switch",
						mode: mode === "queue" ? "followUp" : "steer",
					},
				]);
			} finally {
				h.releaseTool.resolve();
				await Promise.all([sending, h.first, h.selection]);
			}
			expect(h.live.model?.id).toBe(h.target.id);
			expect(h.ctx.showError).not.toHaveBeenCalled();
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(
				h.agent.state.messages.filter(m => m.role === "custom" && JSON.stringify(m.content).includes(sentinel)),
			).toHaveLength(1);
		});

		it(`queues ${mode} Enter after streaming ends while selection is still pending`, async () => {
			const h = await start(mode, false, true);
			h.releaseTool.resolve();
			await h.agent.waitForIdle();
			await h.validationEntered.promise;
			expect(h.live.isStreaming).toBe(false);
			const sending = h.submit();
			try {
				await Promise.race([h.submitted.promise, sending]);
				expect(h.ctx.pendingMessagesContainer.render(160).join("\n")).toContain(
					`Waiting for model switch: ${sentinel}`,
				);
				await h.controller.sendNow();
				expect(h.ctx.showWarning).toHaveBeenCalledWith(
					"No active run to steer. The message is still waiting for the model switch.",
				);
				h.editor.onEscape?.();
				await sending;
				expect(h.editor.getText()).toBe(sentinel);
				expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
			} finally {
				h.releaseValidation.resolve();
				await Promise.all([sending, h.first, h.selection]);
			}
			expect(JSON.stringify(h.agent.state.messages)).not.toContain(sentinel);
		});

		it(`keeps Enter withdrawable in ${mode} mode when an input hook outlives the stream`, async () => {
			const h = await start(mode, false, true);
			const inputEntered = Promise.withResolvers<void>();
			const releaseInput = Promise.withResolvers<void>();
			vi.spyOn(h.runner, "hasHandlers").mockReturnValue(true);
			vi.spyOn(h.runner, "emitInput").mockImplementation(async () => {
				inputEntered.resolve();
				await releaseInput.promise;
				return { text: sentinel };
			});
			const sending = h.submit();
			try {
				await inputEntered.promise;
				h.releaseTool.resolve();
				await h.agent.waitForIdle();
				await h.validationEntered.promise;
				expect(h.live.isStreaming).toBe(false);
				releaseInput.resolve();
				await Promise.race([h.submitted.promise, sending]);
				expect(h.ctx.pendingMessagesContainer.render(160).join("\n")).toContain(
					`Waiting for model switch: ${sentinel}`,
				);
				h.editor.onEscape?.();
				await sending;
				expect(h.editor.getText()).toBe(sentinel);
				expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
			} finally {
				releaseInput.resolve();
				h.releaseValidation.resolve();
				await sending;
				await h.selection;
			}
			expect(
				h.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel)),
			).toBe(false);
		});

		it(`shows a ${mode} submission in the existing queue display before selection resolves`, async () => {
			const h = await start(mode);
			const sending = h.submit();
			await h.submitted.promise;
			try {
				expect(h.ctx.pendingMessagesContainer.render(160).join("\n")).toContain(
					`Waiting for model switch: ${sentinel}`,
				);
				expect(h.live.getQueuedMessageEntries()).toEqual([expect.objectContaining({ text: sentinel })]);
				expect(h.live.drainableQueuedMessageCount).toBe(1);
				expect(h.agent.hasQueuedMessages()).toBe(false);
				expect(h.live.model?.id).toBe(h.model.id);
			} finally {
				h.releaseTool.resolve();
				await sending;
			}
			await h.first;
			await h.selection;
			expect(h.live.model?.id).toBe(h.target.id);
			expect(
				h.agent.state.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel)),
			).toHaveLength(1);
		});
	}

	it("disposes the model registry during fixture cleanup", async () => {
		const h = await start();
		const dispose = vi.spyOn(h.registry, "dispose");
		await cleanup?.();
		cleanup = undefined;
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	it("keeps an image follow-up withdrawable when its input hook outlives the stream", async () => {
		const h = await start("queue", false, true);
		const draft = `${sentinel} [image 1]`;
		const inputEntered = Promise.withResolvers<void>();
		const releaseInput = Promise.withResolvers<void>();
		vi.spyOn(h.runner, "hasHandlers").mockReturnValue(true);
		vi.spyOn(h.runner, "emitInput").mockImplementation(async () => {
			inputEntered.resolve();
			await releaseInput.promise;
			return { text: draft };
		});
		const image = { type: "image" as const, data: "follow-up-image", mimeType: "image/png" };
		h.editor.setText(draft);
		h.ctx.pendingImages = [image];
		const sending = h.controller.handleFollowUp().then(
			() => undefined,
			error => error,
		);
		try {
			await inputEntered.promise;
			h.releaseTool.resolve();
			await h.agent.waitForIdle();
			await h.validationEntered.promise;
			expect(h.live.isStreaming).toBe(false);
			releaseInput.resolve();
			await h.submitted.promise;
			expect(h.ctx.pendingMessagesContainer.render(160).join("\n")).toContain(sentinel);
			expect(h.live.getQueuedMessageEntries()).toEqual([expect.objectContaining({ text: draft })]);
			h.editor.onEscape?.();
			expect(await sending).toMatchObject({ name: "PromptPreflightCancelledError" });
			expect(h.editor.getText()).toBe(draft);
			expect(h.ctx.pendingImages).toEqual([image]);
			expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
		} finally {
			releaseInput.resolve();
			h.releaseValidation.resolve();
			await sending;
			await h.selection;
		}
		expect(h.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel))).toBe(
			false,
		);
	});

	it("rejects SDK edits before withdrawing a pending image prompt and keeps Esc recovery intact", async () => {
		const h = await start();
		const image = { type: "image" as const, data: "pending-image", mimeType: "image/png" };
		const draft = `${sentinel} [image 1]`;
		h.ctx.pendingImages = [image];
		const sending = h.submit(draft);
		try {
			await h.submitted.promise;
			const entries = h.live.getQueuedMessageEntries();
			h.ctx.updateEditorChrome = vi.fn();
			const ui = new ExtensionUiController(h.ctx);
			ui.initializeHookRunner(ui.createBackgroundUiContext(), false);
			const sdkControl = h.runner.createContext().sdkControl!;
			await expect(
				sdkControl("queue.message.update", { id: entries[0]!.id, patch: { text: "replacement" } }),
			).rejects.toMatchObject({ code: "invalid_message" });
			expect(h.live.getQueuedMessageEntries()).toEqual(entries);
			h.editor.onEscape?.();
			await sending;
			expect(h.editor.getText()).toBe(draft);
			expect(h.ctx.pendingImages).toEqual([image]);
		} finally {
			h.releaseTool.resolve();
			await Promise.all([sending, h.first, h.selection]);
		}
	});

	it("rejects SDK moves of pending rows without changing admission or losing submissions", async () => {
		const h = await start();
		const sending = h.submit();
		await h.submitted.promise;
		const second = h.live.prompt("second pending row", { streamingBehavior: "followUp" });
		const entries = h.live.getQueuedMessageEntries();
		h.ctx.updateEditorChrome = vi.fn();
		const ui = new ExtensionUiController(h.ctx);
		ui.initializeHookRunner(ui.createBackgroundUiContext(), false);
		const sdkControl = h.runner.createContext().sdkControl!;
		try {
			expect(entries).toHaveLength(2);
			for (const [index, direction] of [
				[0, "down"],
				[1, "up"],
			] as const) {
				const id = entries[index]!.id;
				await expect(
					sdkControl("queue.message.move", {
						id,
						...(direction === "up" ? { before: entries[0]!.id } : { after: entries[1]!.id }),
					}),
				).rejects.toMatchObject({
					code: "queue_not_movable",
					message: "Cannot move a submission before queue admission",
				});
			}
			expect(h.live.getQueuedMessageEntries()).toEqual(entries);
		} finally {
			h.releaseTool.resolve();
			await Promise.all([sending, second, h.first, h.selection]);
		}
		for (const text of [sentinel, "second pending row"]) {
			expect(
				h.agent.state.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes(text)),
			).toHaveLength(1);
		}
	});

	it("force-sends the waiting item into the current run without switching first or duplicating it", async () => {
		const h = await start();
		const sending = h.submit();
		await h.submitted.promise;
		try {
			await h.controller.sendNow();
			expect(h.agent.snapshotSteering()).toHaveLength(1);
			expect(JSON.stringify(h.agent.snapshotSteering())).toContain(sentinel);
			expect(h.live.model?.id).toBe(h.model.id);
			expect(h.live.getQueuedMessageEntries()).toHaveLength(1);
			expect(h.live.getQueuedMessageEntries()[0]?.label).toBe("Steer");
			await h.controller.sendNow();
			expect(h.ctx.showWarning).toHaveBeenCalledWith(
				"This message is bound to its original run. Restore it to the editor to retry.",
			);
			expect(h.agent.snapshotSteering()).toHaveLength(1);
		} finally {
			h.releaseTool.resolve();
			await sending;
			await h.first;
			await h.selection;
		}
		expect(
			h.agent.state.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel)),
		).toHaveLength(1);
		expect(h.live.getQueuedMessageEntries()).toEqual([]);
	});

	for (const newerImage of [false, true]) {
		it(`Esc preserves idle fenced images beside a newer ${newerImage ? "image" : "text"} draft`, async () => {
			const h = await start();
			h.releaseTool.resolve();
			await h.first;
			await h.selection;
			const target = { ...h.target, id: "idle-switch-target" };
			const validation = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, ...args) => {
				if (model === target) {
					validation.resolve();
					await release.promise;
				}
				return getApiKey(model, ...args);
			});
			const selection = h.live.setDefaultModelSelection(target, ThinkingLevel.Off);
			await validation.promise;
			const image = { type: "image" as const, data: "cancelled-image", mimeType: "image/png" };
			const draftImage = { ...image, data: "newer-image" };
			const input = createSubmission({ text: `${sentinel} [image 3] source="/tmp/[image 3].png"`, images: [image] });
			const mode = {
				markPendingSubmissionStarted: () => true,
				finishPendingSubmission: vi.fn(),
				showError: h.ctx.showError,
				checkShutdownRequested: async () => {},
				waitForAgentEnd: () => ({ promise: Promise.withResolvers<void>().promise, dispose: () => {} }),
				handleRefusedSessionTurn: (error: unknown, submitted: SubmittedUserInput) =>
					InteractiveMode.prototype.handleRefusedSessionTurn.call(
						h.ctx as unknown as InteractiveMode,
						error,
						submitted,
					),
			};
			h.ctx.rebuildChatFromMessages = vi.fn();
			Object.assign(h.ctx, { updateEditorChrome: vi.fn() });
			h.spies.hasPendingSubmission.mockReturnValue(true);
			h.ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
			const sending = submitInteractiveInput(mode, h.live, input);
			h.editor.setText(newerImage ? "newer draft [image 1]" : "newer draft");
			h.ctx.pendingImages = newerImage ? [draftImage] : [];
			try {
				h.editor.onEscape?.();
				await sending;
				const restored = h.editor.getText();
				expect(restored).toBe(
					`${sentinel} [image 1] source="/tmp/[image 3].png"\n\n${newerImage ? "newer draft [image 2]" : "newer draft"}`,
				);
				expect(h.ctx.pendingImages).toHaveLength(newerImage ? 2 : 1);
				const attachments = imageReferenceNumbers(restored).map(slot => h.ctx.pendingImages[slot - 1]);
				expect(attachments).toEqual(newerImage ? [image, draftImage] : [image]);
				expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
			} finally {
				release.resolve();
				await selection;
				await sending;
			}
			expect(
				h.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel)),
			).toBe(false);
		});
	}

	it("refreshes the pending bar while a compaction retry waits for selection", async () => {
		const h = await start();
		h.ctx.compactionQueuedMessages = [{ text: sentinel, mode: "steer" }];
		const flushing = new UiHelpers(h.ctx).flushCompactionQueue({ willRetry: true });
		await h.submitted.promise;
		try {
			expect(h.ctx.pendingMessagesContainer.render(160).join("\n")).toContain(
				`Waiting for model switch: ${sentinel}`,
			);
			h.live.clearQueue();
			expect(h.ctx.pendingMessagesContainer.render(160).join("\n")).not.toContain(sentinel);
		} finally {
			h.releaseTool.resolve();
			await Promise.all([flushing, h.first, h.selection]);
		}
	});

	it("withdrawal remaps both images around edited source text without rebinding the newer draft", async () => {
		const h = await start();
		const draft = { type: "image" as const, data: "draft", mimeType: "image/png" };
		const first = { ...draft, data: "first" };
		const second = { ...draft, data: "second" };
		const sending = h.live.prompt('[image 1] source=edited and [image 2]\n[image 1] source="/tmp/[image 2].png"', {
			images: [first, second],
			streamingBehavior: "followUp",
		});
		h.ctx.pendingImages = [draft];
		h.editor.setText("draft [image 1] [image 3]");
		expect(h.controller.restoreLatestQueuedMessageToEditor()).toBe(1);
		h.releaseTool.resolve();
		await Promise.all([sending, h.first, h.selection]);
		expect(h.editor.getText()).toBe(
			'[image 2] source=edited and [image 4]\n[image 2] source="/tmp/[image 2].png"\n\ndraft [image 1] [image 3]',
		);
		expect(h.ctx.pendingImages.slice(0, 2)).toEqual([draft, first]);
		expect(h.ctx.pendingImages[2]).toBeUndefined();
		expect(h.ctx.pendingImages[3]).toEqual(second);
	});

	it("withdrawal leaves unresolved draft references empty and ignores numbers inside source paths", async () => {
		const h = await start();
		const image = { type: "image" as const, data: "withdrawn", mimeType: "image/png" };
		const sending = h.live.prompt('note [image 1] source="/tmp/[image 1].png"', {
			images: [image],
			streamingBehavior: "followUp",
		});
		const draft = 'draft [image 1] source="/tmp/[image 2].png" [image 1]';
		h.editor.setText(draft);
		expect(h.controller.restoreLatestQueuedMessageToEditor()).toBe(1);
		h.releaseTool.resolve();
		await Promise.all([sending, h.first, h.selection]);
		expect(h.editor.getText()).toBe(`note [image 2] source="/tmp/[image 1].png"\n\n${draft}`);
		expect(h.ctx.pendingImages[0]).toBeUndefined();
		expect(h.ctx.pendingImages[1]).toEqual(image);
	});

	it("bulk restoration skips missing slots in the supplied draft even on later image-only rows", async () => {
		const h = await start();
		const draft = { type: "image" as const, data: "draft", mimeType: "image/png" };
		const steer = { ...draft, data: "steer" };
		const follow = { ...draft, data: "follow" };
		const first = h.live.prompt("", { images: [follow], streamingBehavior: "followUp" });
		const second = h.live.prompt("note [image 1]", { images: [steer], streamingBehavior: "steer" });
		h.ctx.pendingImages = [draft];
		const currentText = "draft [image 1] [image 3] [image 9999999999]";
		expect(h.controller.restoreQueuedMessagesToEditor({ currentText })).toBe(2);
		h.releaseTool.resolve();
		await Promise.all([first, second, h.first, h.selection]);
		expect(h.editor.getText()).toBe(`note [image 2]\n\n[image 4]\n\n${currentText}`);
		expect(h.ctx.pendingImages).toHaveLength(4);
		expect(h.ctx.pendingImages.slice(0, 2)).toEqual([draft, steer]);
		expect(h.ctx.pendingImages[2]).toBeUndefined();
		expect(h.ctx.pendingImages[3]).toEqual(follow);
	});

	it("bulk restoration keeps identical pending rows and the newer draft bound to their own images", async () => {
		const h = await start();
		const draft = { type: "image" as const, data: "draft", mimeType: "image/png" };
		const steer = { ...draft, data: "steer" };
		const follow = { ...draft, data: "follow" };
		const text = "note [image 1]";
		const first = h.live.prompt(text, { images: [follow], streamingBehavior: "followUp" });
		const second = h.live.prompt(text, { images: [steer], streamingBehavior: "steer" });
		h.editor.setText("draft [image 1]");
		h.ctx.pendingImages = [draft];
		expect(h.controller.restoreQueuedMessagesToEditor()).toBe(2);
		h.releaseTool.resolve();
		await Promise.all([first, second, h.first, h.selection]);
		expect(h.editor.getText()).toBe("note [image 2]\n\nnote [image 3]\n\ndraft [image 1]");
		expect(h.ctx.pendingImages).toEqual([draft, steer, follow]);
		expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
	});

	it("Esc restores a fence-waiting submission alongside a newer draft (path B)", async () => {
		const h = await start();
		const sending = h.submit();
		await h.submitted.promise;
		h.editor.setText("newer draft");
		h.editor.onEscape?.();
		await sending;
		expect(h.editor.getText()).toContain(sentinel);
		expect(h.editor.getText()).toContain("newer draft");
		expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
		expect(h.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel))).toBe(
			false,
		);
	});

	for (const imageOnly of [true, false]) {
		for (const latest of [true, false]) {
			it(`restores ${imageOnly ? "image-only" : "text and image"} pending input with newer attachments via ${latest ? "latest" : "selected"} dequeue`, async () => {
				const h = await start();
				const image = { type: "image" as const, data: "withdrawn-image", mimeType: "image/png" };
				const newer = { ...image, data: "newer-image" };
				const text = imageOnly ? "" : "queued note [image 1]";
				const sending = h.live.prompt(text, { images: [image], streamingBehavior: "followUp" });
				expect(h.live.getQueuedMessageEntries()[0]).not.toHaveProperty("images");
				h.editor.setText("newer draft [image 1]");
				h.ctx.pendingImages = [newer];
				if (latest) expect(h.controller.restoreLatestQueuedMessageToEditor()).toBe(1);
				else h.controller.handleDequeue();
				await sending;
				expect(h.editor.getText()).toBe(
					`${imageOnly ? "[image 2]" : "queued note [image 2]"}\n\nnewer draft [image 1]`,
				);
				expect(h.ctx.pendingImages).toEqual([newer, image]);
				expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
				h.releaseTool.resolve();
				await h.first;
				await h.selection;
				expect(JSON.stringify(h.agent.state.messages)).not.toContain("withdrawn-image");
				await h.controller.handleFollowUp();
				const admitted = h.agent.state.messages.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes("withdrawn-image"),
				);
				expect(admitted).toHaveLength(1);
				expect(JSON.stringify(admitted)).toContain("newer-image");
				expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
			});
		}
	}

	it("dequeues a fence-waiting item for editing without delivering or restoring a second copy", async () => {
		const h = await start();
		const sending = h.submit();
		await h.submitted.promise;
		h.controller.handleDequeue();
		h.releaseTool.resolve();
		await sending;
		await h.selection;
		expect(h.editor.getText()).toBe(sentinel);
		expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
		expect(h.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel))).toBe(
			false,
		);
	});

	it("dispatches only the edited content once after dequeuing a Preparing follow-up", async () => {
		const h = await start("queue", true);
		const sending = h.submit();
		await h.submitted.promise;
		h.releaseTool.resolve();
		await h.preflightEntered.promise;
		try {
			expect(h.live.getQueuedMessageEntries()).toEqual([
				expect.objectContaining({ label: "Preparing", text: sentinel }),
			]);
			h.controller.handleDequeue();
			expect(h.editor.getText()).toBe(sentinel);
			h.editor.setText(`${sentinel} edited`);
		} finally {
			h.releasePreflight.resolve();
			await sending;
		}
		expect(h.editor.getText()).toBe(`${sentinel} edited`);
		await h.controller.handleFollowUp();
		expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
		const delivered = h.agent.state.messages.filter(
			m => m.role === "user" && JSON.stringify(m.content).includes(sentinel),
		);
		expect(delivered).toHaveLength(1);
		expect(JSON.stringify(delivered[0])).toContain(`${sentinel} edited`);
	});

	it("preflight cancellation preserves both the submitted image and a newer draft attachment", async () => {
		const h = await start("queue", true);
		const submitted = { type: "image" as const, data: "submitted", mimeType: "image/png" };
		const draft = { ...submitted, data: "draft" };
		h.ctx.pendingImages = [submitted];
		const sending = h.submit(`${sentinel} [image 1]`);
		await h.submitted.promise;
		h.releaseTool.resolve();
		await h.preflightEntered.promise;
		h.editor.setText("draft [image 1]");
		h.ctx.pendingImages = [draft];
		// Interrupt without withdrawing the row: the submitting controller owns handback.
		await h.live.abort({ cause: "user_interrupt" });
		await sending;
		expect(h.editor.getText()).toBe(`${sentinel} [image 2]\n\ndraft [image 1]`);
		expect(h.ctx.pendingImages).toEqual([draft, submitted]);
	});

	it("Esc behind the busy indicator restores the pending item only once with a notice", async () => {
		const h = await start("queue", true);
		const sending = h.submit();
		await h.submitted.promise;
		h.releaseTool.resolve();
		await h.preflightEntered.promise;
		h.ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		h.editor.setText("newer draft");
		h.editor.onEscape?.();
		await sending;
		expect(h.editor.getText()).toBe(`${sentinel}\n\nnewer draft`);
		expect(h.spies.showStatus).toHaveBeenCalledWith("Restored unsent queued messages to the editor");
		expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
	});

	it("callback-free local preflight cancellation rejects instead of reporting acceptance", async () => {
		const h = await start("queue", true);
		h.releaseTool.resolve();
		await h.first;
		await h.selection;
		const result = h.live.prompt(sentinel).then(
			() => undefined,
			error => error,
		);
		await h.preflightEntered.promise;
		await h.live.abort({ cause: "user_interrupt" });
		expect(await result).toMatchObject({ name: "PromptPreflightCancelledError", code: "busy" });
		expect(h.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel))).toBe(
			false,
		);
	});

	for (const cancel of ["Esc", "newSession"] as const) {
		it(`${cancel} restores a successor cancelled during preflight and shows a notice (path C)`, async () => {
			const h = await start("queue", true);
			const sending = h.submit();
			await h.submitted.promise;
			h.releaseTool.resolve();
			await h.preflightEntered.promise;
			expect(h.live.model?.id).toBe(h.target.id);
			if (cancel === "Esc") h.editor.onEscape?.();
			else await h.live.newSession();
			await sending;
			expect(h.editor.getText()).toBe(sentinel);
			expect(h.live.getQueuedMessageEntries()).toHaveLength(0);
			expect(
				h.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes(sentinel)),
			).toBe(false);
			expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("cancelled before execution"));
		});
	}

	for (const text of [".", "c"]) {
		it(`reports busy '${text}' instead of silently consuming it`, async () => {
			const h = await start();
			await h.submit(text);
			expect(h.spies.showStatus).toHaveBeenCalledWith(expect.stringContaining("already running"));
		});
	}
});

describe("InputController escape behavior", () => {
	it("prefers canceling a pending optimistic submission before aborting the session", async () => {
		const { ctx, editor, spies } = createContext();
		const submission = createSubmission({ text: "hello" });
		spies.startPendingSubmission.mockReturnValue(submission);
		spies.cancelPendingSubmission.mockReturnValue(true);
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		controller.setupEditorSubmitHandler();
		await editor.onSubmit?.("hello");

		expect(spies.startPendingSubmission.mock.calls[0]?.[0]).toEqual({ text: "hello", images: undefined });
		expect(spies.startPendingSubmission.mock.calls[0]?.[1]).toEqual({ ownsComposer: true, editor: ctx.editor });
		expect(spies.onInputCallback).toHaveBeenCalledWith(submission);

		editor.onEscape?.();
		expect(spies.cancelPendingSubmission).toHaveBeenCalledTimes(1);
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("interrupts a live subagent await through Esc without cancelling the child", async () => {
		const { ctx, editor } = createContext();
		const manager = new AsyncJobManager({ onJobComplete: async () => {}, retentionMs: 10_000 });
		AsyncJobManager.setInstance(manager);
		const child = Promise.withResolvers<string>();
		const childJobId = manager.register("task", "live child", async () => child.promise, {
			id: "job-input-controller-live-await",
			ownerId: "0-Main",
			metadata: { subagent: { id: "0-InputEsc", agent: "executor", agentSource: "bundled" } },
		});
		const parentAbort = new AbortController();
		(ctx.session as { isStreaming: boolean; abort: () => Promise<void> }).isStreaming = true;
		(ctx.session as { isStreaming: boolean; abort: () => Promise<void> }).abort = vi.fn(async () => {
			parentAbort.abort();
		});
		const tool = new SubagentTool({
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getAgentId: () => "0-Main",
		} as ToolSession);
		const awaiting = tool.execute(
			"input-controller-live-await",
			{ action: "await", ids: ["0-InputEsc"], timeout_ms: 10_000 },
			parentAbort.signal,
		);
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();

		editor.onEscape?.();
		const receipt = await awaiting;

		expect(receipt.details?.interrupted).toBe(true);
		expect(receipt.details?.awaitOutcome).toBe("interrupted");
		expect(receipt.details?.subagents[0]?.status).toBe("running");
		expect(manager.getJob(childJobId)?.status).toBe("running");
		child.resolve("completed after Esc");
		await manager.getJob(childJobId)?.promise;
		await manager.dispose({ timeoutMs: 100 });
		AsyncJobManager.resetForTests();
	});

	it("a /drop or /clear refused for a held session shows the holder sentence, typed or from the palette", async () => {
		const refusal = new SessionHeldError("held-session-4", { surface: "terminal", pid: 4545 });
		// The error's message is the machine code; a person reads the operator sentence.
		expect(refusal.message).not.toBe(refusal.operatorMessage);
		const { ctx, editor } = createContext();
		const shown: string[] = [];
		const refuse = async () => {
			throw refusal;
		};
		let overlay: { handleInput(data: string): void } | undefined;
		Object.assign(ctx, {
			showError: (message: string) => shown.push(message),
			handleDropCommand: refuse,
			handleContextClearCommand: refuse,
			getSlashCommands: () => [
				{ name: "drop", description: "Drop" },
				{ name: "clear", description: "Clear" },
			],
		});
		Object.assign(ctx.ui, {
			showOverlay: (component: { handleInput(data: string): void }) => {
				overlay = component;
				return { hide: () => {} };
			},
			setFocus: () => {},
		});
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		for (const command of ["/drop", "/clear"]) {
			editor.setText(command);
			await editor.onSubmit?.(command);
		}
		expect(shown).toEqual([refusal.operatorMessage, refusal.operatorMessage]);

		// The palette overlay's selection is not awaited by anyone: its refusal is reported the same way.
		controller.openCommandPalette();
		for (const key of "/drop") overlay?.handleInput(key);
		overlay?.handleInput("\n");
		const refused = () => shown.filter(message => message === refusal.operatorMessage).length;
		for (let turn = 0; turn < 10 && refused() < 3; turn++) await Bun.sleep(1);
		// (This harness leaves some palette actions' availability probes failing; those report too.)
		expect(refused()).toBe(3);
		expect(shown).not.toContain(refusal.message);
	});

	it("runs /btw as a builtin side request instead of steering the active stream", async () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupEditorSubmitHandler();
		editor.setText("/btw why is it doing that?");
		await editor.onSubmit?.("/btw why is it doing that?");

		expect(spies.handleBtwCommand).toHaveBeenCalledWith("why is it doing that?");
		expect(spies.prompt).not.toHaveBeenCalled();
		expect(editor.addToHistory).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("");
	});

	it("falls back to aborting the active session when no pending optimistic submission exists", () => {
		const { ctx, editor, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.cancelPendingSubmission).toHaveBeenCalledTimes(1);
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledTimes(1);
	});

	it("prefers aborting bash before aborting an overlapping stream", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; isBashRunning: boolean }).isStreaming = true;
		(ctx.session as { isStreaming: boolean; isBashRunning: boolean }).isBashRunning = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abortBash).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("prefers aborting python before aborting an overlapping stream", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; isEvalRunning: boolean }).isStreaming = true;
		(ctx.session as { isStreaming: boolean; isEvalRunning: boolean }).isEvalRunning = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abortEval).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("dismisses an active /btw panel before aborting the main stream", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		spies.hasActiveBtw.mockReturnValue(true);
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.handleBtwEscape).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("dismisses an active /btw panel before canceling a pending optimistic submission", () => {
		const { ctx, editor, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		spies.hasActiveBtw.mockReturnValue(true);
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.handleBtwEscape).toHaveBeenCalledTimes(1);
		expect(spies.cancelPendingSubmission).not.toHaveBeenCalled();
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("dismisses an active /btw panel before aborting bash", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isBashRunning: boolean }).isBashRunning = true;
		spies.hasActiveBtw.mockReturnValue(true);
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.handleBtwEscape).toHaveBeenCalledTimes(1);
		expect(spies.abortBash).not.toHaveBeenCalled();
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("aborts streaming even when the working loader is no longer present", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.cancelPendingSubmission).not.toHaveBeenCalled();
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(spies.abort).toHaveBeenCalledTimes(1);
	});
	it("keeps aborting a started submission that is still inside prompt preflight (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		// markPendingSubmissionAlready flipped `started`, so cancelPendingSubmission
		// returns false, and session.prompt() has not flipped isStreaming yet (it is
		// still awaiting its startup barrier/selection fence). The submission is
		// still pending, so Esc must abort it — not stop the loader as stale and let
		// the prompt begin later despite the user's cancellation.
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		spies.hasPendingSubmission.mockReturnValue(true);
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.stopLoadingAnimation).not.toHaveBeenCalled();
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
	});
	it("clears a stale working loader instead of swallowing Esc after work completed (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		// Completed work: the turn settled (not streaming/compacting, nothing
		// queued) but the busy indicator never unmounted. Esc must stop the
		// stale loader, fall through to idle semantics, and never abort.
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		editor.setText("draft message");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.stopLoadingAnimation).toHaveBeenCalledTimes(1);
		expect(ctx.loadingAnimation).toBeUndefined();
		expect(spies.abort).not.toHaveBeenCalled();
		expect(spies.clearQueue).not.toHaveBeenCalled();
		// Fall-through is the idle draft-clear gesture, not a silent no-op.
		expect(spies.showStatus).toHaveBeenCalledWith("press Esc again to clear");
		expect(editor.getText()).toBe("draft message");

		// The second press now lands on an idle composer and clears the draft.
		editor.onEscape?.();
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});

	it("keeps duplicate queued rows and repeated image references distinct on maintenance Escape", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isCompacting: boolean }).isCompacting = true;
		const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });
		const newer = image("bmV3");
		ctx.pendingImages = [newer];
		editor.setText("draft [image 1]");
		const row = "inspect [image 5] [image 2] [image 5]";
		const first = [image("YQ=="), image("Yg==")];
		const second = [image("Yw=="), image("ZA==")];
		spies.clearQueue.mockImplementation((removed: NonNullable<Parameters<typeof ctx.session.clearQueue>[0]>) => {
			removed("steer", 1, first);
			removed("followUp", 0, second);
			return { steering: ["plain", row], followUp: [row] };
		});
		new InputController(ctx).setupKeyHandlers();
		editor.onEscape?.();
		expect(editor.getText()).toBe(
			"plain\n\ninspect [image 2] [image 3] [image 2]\n\ninspect [image 4] [image 5] [image 4]\n\ndraft [image 1]",
		);
		expect(ctx.pendingImages).toEqual([newer, ...first, ...second]);
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
	});

	it("still restores queued work behind a loader after the turn ended (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		setQueueCounts(ctx, { steering: 2 });
		spies.clearQueue.mockReturnValue({ steering: ["queued steer"], followUp: [] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.stopLoadingAnimation).not.toHaveBeenCalled();
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("queued steer");
	});

	it("restores a follow-up-only queue behind a loader after the turn ended (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		// Follow-up entries are drainable too: `clearQueue()` returns them, so the
		// loader is real work and Esc must restore + abort rather than stop it.
		setQueueCounts(ctx, { followUp: 1 });
		spies.clearQueue.mockReturnValue({ steering: [], followUp: ["queued follow-up"] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.stopLoadingAnimation).not.toHaveBeenCalled();
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("queued follow-up");
	});

	it("restores a compaction-only queue behind a loader after the turn ended (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		// Compaction queues live on the controller context, not the session, and are
		// drained by the same handler, so they also keep the loader classified live.
		ctx.compactionQueuedMessages = [{ text: "queued during compaction", mode: "followUp" }];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.stopLoadingAnimation).not.toHaveBeenCalled();
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("queued during compaction");
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	it("recovers Esc behind a stale loader when only hidden next-turn context is queued (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		// A `todo_write` failure during the turn queued a hidden reminder with
		// `deliverAs: "nextTurn"` and no `triggerTurn`, so it deliberately survives
		// turn completion and the aggregate `queuedMessageCount` stays nonzero
		// forever. The restore/clear handlers never drain it, so gating on the
		// aggregate made every press a no-op abort and locked the user out.
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		setQueueCounts(ctx, { nextTurn: 1 });
		editor.setText("draft message");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.stopLoadingAnimation).toHaveBeenCalledTimes(1);
		expect(ctx.loadingAnimation).toBeUndefined();
		expect(spies.abort).not.toHaveBeenCalled();
		// The hidden entry is neither delivered nor cleared by recovery.
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(ctx.session.pendingMessageCounts.nextTurn).toBe(1);
		expect(spies.showStatus).toHaveBeenCalledWith("press Esc again to clear");
		expect(editor.getText()).toBe("draft message");

		editor.onEscape?.();
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
		expect(ctx.session.pendingMessageCounts.nextTurn).toBe(1);
	});

	it("releases Ctrl+C to the editor behind a stale loader with hidden next-turn context (#4741)", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		setQueueCounts(ctx, { nextTurn: 1 });
		editor.setText("draft message");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		const first = inputListeners[0]?.("\x03");

		expect(first).toBeUndefined();
		expect(spies.stopLoadingAnimation).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
		expect(spies.clearQueue).not.toHaveBeenCalled();
		if (!first?.consume) editor.onClear?.();
		expect(editor.getText()).toBe("");
		expect(ctx.session.pendingMessageCounts.nextTurn).toBe(1);
	});

	it("still aborts a drainable queue that coexists with hidden next-turn context (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		// Concurrent queues: a visible steer plus hidden context. The visible entry
		// is drainable, so this is live work — recovery must not reclassify it.
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		setQueueCounts(ctx, { steering: 1, nextTurn: 2 });
		spies.clearQueue.mockReturnValue({ steering: ["queued steer"], followUp: [] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.stopLoadingAnimation).not.toHaveBeenCalled();
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("queued steer");
		// Aborting drainable work leaves the hidden queue untouched.
		expect(ctx.session.pendingMessageCounts.nextTurn).toBe(2);
	});

	it("keeps aborting a retrying session behind a loader with hidden next-turn context (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		// Retry keeps the loader mounted with no drainable queue; the streaming
		// flag is what marks it live, and hidden context must not change that.
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		setQueueCounts(ctx, { nextTurn: 1 });
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.stopLoadingAnimation).not.toHaveBeenCalled();
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(ctx.session.pendingMessageCounts.nextTurn).toBe(1);
	});

	it("clears the stale loader through the global Ctrl+C listener after work completed (#4741)", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		editor.setText("draft message");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		const first = inputListeners[0]?.("\x03");
		// The listener stopped the stale loader and released the clear key to the
		// editor, whose idle clear path empties the composer instead of a no-op abort.
		expect(first).toBeUndefined();
		expect(spies.stopLoadingAnimation).toHaveBeenCalledTimes(1);
		expect(ctx.loadingAnimation).toBeUndefined();
		expect(spies.abort).not.toHaveBeenCalled();
		if (!first?.consume) editor.onClear?.();
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});
	it("restores the empty-editor double-Esc gesture behind a stale loader after work completed (#4741)", () => {
		const { ctx, editor, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		// One controlled clock across both presses: the first Esc must arm the real
		// timing window itself. Overwriting `lastEscapeTime` by hand would pass even
		// if the recovered press never reached the empty-editor branch at all.
		const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
		try {
			editor.onEscape?.();

			expect(spies.stopLoadingAnimation).toHaveBeenCalledTimes(1);
			expect(spies.abort).not.toHaveBeenCalled();
			// Armed by the recovered press, not by the test.
			expect(ctx.lastEscapeTime).toBe(10_000);
			expect(ctx.showTreeSelector).not.toHaveBeenCalled();

			// Second press inside the window reaches the idle double-Esc action.
			now.mockReturnValue(10_100);
			editor.onEscape?.();
		} finally {
			now.mockRestore();
		}
		expect(ctx.showTreeSelector).toHaveBeenCalledTimes(1);
	});

	for (const processFlag of ["isBashRunning", "isEvalRunning"] as const) {
		it(`returns queued input without interrupting a standalone command (${processFlag})`, () => {
			const { ctx, editor, spies } = createContext();
			Object.assign(ctx.session, { isCompacting: true, [processFlag]: true });
			const onUserInterrupt = vi.fn();
			Object.assign(ctx, { goalModeController: { onUserInterrupt } });
			ctx.compactionQueuedMessages = [{ text: "queued", mode: "followUp" }];
			new InputController(ctx).setupKeyHandlers();
			editor.setText("draft");
			editor.onEscape?.();

			expect(onUserInterrupt).toHaveBeenCalledTimes(1);
			expect(spies.abortCompaction).toHaveBeenCalledTimes(1);
			expect(spies.abort).not.toHaveBeenCalled();
			expect(spies.abortBash).not.toHaveBeenCalled();
			expect(spies.abortEval).not.toHaveBeenCalled();
			expect(ctx.compactionQueuedMessages).toHaveLength(0);
			expect(editor.getText()).toBe("queued\n\ndraft");
		});
	}

	it("cancels compaction even when the composer contains a draft", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isCompacting: boolean }).isCompacting = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft while compacting");
		editor.onEscape?.();

		expect(spies.abortCompaction).not.toHaveBeenCalled();
		expect(spies.abortHandoff).not.toHaveBeenCalled();
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft while compacting");
	});

	it("cancels manual handoff even when the composer contains a draft", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isGeneratingHandoff: boolean }).isGeneratingHandoff = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft while handing off");
		editor.onEscape?.();

		expect(spies.abortHandoff).toHaveBeenCalledTimes(1);
		expect(spies.abortCompaction).not.toHaveBeenCalled();
		expect(spies.abort).not.toHaveBeenCalled();
		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft while handing off");
	});

	it("cancels auto-handoff through the full user interrupt", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isCompacting: boolean; isGeneratingHandoff: boolean }).isCompacting = true;
		(ctx.session as { isGeneratingHandoff: boolean }).isGeneratingHandoff = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
		expect(spies.abortCompaction).not.toHaveBeenCalled();
		expect(spies.abortHandoff).not.toHaveBeenCalled();
	});

	it("cancels retry backoff with one Esc without clearing the draft", () => {
		const { ctx, editor, spies } = createContext();
		ctx.retryLoader = {} as InteractiveModeContext["retryLoader"];
		(ctx.session as { isRetrying: boolean }).isRetrying = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft during retry");
		editor.onEscape?.();

		expect(spies.retryNow).not.toHaveBeenCalled();
		expect(spies.abortRetry).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft during retry");
	});

	it("clears a draft with Ctrl+C during retry backoff before the next press cancels the retry", () => {
		const clock = createFakeClock();
		const { ctx, editor, inputListeners, spies } = createContext();
		ctx.retryLoader = {} as InteractiveModeContext["retryLoader"];
		(ctx.session as { isRetrying: boolean }).isRetrying = true;
		const controller = new InputController(ctx, { now: clock.now });

		controller.setupKeyHandlers();
		editor.setText("draft during retry");
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
		expect(spies.abortRetry).not.toHaveBeenCalled();
		expect(spies.abort).not.toHaveBeenCalled();

		clock.advance(750);
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abortRetry).toHaveBeenCalledTimes(1);
	});

	for (const retryLoaderMounted of [true, false]) {
		for (const processFlag of ["isBashRunning", "isEvalRunning"] as const) {
			it(`cancels a live retry request on Esc without taking over an independent ${processFlag} (${retryLoaderMounted ? "loader mounted" : "loader cleared"})`, () => {
				const { ctx, editor, spies } = createContext();
				Object.assign(ctx.session, {
					isRetrying: true,
					isStreaming: true,
					[processFlag]: true,
				});
				if (retryLoaderMounted) ctx.retryLoader = {} as InteractiveModeContext["retryLoader"];
				const controller = new InputController(ctx);

				controller.setupKeyHandlers();
				editor.setText("draft during live retry");
				editor.onEscape?.();

				expect(spies.abort).toHaveBeenCalledTimes(1);
				expect(spies.abort).toHaveBeenCalledWith(
					expect.objectContaining({ cause: "user_interrupt", preserveProcesses: true }),
				);
				expect(spies.abortRetry).not.toHaveBeenCalled();
				expect(spies.abortBash).not.toHaveBeenCalled();
				expect(spies.abortEval).not.toHaveBeenCalled();
				expect(editor.getText()).toBe("draft during live retry");
			});
		}
	}

	for (const processFlag of ["isBashRunning", "isEvalRunning"] as const) {
		it(`Ctrl+C during a live retry cancels the retry and aborts an independent ${processFlag}`, () => {
			const { ctx, inputListeners, spies } = createContext();
			Object.assign(ctx.session, {
				isRetrying: true,
				isStreaming: true,
				[processFlag]: true,
			});
			const controller = new InputController(ctx);

			controller.setupKeyHandlers();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });

			expect(spies.abort).toHaveBeenCalledTimes(1);
			expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
			const abortOptions = spies.abort.mock.calls[0]?.[0] as { preserveProcesses?: boolean } | undefined;
			expect(abortOptions?.preserveProcesses).not.toBe(true);
			if (processFlag === "isBashRunning") {
				expect(spies.abortBash).toHaveBeenCalledTimes(1);
				expect(spies.abortEval).not.toHaveBeenCalled();
			} else {
				expect(spies.abortEval).toHaveBeenCalledTimes(1);
				expect(spies.abortBash).not.toHaveBeenCalled();
			}
		});
	}

	it("Ctrl+C during a retry backoff aborts active Bash and Eval work while cancelling the retry", () => {
		const { ctx, inputListeners, spies } = createContext();
		Object.assign(ctx.session, { isRetrying: true, isBashRunning: true, isEvalRunning: true });
		ctx.retryLoader = {} as InteractiveModeContext["retryLoader"];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });

		expect(spies.abortRetry).toHaveBeenCalledTimes(1);
		expect(spies.abortBash).toHaveBeenCalledTimes(1);
		expect(spies.abortEval).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("does not consume Esc when a stale retry loader has no retry lifecycle", () => {
		const { ctx, inputListeners, spies } = createContext();
		ctx.retryLoader = {} as InteractiveModeContext["retryLoader"];
		spies.abortRetry.mockReturnValue(false);
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		const result = inputListeners[0]?.("\x1b");

		expect(result).toBeUndefined();
		expect(spies.abortRetry).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("globally aborts a workflow stream while a hook dialog has focus", () => {
		const { ctx, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		ctx.hookSelector = {} as InteractiveModeContext["hookSelector"];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		const result = inputListeners[0]?.("\x1b");

		expect(result).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
	});
	it("clears only a focused draft on Ctrl+C while work runs and leaves the work untouched", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("draft message");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		const result = inputListeners[0]?.("\x03");

		expect(result).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
		expect(editor.addToHistory).not.toHaveBeenCalled();
		expect(spies.abort).not.toHaveBeenCalled();
		expect(spies.abortBash).not.toHaveBeenCalled();
		expect(spies.abortEval).not.toHaveBeenCalled();
		expect(spies.abortCompaction).not.toHaveBeenCalled();
		expect(spies.abortRetry).not.toHaveBeenCalled();
		expect(spies.retryNow).not.toHaveBeenCalled();
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(spies.cancelPendingSubmission).not.toHaveBeenCalled();
		expect(ctx.lastSigintTime).toBe(0);
	});

	it("keeps Ctrl+C as a work abort when the composer is empty", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		const result = inputListeners[0]?.("\x03");

		expect(result).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("");
	});

	it("clears pending images with no text on Ctrl+C while work runs without aborting it", () => {
		const { ctx, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		ctx.pendingImages = [{ type: "image", data: "", mimeType: "image/png" } as never];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(ctx.pendingImages).toEqual([]);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("clears a collapsed paste marker draft on Ctrl+C without aborting running work", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("[paste #1 +12 lines]");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("treats whitespace-only text as an empty composer and aborts running work on Ctrl+C", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("   \t ");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
	});

	it("clears a draft on Ctrl+C without touching queued steers and follow-ups while streaming", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		setQueueCounts(ctx, { steering: 1, followUp: 1 });
		editor.setText("draft while queue exists");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(ctx.session.pendingMessageCounts).toEqual({ steering: 1, followUp: 1, nextTurn: 0 });
	});

	it("clears a draft without cancelling a pending submission that has not started", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		spies.hasPendingSubmission.mockReturnValue(true);
		spies.cancelPendingSubmission.mockReturnValue(true);
		editor.setText("draft beside pending submission");
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(spies.cancelPendingSubmission).not.toHaveBeenCalled();
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("still cancels a pending submission on Ctrl+C when the composer is empty", () => {
		const { ctx, inputListeners, spies } = createContext();
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		spies.hasPendingSubmission.mockReturnValue(true);
		spies.cancelPendingSubmission.mockReturnValue(true);
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.cancelPendingSubmission).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	for (const state of [
		"manual compaction",
		"auto compaction loader",
		"handoff",
		"retry loader",
		"retry backoff",
		"running bash",
		"running eval",
	] as const) {
		it(`clears a draft instead of interrupting ${state}`, () => {
			const { ctx, editor, inputListeners, spies } = createContext();
			if (state === "manual compaction") (ctx.session as { isCompacting: boolean }).isCompacting = true;
			if (state === "auto compaction loader")
				ctx.autoCompactionLoader = { stop() {} } as InteractiveModeContext["autoCompactionLoader"];
			if (state === "handoff") (ctx.session as { isGeneratingHandoff: boolean }).isGeneratingHandoff = true;
			if (state === "retry loader") ctx.retryLoader = {} as InteractiveModeContext["retryLoader"];
			if (state === "retry backoff")
				(ctx.session as { isRetrying: boolean; isStreaming: boolean }).isRetrying = true;
			if (state === "running bash") (ctx.session as { isBashRunning: boolean }).isBashRunning = true;
			if (state === "running eval") (ctx.session as { isEvalRunning: boolean }).isEvalRunning = true;
			editor.setText("draft during work");
			const controller = new InputController(ctx);

			controller.setupKeyHandlers();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(editor.getText()).toBe("");
			expect(spies.abort).not.toHaveBeenCalled();
			expect(spies.abortCompaction).not.toHaveBeenCalled();
			expect(spies.abortHandoff).not.toHaveBeenCalled();
			expect(spies.abortBash).not.toHaveBeenCalled();
			expect(spies.abortEval).not.toHaveBeenCalled();
			expect(spies.abortRetry).not.toHaveBeenCalled();
			expect(spies.retryNow).not.toHaveBeenCalled();
		});
	}

	for (const mode of ["bash", "python"] as const) {
		it(`clears a ${mode}-mode draft without aborting running work`, () => {
			const { ctx, editor, inputListeners, spies } = createContext();
			(ctx.session as { isStreaming: boolean }).isStreaming = true;
			if (mode === "bash") {
				ctx.isBashMode = true;
				editor.setText("!ls -la");
			} else {
				ctx.isPythonMode = true;
				editor.setText("$1 + 1");
			}
			const controller = new InputController(ctx);

			controller.setupKeyHandlers();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(editor.getText()).toBe("");
			expect(spies.abort).not.toHaveBeenCalled();
			expect(spies.abortBash).not.toHaveBeenCalled();
			expect(spies.abortEval).not.toHaveBeenCalled();
		});
	}

	it("clears the draft on a Ctrl+C press and aborts running work on a deliberate second press without exiting", () => {
		const clock = createFakeClock();
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("draft message");
		const controller = new InputController(ctx, { now: clock.now });

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
		expect(spies.shutdown).not.toHaveBeenCalled();

		clock.advance(750);
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
		expect(spies.shutdown).not.toHaveBeenCalled();
	});

	it("does not exit when work ends between a draft-clearing press and the next Ctrl+C", async () => {
		const clock = createFakeClock();
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("draft message");
		const controller = new InputController(ctx, { now: clock.now });

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(ctx.lastSigintTime).toBe(0);

		(ctx.session as { isStreaming: boolean }).isStreaming = false;
		clock.advance(750);
		const second = inputListeners[0]?.("\x03");
		if (!second?.consume) editor.onClear?.();
		await Bun.sleep(0);
		expect(spies.shutdown).not.toHaveBeenCalled();
		expect(ctx.lastSigintTime).toBeGreaterThan(0);

		const third = inputListeners[0]?.("\x03");
		if (!third?.consume) editor.onClear?.();
		await Bun.sleep(0);
		expect(spies.shutdown).toHaveBeenCalledTimes(1);
	});

	it("keeps one physical Kitty Ctrl+C press to one action across press, repeat, and release", () => {
		setKittyProtocolActive(true);
		try {
			const { ctx, editor, inputListeners, spies } = createContext();
			(ctx.session as { isStreaming: boolean }).isStreaming = true;
			editor.setText("draft message");
			const controller = new InputController(ctx);
			controller.setupKeyHandlers();

			const press = "\x1b[99;5u";
			const repeat = "\x1b[99;5:2u";
			const release = "\x1b[99;5:3u";

			expect(inputListeners[0]?.(press)).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(editor.getText()).toBe("");
			expect(spies.abort).not.toHaveBeenCalled();
			for (const followUpEvent of [repeat, release, repeat]) {
				const result = inputListeners[0]?.(followUpEvent);
				if (!result?.consume && followUpEvent !== release) editor.onClear?.();
			}
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(spies.abort).not.toHaveBeenCalled();
			expect(spies.shutdown).not.toHaveBeenCalled();

			expect(inputListeners[0]?.(press)).toEqual({ consume: true });
			expect(spies.abort).toHaveBeenCalledTimes(1);
			expect(spies.shutdown).not.toHaveBeenCalled();
		} finally {
			setKittyProtocolActive(false);
		}
	});

	it("swallows Kitty repeat events so idle Ctrl+C does not arm or trigger double-press exit", () => {
		setKittyProtocolActive(true);
		try {
			const { ctx, editor, inputListeners, spies } = createContext();
			editor.setText("draft message");
			const controller = new InputController(ctx);
			controller.setupKeyHandlers();

			const press = "\x1b[99;5u";
			const repeat = "\x1b[99;5:2u";
			const release = "\x1b[99;5:3u";
			const first = inputListeners[0]?.(press);
			if (!first?.consume) editor.onClear?.();
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(spies.shutdown).not.toHaveBeenCalled();

			const repeated = inputListeners[0]?.(repeat);
			if (!repeated?.consume) editor.onClear?.();
			expect(repeated).toEqual({ consume: true });
			expect(inputListeners[0]?.(release)).toBeUndefined();
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(spies.shutdown).not.toHaveBeenCalled();
		} finally {
			setKittyProtocolActive(false);
		}
	});

	describe("legacy Ctrl+C repeat handling", () => {
		function setup(options?: { interruptKeys?: string[]; clearKeys?: string[] }) {
			const clock = createFakeClock();
			const harness = createContext(options);
			(harness.ctx.session as { isStreaming: boolean }).isStreaming = true;
			harness.editor.setText("draft message");
			const controller = new InputController(harness.ctx, { now: clock.now });
			controller.setupKeyHandlers();
			return { ...harness, clock };
		}

		it("swallows a fast OS repeat burst and only aborts after a longer gap", () => {
			const { clock, editor, inputListeners, spies } = setup();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			for (let index = 0; index < 20; index++) {
				clock.advance(30);
				expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			}
			expect(editor.getText()).toBe("");
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(spies.abort).not.toHaveBeenCalled();
			expect(spies.shutdown).not.toHaveBeenCalled();

			clock.advance(151);
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.abort).toHaveBeenCalledTimes(1);
			expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
		});

		it("accepts a slow OS initial repeat delay and slow repeat interval as one hold", () => {
			const { clock, inputListeners, spies } = setup();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);

			clock.advance(650);
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			for (let index = 0; index < 3; index++) {
				clock.advance(140);
				expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			}
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(spies.abort).not.toHaveBeenCalled();
			expect(spies.shutdown).not.toHaveBeenCalled();
		});

		it("treats the onset and continuation bounds as exclusive new-press thresholds", () => {
			const onset = setup();
			expect(onset.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			onset.clock.advance(699);
			expect(onset.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			onset.clock.advance(149);
			expect(onset.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(onset.spies.abort).not.toHaveBeenCalled();

			const onsetAtBoundary = setup();
			expect(onsetAtBoundary.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			onsetAtBoundary.clock.advance(700);
			expect(onsetAtBoundary.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(onsetAtBoundary.spies.abort).toHaveBeenCalledTimes(1);

			const continuationAtBoundary = setup();
			expect(continuationAtBoundary.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			continuationAtBoundary.clock.advance(30);
			expect(continuationAtBoundary.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			continuationAtBoundary.clock.advance(150);
			expect(continuationAtBoundary.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(continuationAtBoundary.spies.abort).toHaveBeenCalledTimes(1);
		});

		it("aborts on a deliberate second press after the onset window", () => {
			const { clock, inputListeners, spies } = setup();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(spies.abort).not.toHaveBeenCalled();

			clock.advance(750);
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(spies.abort).toHaveBeenCalledTimes(1);
			expect(spies.shutdown).not.toHaveBeenCalled();
		});

		it("does not roll the onset window so repeated deliberate presses reach the abort", () => {
			const { clock, inputListeners, spies } = setup();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);

			clock.advance(400);
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.abort).not.toHaveBeenCalled();

			clock.advance(400);
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.abort).toHaveBeenCalledTimes(1);
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		});

		it("swallows a hammered legacy hold without aborting", () => {
			const { clock, inputListeners, spies } = setup();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			for (let index = 0; index < 200; index++) {
				clock.advance(10);
				expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			}
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(spies.abort).not.toHaveBeenCalled();
			expect(spies.shutdown).not.toHaveBeenCalled();
		});

		it("ends the hold when an unbound key is typed so the next press clears the new draft", () => {
			const { clock, editor, inputListeners, spies } = setup();
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			// `x` is not bound to any default action, so hasAnyMatch returns false
			// and the earlier fast path must not keep the legacy hold armed.
			expect(inputListeners[0]?.("x")).toBeUndefined();
			editor.setText("x");
			clock.advance(20);
			expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(editor.getText()).toBe("");
			expect(spies.clearEditor).toHaveBeenCalledTimes(2);
			expect(spies.abort).not.toHaveBeenCalled();
		});

		it("ends the hold when new text is typed or a different key is pressed", () => {
			const typing = setup();
			expect(typing.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(typing.inputListeners[0]?.("x")).toBeUndefined();
			typing.editor.setText("x");
			typing.clock.advance(20);
			// A new press clears the newly typed draft instead of being swallowed as repeat.
			expect(typing.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(typing.spies.clearEditor).toHaveBeenCalledTimes(2);
			expect(typing.spies.abort).not.toHaveBeenCalled();

			const otherKey = setup();
			expect(otherKey.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(otherKey.inputListeners[0]?.("\t")).toBeUndefined();
			otherKey.clock.advance(20);
			expect(otherKey.inputListeners[0]?.("\x03")).toEqual({ consume: true });
			expect(otherKey.spies.abort).toHaveBeenCalledTimes(1);
			expect(otherKey.spies.clearEditor).toHaveBeenCalledTimes(1);
		});

		it("does not arm the legacy hold when Kitty key metadata is active", () => {
			setKittyProtocolActive(true);
			try {
				const { inputListeners, spies } = setup();
				const press = "\x1b[99;5u";
				expect(inputListeners[0]?.(press)).toEqual({ consume: true });
				expect(inputListeners[0]?.(press)).toEqual({ consume: true });
				expect(spies.clearEditor).toHaveBeenCalledTimes(1);
				expect(spies.abort).toHaveBeenCalledTimes(1);
			} finally {
				setKittyProtocolActive(false);
			}
		});

		it("keeps the legacy hold policy under Windows Terminal style input", () => {
			const saved = {
				WT_SESSION: process.env.WT_SESSION,
				SSH_CONNECTION: process.env.SSH_CONNECTION,
				SSH_CLIENT: process.env.SSH_CLIENT,
				SSH_TTY: process.env.SSH_TTY,
			};
			process.env.WT_SESSION = "gjc-test";
			delete process.env.SSH_CONNECTION;
			delete process.env.SSH_CLIENT;
			delete process.env.SSH_TTY;
			try {
				const { clock, inputListeners, spies } = setup();
				expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
				clock.advance(45);
				expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
				clock.advance(45);
				expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
				expect(spies.abort).not.toHaveBeenCalled();
				clock.advance(750);
				expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
				expect(spies.abort).toHaveBeenCalledTimes(1);
			} finally {
				for (const [key, value] of Object.entries(saved)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}
		});
	});

	it("clears a draft on remapped and multiple clear bindings while work runs", () => {
		const clock = createFakeClock();
		const { ctx, editor, inputListeners, spies } = createContext({ clearKeys: ["ctrl+x", "ctrl+c"] });
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("draft message");
		const controller = new InputController(ctx, { now: clock.now });

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x18")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
		editor.setText("second draft");
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(2);
		expect(spies.abort).not.toHaveBeenCalled();
		clock.advance(750);
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
	});

	it("gives a key bound to both app.clear and app.interrupt clear precedence over the draft and work", () => {
		const clock = createFakeClock();
		const { ctx, editor, inputListeners, spies } = createContext({
			interruptKeys: ["escape", "ctrl+c"],
			clearKeys: ["ctrl+c"],
		});
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("draft message");
		const controller = new InputController(ctx, { now: clock.now });

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
		clock.advance(750);
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
	});

	it("does not clear a hidden draft when focus is outside the composer", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("hidden draft");
		spies.getFocusedComponent.mockReturnValue({ handleInput: vi.fn() });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("hidden draft");
	});

	it("clears a draft with autocomplete showing while work runs, then aborts on the next Ctrl+C", () => {
		const clock = createFakeClock();
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.setText("Inspect this #");
		editor.isShowingAutocomplete.mockReturnValue(true);
		const controller = new InputController(ctx, { now: clock.now });

		controller.setupKeyHandlers();
		// Autocomplete belongs to the composer: clear wins over abort and leaves the draft empty.
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
		expect(spies.abort).not.toHaveBeenCalled();
		// The next press sees an empty composer and retains the work-abort path.
		clock.advance(750);
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
	});

	it("keeps BTW and inline hook input precedence over draft clearing", () => {
		const btw = createContext();
		btw.spies.hasActiveBtw.mockReturnValue(true);
		(btw.ctx.session as { isStreaming: boolean }).isStreaming = true;
		btw.editor.setText("draft behind btw");
		new InputController(btw.ctx).setupKeyHandlers();
		expect(btw.inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(btw.spies.handleBtwEscape).toHaveBeenCalledTimes(1);
		expect(btw.spies.abort).not.toHaveBeenCalled();
		expect(btw.spies.clearEditor).not.toHaveBeenCalled();

		const hook = createContext();
		(hook.ctx.session as { isStreaming: boolean }).isStreaming = true;
		hook.editor.setText("draft behind hook input");
		hook.ctx.hookSelector = { hasActiveInlineInput: () => true } as InteractiveModeContext["hookSelector"];
		new InputController(hook.ctx).setupKeyHandlers();
		expect(hook.inputListeners[0]?.("\x03")).toBeUndefined();
		expect(hook.spies.abort).not.toHaveBeenCalled();
		expect(hook.spies.clearEditor).not.toHaveBeenCalled();
		expect(hook.editor.getText()).toBe("draft behind hook input");
	});

	it("keeps Ctrl+C aborting a workflow stream while a hook dialog has focus", () => {
		const { ctx, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		ctx.hookSelector = {} as InteractiveModeContext["hookSelector"];
		spies.getFocusedComponent.mockReturnValue({ handleInput: vi.fn() });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
	});
	it("falls through to the editor for idle Ctrl+C clear and double-press shutdown", async () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft message");
		const first = inputListeners[0]?.("\x03");
		if (!first?.consume) editor.onClear?.();
		await Bun.sleep(0);
		expect(first).toBeUndefined();
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(spies.shutdown).not.toHaveBeenCalled();

		const second = inputListeners[0]?.("\x03");
		if (!second?.consume) editor.onClear?.();
		await Bun.sleep(0);
		expect(second).toBeUndefined();
		expect(spies.shutdown).toHaveBeenCalledTimes(1);
	});
	it("honors remapped and multiple clear bindings at the listener boundary", () => {
		const { ctx, inputListeners, spies } = createContext({ clearKeys: ["ctrl+x", "ctrl+c"] });
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x18")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
	});
	it("uses clear cancellation for loading, process, mode, maintenance, and retry states", () => {
		const cases = [
			{
				name: "loading",
				setup: (ctx: InteractiveModeContext) => {
					ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
					(ctx.session as { isStreaming: boolean }).isStreaming = true;
				},
				assert: (spies: ReturnType<typeof createContext>["spies"]) => expect(spies.clearQueue).toHaveBeenCalled(),
			},
			{
				name: "bash process",
				setup: (ctx: InteractiveModeContext) => {
					(ctx.session as { isBashRunning: boolean }).isBashRunning = true;
				},
				assert: (spies: ReturnType<typeof createContext>["spies"]) =>
					expect(spies.abortBash).toHaveBeenCalledTimes(1),
			},
			{
				name: "bash mode",
				setup: (ctx: InteractiveModeContext) => {
					ctx.isBashMode = true;
				},
				assert: (spies: ReturnType<typeof createContext>["spies"]) =>
					expect(spies.clearEditor).not.toHaveBeenCalled(),
			},
			{
				name: "maintenance",
				setup: (ctx: InteractiveModeContext) => {
					(ctx.session as { isCompacting: boolean }).isCompacting = true;
				},
				assert: (spies: ReturnType<typeof createContext>["spies"]) => {
					expect(spies.abort).toHaveBeenCalledTimes(1);
					expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
				},
			},
			{
				name: "retry",
				setup: (ctx: InteractiveModeContext) => {
					ctx.retryLoader = {} as InteractiveModeContext["retryLoader"];
					(ctx.session as { isRetrying: boolean }).isRetrying = true;
				},
				assert: (spies: ReturnType<typeof createContext>["spies"]) => {
					expect(spies.abortRetry).toHaveBeenCalledTimes(1);
					expect(spies.retryNow).not.toHaveBeenCalled();
				},
			},
		] as const;

		for (const testCase of cases) {
			const { ctx, inputListeners, spies } = createContext();
			testCase.setup(ctx);
			new InputController(ctx).setupKeyHandlers();
			expect(inputListeners[0]?.("\x03"), testCase.name).toEqual({ consume: true });
			testCase.assert(spies);
		}
	});
	it("preserves BTW precedence and queued-steer first/second Ctrl+C semantics", () => {
		const overlay = createContext();
		overlay.spies.hasActiveBtw.mockReturnValue(true);
		new InputController(overlay.ctx).setupKeyHandlers();
		expect(overlay.inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(overlay.spies.handleBtwEscape).toHaveBeenCalledTimes(1);
		expect(overlay.spies.abort).not.toHaveBeenCalled();

		const queued = createContext();
		(queued.ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(queued.ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		new InputController(queued.ctx).setupKeyHandlers();
		expect(queued.inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(queued.spies.abort).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));
		expect(queued.inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(queued.spies.clearQueue).toHaveBeenCalledTimes(1);
		expect(queued.spies.abort).toHaveBeenCalledTimes(2);
	});
	it("lets hook selector inline input handle Esc locally during a workflow stream", () => {
		const { ctx, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		ctx.hookSelector = {
			hasActiveInlineInput: () => true,
		} as InteractiveModeContext["hookSelector"];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		const result = inputListeners[0]?.("\x1b");

		expect(result).toBeUndefined();
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("does not globally steal draft-clearing Esc from a normal stream", () => {
		const { ctx, editor, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft message");
		const result = inputListeners[0]?.("\x1b");

		expect(result).toBeUndefined();
		expect(spies.abort).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft message");
	});

	it("silently consumes a queued steer on the first Esc instead of a loud abort", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt", silent: true }));
		expect(spies.clearQueue).not.toHaveBeenCalled();
	});

	it("consumes a queued steer on the first Esc while the streaming busy indicator is mounted", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		// Every streaming turn mounts the activity indicator, so the busy branch is
		// live for the exact case steer-on-interrupt is meant to handle.
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		(ctx.session as { drainableQueuedMessageCount: number }).drainableQueuedMessageCount = 1;
		spies.clearQueue.mockReturnValue({ steering: ["do this instead"], followUp: [] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt", silent: true }));
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("");
	});

	it("consumes a queued steer while the started submission for that turn is still pending", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		(ctx.session as { drainableQueuedMessageCount: number }).drainableQueuedMessageCount = 1;
		// The submission that started this turn is only finished in the turn-level
		// `finally`, so it stays pending for the whole stream. It has already started,
		// so `cancelPendingSubmission()` declines it.
		spies.hasPendingSubmission.mockReturnValue(true);
		spies.cancelPendingSubmission.mockReturnValue(false);
		spies.clearQueue.mockReturnValue({ steering: ["do this instead"], followUp: [] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt", silent: true }));
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("");
	});

	it("still cancels an unstarted submission before a queued steer claims the key", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		spies.hasPendingSubmission.mockReturnValue(true);
		spies.cancelPendingSubmission.mockReturnValue(true);
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.cancelPendingSubmission).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("still aborts loudly on the second Esc when the busy indicator is mounted", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		(ctx.session as { drainableQueuedMessageCount: number }).drainableQueuedMessageCount = 1;
		spies.clearQueue.mockReturnValue({ steering: ["do this instead"], followUp: [] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(2);
		expect(spies.abort.mock.calls[0]?.[0]).toMatchObject({ silent: true });
		expect(spies.abort.mock.calls[1]?.[0]?.silent).toBeUndefined();
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("do this instead");
	});

	it("preserves bash precedence over queued-steer consumption with the busy indicator mounted", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean; isBashRunning: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean; isBashRunning: boolean }).hasQueuedSteering = true;
		(ctx.session as { isBashRunning: boolean }).isBashRunning = true;
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abortBash).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("preserves python precedence over queued-steer consumption with the busy indicator mounted", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean; isEvalRunning: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean; isEvalRunning: boolean }).hasQueuedSteering = true;
		(ctx.session as { isEvalRunning: boolean }).isEvalRunning = true;
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abortEval).toHaveBeenCalledTimes(1);
		expect(spies.abort).not.toHaveBeenCalled();
	});

	it("consumes a queued steer on the first Ctrl+C while the streaming busy indicator is mounted", () => {
		const { ctx, inputListeners, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		(ctx.session as { drainableQueuedMessageCount: number }).drainableQueuedMessageCount = 1;
		spies.clearQueue.mockReturnValue({ steering: ["do this instead"], followUp: [] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();

		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt", silent: true }));
		expect(spies.clearQueue).not.toHaveBeenCalled();
	});

	it("does a real abort on the second Esc while a steer consume is still pending", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.(); // first: silent steer consume
		editor.onEscape?.(); // second: real abort, dropping the steer to the editor

		expect(spies.abort).toHaveBeenCalledTimes(2);
		expect(spies.abort.mock.calls[0]?.[0]).toMatchObject({ silent: true });
		expect(spies.abort.mock.calls[1]?.[0]?.silent).toBeUndefined();
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
	});

	it("cancels a queued steer on second Esc after silent abort cleanup goes idle", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		spies.clearQueue.mockReturnValue({ steering: ["stop after this"], followUp: [] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();
		(ctx.session as { isStreaming: boolean }).isStreaming = false;
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(2);
		expect(spies.abort.mock.calls[0]?.[0]).toMatchObject({ silent: true });
		expect(spies.abort.mock.calls[1]?.[0]?.silent).toBeUndefined();
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("stop after this");
	});

	it("treats Esc as a fresh steer consume once the continuation has started", () => {
		const { ctx, editor, emitSessionEvent, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		setQueueCounts(ctx, { followUp: 1 });
		spies.clearQueue.mockReturnValue({ steering: [], followUp: ["second steer"] });
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.(); // consumes the first steer
		emitSessionEvent({ type: "agent_start" } as AgentSessionEvent); // continuation delivering it
		editor.onEscape?.(); // the second steer is still queued: consume it too

		expect(spies.abort).toHaveBeenCalledTimes(2);
		expect(spies.abort.mock.calls[0]?.[0]).toMatchObject({ cause: "user_interrupt", silent: true });
		expect(spies.abort.mock.calls[1]?.[0]).toMatchObject({ cause: "user_interrupt", silent: true });
		expect(spies.clearQueue).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("");

		// The re-armed gesture keeps its own second-Esc cancel.
		editor.onEscape?.();
		expect(spies.abort).toHaveBeenCalledTimes(3);
		expect(spies.abort.mock.calls[2]?.[0]?.silent).toBeUndefined();
		expect(spies.clearQueue).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("second steer");
	});

	it("re-arms the first-Ctrl+C steer consume once the continuation has started", () => {
		const { ctx, inputListeners, emitSessionEvent, spies } = createContext();
		(ctx.session as { isStreaming: boolean; hasQueuedSteering: boolean }).isStreaming = true;
		(ctx.session as { hasQueuedSteering: boolean }).hasQueuedSteering = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });
		emitSessionEvent({ type: "agent_start" } as AgentSessionEvent);
		expect(inputListeners[0]?.("\x03")).toEqual({ consume: true });

		expect(spies.abort).toHaveBeenCalledTimes(2);
		expect(spies.abort.mock.calls[1]?.[0]).toMatchObject({ silent: true });
		expect(spies.clearQueue).not.toHaveBeenCalled();
	});
	it("interrupts an active stream even when the composer contains a draft", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft message");
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft message");
	});
	it("hints on a single Esc with a composed draft", () => {
		const { ctx, editor, spies } = createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft message");
		editor.onEscape?.();

		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.addToHistory).not.toHaveBeenCalled();
		expect(spies.showStatus).toHaveBeenCalledWith("press Esc again to clear");
		expect(editor.getText()).toBe("draft message");
	});
	it("clears an idle draft and saves it to prompt history on double Esc", () => {
		const { ctx, editor, spies } = createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft message");
		editor.onEscape?.();
		editor.onEscape?.();

		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.addToHistory).toHaveBeenCalledWith("draft message");
		expect(editor.getText()).toBe("");
	});
	it("opens the default tree selector on double Esc with an empty editor", () => {
		const { ctx, editor } = createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();
		editor.onEscape?.();

		expect(ctx.showTreeSelector).toHaveBeenCalledTimes(1);
		expect(ctx.showUserMessageSelector).not.toHaveBeenCalled();
	});
	it("opens the branch selector on double Esc when configured", () => {
		settings.set("doubleEscapeAction", "branch");
		const { ctx, editor } = createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();
		editor.onEscape?.();

		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(ctx.showUserMessageSelector).toHaveBeenCalledTimes(1);
	});

	it("does nothing on double Esc with an empty editor when disabled", () => {
		settings.set("doubleEscapeAction", "none");
		const { ctx, editor } = createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();
		editor.onEscape?.();

		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(ctx.showUserMessageSelector).not.toHaveBeenCalled();
	});
	it("spends Esc on dismissing a prompt suggestion before arming the empty-editor double Esc", () => {
		const { ctx, editor } = createContext();
		let active = true;
		const tryCancelOnEscape = vi.fn(() => {
			const consumed = active;
			active = false;
			return consumed;
		});
		ctx.promptSuggestion = { tryCancelOnEscape } as unknown as InteractiveModeContext["promptSuggestion"];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();
		editor.onEscape?.();
		expect(tryCancelOnEscape).toHaveBeenCalledTimes(2);
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();

		editor.onEscape?.();
		expect(ctx.showTreeSelector).toHaveBeenCalledTimes(1);
	});
	it("clears a draft on double Esc even while a hidden prompt suggestion is pending", () => {
		const { ctx, editor, spies } = createContext();
		const suggestionCtx = {
			settings: { get: (key: string) => key === "promptSuggestions" },
			shutdownRequested: false,
			compactionQueuedMessages: [],
			hasActiveBtw: () => false,
			editor: ctx.editor,
			ui: ctx.ui,
			session: {
				get isStreaming() {
					return ctx.session.isStreaming;
				},
				getLastAssistantMessage: () => ({ role: "assistant", stopReason: "stop" }),
				getQueuedMessageEntries: () => [],
				runEphemeralTurn: () => new Promise(() => {}),
			},
		} as unknown as InteractiveModeContext;
		const suggestion = new PromptSuggestionController(suggestionCtx);
		ctx.promptSuggestion = suggestion;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		suggestion.onAgentEnd("completed");
		expect(suggestion.active).toBe(true);
		editor.setText("draft message");
		editor.onEscape?.();
		editor.onEscape?.();

		expect(suggestion.active).toBe(false);
		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});
	it("interrupts a running bash command even when the composer contains a draft", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isBashRunning: boolean }).isBashRunning = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft");
		editor.onEscape?.();

		expect(spies.abortBash).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
	});
	it("interrupts a running eval even when the composer contains a draft", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isEvalRunning: boolean }).isEvalRunning = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft");
		editor.onEscape?.();

		expect(spies.abortEval).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
	});

	it("keeps Ctrl+C destructive without saving the discarded draft", () => {
		const { ctx, editor } = createContext();
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		editor.setText("discarded draft");
		editor.onClear?.();

		expect(editor.getText()).toBe("");
		expect(editor.addToHistory).not.toHaveBeenCalled();
	});

	it("clears pending images along with the composed text on double Esc", () => {
		const { ctx, editor, spies } = createContext();
		ctx.pendingImages = [{} as InteractiveModeContext["pendingImages"][number]];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("draft");
		editor.onEscape?.();
		editor.onEscape?.();

		expect(spies.clearEditor).toHaveBeenCalledTimes(1);
		expect(ctx.pendingImages).toHaveLength(0);
	});

	it("keeps aborting an active stream on a single Esc when the composer is empty", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
	});

	it("bash input mode still exits and clears on Esc without using the double-Esc clear path", () => {
		const { ctx, editor, spies } = createContext();
		ctx.isBashMode = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("!ls");
		editor.onEscape?.();

		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("");
		expect(ctx.isBashMode).toBe(false);
	});

	it("resets the draft-clear double-Esc state after 800ms", () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
		try {
			const { ctx, editor, spies } = createContext();
			const controller = new InputController(ctx);

			controller.setupKeyHandlers();
			editor.setText("draft");
			editor.onEscape?.();
			now.mockReturnValue(10_801);
			editor.onEscape?.();

			expect(spies.clearEditor).not.toHaveBeenCalled();
			expect(spies.showStatus).toHaveBeenCalledTimes(2);
			expect(editor.getText()).toBe("draft");
		} finally {
			now.mockRestore();
		}
	});
	it("re-arms draft clearing when the draft changes between Esc presses", () => {
		const { ctx, editor, spies } = createContext();
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		editor.setText("first draft");
		editor.onEscape?.();
		editor.setText("changed draft");
		editor.onEscape?.();

		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("changed draft");
		expect(spies.showStatus).toHaveBeenCalledTimes(2);
	});
	it("disarms draft clearing when autocomplete consumes Esc", () => {
		const { ctx, editor, spies, inputListeners } = createContext();
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();

		editor.setText("draft");
		editor.onEscape?.();
		ctx.ui.getFocusedComponent = () => ctx.editor;
		Object.assign(editor, { handleInput: () => {}, isShowingAutocomplete: () => true });
		for (const listener of inputListeners) listener("\x1b");
		editor.onEscape?.();

		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft");
	});
	it("disarms draft clearing when editor input changes modes", () => {
		const { ctx, editor, spies } = createContext();
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();

		editor.setText("draft");
		editor.onEscape?.();
		editor.setText("!draft");
		editor.onChange?.("!draft");
		editor.setText("draft");
		editor.onChange?.("draft");
		editor.onEscape?.();

		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft");
	});

	it("disarms empty-editor rewind when work starts between Esc presses", () => {
		const { ctx, editor, spies } = createContext();
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();

		editor.onEscape?.();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		editor.onEscape?.();
		(ctx.session as { isStreaming: boolean }).isStreaming = false;
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(ctx.showUserMessageSelector).not.toHaveBeenCalled();
	});

	it("disarms both gestures when a higher-priority Esc consumer handles the key", () => {
		const { ctx, editor, spies } = createContext();
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();

		editor.setText("draft");
		editor.onEscape?.();
		spies.hasActiveBtw.mockReturnValue(true);
		editor.onEscape?.();
		spies.hasActiveBtw.mockReturnValue(false);
		editor.onEscape?.();

		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft");

		editor.setText("");
		editor.onEscape?.();
		spies.hasActiveBtw.mockReturnValue(true);
		editor.onEscape?.();
		spies.hasActiveBtw.mockReturnValue(false);
		editor.onEscape?.();

		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(ctx.showUserMessageSelector).not.toHaveBeenCalled();
	});
	it("treats a whitespace-only composer as empty and still aborts an active stream", () => {
		const { ctx, editor, spies } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("   ");
		editor.onEscape?.();

		expect(spies.abort).toHaveBeenCalledTimes(1);
		expect(spies.clearEditor).not.toHaveBeenCalled();
	});

	it("does not let an empty-composer Esc satisfy the composer-clear second press for a later draft", () => {
		const { ctx, editor, spies } = createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		// First Esc on an empty composer arms the empty-composer tree/branch timer.
		editor.onEscape?.();
		// User then types a draft and presses Esc once within 500ms.
		editor.setText("draft message");
		editor.onEscape?.();

		// The first Esc on the draft must stay silent (no cross-contamination).
		expect(spies.clearEditor).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft message");
	});

	it("does not let a composer-text Esc satisfy the empty-composer double-Esc after the draft is removed", () => {
		const { ctx, editor } = createContext();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		// First Esc with a draft arms the composer-clear timer.
		editor.setText("draft message");
		editor.onEscape?.();
		// User clears the draft manually, then presses Esc once within 500ms.
		editor.setText("");
		editor.onEscape?.();

		// The empty-composer double-Esc action must not fire on this single empty Esc.
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(ctx.showUserMessageSelector).not.toHaveBeenCalled();
	});
});

describe("InputController deferred submissions", () => {
	it("stores accepted normal input while no callback is installed and clears its owned composer", async () => {
		const { ctx, editor } = createContext();
		ctx.onInputCallback = undefined;
		const controller = new InputController(ctx);

		editor.setText("  deferred message  ");
		await controller.submitText("  deferred message  ", { ownsComposer: true, editor: ctx.editor });

		expect(editor.getText()).toBe("");
		expect(editor.addToHistory).toHaveBeenCalledTimes(1);
		expect(editor.addToHistory).toHaveBeenCalledWith("deferred message");
	});

	it("promotes a deferred submission once with its copied images", async () => {
		const { ctx, spies } = createContext();
		ctx.onInputCallback = undefined;
		const image = { type: "image", data: "deferred-image" } as InteractiveModeContext["pendingImages"][number];
		const images = [image];
		ctx.pendingImages = images;
		const controller = new InputController(ctx);

		await controller.submitText("[image 1] deferred message", { ownsComposer: true, editor: ctx.editor });
		const submission = controller.takeDeferredSubmission();

		expect(submission).toEqual(createSubmission({ text: "[image 1] deferred message", images }));
		expect(spies.startPendingSubmission).toHaveBeenCalledWith(
			{ text: "[image 1] deferred message", images, imageSlots: [1] },
			{ ownsComposer: false, editor: ctx.editor },
		);
		expect(spies.startPendingSubmission.mock.calls[0]?.[0].images).not.toBe(images);
		expect(controller.takeDeferredSubmission()).toBeUndefined();
	});

	it("does not clear a newer editor draft when promoting a deferred submission", async () => {
		const { ctx, editor, spies } = createContext();
		ctx.onInputCallback = undefined;
		const controller = new InputController(ctx);

		await controller.submitText("deferred message", { ownsComposer: true, editor: ctx.editor });
		editor.setText("newer draft");
		controller.takeDeferredSubmission();

		expect(editor.getText()).toBe("newer draft");
		expect(spies.startPendingSubmission.mock.calls[0]?.[1]).toEqual({ ownsComposer: false, editor: ctx.editor });
	});

	it("retains a newer draft when the deferred slot is already occupied", async () => {
		const { ctx, editor, spies } = createContext();
		ctx.onInputCallback = undefined;
		const image = { type: "image", data: "newer-image" } as InteractiveModeContext["pendingImages"][number];
		const controller = new InputController(ctx);

		await controller.submitText("first message", { ownsComposer: true, editor: ctx.editor });
		editor.setText("second message");
		ctx.pendingImages = [image];
		await controller.submitText("second message", { ownsComposer: true, editor: ctx.editor });

		expect(editor.getText()).toBe("second message");
		expect(ctx.pendingImages).toEqual([image]);
		expect(spies.showStatus).toHaveBeenCalledWith(
			"Your previous message is waiting to be sent. Keep this draft and send it again shortly.",
		);
		expect(controller.takeDeferredSubmission()).toEqual(createSubmission({ text: "first message" }));
	});

	it("handles Bash commands without a callback without populating the deferred slot", async () => {
		const { ctx } = createContext();
		ctx.onInputCallback = undefined;
		const handleBashCommand = vi.fn(async () => {});
		ctx.handleBashCommand = handleBashCommand;
		const controller = new InputController(ctx);

		await controller.submitText("! echo deferred", { ownsComposer: true, editor: ctx.editor });

		expect(handleBashCommand).toHaveBeenCalledTimes(1);
		expect(handleBashCommand).toHaveBeenCalledWith("echo deferred", false);
		expect(controller.takeDeferredSubmission()).toBeUndefined();
	});

	it("removes a deferred submission through the shutdown path without promoting it", async () => {
		const { ctx, editor } = createContext();
		ctx.onInputCallback = undefined;
		const controller = new InputController(ctx);

		editor.setText("deferred before shutdown");
		await controller.submitText("deferred before shutdown", { ownsComposer: true, editor: ctx.editor });

		expect(controller.takeDeferredSubmissionForShutdown()).toEqual({
			text: "deferred before shutdown",
			images: undefined,
		});
		expect(controller.takeDeferredSubmission()).toBeUndefined();
	});

	it("discards the deferred slot when the interactive mode stops", async () => {
		const { ctx, editor } = createContext();
		ctx.onInputCallback = undefined;
		const controller = new InputController(ctx);

		editor.setText("deferred before stop");
		await controller.submitText("deferred before stop", { ownsComposer: true, editor: ctx.editor });

		controller.discardDeferredSubmission();

		expect(controller.takeDeferredSubmission()).toBeUndefined();
	});
});
describe("InputController command palette", () => {
	it("runs registered actions directly and excludes unsupported actions and self-reentry", () => {
		const { ctx } = createContext();
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		(ctx.keybindings as unknown as { getKeys(action: string): string[] }).getKeys = action =>
			action === "app.session.tree" ? ["ctrl+d"] : [];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		controller.openCommandPalette();

		const actions = showCommandPalette.mock.calls[0]?.[1] as Array<{
			id: string;
			handler: () => void;
		}>;
		const tree = actions.find(action => action.id === "app.session.tree");
		const fork = actions.find(action => action.id === "app.session.fork");

		expect(tree).toBeDefined();
		tree?.handler();
		expect(ctx.showTreeSelector).toHaveBeenCalledTimes(1);
		fork?.handler();
		expect(ctx.showUserMessageSelector).toHaveBeenCalledTimes(1);
		expect(actions.some(action => action.id === "app.session.delete")).toBe(false);
		expect(actions.some(action => action.id === "app.commandPalette.open")).toBe(false);
	});

	it("refuses slash commands when the composer has text without touching the draft", async () => {
		const { ctx, editor, spies } = createContext();
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		ctx.handleChangelogCommand = vi.fn();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "changelog" }] as SlashCommand[], "");
		editor.setText("existing draft");

		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;
		await executeSlashCommand("changelog");

		expect(ctx.handleChangelogCommand).not.toHaveBeenCalled();
		expect(spies.showStatus).toHaveBeenCalledWith("Send or clear the draft before running a palette command.");
		expect(editor.getText()).toBe("existing draft");
		expect(ctx.pendingImages).toEqual([]);
	});
	it("refuses slash commands when only pending images are present without touching the composer", async () => {
		const { ctx, editor, spies } = createContext();
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		ctx.handleChangelogCommand = vi.fn();
		const attachment = { type: "image", data: "attachment" } as InteractiveModeContext["pendingImages"][number];
		ctx.pendingImages = [attachment];
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "changelog" }] as SlashCommand[], "");

		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;
		await executeSlashCommand("changelog");

		expect(ctx.handleChangelogCommand).not.toHaveBeenCalled();
		expect(spies.showStatus).toHaveBeenCalledWith("Send or clear the draft before running a palette command.");
		expect(editor.getText()).toBe("");
		expect(ctx.pendingImages).toEqual([attachment]);
	});
	it("dispatches slash commands from an empty composer", async () => {
		const { ctx } = createContext();
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		ctx.handleChangelogCommand = vi.fn();
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "changelog" }] as SlashCommand[], "");

		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;
		await executeSlashCommand("changelog");

		expect(ctx.handleChangelogCommand).toHaveBeenCalledTimes(1);
	});
	it("dispatches slash commands when the UI focus capability is unavailable", async () => {
		const { ctx } = createContext();
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		ctx.handleChangelogCommand = vi.fn();
		(ctx.ui as { setFocus?: (target: unknown) => void }).setFocus = undefined;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "changelog" }] as SlashCommand[], "");
		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;
		await executeSlashCommand("changelog");

		expect(ctx.handleChangelogCommand).toHaveBeenCalledTimes(1);
	});
	it("runs action entries with a draft without touching the composer", () => {
		const { ctx, editor } = createContext();
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		editor.setText("existing draft");
		controller.openCommandPalette();
		const actions = showCommandPalette.mock.calls[0]?.[1] as Array<{ id: string; handler: () => void }>;
		const tree = actions.find(action => action.id === "app.session.tree");

		tree?.handler();

		expect(ctx.showTreeSelector).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("existing draft");
		expect(ctx.pendingImages).toEqual([]);
	});
	it("keeps a draft typed after an empty-composer slash dispatch while command cleanup settles", async () => {
		const { ctx, editor, spies } = createContext();
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		ctx.withLocalSubmission = async (_text, submit) => submit();
		const commandEntered = Promise.withResolvers<void>();
		const commandRelease = Promise.withResolvers<void>();
		spies.prompt.mockImplementation(async () => {
			commandEntered.resolve();
			await commandRelease.promise;
		});
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "delayed" }] as SlashCommand[], "");
		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;
		const execution = executeSlashCommand("delayed");
		await commandEntered.promise;
		expect(spies.prompt).toHaveBeenCalledTimes(1);

		editor.setText("new draft");
		commandRelease.resolve();
		await execution;

		// Command-authored composer mutations are the command's contract, not the palette's.
		expect(editor.getText()).toBe("new draft");
	});
	it("preserves newer composer state when an async palette input hook handles the command", async () => {
		const { ctx, editor } = createContext();
		const showCommandPalette = vi.fn();
		const hookEntered = Promise.withResolvers<void>();
		const hookRelease = Promise.withResolvers<void>();
		const successorImage = { type: "image", data: "successor" } as InteractiveModeContext["pendingImages"][number];
		ctx.showCommandPalette = showCommandPalette;
		(ctx.session as unknown as { extensionRunner: unknown }).extensionRunner = {
			hasHandlers: () => true,
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				hookEntered.resolve();
				await hookRelease.promise;
				return { handled: true };
			}),
		};
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "delayed" }] as SlashCommand[], "");
		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;

		const execution = executeSlashCommand("delayed");
		await hookEntered.promise;
		editor.setText("/delayed");
		editor.setCursor(0, 3);
		ctx.pendingImages = [successorImage];
		hookRelease.resolve();
		await execution;

		expect(editor.getText()).toBe("/delayed");
		expect(editor.getCursor()).toEqual({ line: 0, col: 3 });
		expect(ctx.pendingImages).toEqual([successorImage]);
		expect(editor.addToHistory).not.toHaveBeenCalled();
	});
	it("dispatches transformed palette input without claiming newer composer state", async () => {
		const { ctx, editor, spies } = createContext();
		const showCommandPalette = vi.fn();
		const hookEntered = Promise.withResolvers<void>();
		const hookRelease = Promise.withResolvers<void>();
		const successorImage = { type: "image", data: "new-image" } as InteractiveModeContext["pendingImages"][number];
		ctx.showCommandPalette = showCommandPalette;
		(ctx.session as unknown as { extensionRunner: unknown }).extensionRunner = {
			hasHandlers: () => true,
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				hookEntered.resolve();
				await hookRelease.promise;
				return { text: "transformed prompt", images: [] };
			}),
		};
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "delayed" }] as SlashCommand[], "");
		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;

		const execution = executeSlashCommand("delayed");
		await hookEntered.promise;
		editor.setText("new draft");
		editor.setCursor(0, 4);
		ctx.pendingImages = [successorImage];
		hookRelease.resolve();
		await execution;

		expect(spies.startPendingSubmission.mock.calls[0]?.[0]).toEqual({
			text: "transformed prompt",
			originalDraft: { text: "/delayed", images: undefined },
			images: undefined,
		});
		expect(spies.startPendingSubmission.mock.calls[0]?.[1]).toEqual({
			ownsComposer: false,
			editor,
			inputRewritten: true,
		});
		expect(editor.getText()).toBe("new draft");
		expect(editor.getCursor()).toEqual({ line: 0, col: 4 });
		expect(ctx.pendingImages).toEqual([successorImage]);
		expect(editor.addToHistory).not.toHaveBeenCalled();
	});
	it("does not restore an accepted follow-up on a later cancellation error", async () => {
		const { ctx, editor, spies } = createContext();
		ctx.withLocalSubmission = async (_text, submit) => submit();
		editor.setText("already admitted");
		const error = Object.assign(new Error("cancelled"), { name: "PromptPreflightCancelledError" });
		spies.prompt.mockImplementation(async (_text, options) => {
			options.onPreflightAccepted();
			throw error;
		});
		await expect(new InputController(ctx).handleFollowUp()).rejects.toBe(error);
		expect(editor.getText()).toBe("");
	});
	for (const [replacement, suffix] of [
		["same draft", ""],
		["new text", "\n\nnew [image 1]"],
		["new image", "\n\ninspect [image 2]"],
	] as const) {
		it(`restores a cancelled follow-up once after an input hook edit: ${replacement}`, async () => {
			const { ctx, editor, spies } = createContext();
			ctx.withLocalSubmission = async (_text, submit) => submit();
			const original = { type: "image" as const, data: "b2xk", mimeType: "image/png" };
			const newer = { ...original, data: "bmV3" };
			const draft = "inspect [image 1]";
			editor.setText(draft);
			ctx.pendingImages = [original];
			Object.assign(ctx.session, {
				isStreaming: true,
				extensionRunner: {
					hasHandlers: () => true,
					getShortcuts: () => [],
					emitInput: async () => {
						Object.assign(ctx.session, { isStreaming: false });
						if (replacement === "new text") editor.setText("new [image 1]");
						ctx.pendingImages = [replacement === "new image" ? newer : original];
						return { text: `prefix: ${draft}` };
					},
				},
			});
			spies.prompt.mockImplementation(async () => {
				throw Object.assign(new Error("cancelled"), { name: "PromptPreflightCancelledError" });
			});
			await new InputController(ctx).handleFollowUp();
			expect(spies.prompt).toHaveBeenCalledTimes(1);
			expect(editor.getText()).toBe(draft + suffix);
			expect(ctx.pendingImages).toEqual(replacement === "new image" ? [original, newer] : [original]);
		});
	}
	it("hands back a follow-up when its hook outlasts the stream and fresh preflight is cancelled", async () => {
		const { ctx, editor, spies } = createContext();
		ctx.withLocalSubmission = async (_text, submit) => submit();
		const hookEntered = Promise.withResolvers<void>();
		const hookRelease = Promise.withResolvers<void>();
		const emitInput = vi.fn(async (text: string) => {
			hookEntered.resolve();
			await hookRelease.promise;
			return { text: `prefix: ${text}` };
		});
		Object.assign(ctx.session, {
			isStreaming: true,
			extensionRunner: { hasHandlers: () => true, getShortcuts: () => [], emitInput },
		});
		const original = { type: "image" as const, data: "b2xk", mimeType: "image/png" };
		const newer = { ...original, data: "bmV3" };
		editor.setText("inspect [image 2]");
		ctx.pendingImages = [newer, original];
		spies.prompt.mockImplementation(async () => {
			expect(editor.getText()).toBe("");
			editor.setText("new [image 1]");
			ctx.pendingImages = [newer];
			throw Object.assign(new Error("cancelled"), { name: "PromptPreflightCancelledError" });
		});
		const pending = new InputController(ctx).handleFollowUp();
		await hookEntered.promise;
		Object.assign(ctx.session, { isStreaming: false });
		hookRelease.resolve();
		await pending;
		expect(emitInput).toHaveBeenCalledTimes(1);
		expect(spies.prompt).toHaveBeenCalledWith("prefix: inspect [image 2]", {
			streamingBehavior: "followUp",
			images: [original],
			followUpQueuePolicy: "sequential",
			inputRewritten: true,
			originalInputText: "inspect [image 2]",
			onPendingSubmissionChange: expect.any(Function),
			onPreflightAccepted: expect.any(Function),
		});
		expect(editor.getText()).toBe("inspect [image 1]\n\nnew [image 2]");
		expect(ctx.pendingImages).toEqual([original, newer]);
	});
	for (const mode of ["steer", "followUp"] as const) {
		it(`reapplies the input hook only once after cancelling a compaction ${mode}`, async () => {
			const { ctx, editor, spies } = createContext();
			const helpers = new UiHelpers(ctx);
			ctx.compactionQueuedMessages = [];
			ctx.queueCompactionMessage = helpers.queueCompactionMessage.bind(helpers);
			const emitInput = vi.fn(async (text: string) => ({ text: `prefix: ${text}` }));
			Object.assign(ctx.session, {
				isCompacting: true,
				extensionRunner: { hasHandlers: () => true, getShortcuts: () => [], emitInput },
			});
			const controller = new InputController(ctx);
			controller.setupKeyHandlers();
			const composer = { ownsComposer: true, editor: ctx.editor };
			editor.setText("check status");
			if (mode === "steer") await controller.submitText(editor.getText(), composer);
			else await controller.handleFollowUp();
			expect(ctx.compactionQueuedMessages[0]).toMatchObject({ text: "prefix: check status", mode });
			expect(editor.getText()).toBe("");
			editor.onEscape?.();
			expect(editor.getText()).toBe("check status");
			Object.assign(ctx.session, { isCompacting: false });
			await controller.submitText(editor.getText(), composer);
			expect(emitInput).toHaveBeenCalledTimes(2);
			expect(spies.startPendingSubmission.mock.calls[0]?.[0]).toMatchObject({ text: "prefix: check status" });
		});
	}
	it("preserves successor composer state for transformed streaming and compaction paths", async () => {
		for (const mode of ["streaming", "compacting"] as const) {
			const { ctx, editor, spies } = createContext();
			const showCommandPalette = vi.fn();
			const hookEntered = Promise.withResolvers<void>();
			const hookRelease = Promise.withResolvers<void>();
			const queueCompactionMessage = vi.fn();
			ctx.showCommandPalette = showCommandPalette;
			ctx.withLocalSubmission = async (_text, submit) => submit();
			ctx.queueCompactionMessage = queueCompactionMessage;
			(ctx.session as { isStreaming: boolean; isCompacting: boolean }).isStreaming = mode === "streaming";
			(ctx.session as { isStreaming: boolean; isCompacting: boolean }).isCompacting = mode === "compacting";
			(ctx.session as unknown as { extensionRunner: unknown }).extensionRunner = {
				hasHandlers: () => true,
				getShortcuts: () => [],
				emitInput: vi.fn(async () => {
					hookEntered.resolve();
					await hookRelease.promise;
					return { text: "transformed prompt" };
				}),
			};
			const controller = new InputController(ctx);
			controller.setupKeyHandlers();
			controller.createAutocompleteProvider([{ name: "delayed" }] as SlashCommand[], "");
			controller.openCommandPalette();
			const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;

			const execution = executeSlashCommand("delayed");
			await hookEntered.promise;
			editor.setText(`${mode} successor`);
			editor.setCursor(0, 5);
			hookRelease.resolve();
			await execution;

			expect(editor.getText()).toBe(`${mode} successor`);
			expect(editor.getCursor()).toEqual({ line: 0, col: 5 });
			expect(editor.addToHistory).not.toHaveBeenCalled();
			if (mode === "streaming") {
				expect(spies.prompt).toHaveBeenCalledTimes(1);
			} else {
				expect(queueCompactionMessage).toHaveBeenCalledWith("transformed prompt", "steer", {
					inputRewritten: true,
					originalText: "/delayed",
					ownsComposer: false,
					editor,
				});
			}
		}
	});
	it("does not write through replacement editor or session state after the palette hook settles", async () => {
		const { ctx, editor, spies } = createContext();
		const showCommandPalette = vi.fn();
		const hookEntered = Promise.withResolvers<void>();
		const hookRelease = Promise.withResolvers<void>();
		ctx.showCommandPalette = showCommandPalette;
		(ctx.session as unknown as { extensionRunner: unknown }).extensionRunner = {
			hasHandlers: () => true,
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				hookEntered.resolve();
				await hookRelease.promise;
				return { text: "replacement prompt" };
			}),
		};
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "delayed" }] as SlashCommand[], "");
		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;

		const execution = executeSlashCommand("delayed");
		await hookEntered.promise;
		const replacement = { ...editor, setText: vi.fn(), addToHistory: vi.fn() };
		ctx.editor = replacement as unknown as InteractiveModeContext["editor"];
		ctx.session = { ...ctx.session } as InteractiveModeContext["session"];
		hookRelease.resolve();
		await execution;
		expect(spies.startPendingSubmission.mock.calls[0]?.[0]).toEqual({
			text: "replacement prompt",
			originalDraft: { text: "/delayed", images: undefined },
			images: undefined,
		});
		expect(spies.startPendingSubmission.mock.calls[0]?.[1]).toEqual({
			ownsComposer: false,
			editor,
			inputRewritten: true,
		});

		expect(replacement.setText).not.toHaveBeenCalled();
		expect(replacement.addToHistory).not.toHaveBeenCalled();
	});
	it("releases the palette latch after a cancelled input hook without mutating the composer", async () => {
		const { ctx, editor } = createContext();
		const showCommandPalette = vi.fn();
		const hookEntered = Promise.withResolvers<void>();
		const hookRelease = Promise.withResolvers<void>();
		const successorImage = {
			type: "image",
			data: "cancelled-successor",
		} as InteractiveModeContext["pendingImages"][number];
		const emitInput = vi.fn(async (): Promise<{ handled?: boolean }> => {
			hookEntered.resolve();
			await hookRelease.promise;
			throw Object.assign(new Error("input hook cancelled"), { name: "AbortError" });
		});
		ctx.showCommandPalette = showCommandPalette;
		(ctx.session as unknown as { extensionRunner: unknown }).extensionRunner = {
			hasHandlers: () => true,
			getShortcuts: () => [],
			emitInput,
		};
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "delayed" }] as SlashCommand[], "");
		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;

		const first = executeSlashCommand("delayed");
		await hookEntered.promise;
		editor.setText("new draft");
		editor.setCursor(0, 2);
		ctx.pendingImages = [successorImage];
		hookRelease.resolve();
		await expect(first).rejects.toThrow("input hook cancelled");
		expect(editor.getText()).toBe("new draft");
		expect(editor.getCursor()).toEqual({ line: 0, col: 2 });
		expect(ctx.pendingImages).toEqual([successorImage]);
		editor.setText("");
		ctx.pendingImages = [];

		emitInput.mockResolvedValueOnce({ handled: true });
		await executeSlashCommand("delayed");
		expect(emitInput).toHaveBeenCalledTimes(2);
	});
	it("refuses a second palette command while the first is pending", async () => {
		const { ctx, spies } = createContext();
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		let resolveChangelog!: () => void;
		ctx.handleChangelogCommand = vi.fn(
			() =>
				new Promise<void>(resolve => {
					resolveChangelog = resolve;
				}),
		);
		const controller = new InputController(ctx);

		controller.setupKeyHandlers();
		controller.createAutocompleteProvider([{ name: "changelog" }] as SlashCommand[], "");
		controller.openCommandPalette();
		const executeSlashCommand = showCommandPalette.mock.calls[0]?.[2] as (name: string) => Promise<void>;
		const first = executeSlashCommand("changelog");
		await Promise.resolve();
		await executeSlashCommand("changelog");

		expect(ctx.handleChangelogCommand).toHaveBeenCalledTimes(1);
		expect(spies.showStatus).toHaveBeenCalledWith("A palette command is still running.");

		resolveChangelog();
		await first;
	});
});

describe("InputController availability-gated navigation palette entries", () => {
	type PaletteAction = { id: string; label: string; handler: () => void | Promise<void> };

	function listPalette(ctx: InteractiveModeContext): PaletteAction[] {
		const showCommandPalette = vi.fn();
		ctx.showCommandPalette = showCommandPalette;
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.openCommandPalette();
		return (showCommandPalette.mock.calls[0]?.[1] ?? []) as PaletteAction[];
	}

	function anchoredUserMessage(anchorId: string): AgentMessage {
		const message = { role: "user", content: "hello" } as unknown as AgentMessage;
		associateSessionMessageViewportAnchorId(message, anchorId);
		return message;
	}

	function stubQueueKeyFormatting(ctx: InteractiveModeContext): void {
		// `#showQueuePane` formats key hints through the keybinding manager; the
		// shared fake only implements getKeys/getDisplayString.
		(ctx.keybindings as unknown as { formatKeyHint(key: string): string }).formatKeyHint = key => key;
	}

	// Literal product contract, deliberately NOT derived from the production list:
	// importing that list would make this test pass even if an id were dropped.
	const EXPECTED_GATED_NAV_IDS = [
		"app.transcript.browse",
		"app.transcript.prevTurn",
		"app.transcript.nextTurn",
		"app.queue.togglePane",
		"app.message.sendNow",
	] as const;

	it("gates exactly the five documented navigation ids", () => {
		expect([...AVAILABILITY_GATED_NAV_PALETTE_ACTIONS].sort()).toEqual([...EXPECTED_GATED_NAV_IDS].sort());
	});

	it("lists every gated navigation id once its predicate holds", () => {
		const { ctx, editor } = createContext();
		(ctx.session as { isStreaming: boolean }).isStreaming = true;
		(ctx.session as { messages: AgentMessage[] }).messages = [anchoredUserMessage("anchor-1")];
		editor.setText("draft");

		const ids = listPalette(ctx).map(action => action.id);

		for (const id of EXPECTED_GATED_NAV_IDS) {
			expect(ids).toContain(id);
		}
	});

	it("omits gated ids whose predicate is false and keeps the always-available ones", () => {
		const { ctx } = createContext();

		const ids = listPalette(ctx).map(action => action.id);

		// messages: [] and not streaming -> these four predicates are false.
		expect(ids).not.toContain("app.transcript.browse");
		expect(ids).not.toContain("app.transcript.prevTurn");
		expect(ids).not.toContain("app.transcript.nextTurn");
		expect(ids).not.toContain("app.message.sendNow");
		// `queue.togglePane` returns true and `session.dashboard` falls to default.
		expect(ids).toContain("app.queue.togglePane");
	});

	it("leaves pre-existing ungated entries listed even when their predicate is false", () => {
		const { ctx } = createContext();

		const ids = listPalette(ctx).map(action => action.id);

		// `app.session.tree`/`fork` require messages.length > 0 but are NOT gated,
		// so the opt-in filter must not touch them. A blanket filter over the whole
		// curated map would drop both here.
		expect(ctx.session.messages).toHaveLength(0);
		expect(ids).toContain("app.session.tree");
		expect(ids).toContain("app.session.fork");
	});

	it("omits the todo toggle entry with an empty todo model and lists it once a phase has tasks", () => {
		const { ctx } = createContext();
		ctx.todoPhases = [];

		expect(listPalette(ctx).map(action => action.id)).not.toContain("app.todo.toggle");

		ctx.todoPhases = [
			{ title: "Phase 1", tasks: [{ text: "do the thing", status: "pending" }] },
		] as unknown as InteractiveModeContext["todoPhases"];

		expect(listPalette(ctx).map(action => action.id)).toContain("app.todo.toggle");
	});

	it("labels gated entries from their keybinding description", () => {
		const { ctx } = createContext();

		const queueToggle = listPalette(ctx).find(action => action.id === "app.queue.togglePane");

		expect(queueToggle?.label).toBe(KEYBINDINGS["app.queue.togglePane"].description);
	});

	it("dispatches a user remap of a gated id while its default stays empty", () => {
		const { ctx, editor } = createContext();
		(ctx.keybindings as unknown as { getKeys(action: string): string[] }).getKeys = action =>
			action === "app.queue.togglePane" ? ["ctrl+alt+q"] : [];
		const getQueuedMessageEntries = vi.fn(() => [{ id: "q1", text: "queued", mode: "steer", label: "Steering" }]);
		(ctx.session as unknown as { getQueuedMessageEntries: unknown }).getQueuedMessageEntries =
			getQueuedMessageEntries;
		(ctx.ui as unknown as { showOverlay: unknown; setFocus: unknown }).showOverlay = vi.fn(() => ({
			hide: vi.fn(),
		}));
		(ctx.ui as unknown as { setFocus: unknown }).setFocus = vi.fn();
		stubQueueKeyFormatting(ctx);

		const controller = new InputController(ctx);
		controller.setupKeyHandlers();

		const registered = (editor.setCustomKeyHandler as Mock<(key: string, handler: () => boolean) => void>).mock.calls
			.filter(([key]) => key === "ctrl+alt+q")
			.map(([, handler]) => handler);
		expect(registered).toHaveLength(1);
		expect(KEYBINDINGS["app.queue.togglePane"].defaultKeys).toEqual([]);
		expect(registered[0]?.()).toBe(true);
		expect(getQueuedMessageEntries).toHaveBeenCalled();
	});

	it("refuses a remapped chord for a gated id whose predicate is false", () => {
		const { ctx, editor } = createContext();
		(ctx.keybindings as unknown as { getKeys(action: string): string[] }).getKeys = action =>
			action === "app.transcript.browse" ? ["ctrl+alt+t"] : [];
		const showTranscriptViewer = vi.fn();
		ctx.showTranscriptViewer = showTranscriptViewer;

		const controller = new InputController(ctx);
		controller.setupKeyHandlers();

		const handler = (
			editor.setCustomKeyHandler as Mock<(key: string, handler: () => boolean) => void>
		).mock.calls.find(([key]) => key === "ctrl+alt+t")?.[1];
		// messages: [] -> unavailable, so the chord falls through instead of firing.
		expect(handler?.()).toBe(false);
		expect(showTranscriptViewer).not.toHaveBeenCalled();
	});

	it("jumps transcript turns through the expected viewport anchor", () => {
		const { ctx } = createContext();
		(ctx.session as { messages: AgentMessage[] }).messages = [
			anchoredUserMessage("anchor-1"),
			anchoredUserMessage("anchor-2"),
		];
		const revealViewportAnchor = vi.fn(() => true);
		(ctx.ui as unknown as { revealViewportAnchor: unknown }).revealViewportAnchor = revealViewportAnchor;

		const actions = listPalette(ctx);
		actions.find(action => action.id === "app.transcript.prevTurn")?.handler();

		expect(revealViewportAnchor).toHaveBeenCalledWith("anchor-2", "top");
	});

	for (const view of ["pane", "selector"]) {
		it(`refreshes the stale ${view} on move without moving a replacement row`, () => {
			const { ctx } = createContext();
			stubQueueKeyFormatting(ctx);
			const move = vi.fn(() => false);
			let admitted = false;
			Object.assign(ctx.session, {
				getQueuedMessageEntries: () => [
					{
						id: admitted ? "followUp:3" : "followUp:2",
						text: "draft",
						mode: "followUp",
						label: admitted ? "Queued" : "Waiting",
						moveDisabledReason: admitted ? undefined : "Waiting for admission",
					},
					{ id: "followUp:1", text: "other", mode: "followUp", label: "Queued" },
				],
				moveQueuedMessageForEditing: move,
			});
			Object.assign(ctx, {
				compactionQueuedMessages: [],
				editorContainer: new Container(),
				updatePendingMessagesDisplay: vi.fn(),
			});
			const focused: { handleInput(key: string): void }[] = [];
			Object.assign(ctx.ui, {
				showOverlay: () => ({ hide: vi.fn() }),
				setFocus: (component: (typeof focused)[number]) => focused.push(component),
			});
			if (view === "pane")
				listPalette(ctx)
					.find(action => action.id === "app.queue.togglePane")
					?.handler();
			else new InputController(ctx).handleDequeue();
			const initial = focused.at(-1)!;
			initial.handleInput("\x1b[1;5B");
			expect(focused.at(-1)).toBe(initial);
			admitted = true;
			initial.handleInput("\x1b[1;5B");
			expect(focused.at(-1)).not.toBe(initial);
			expect(move).not.toHaveBeenCalled();
			focused.at(-1)!.handleInput("\x1b[1;5B");
			expect(move).toHaveBeenCalledTimes(1);
			expect(move).toHaveBeenCalledWith("followUp:3", "down");
		});
	}

	it("opens the queue overlay from the palette with a queued entry present", () => {
		const { ctx } = createContext();
		const overlay = { hide: vi.fn() };
		const showOverlay = vi.fn(() => overlay);
		const setFocus = vi.fn();
		(ctx.session as unknown as { getQueuedMessageEntries: unknown }).getQueuedMessageEntries = vi.fn(() => [
			{ id: "q1", text: "queued", mode: "steer", label: "Steering" },
		]);
		(ctx.ui as unknown as { showOverlay: unknown }).showOverlay = showOverlay;
		(ctx.ui as unknown as { setFocus: unknown }).setFocus = setFocus;
		stubQueueKeyFormatting(ctx);

		const actions = listPalette(ctx);
		actions.find(action => action.id === "app.queue.togglePane")?.handler();

		expect(showOverlay).toHaveBeenCalledTimes(1);
		expect(setFocus).toHaveBeenCalled();
	});

	it("does not open an overlay for the queue pane when nothing is queued", () => {
		const { ctx, spies } = createContext();
		const showOverlay = vi.fn();
		(ctx.session as unknown as { getQueuedMessageEntries: unknown }).getQueuedMessageEntries = vi.fn(() => []);
		(ctx.ui as unknown as { showOverlay: unknown }).showOverlay = showOverlay;
		(ctx.ui as unknown as { setFocus: unknown }).setFocus = vi.fn();
		stubQueueKeyFormatting(ctx);

		const actions = listPalette(ctx);
		actions.find(action => action.id === "app.queue.togglePane")?.handler();

		expect(showOverlay).not.toHaveBeenCalled();
		expect(spies.showStatus).toHaveBeenCalledWith("No queued messages");
	});

	describe("sendNow draft semantics", () => {
		function streamingContextWithDraft() {
			const created = createContext();
			(created.ctx.session as { isStreaming: boolean }).isStreaming = true;
			created.editor.setText("  the draft  ");
			created.ctx.updatePendingMessagesDisplay = vi.fn();
			return created;
		}

		it("directs recovery of an unsent run-bound row to the editor", async () => {
			const { ctx, editor } = streamingContextWithDraft();
			editor.setText("");
			ctx.showWarning = vi.fn();
			Object.assign(ctx.session, {
				drainableQueuedMessageCount: 1,
				getQueuedMessageEntries: () => [{ id: "followUp:1", text: "recover me" }],
				cancelAndSubmit: async () => ({ kind: "refused", reason: "run_bound" }),
			});
			await listPalette(ctx)
				.find(action => action.id === "app.message.sendNow")
				?.handler();
			expect(ctx.showWarning).toHaveBeenCalledWith(
				"This message is bound to its original run. Restore it to the editor to retry.",
			);
		});

		it("passes the trimmed draft to cancelAndSubmit exactly once and clears on submitted", async () => {
			const { ctx, editor, spies } = streamingContextWithDraft();
			const cancelAndSubmit = vi.fn(async () => ({ kind: "submitted" }) as const);
			(ctx.session as unknown as { cancelAndSubmit: unknown }).cancelAndSubmit = cancelAndSubmit;

			const actions = listPalette(ctx);
			await actions.find(action => action.id === "app.message.sendNow")?.handler();

			expect(cancelAndSubmit).toHaveBeenCalledTimes(1);
			expect(cancelAndSubmit).toHaveBeenCalledWith("the draft", { queuedEntryId: undefined });
			expect(spies.clearEditor).toHaveBeenCalledTimes(1);
			expect(editor.getText()).toBe("");
		});

		it("preserves the draft and warns when the send rolls back", async () => {
			const { ctx, editor, spies } = streamingContextWithDraft();
			const showWarning = vi.fn();
			ctx.showWarning = showWarning;
			(ctx.session as unknown as { cancelAndSubmit: unknown }).cancelAndSubmit = vi.fn(
				async () => ({ kind: "rolled_back", outcome: { kind: "timeout" } }) as const,
			);

			const actions = listPalette(ctx);
			await actions.find(action => action.id === "app.message.sendNow")?.handler();

			expect(spies.clearEditor).not.toHaveBeenCalled();
			expect(editor.getText()).toBe("  the draft  ");
			expect(showWarning).toHaveBeenCalledWith(
				"Send was cancelled after forced recovery; queued messages were restored",
			);
		});

		it("preserves the draft and reports a busy send", async () => {
			const { ctx, editor, spies } = streamingContextWithDraft();
			(ctx.session as unknown as { cancelAndSubmit: unknown }).cancelAndSubmit = vi.fn(
				async () => ({ kind: "rejected", reason: "in_progress" }) as const,
			);

			const actions = listPalette(ctx);
			await actions.find(action => action.id === "app.message.sendNow")?.handler();

			expect(spies.clearEditor).not.toHaveBeenCalled();
			expect(editor.getText()).toBe("  the draft  ");
			expect(spies.showStatus).toHaveBeenCalledWith("Send already in progress");
		});

		it("leaves the draft untouched when a navigation entry is selected", async () => {
			const { ctx, editor, spies } = streamingContextWithDraft();
			(ctx.session as { messages: AgentMessage[] }).messages = [anchoredUserMessage("anchor-1")];
			const showTranscriptViewer = vi.fn();
			ctx.showTranscriptViewer = showTranscriptViewer;

			const actions = listPalette(ctx);
			await actions.find(action => action.id === "app.transcript.browse")?.handler();

			expect(spies.clearEditor).not.toHaveBeenCalled();
			expect(editor.getText()).toBe("  the draft  ");
			expect(showTranscriptViewer).toHaveBeenCalledTimes(1);
		});
	});
});

/**
 * Esc-on-steer against a live AgentSession: the queue handoff that matters
 * (an interrupted run re-routing its unconsumed steers onto the follow-up
 * queue, then the continuation draining them) only exists in the real session.
 */
describe("InputController Esc-on-steer with a live AgentSession", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@gjc-esc-steer-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
	});

	afterEach(async () => {
		if (session) {
			await session.abort({ cause: "internal" });
			await session.dispose();
			session = undefined;
		}
		authStorage.close();
		tempDir.removeSync();
	});

	async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await Bun.sleep(1);
		}
		throw new Error("Timed out waiting for condition");
	}

	/** Every model call streams until aborted, so each turn stays live for the next Esc. */
	async function startWithQueuedSteers(steeringMode: "all" | "one-at-a-time") {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({
			responses: Array.from({ length: 4 }, () => ({ content: ["working"], delayMs: 60_000 })),
		});
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			steeringMode,
			streamFn: mock.stream,
		});
		const sessionSettings = Settings.isolated({ "compaction.enabled": false });
		sessionSettings.setModelRole("default", `${model.provider}/${model.id}`);
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry: new ModelRegistry(authStorage),
		});
		session = live;
		const { ctx, editor } = createContext();
		ctx.session = live;
		// A streaming turn always has the busy indicator mounted.
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
		new InputController(ctx).setupKeyHandlers();

		void live.prompt("first task");
		await waitUntil(() => live.isStreaming && mock.calls.length === 1);
		await live.prompt("steer one", { streamingBehavior: "steer" });
		await live.prompt("steer two", { streamingBehavior: "steer" });
		expect(live.getQueuedMessages()).toEqual({ steering: ["steer one", "steer two"], followUp: [] });
		return { live, mock, editor };
	}

	function lastUserTexts(call: { context: { messages: readonly AgentMessage[] } } | undefined): string[] {
		return (call?.context.messages ?? [])
			.filter(message => message.role === "user")
			.map(message => JSON.stringify(message.content));
	}

	it("injects one queued steer per Esc, including the one still queued during the continuation", async () => {
		const { live, mock, editor } = await startWithQueuedSteers("one-at-a-time");

		editor.onEscape?.();
		await waitUntil(() => live.isStreaming && mock.calls.length === 2);
		const continuation = lastUserTexts(mock.calls[1]);
		expect(continuation.some(text => text.includes("steer one"))).toBe(true);
		expect(continuation.some(text => text.includes("steer two"))).toBe(false);
		expect(live.getQueuedMessages()).toEqual({ steering: [], followUp: ["steer two"] });

		// Esc during the continuation is a fresh first Esc: it injects the next
		// steer instead of hard-aborting and dumping it into the composer.
		editor.onEscape?.();
		await waitUntil(() => live.isStreaming && mock.calls.length === 3);
		expect(lastUserTexts(mock.calls[2]).some(text => text.includes("steer two"))).toBe(true);
		expect(live.getQueuedMessages()).toEqual({ steering: [], followUp: [] });
		expect(editor.getText()).toBe("");
	});

	it("restores both queued steers to the composer on a double Esc before delivery", async () => {
		const { live, mock, editor } = await startWithQueuedSteers("one-at-a-time");

		editor.onEscape?.();
		editor.onEscape?.();
		await live.waitForIdle();
		await Bun.sleep(20);

		expect(editor.getText()).toBe("steer one\n\nsteer two");
		expect(live.getQueuedMessages()).toEqual({ steering: [], followUp: [] });
		expect(live.isStreaming).toBe(false);
		expect(mock.calls).toHaveLength(1);
	});

	it("injects every queued steer at once on the first Esc under steeringMode 'all'", async () => {
		const { live, mock, editor } = await startWithQueuedSteers("all");

		editor.onEscape?.();
		await waitUntil(() => live.isStreaming && mock.calls.length === 2);
		const continuation = lastUserTexts(mock.calls[1]);
		expect(continuation.some(text => text.includes("steer one"))).toBe(true);
		expect(continuation.some(text => text.includes("steer two"))).toBe(true);
		expect(live.getQueuedMessages()).toEqual({ steering: [], followUp: [] });
		expect(live.hasQueuedSteering).toBe(false);
		expect(editor.getText()).toBe("");
	});

	it("cancels a retry continuation scheduled after the backoff controller cleared", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({
			responses: [
				{ throw: "400 Bad Request: malformed messages" },
				{ throw: "503 service unavailable: overloaded_error" },
				{ content: ["must not reach"] },
			],
		});
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});
		const sessionSettings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 5000,
			"retry.maxDelayMs": 5000,
		});
		sessionSettings.setModelRole("default", `${model.provider}/${model.id}`);
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry: new ModelRegistry(authStorage),
		});
		session = live;
		await live.prompt("seed terminal failure");
		await live.waitForIdle();
		expect(mock.calls).toHaveLength(1);

		const { ctx, editor } = createContext();
		ctx.session = live;
		ctx.retryLoader = {} as InteractiveModeContext["retryLoader"];
		new InputController(ctx).setupKeyHandlers();
		let escapedAtContinuation = false;
		let streamingAtContinuation: boolean | undefined;
		const waitImpl = ((delayMs?: number) => {
			if (live.isRetrying && delayMs === 1) {
				// The backoff controller has cleared and the retry continuation is
				// sleeping before its first request. Esc arrives in this gap.
				escapedAtContinuation = true;
				streamingAtContinuation = live.isStreaming;
				editor.onEscape?.();
			}
			return Promise.resolve();
		}) as unknown as typeof scheduler.wait;
		const waitSpy = vi.spyOn(scheduler, "wait").mockImplementation(waitImpl);
		try {
			await expect(live.retry()).resolves.toBe(true);
			await waitUntil(() => escapedAtContinuation && !live.isRetrying && !live.isStreaming);
			await Bun.sleep(20);

			expect(streamingAtContinuation).toBe(false);
			expect(mock.calls).toHaveLength(2);
			expect(live.isRetrying).toBe(false);
			await live.waitForIdle();
		} finally {
			waitSpy.mockRestore();
		}
	});
});
