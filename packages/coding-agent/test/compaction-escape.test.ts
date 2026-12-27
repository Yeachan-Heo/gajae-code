// Regression for #8347. No sleeps or provider traffic: the extension and mock
// provider wait on explicit release/abort gates. Real session continuation timers run.
// EventController receives maintenance events only; rendering is a fake UI shell.
// GoalModeController's separate 800ms UI scheduler is intentionally NOT instantiated.
import { afterAll, beforeAll, expect, test, vi } from "bun:test";
import { AsyncResource } from "node:async_hooks";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { loadExtensions } from "@gajae-code/coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@gajae-code/coding-agent/extensibility/extensions/runner";
import type { SessionBeforeCompactEvent } from "@gajae-code/coding-agent/extensibility/extensions/types";
import { submitInteractiveInput } from "@gajae-code/coding-agent/main";
import { CommandController } from "@gajae-code/coding-agent/modes/controllers/command-controller";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { InputController } from "@gajae-code/coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { createHumanCancellationMarker, humanCancellationPath } from "../src/gjc-runtime/ultragoal-cancellation";
import { PromptPreflightCancelledError } from "../src/session/internal/prompt-ingress-refusal";

const noop = () => {};
const hookGlobal = globalThis as typeof globalThis & {
	__reproCompactHook?: (event: SessionBeforeCompactEvent) => Promise<unknown>;
	__replaceFollowUp?: () => void;
};
function abortGate(signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	const gate = Promise.withResolvers<void>();
	signal?.addEventListener("abort", () => gate.resolve(), { once: true });
	return gate.promise;
}
beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme(false);
});
afterAll(() => {
	delete hookGlobal.__reproCompactHook;
	resetSettingsForTest();
});

async function runScenario(
	name: string,
	options: {
		overflow?: boolean;
		goal?: boolean;
		todo?: boolean;
		queue?: "steer" | "followUp";
		secondSteer?: boolean;
		allowCompaction?: boolean;
		foreignHold?: boolean;
		editorEscape?: boolean;
		preflight?: boolean;
		usagePreflight?: boolean;
		manual?: boolean;
		maintenanceOnly?: boolean;
		activeSubmission?: boolean;
		retireBranch?: boolean;
		skill?: boolean;
		newerDraft?: boolean;
		stripNewerImage?: boolean;
		swapMarkers?: boolean;
		freshFollowUp?: boolean;
		drainedPreflight?: boolean;
		hookVeto?: boolean;
		unwindBatch?: "beforeFlush" | "afterFlush" | "replaceAfterFlush";
		handbackMode?: "steer" | "followUp";
	} = {},
) {
	const temp = TempDir.createSync("repro-compact-esc-");
	const auth = await AuthStorage.create(path.join(temp.path(), "auth.db"));
	auth.setRuntimeApiKey("anthropic", "test-key");
	const registry = new ModelRegistry(auth);
	const manager = SessionManager.create(temp.path(), temp.path());
	const extensionPath = path.resolve(temp.path(), "compact-extension.ts");
	await Bun.write(
		extensionPath,
		`export default function(pi) {
			pi.on("session_before_compact", event => globalThis.__reproCompactHook(event));
			if (${!!options.freshFollowUp && !!options.newerDraft}) pi.on("input", () => globalThis.__replaceFollowUp?.());
			if (${!!options.stripNewerImage}) pi.on("input", event => {
				if (event.text.startsWith("newer draft")) return { text: "newer draft", images: [] };
			});
			if (${!!options.swapMarkers}) pi.on("input", event => {
				return {
					text: "prefix: " + event.text.replace("[image 1] [image 2]", "[image 2] [image 1]"),
					images: event.images?.slice().reverse(),
				};
			});
		}`,
	);
	const loaded = await loadExtensions([extensionPath], temp.path());
	expect(loaded.errors).toEqual([]);
	expect(loaded.extensions).toHaveLength(1);
	const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, temp.path(), manager, registry);
	const compactEntered = Promise.withResolvers<void>();
	const compactRelease = Promise.withResolvers<void>();
	let activity = Promise.withResolvers<"compaction" | "working">();
	const publish = (kind: "compaction" | "working") => {
		const previous = activity;
		activity = Promise.withResolvers<"compaction" | "working">();
		previous.resolve(kind);
	};
	const sequence: string[] = [];
	let hookCount = 0;
	hookGlobal.__reproCompactHook = async event => {
		const drained = options.drainedPreflight && ++hookCount === 2;
		sequence.push("compaction:hook-enter");
		compactEntered.resolve();
		publish("compaction");
		if (drained) await abortGate(event.signal);
		else await Promise.race([compactRelease.promise, abortGate(event.signal)]);
		sequence.push(`compaction:hook-exit:aborted=${event.signal.aborted}`);
		if (options.hookVeto || options.drainedPreflight) return { cancel: true };
		return {
			compaction: {
				summary: "compacted",
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {},
			},
		};
	};
	let calls = 0;
	const mock = createMockModel({
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		handler: async (_context, streamOptions) => {
			calls++;
			sequence.push(`request:${calls}:working`);
			if (calls === 1) {
				if (options.handbackMode || (options.manual && options.unwindBatch)) {
					publish("working");
					await abortGate(streamOptions?.signal);
					return { content: ["interrupted"] };
				}
				if (options.hookVeto && options.manual) {
					publish("working");
					await abortGate(streamOptions?.signal);
					return { content: ["never completed"] };
				}
				if (options.hookVeto && options.preflight) return { content: ["first answer"] };
				return options.overflow
					? { throw: "prompt is too long: 210000 tokens > 200000 maximum" }
					: { content: ["first answer"], usage: { input: 190000, output: 1000, totalTokens: 191000 } };
			}
			publish("working");
			await abortGate(streamOptions?.signal);
			sequence.push(`request:${calls}:signal-aborted`);
			return { content: ["never completed"] };
		},
	});
	const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, contextWindow: 200000 };
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: mock.stream,
	});
	for (let i = 0; i < 4; i++)
		manager.appendMessage({
			role: "user",
			content: `context ${i} ${"history ".repeat(12000)}`,
			timestamp: Date.now(),
		});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		modelRegistry: registry,
		extensionRunner: runner,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"todo.reminders": options.todo === true,
			"compaction.keepRecentTokens": 1000,
		}),
	});
	if (options.preflight) {
		session.settings.set("compaction.thresholdTokens", 1000);
		if (options.usagePreflight) {
			manager.appendMessage({
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				content: [{ type: "text", text: "previous answer" }],
				stopReason: "stop",
				usage: {
					input: 190000,
					output: 1000,
					totalTokens: 191000,
					cacheRead: 0,
					cacheWrite: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			});
		}
		agent.replaceMessages(session.buildDisplaySessionContext().messages);
	}
	session.setResourceSampler(() => ({ heapUsedBytes: 0, providerBytes: 0, messageCount: 0, imageBytes: 0 }));
	if (options.goal)
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "repro-goal",
				objective: "Keep working",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
		});
	if (options.todo)
		session.setTodoPhases([{ name: "repro", tasks: [{ content: "Keep working", status: "in_progress" }] }]);
	const handback = Promise.withResolvers<void>();
	let text = "";
	const listeners: Array<(data: string) => { consume?: boolean } | undefined> = [];
	const editor = {
		onEscape: undefined as (() => void) | undefined,
		setText: (value: string) => {
			text = value;
			if (value) handback.resolve();
		},
		getText: () => text,
		getCursor: () => ({ line: 0, col: text.length }),
		setCursor: noop,
		addToHistory: noop,
		setActionKeys: noop,
		setCustomKeyHandler: noop,
		clearCustomKeyHandlers: noop,
	};
	const ctx = {
		settings: session.settings,
		session,
		sessionManager: manager,
		editor,
		ui: {
			requestRender: noop,
			addInputListener: (listener: (typeof listeners)[number]) => {
				listeners.push(listener);
				return noop;
			},
		},
		keybindings: {
			getKeys: (action: string) => (action === "app.interrupt" ? ["escape"] : []),
			getDisplayString: () => "",
		},
		isInitialized: true,
		pendingImages: [],
		skillCommands: new Map(),
		compactionQueuedMessages: [],
		lastEscapeTime: 0,
		lastComposerClearEscapeTime: 0,
		locallySubmittedUserSignatures: new Set(),
		statusContainer: { addChild: noop, removeChild: noop, clear: noop },
		chatContainer: { addChild: noop },
		statusLine: { invalidate: noop },
		hasActiveBtw: () => false,
		hasPendingSubmission: () => false,
		cancelPendingSubmission: () => false,
		clearEditor: () => editor.setText(""),
		shutdown: async () => {},
		updatePendingMessagesDisplay: noop,
		updateEditorBorderColor: noop,
		updateEditorTopBorder: noop,
		showStatus: (value: string) => sequence.push(`status:${value}`),
		showWarning: (value: string) => sequence.push(`warning:${value}`),
		showError: (value: string) => {
			if (options.manual && value === "Compaction cancelled") return;
			throw new Error(value);
		},
		rebuildChatFromMessages: noop,
		showTreeSelector: noop,
		showUserMessageSelector: noop,
		recordLocalSubmission: () => noop,
		ensureLoadingAnimation: () => {
			sequence.push("indicator:working");
			ctx.loadingAnimation = { stop: noop } as InteractiveModeContext["loadingAnimation"];
		},
		stopLoadingAnimation: () => {
			ctx.loadingAnimation = undefined;
		},
		loadingAnimation: undefined,
	} as unknown as InteractiveModeContext;
	const input = new InputController(ctx);
	input.setupKeyHandlers();
	const uiHelpers = new UiHelpers(ctx);
	const flushedBatches: InteractiveModeContext["compactionQueuedMessages"][] = [];
	ctx.flushCompactionQueue = value => {
		flushedBatches.push(ctx.compactionQueuedMessages);
		const flushing = uiHelpers.flushCompactionQueue(value);
		if (options.unwindBatch === "replaceAfterFlush" && flushedBatches.length === 1) {
			expect(session.isCompacting).toBe(true);
			// Repeat the Esc handback while the end hook is still on the stack.
			input.restoreQueuedMessagesToEditor();
			expect(ctx.compactionQueuedMessages).not.toBe(flushedBatches[0]);
			uiHelpers.queueCompactionMessage("submitted during cancellation", "followUp", {
				ownsComposer: false,
				editor: ctx.editor,
			});
		}
		if (options.unwindBatch === "afterFlush" && flushedBatches.length === 1) {
			// Simulate an input extension completing after the empty end-event
			// flush, but before the session clears its compaction flag.
			expect(session.isCompacting).toBe(true);
			ctx.compactionQueuedMessages.push({ text: "submitted during cancellation", mode: "followUp" });
		}
		return flushing;
	};
	const events = new EventController(ctx);
	// Terminal UI callbacks originate outside the prompt admission async context.
	// Preserve that boundary for this in-process event projection too.
	const uiScope = new AsyncResource("repro-ui");
	session.subscribe(async event => {
		if (event.type === "auto_compaction_start") sequence.push(`compaction:start:${event.reason}`);
		if (event.type === "auto_compaction_end")
			sequence.push(`compaction:end:aborted=${event.aborted}:willRetry=${event.willRetry}`);
		if (event.type === "agent_end") sequence.push(`agent:end:${event.stopReason}`);
		if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end")
			await uiScope.runInAsyncScope(() => events.handleEvent(event));
		if (event.type === "agent_start") ctx.ensureLoadingAnimation();
	});
	let presses = 0;
	const press = () => {
		presses++;
		sequence.push(
			`Esc:${presses}:compacting=${session.isCompacting}:streaming=${session.isStreaming}:queued=${session.queuedMessageCount}:uiQueued=${ctx.compactionQueuedMessages.length}`,
		);
		if (options.maintenanceOnly && session.isCompacting) session.abortCompaction();
		else if (options.editorEscape || !listeners.some(listener => listener("\x1b")?.consume)) editor.onEscape?.();
	};
	const mode = options.activeSubmission ? new InteractiveMode(session, "test") : undefined;
	let reconciled = 0;
	if (mode) {
		ctx.editor = mode.editor;
		mode.addMessageToChat = () => [];
		mode.ui.requestRender = noop;
		mode.rebuildChatFromMessages = () => {
			reconciled++;
		};
	}
	const submissionText = options.newerDraft
		? 'inspect [image 2] source="/tmp/[image 2].png" again [image 2]'
		: options.swapMarkers
			? "prefix: inspect [image 2] [image 1]"
			: "inspect this [image 1]";
	const original = options.swapMarkers ? "inspect [image 1] [image 2]" : submissionText;
	const images = [{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" }];
	if (options.swapMarkers) images.push({ ...images[0], data: "d29ybGQ=" });
	try {
		if (options.handbackMode) {
			session.settings.set("compaction.enabled", false);
			const working = activity.promise;
			const running = session.prompt("live stream");
			expect(await working).toBe("working");
			await session.prompt("untracked UI input [image 3]", { streamingBehavior: options.handbackMode, images });
			expect(session.getQueuedMessageEntries()).toHaveLength(1);
			const abortEntered = Promise.withResolvers<void>();
			const abortRelease = Promise.withResolvers<void>();
			const originalAbort = session.abort.bind(session);
			const abortSpy = vi.spyOn(session, "abort").mockImplementation(async abortOptions => {
				if (abortOptions?.cause === "compaction") {
					abortEntered.resolve();
					await abortRelease.promise;
				}
				await originalAbort(abortOptions);
			});
			try {
				const compact = new CommandController(ctx).handleCompactCommand();
				await abortEntered.promise;
				const newer = { ...images[0], data: "bmV3ZXI=" };
				ctx.pendingImages = [newer];
				editor.setText("newer [image 1]");
				press();
				expect(text).toBe("untracked UI input [image 2]\n\nnewer [image 1]");
				abortRelease.resolve();
				await compact;
				await running;
				expect(ctx.pendingImages).toEqual([newer, ...images]);
				expect(text).toBe("untracked UI input [image 2]\n\nnewer [image 1]");
				expect(session.getQueuedMessageEntries()).toEqual([]);
				expect(agent.hasQueuedMessages()).toBe(false);
				expect(calls).toBe(1);
				return { presses, calls, sequence };
			} finally {
				abortRelease.resolve();
				abortSpy.mockRestore();
			}
		}
		function attachOriginal(active: InteractiveMode) {
			active.pendingImages = options.newerDraft ? [{ ...images[0], data: "b2xk" }, ...images] : [...images];
		}
		const newerDraft = 'newer draft [image 1] source="/tmp/[image 1].png"';
		const newerImage = { ...images[0], data: "bmV3ZXI=" };
		async function prepareActive(active: InteractiveMode) {
			const controller = new InputController(active);
			attachOriginal(active);
			await controller.submitText(original, { ownsComposer: true, editor: active.editor });
			const submission = controller.takeDeferredSubmission();
			if (!submission) throw new Error("Missing deferred submission");
			expect(submission.text).toBe(submissionText);
			expect(submission.images).toEqual(options.swapMarkers ? [images[1], images[0]] : images);
			return submission;
		}
		function submitActive(active: InteractiveMode) {
			if (options.skill) {
				attachOriginal(active);
				return new InputController(active).submitText(`/skill:inspect ${original}`, {
					ownsComposer: true,
					editor: active.editor,
				});
			}
			if (!options.freshFollowUp) {
				return prepareActive(active).then(submission => submitInteractiveInput(active, session, submission));
			}
			active.editor.setText(original);
			attachOriginal(active);
			if (options.newerDraft) {
				hookGlobal.__replaceFollowUp = () => {
					delete hookGlobal.__replaceFollowUp;
					active.editor.setText(newerDraft);
					active.pendingImages = [newerImage];
				};
			}
			return new InputController(active).handleFollowUp();
		}
		if (options.skill) {
			const filePath = temp.join("SKILL.md");
			await Bun.write(filePath, "---\nname: inspect\ndescription: Inspect\n---\nInspect the attachment.");
			const commands = mode?.skillCommands ?? ctx.skillCommands;
			commands.set("skill:inspect", {
				name: "inspect",
				description: "Inspect",
				filePath,
				baseDir: temp.path(),
				source: "test",
			});
		}
		const prompt = options.manual
			? new CommandController(ctx).executeCompaction()
			: mode
				? submitActive(mode)
				: session.prompt("perform the task");
		await compactEntered.promise;
		expect(session.isCompacting).toBe(true);
		// /new fences the old branch before aborting, before the session id changes.
		if (options.retireBranch) manager.invalidateBranchGeneration();
		if (mode && options.newerDraft && !options.freshFollowUp) {
			const draft = newerDraft;
			mode.pendingImages = [newerImage];
			if (options.stripNewerImage) {
				// Enter empties the editor before the input hook runs.
				const attachments = mode.pendingImages;
				await new InputController(mode).submitText(draft, { ownsComposer: true, editor: mode.editor });
				expect(mode.compactionQueuedMessages).toHaveLength(0);
				expect(mode.editor.getText()).toBe(draft);
				expect(mode.pendingImages).toBe(attachments);
			} else {
				mode.editor.setText(draft);
			}
		}
		if (options.queue) {
			if (options.drainedPreflight && options.skill) {
				ctx.compactionQueuedMessages.push({
					text: "/skill:inspect expanded",
					originalText: "/skill:inspect raw",
					mode: options.queue,
				});
			}
			ctx.compactionQueuedMessages.push({
				text: "prefix: queued during compaction",
				originalText: "queued during compaction",
				mode: options.queue,
			});
		}
		let next = activity.promise;
		if (options.drainedPreflight) {
			// Veto manual compaction so the unchanged history forces fresh preflight.
			compactRelease.resolve();
			expect(await next).toBe("compaction");
			expect(ctx.compactionQueuedMessages).toHaveLength(0);
			press();
			await prompt;
			await handback.promise;
			await session.waitForIdle();
			await uiHelpers.flushCompactionQueue();
			expect(text).toBe(
				options.skill ? "/skill:inspect raw\n\nqueued during compaction" : "queued during compaction",
			);
			expect(session.getQueuedMessageEntries()).toEqual([]);
			expect(ctx.compactionQueuedMessages).toHaveLength(0);
			expect(calls).toBe(0);
			return { presses, calls, sequence };
		}
		if (options.foreignHold) {
			await Bun.write(
				humanCancellationPath(temp.path(), manager.getSessionId()),
				JSON.stringify(await createHumanCancellationMarker(temp.path(), manager.getSessionId())),
			);
		}
		if (options.allowCompaction || options.hookVeto) compactRelease.resolve();
		else press();
		if (options.unwindBatch) {
			expect(session.isCompacting).toBe(true);
			session.settings.set("compaction.enabled", false);
			if (options.unwindBatch === "beforeFlush") {
				ctx.compactionQueuedMessages.push({ text: "submitted during cancellation", mode: "followUp" });
			}
			const replacement = ctx.compactionQueuedMessages;
			await prompt;
			expect(flushedBatches).toContain(replacement);
			expect(await next).toBe("working");
			next = activity.promise;
			press();
		}
		const completion =
			options.preflight && !options.manual && !mode && !options.hookVeto && !options.allowCompaction
				? Promise.resolve(expect(prompt).rejects.toBeInstanceOf(PromptPreflightCancelledError))
				: prompt;
		let injectedSteer = false;
		for (;;) {
			// UiHelpers may defer its real queue flush until compaction unwinds. Session
			// idle alone does not prove that UI-owned queue is empty; await its next gate.
			const outcome = await Promise.race([
				next,
				...(ctx.compactionQueuedMessages.length
					? []
					: [completion.then(() => session.waitForIdle()).then(() => "idle" as const)]),
			]);
			sequence.push(`after-Esc:${outcome}`);
			if (outcome === "idle") break;
			expect(presses).toBeLessThan(6);
			if (outcome === "working" && options.secondSteer && !injectedSteer) {
				await session.steer("steer waiting when second Esc arrives");
				injectedSteer = true;
			}
			next = activity.promise;
			if (options.hookVeto && outcome === "compaction") continue;
			press();
		}
		await completion;
		await session.waitForIdle();
		sequence.push(
			`idle:streaming=${session.isStreaming}:compacting=${session.isCompacting}:queued=${session.queuedMessageCount}:uiQueued=${ctx.compactionQueuedMessages.length}`,
		);
		expect(session.isStreaming).toBe(false);
		expect(session.isCompacting).toBe(false);
		expect(session.queuedMessageCount).toBe(0);
		expect(ctx.compactionQueuedMessages).toHaveLength(0);
		// A stale deferred UI flush must not replay the cancelled batch after idle.
		await uiHelpers.flushCompactionQueue();
		expect(presses, `${name}: ${sequence.join(" -> ")}`).toBe(
			options.unwindBatch ? 2 : options.foreignHold || (options.hookVeto && !options.goal && !options.queue) ? 0 : 1,
		);
		expect(calls).toBe(
			options.unwindBatch
				? options.manual
					? 1
					: 2
				: options.hookVeto
					? !options.manual && (options.goal || options.queue)
						? 2
						: 1
					: options.preflight || options.manual
						? 0
						: options.allowCompaction && !options.foreignHold
							? 2
							: 1,
		);
		expect(text).toBe(options.queue && !options.hookVeto && !mode ? "queued during compaction" : "");
		if (mode && (options.retireBranch || options.skill)) {
			expect(mode.editor.getText()).toBe(
				options.skill
					? '/skill:inspect inspect [image 1] source="/tmp/[image 2].png" again [image 1]\n\nnewer draft [image 2] source="/tmp/[image 1].png"'
					: newerDraft,
			);
			expect(mode.pendingImages).toEqual(options.skill ? [...images, newerImage] : [newerImage]);
			expect(mode.hasPendingSubmission()).toBe(false);
			return { presses, calls, sequence };
		}
		if (mode) {
			expect(mode.editor.getText()).toBe(
				options.newerDraft
					? 'inspect [image 1] source="/tmp/[image 2].png" again [image 1]\n\nnewer draft [image 2] source="/tmp/[image 1].png"'
					: options.queue
						? `${original}\n\nqueued during compaction`
						: original,
			);
			expect(mode.pendingImages).toEqual(
				options.newerDraft ? [...images, { ...images[0], data: "bmV3ZXI=" }] : images,
			);
			expect(mode.hasPendingSubmission()).toBe(false);
			expect(mode.optimisticUserMessageSignature).toBeUndefined();
			expect(reconciled).toBe(options.freshFollowUp ? 0 : 1);
			if (options.newerDraft || options.swapMarkers) {
				const retry = new InputController(mode);
				const sent: InteractiveModeContext["pendingImages"][] = [];
				mode.onInputCallback = submission => {
					if (options.swapMarkers) {
						expect(submission.text).toBe(
							options.queue ? `${submissionText}\n\nqueued during compaction` : submissionText,
						);
					}
					sent.push(submission.images ?? []);
				};
				await retry.submitText(mode.editor.getText(), { ownsComposer: true, editor: mode.editor });
				expect(sent).toEqual([
					options.swapMarkers ? [images[1], images[0]] : [...images, { ...images[0], data: "bmV3ZXI=" }],
				]);
			}
		}
		if (options.goal) expect(session.getGoalModeState()?.goal.status).toBe("active");
		return { presses, calls, sequence };
	} finally {
		delete hookGlobal.__replaceFollowUp;
		mode?.stop();
		compactRelease.resolve();
		events.dispose();
		uiScope.emitDestroy();
		await session.abort();
		await session.dispose();
		await registry.dispose();
		auth.close();
		temp.removeSync();
	}
}

test("a threshold abort", async () => {
	expect((await runScenario("threshold")).presses).toBe(1);
}, 20000);
test("b overflow abort", async () => {
	expect((await runScenario("overflow", { overflow: true })).presses).toBe(1);
}, 20000);
test("foreign hold vetoes completed overflow retry without a local stop", async () => {
	await runScenario("foreign-hold", { overflow: true, goal: true, allowCompaction: true, foreignHold: true });
}, 20000);
test("b control completed overflow retries", async () => {
	expect((await runScenario("overflow-success-control", { overflow: true, allowCompaction: true })).calls).toBe(2);
}, 20000);
// The seeded high-token tail causes both usage-based and estimated preflight
// checks to compact again. Each abort is intentionally pressed at hook entry.
test("c queued follow-up", async () => {
	await runScenario("queued-follow-up", { queue: "followUp" });
}, 20000);
test("c queued steer", async () => {
	await runScenario("queued-steer", { queue: "steer" });
}, 20000);
test("d active goal stops with one Esc", async () => {
	await runScenario("active-goal", { goal: true });
}, 20000);
test("todo continuation", async () => {
	await runScenario("active-todo", { todo: true });
}, 20000);
test("goal cannot resume to consume a later steer", async () => {
	await runScenario("goal-plus-second-steer", { goal: true, secondSteer: true });
}, 20000);

test("goal plus compaction-local steer is restored", async () => {
	await runScenario("goal-plus-steer", { goal: true, queue: "steer" });
}, 20000);

test("editor Esc also interrupts maintenance and restores input", async () => {
	await runScenario("editor-escape", { editorEscape: true, goal: true, queue: "followUp" });
}, 20000);

test("preflight Esc cancels before the first provider request", async () => {
	await runScenario("preflight", { preflight: true });
}, 20000);

test("an aborted preflight result alone prevents provider admission", async () => {
	await runScenario("preflight-maintenance-result", { preflight: true, maintenanceOnly: true });
}, 20000);

test("manual compaction editor Esc restores queued input without replay", async () => {
	await runScenario("manual", { manual: true, editorEscape: true, queue: "steer" });
}, 20000);

test("an aborted usage-based preflight does not start another context check or request", async () => {
	await runScenario("usage-preflight", { preflight: true, usagePreflight: true, maintenanceOnly: true });
}, 20000);

test("an aborted post-turn result alone skips goal completion", async () => {
	await runScenario("post-turn-maintenance-result", { goal: true, maintenanceOnly: true });
}, 20000);

test("a retired Enter preflight cannot hand attachments back to the successor", async () => {
	await runScenario("retired", { preflight: true, activeSubmission: true, newerDraft: true, retireBranch: true });
}, 20000);

test("skill preflight Esc restores the original command and sparse attachment ahead of newer input", async () => {
	await runScenario("skill", { preflight: true, activeSubmission: true, newerDraft: true, skill: true });
}, 20000);

test("preflight Esc restores the active multimodal submission and reconciles its optimistic entry", async () => {
	await runScenario("active-submission", { preflight: true, activeSubmission: true });
}, 20000);

test("preflight Esc restores the active attachment ahead of queued input", async () => {
	await runScenario("active-and-queued", { preflight: true, activeSubmission: true, queue: "followUp" });
}, 20000);

test("preflight Esc retries a sparse attachment before the newer draft without rewriting source paths", async () => {
	await runScenario("active-and-newer", { preflight: true, activeSubmission: true, newerDraft: true });
}, 20000);

test("preflight Esc keeps both drafts when a hook strips the newer image during compaction", async () => {
	await runScenario("stripped-image", {
		preflight: true,
		activeSubmission: true,
		newerDraft: true,
		stripNewerImage: true,
	});
}, 20000);

test("preflight Esc restores original attachments and retry applies the prefix and image swap once", async () => {
	await runScenario("swapped-markers", { preflight: true, activeSubmission: true, swapMarkers: true });
}, 20000);

test("fresh follow-up preflight Esc keeps the draft and image replaced during the input hook", async () => {
	await runScenario("fresh-follow-up-replaced", {
		preflight: true,
		activeSubmission: true,
		freshFollowUp: true,
		newerDraft: true,
	});
}, 20000);

test("fresh follow-up preflight Esc restores the original attachments ahead of queued text", async () => {
	await runScenario("fresh-follow-up", {
		preflight: true,
		activeSubmission: true,
		freshFollowUp: true,
		swapMarkers: true,
		queue: "followUp",
	});
}, 20000);

test("a hook veto skips estimated preflight compaction without cancelling the prompt", async () => {
	await runScenario("hook-preflight", { preflight: true, hookVeto: true });
}, 20000);

test("a hook veto skips usage preflight compaction without cancelling the prompt", async () => {
	await runScenario("hook-usage-preflight", { preflight: true, usagePreflight: true, hookVeto: true });
}, 20000);

test("a hook veto delivers the compaction queue", async () => {
	await runScenario("hook-queue", { preflight: true, hookVeto: true, queue: "followUp" });
}, 20000);

test("a post-turn hook veto does not suppress goal continuation", async () => {
	await runScenario("hook-goal", { goal: true, hookVeto: true });
}, 20000);

test("Esc during fresh preflight restores the first drained original draft once", async () => {
	await runScenario("drained-preflight", { manual: true, preflight: true, queue: "followUp", drainedPreflight: true });
}, 20000);

test("Esc during a drained skill's fresh preflight restores the command and tail without replay", async () => {
	await runScenario("drained-skill", {
		manual: true,
		preflight: true,
		queue: "followUp",
		drainedPreflight: true,
		skill: true,
	});
}, 20000);

test("a manual compaction hook veto delivers queued input", async () => {
	await runScenario("manual-hook-queue", { manual: true, hookVeto: true, queue: "followUp" });
}, 20000);

for (const manual of [false, true]) {
	test(`a replacement UI batch drains after ${manual ? "manual" : "automatic"} cancellation`, async () => {
		await runScenario("replacement-batch", { manual, queue: "followUp", unwindBatch: "beforeFlush" });
	}, 20000);
}

test("a late submission drains after an empty auto-compaction end flush", async () => {
	await runScenario("late-batch", { queue: "followUp", unwindBatch: "afterFlush" });
}, 20000);

test("a batch replaced during the end hook drains without a second end event", async () => {
	await runScenario("end-hook-replacement", { queue: "followUp", unwindBatch: "replaceAfterFlush" });
}, 20000);

for (const handbackMode of ["steer", "followUp"] as const) {
	test(`manual compaction does not replay an untracked ${handbackMode} handed back during initial abort`, async () => {
		await runScenario("manual-session-handback", { manual: true, handbackMode });
	}, 20000);
}
