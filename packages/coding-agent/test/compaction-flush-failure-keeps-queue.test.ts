/**
 * Contract: when delivering the messages typed during compaction fails, the batch goes back to
 * the compaction queue and the input that flush queued leaves the session queue. Messages that
 * were queued in the session before the flush (an extension's prompt, for example), and messages
 * queued after the flush finished delivering, stay queued; they are never discarded with the
 * failed batch.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai/models";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";

describe("flushCompactionQueue failure", () => {
	it("arms one retry for an empty batch and delivers a late submission exactly once", async () => {
		const release = Promise.withResolvers<void>();
		const sleep = vi.spyOn(Bun, "sleep").mockImplementation(() => release.promise);
		const prompt = vi.fn(async () => {});
		const live = {
			isCompacting: true,
			collectQueuedMessages: (_owned: unknown, deliver: () => Promise<void>) => deliver(),
			prompt,
		};
		const ctx = flushContext(live as unknown as AgentSession, [], vi.fn());
		const helper = new UiHelpers(ctx);
		try {
			await helper.flushCompactionQueue();
			await helper.flushCompactionQueue();
			expect(sleep).toHaveBeenCalledTimes(1);
			ctx.compactionQueuedMessages.push({ text: "late input", mode: "followUp" });
			live.isCompacting = false;
			release.resolve();
			await release.promise;
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(prompt).toHaveBeenCalledWith("late input", expect.objectContaining({ streamingBehavior: "followUp" }));
			expect(ctx.compactionQueuedMessages).toHaveLength(0);
		} finally {
			live.isCompacting = false;
			release.resolve();
			sleep.mockRestore();
		}
	});

	it("returns the entire detached batch before newer input without dispatching the remainder", async () => {
		const preflight = Promise.withResolvers<void>();
		const prompt = vi.fn(() => preflight.promise);
		const live = {
			collectQueuedMessages: (_owned: unknown, deliver: () => Promise<void>) => deliver(),
			prompt,
			promptCustomMessage: vi.fn(),
			customCommands: [],
		};
		const ctx = flushContext(
			live as unknown as AgentSession,
			[
				{ text: "prefix: first", originalText: "first", mode: "steer" },
				{ text: "prefix: second", originalText: "second", mode: "steer" },
				{ text: "/skill:inspect", mode: "followUp" },
			],
			vi.fn(),
		);
		Object.assign(ctx, { pendingImages: [], ui: { requestRender: vi.fn() }, updateEditorBorderColor: vi.fn() });
		ctx.skillCommands.set("skill:inspect", {
			name: "inspect",
			description: "Inspect",
			filePath: "/unused/SKILL.md",
			baseDir: "/unused",
			source: "test",
		});
		const setText = vi.spyOn(ctx.editor, "setText");
		const helper = new UiHelpers(ctx);
		const flush = helper.flushCompactionQueue();
		ctx.editor.getText = () => "newer";
		preflight.reject(Object.assign(new Error("cancelled"), { name: "PromptPreflightCancelledError" }));
		await flush;
		await helper.flushCompactionQueue();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(live.promptCustomMessage).not.toHaveBeenCalled();
		expect(setText).toHaveBeenCalledTimes(1);
		expect(setText).toHaveBeenCalledWith("first\n\nsecond\n\n/skill:inspect\n\nnewer");
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	for (const action of ["Esc", "/new", "branch change"] as const) {
		it(`fences a skill still loading after admission on ${action}`, async () => {
			const { live, running } = await startStreamingSession();
			const loading = Promise.withResolvers<void>();
			const content = Promise.withResolvers<string>();
			const prompt = vi.spyOn(live, "prompt").mockImplementation(async (_text, options) => {
				options?.onPreflightAccepted?.();
			});
			const custom = vi.spyOn(live, "promptCustomMessage").mockResolvedValue(undefined);
			const showError = vi.fn();
			const ctx = flushContext(
				live,
				[
					{ text: "accepted", mode: "steer" },
					{ text: "/skill:inspect expanded", originalText: "/skill:inspect raw", mode: "followUp" },
					{ text: "prefix: tail", originalText: "tail", mode: "steer" },
				],
				showError,
			);
			let branch = 0;
			let sessionId = live.sessionId;
			Object.assign(ctx, {
				sessionManager: {
					getSessionId: () => sessionId,
					getBranchGeneration: () => branch,
					getCwd: () => tempDir.path(),
				},
				pendingImages: [],
				ui: { requestRender: vi.fn() },
				updateEditorBorderColor: vi.fn(),
			});
			ctx.skillCommands.set("skill:inspect", {
				name: "inspect",
				description: "Inspect",
				filePath: tempDir.join("SKILL.md"),
				baseDir: tempDir.path(),
				source: "test",
				loadContent: () => {
					loading.resolve();
					return content.promise;
				},
			});
			const setText = vi.spyOn(ctx.editor, "setText");
			const helper = new UiHelpers(ctx);
			const flush = helper.flushCompactionQueue();
			await loading.promise;
			ctx.editor.getText = () => "newer";
			if (action === "/new") sessionId = "successor";
			if (action === "branch change") branch++;
			await live.abort();
			await running.catch(() => {});
			content.resolve("loaded");
			await flush;
			await helper.flushCompactionQueue();
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(custom).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(ctx.compactionQueuedMessages).toEqual([]);
			if (action === "Esc") {
				expect(setText).toHaveBeenCalledTimes(1);
				expect(setText).toHaveBeenCalledWith("/skill:inspect raw\n\ntail\n\nnewer");
			} else {
				expect(setText).not.toHaveBeenCalled();
			}
		});
	}

	for (const outcome of [
		"cancelled",
		"accepted",
		"session replacement",
		"session id change",
		"branch change",
	] as const) {
		it(`returns only the owned unsent suffix after skill preflight: ${outcome}`, async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const live = {
				collectQueuedMessages: (_owned: unknown, deliver: () => Promise<void>) => deliver(),
				dropQueuedUserInput: vi.fn(),
				sendCustomMessage: vi.fn(async () => {}),
				promptCustomMessage: vi.fn(async (_message: unknown, options: { onPreflightAccepted: () => void }) => {
					if (outcome === "accepted") options.onPreflightAccepted();
					entered.resolve();
					await release.promise;
					throw Object.assign(new Error("cancelled"), { name: "PromptPreflightCancelledError" });
				}),
				prompt: vi.fn(async () => {}),
			};
			const showError = vi.fn();
			const ctx = flushContext(
				live as unknown as AgentSession,
				[
					{
						text: "/skill:inspect sent /skill:inspect expanded",
						originalText: "/skill:inspect sent /skill:inspect raw",
						mode: "steer",
					},
					{ text: "prefix: tail", originalText: "tail", mode: "followUp" },
				],
				showError,
			);
			let sessionId = "initial";
			let branch = 0;
			Object.assign(ctx, {
				sessionManager: {
					getSessionId: () => sessionId,
					getBranchGeneration: () => branch,
					getCwd: () => tempDir.path(),
				},
				pendingImages: [],
				ui: { requestRender: vi.fn() },
				updateEditorBorderColor: vi.fn(),
			});
			ctx.skillCommands.set("skill:inspect", {
				name: "inspect",
				description: "Inspect",
				filePath: tempDir.join("SKILL.md"),
				baseDir: tempDir.path(),
				source: "test",
				loadContent: async () => "loaded",
			});
			const setText = vi.spyOn(ctx.editor, "setText");
			const helper = new UiHelpers(ctx);
			const flushing = helper.flushCompactionQueue();
			await entered.promise;
			ctx.editor.getText = () => "newer";
			if (outcome === "session replacement") Object.assign(ctx, { session: { ...live } });
			if (outcome === "session id change") sessionId = "successor";
			if (outcome === "branch change") branch++;
			release.resolve();
			await flushing;
			await helper.flushCompactionQueue();
			expect(live.sendCustomMessage).toHaveBeenCalledTimes(1);
			expect(live.promptCustomMessage).toHaveBeenCalledTimes(1);
			expect(live.prompt).not.toHaveBeenCalled();
			expect(live.dropQueuedUserInput).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(ctx.compactionQueuedMessages).toEqual([]);
			if (outcome === "cancelled" || outcome === "accepted") {
				expect(setText).toHaveBeenCalledTimes(1);
				expect(setText).toHaveBeenCalledWith(
					outcome === "accepted" ? "tail\n\nnewer" : "/skill:inspect raw\n\ntail\n\nnewer",
				);
			} else {
				expect(setText).not.toHaveBeenCalled();
			}
		});
	}

	it("does not replay a first prompt cancelled after acceptance", async () => {
		const prompt = vi.fn(async (_text: string, options: { onPreflightAccepted: () => void }) => {
			options.onPreflightAccepted();
			throw Object.assign(new Error("cancelled"), { name: "PromptPreflightCancelledError" });
		});
		const live = {
			collectQueuedMessages: (_owned: unknown, deliver: () => Promise<void>) => deliver(),
			dropQueuedUserInput: vi.fn(),
			prompt,
		};
		const ctx = flushContext(live as unknown as AgentSession, [{ text: "accepted", mode: "steer" }], vi.fn());
		const setText = vi.spyOn(ctx.editor, "setText");
		const helper = new UiHelpers(ctx);
		await helper.flushCompactionQueue();
		await helper.flushCompactionQueue();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(setText).not.toHaveBeenCalled();
		expect(live.dropQueuedUserInput).not.toHaveBeenCalled();
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	it("arms a fresh watcher for input arriving after an empty replacement and a polling tick", async () => {
		const tick = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sleep = vi
			.spyOn(Bun, "sleep")
			.mockImplementation(() => release.promise)
			.mockImplementationOnce(() => tick.promise);
		const prompt = vi.fn(async () => {});
		const live = {
			isCompacting: true,
			collectQueuedMessages: (_owned: unknown, deliver: () => Promise<void>) => deliver(),
			prompt,
		};
		const ctx = flushContext(live as unknown as AgentSession, [{ text: "cancelled", mode: "steer" }], vi.fn());
		const helper = new UiHelpers(ctx);
		try {
			await helper.flushCompactionQueue({ willRetry: true });
			ctx.compactionQueuedMessages = [];
			tick.resolve();
			await tick.promise;
			helper.queueCompactionMessage("replacement", "followUp");
			expect(prompt).not.toHaveBeenCalled();
			live.isCompacting = false;
			release.resolve();
			await release.promise;
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(prompt).toHaveBeenCalledWith("replacement", expect.objectContaining({ streamingBehavior: "followUp" }));
			expect(ctx.compactionQueuedMessages).toHaveLength(0);
		} finally {
			live.isCompacting = false;
			tick.resolve();
			release.resolve();
			sleep.mockRestore();
		}
	});

	it("does not let a delayed flush replay a cancelled or replacement batch", async () => {
		const release = Promise.withResolvers<void>();
		const sleep = vi.spyOn(Bun, "sleep").mockImplementation(() => release.promise);
		const live = { isCompacting: true } as AgentSession;
		const ctx = {
			session: live,
			compactionQueuedMessages: [{ text: "cancelled input", mode: "steer" }],
		} as InteractiveModeContext;
		const helper = new UiHelpers(ctx);
		const flush = vi.spyOn(helper, "flushCompactionQueue");
		try {
			await helper.flushCompactionQueue();
			expect(sleep).toHaveBeenCalledTimes(1);
			// InputController restores the old batch by replacing the queue. A later
			// submission is not owned by the old flush, even when maintenance ends.
			ctx.compactionQueuedMessages = [{ text: "new input", mode: "followUp" }];
			(live as { isCompacting: boolean }).isCompacting = false;
			release.resolve();
			await release.promise;
			expect(flush).toHaveBeenCalledTimes(1);
			expect(ctx.compactionQueuedMessages).toEqual([{ text: "new input", mode: "followUp" }]);
		} finally {
			release.resolve();
			flush.mockRestore();
			sleep.mockRestore();
		}
	});

	let tempDir: TempDir;
	let session: AgentSession | undefined;
	const authStorages: AuthStorage[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-compaction-flush-failure-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			for (const authStorage of authStorages.splice(0)) authStorage.close();
		}
	});

	afterAll(async () => {
		await tempDir?.remove();
	});

	/** A session whose first turn is still streaming (a 60 s mock delay the abort cancels). */
	async function startStreamingSession(): Promise<{ live: AgentSession; running: Promise<void> }> {
		const started = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			convertToLlm,
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(tempDir.join(`auth-${authStorages.length}.db`));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
		});
		session = live;
		const running = live.prompt("first task");
		await started.promise;
		return { live, running };
	}

	function flushContext(live: AgentSession, typed: CompactionQueuedMessage[], showError: (message: string) => void) {
		return {
			session: live,
			compactionQueuedMessages: [...typed],
			pendingMessagesContainer: { clear: () => {}, addChild: () => {}, removeChild: () => {} },
			editor: { addToHistory: () => {}, setText: () => {}, getText: () => "" },
			keybindings: { getDisplayString: () => "Alt+Up" },
			skillCommands: new Map(),
			fileSlashCommands: new Set<string>(),
			locallySubmittedUserSignatures: new Set<string>(),
			isKnownSlashCommand: () => false,
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
			updatePendingMessagesDisplay: () => {},
			showStatus: () => {},
			showError,
		} as unknown as InteractiveModeContext;
	}

	it("keeps messages queued before the flush when delivering the compaction queue fails", async () => {
		const { live, running } = await startStreamingSession();

		// Queued in the session before the flush runs: an extension's prompt.
		await live.sendUserMessage("from the extension", { deliverAs: "followUp" });

		// The second typed message fails to deliver.
		// gajae delivers typed messages through prompt() with a streaming behavior.
		const prompt = live.prompt.bind(live);
		let deliveries = 0;
		vi.spyOn(live, "prompt").mockImplementation(async (text, options) => {
			if (++deliveries === 2) throw new Error("delivery failed");
			return prompt(text, options);
		});
		const typed: CompactionQueuedMessage[] = [
			{ text: "typed one", mode: "steer" },
			{ text: "typed two", mode: "steer" },
		];
		const ctx = flushContext(live, typed, () => {});

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });

		// The failed batch is held for retry, and the input it queued left the session queue ...
		expect(ctx.compactionQueuedMessages).toEqual(typed);
		expect(live.getQueuedMessages().steering).toEqual([]);
		// ... but the extension's prompt queued before the flush is still there.
		expect(live.getQueuedMessages().followUp).toEqual(["from the extension"]);

		await live.abort();
		await running.catch(() => {});
	});

	it("keeps messages queued after the flush returned when its first prompt fails later", async () => {
		const { live, running } = await startStreamingSession();

		// The first typed prompt is fire-and-forget; its setup fails only after the flush returns.
		const setupFails = Promise.withResolvers<void>();
		const prompted = Promise.withResolvers<void>();
		const prompt = live.prompt.bind(live);
		let calls = 0;
		vi.spyOn(live, "prompt").mockImplementation(async (text, options) => {
			if (++calls > 1) return prompt(text, options);
			prompted.resolve();
			await setupFails.promise;
			throw new Error("No API key found");
		});
		const typed: CompactionQueuedMessage[] = [
			{ text: "typed first", mode: "steer" },
			{ text: "typed second", mode: "steer" },
		];
		// The restore reports the failure last, once the queues are settled.
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, typed, () => reported.resolve());

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await prompted.promise;
		expect(live.getQueuedMessages().steering).toEqual(["typed second"]);

		// Something else queues a prompt while the first prompt is still being set up.
		await live.sendUserMessage("queued afterwards", { deliverAs: "followUp" });
		setupFails.resolve();
		await reported.promise;
		expect(ctx.compactionQueuedMessages).toEqual(typed);

		// The flush took back its own delivered message, not the one queued after it.
		expect(live.getQueuedMessages().steering).toEqual([]);
		expect(live.getQueuedMessages().followUp).toEqual(["queued afterwards"]);

		await live.abort();
		await running.catch(() => {});
	});

	it("stops delivering and takes back the rest when the first prompt fails mid-delivery", async () => {
		const { live, running } = await startStreamingSession();

		// The first typed prompt fails while the second typed message is still being delivered.
		const prompt = live.prompt.bind(live);
		const steerStarted = Promise.withResolvers<void>();
		const steerRelease = Promise.withResolvers<void>();
		let calls = 0;
		vi.spyOn(live, "prompt").mockImplementation(async (text, options) => {
			if (++calls === 1) throw new Error("No API key found");
			steerStarted.resolve();
			await steerRelease.promise;
			return prompt(text, options);
		});
		const typed: CompactionQueuedMessage[] = [
			{ text: "typed first", mode: "steer" },
			{ text: "typed second", mode: "steer" },
			{ text: "typed third", mode: "steer" },
		];
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, typed, () => reported.resolve());

		const flushing = new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await steerStarted.promise;
		await reported.promise;
		steerRelease.resolve();
		await flushing;

		// The batch is back in the compaction queue once, and none of it stays in the session queue
		// to be sent now and again on the next flush.
		expect(ctx.compactionQueuedMessages).toEqual(typed);
		expect(live.getQueuedMessages().steering).toEqual([]);

		await live.abort();
		await running.catch(() => {});
	});

	it("takes back a steer the first prompt admitted before it rejected, without duplicating it", async () => {
		const { live, running } = await startStreamingSession();

		// The first typed prompt is admitted as a steer, then its promise rejects.
		const prompt = live.prompt.bind(live);
		const admitted = Promise.withResolvers<void>();
		const rejectNow = Promise.withResolvers<void>();
		let calls = 0;
		vi.spyOn(live, "prompt").mockImplementation(async (text, options) => {
			if (++calls > 1) return prompt(text, options);
			await prompt(text, options);
			admitted.resolve();
			await rejectNow.promise;
			throw new Error("rejected after admission");
		});
		const typed: CompactionQueuedMessage[] = [{ text: "typed only", mode: "steer" }];
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, typed, () => reported.resolve());

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await admitted.promise;
		expect(live.getQueuedMessages().steering).toEqual(["typed only"]);
		rejectNow.resolve();
		await reported.promise;

		// Restored once for retry, and not also left pending in the session queue.
		expect(ctx.compactionQueuedMessages).toEqual(typed);
		expect(live.getQueuedMessages().steering).toEqual([]);

		await live.abort();
		await running.catch(() => {});
	});

	it("keeps a prompt submitted independently while a later delivery is awaited", async () => {
		const { live, running } = await startStreamingSession();

		// The first typed prompt fails while the second typed message is still being delivered;
		// the user submits a new prompt during that delivery.
		const prompt = live.prompt.bind(live);
		const steerStarted = Promise.withResolvers<void>();
		const steerRelease = Promise.withResolvers<void>();
		const firstFails = Promise.withResolvers<void>();
		let calls = 0;
		vi.spyOn(live, "prompt").mockImplementation(async (text, options) => {
			const call = ++calls;
			if (call === 1) {
				await firstFails.promise;
				throw new Error("No API key found");
			}
			if (call === 2) {
				await prompt(text, options);
				steerStarted.resolve();
				await steerRelease.promise;
				return;
			}
			return prompt(text, options);
		});
		const typed: CompactionQueuedMessage[] = [
			{ text: "typed first", mode: "steer" },
			{ text: "typed second", mode: "steer" },
			{ text: "typed third", mode: "steer" },
		];
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, typed, () => reported.resolve());

		const flushing = new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await steerStarted.promise;
		// An independent submission from outside the flush, queued mid-delivery.
		await live.prompt("independent", { streamingBehavior: "steer" });
		firstFails.resolve();
		await reported.promise;
		steerRelease.resolve();
		await flushing;

		expect(ctx.compactionQueuedMessages).toEqual(typed);
		expect(live.getQueuedMessages().steering).toEqual(["independent"]);

		await live.abort();
		await running.catch(() => {});
	});
});
