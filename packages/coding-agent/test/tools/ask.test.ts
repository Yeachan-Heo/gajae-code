import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import { validateToolArguments } from "@gajae-code/ai/utils/validation";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	autoresearchIssueVerdict,
	autoresearchRead,
	autoresearchWrite,
	getAutoresearchPaths,
} from "@gajae-code/coding-agent/gjc-runtime/autoresearch-runtime";
import type { AppendOrMergeResult } from "@gajae-code/coding-agent/gjc-runtime/deep-interview-recorder";
import * as deepInterviewRecorder from "@gajae-code/coding-agent/gjc-runtime/deep-interview-recorder";
import * as deepInterviewRuntime from "@gajae-code/coding-agent/gjc-runtime/deep-interview-runtime";
import { runDeepInterviewStageCommand } from "@gajae-code/coding-agent/gjc-runtime/deep-interview-stage";
import { deepInterviewCharacterCount } from "@gajae-code/coding-agent/gjc-runtime/deep-interview-state";
import type { DeepInterviewExecutionApprovalRecord } from "@gajae-code/coding-agent/gjc-runtime/state-runtime";
import * as stateRuntime from "@gajae-code/coding-agent/gjc-runtime/state-runtime";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type {
	AskAnswerRequest,
	AskAnswerSource,
	AskRemoteReceipt,
	AskSettlement,
	ToolSession,
} from "@gajae-code/coding-agent/tools";
import {
	AskTool,
	askSchema,
	askToolRenderer,
	GJC_ASK_ANSWER_DEADLINE_MS_ENV,
	MAX_ASK_ANSWER_DEADLINE_MS,
	resolveAskAnswerDeadlineMs,
} from "@gajae-code/coding-agent/tools/ask";
import type { AskToolInput } from "@gajae-code/coding-agent/tools/ask-contract";
import { ToolAbortError } from "@gajae-code/coding-agent/tools/tool-errors";
import { Container } from "@gajae-code/tui";
import { logger, TempDir } from "@gajae-code/utils";
import { ExtensionUiController } from "../../src/modes/controllers/extension-ui-controller";
import {
	BrokerWorkflowGateEmitter,
	MemoryGateStore,
	type OpenGateInput,
	type WorkflowGateEmitter,
} from "../../src/modes/shared/agent-wire/workflow-gate-broker";
import type { WorkflowGate } from "../../src/modes/shared/agent-wire/workflow-gate-types";
import type { InteractiveModeContext } from "../../src/modes/types";
import { getAskAnswerSource, registerAskAnswerSource } from "../../src/tools/ask-answer-registry";
import { answerPendingAsk, closePendingAsks, listPendingAsks } from "../../src/tools/pending-asks";
import { createMainRootStub } from "../helpers/main-root-stub";
import { loadTestTheme } from "../helpers/test-theme";

function createAskFixture() {
	let root: TempDir | undefined;
	return {
		setup() {
			root = TempDir.createSync("@ask-tool-owned-");
		},
		path(relative: string): string {
			if (!root) throw new Error("Ask fixture paths require an active test");
			return path.join(root.path(), relative);
		},
		cleanup() {
			root?.removeSync();
			root = undefined;
		},
	};
}

const askFixture = createAskFixture();

async function waitForAskGate(emitter: BrokerWorkflowGateEmitter, questionId: string): Promise<WorkflowGate> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const gate = emitter.listPendingGates().find(pending => pending.context?.stage_state?.question_id === questionId);
		if (gate) return gate;
		await Bun.sleep(5);
	}
	throw new Error(`ask gate ${questionId} was never opened`);
}

function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: askFixture.path("test"),
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	};
}

function createContext(args: {
	select: (
		prompt: string,
		options: string[],
		dialogOptions?: {
			initialIndex?: number;
			timeout?: number;
			signal?: AbortSignal;
			outline?: boolean;
			wrapFocused?: boolean;
			scrollTitleRows?: number;
			onTimeout?: () => void;
			onLeft?: () => void;
			onRight?: () => void;
			helpText?: string;
			customInput?: { optionLabel: string; onSubmit: (text: string) => void };
			clarificationInput?: { optionLabel: string; onSubmit: (text: string) => void; allowEmpty?: boolean };
			onInputModeChange?: (mode: "selector" | "custom_editor" | "clarification_editor") => void;
		},
	) => Promise<string | undefined>;
	editor?: (
		title: string,
		prefill?: string,
		dialogOptions?: { signal?: AbortSignal },
		editorOptions?: { promptStyle?: boolean },
	) => Promise<string | undefined>;
	abort?: () => void;
}): AgentToolContext {
	// AgentToolContext includes many runtime fields; tests only need UI + abort behavior.
	return {
		hasUI: true,
		ui: {
			select: args.select,
			editor: (
				title: string,
				prefill?: string,
				dialogOptions?: { signal?: AbortSignal },
				editorOptions?: { promptStyle?: boolean },
			) => args.editor?.(title, prefill, dialogOptions, editorOptions) ?? Promise.resolve(undefined),
		},
		abort: args.abort ?? (() => {}),
	} as unknown as AgentToolContext;
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

beforeAll(async () => {
	await initTheme(false);
});

beforeEach(() => {
	askFixture.setup();
});

afterEach(() => {
	try {
		vi.restoreAllMocks();
	} finally {
		askFixture.cleanup();
	}
});

function deepInterviewMeta() {
	return { round: 2, component: "Scope", dimension: "Constraints", ambiguity: 0.42 };
}

function singleDeepInterviewQuestion() {
	return {
		id: "q-deep",
		question: "Which constraint matters most?",
		options: [{ label: "Budget" }, { label: "Timeline" }],
		deepInterview: deepInterviewMeta(),
	};
}

describe("ordinary attended ask public bridge", () => {
	const sessionId = "attended-public-ask";
	const questions = [{ id: "color", question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }];
	const current = async () => {
		for (let attempt = 0; attempt < 200; attempt++) {
			const request = listPendingAsks(sessionId)[0];
			if (request) return request;
			await Bun.sleep(1);
		}
		throw new Error("Pending ask did not appear");
	};
	afterEach(() => closePendingAsks(sessionId));

	it("rotates public editor identity through the real controller and HookSelector wiring", async () => {
		const editor = new Container();
		const editorContainer = new Container();
		editorContainer.addChild(editor);
		const ctx = {
			editor,
			editorContainer,
			ui: {
				terminal: { rows: 40, columns: 100 },
				setFocus: () => {},
				requestRender: () => {},
				getShowHardwareCursor: () => false,
			},
			restoreComposer: () => {
				editorContainer.clear();
				editorContainer.addChild(editor);
			},
		} as unknown as InteractiveModeContext;
		const context = ctx as unknown as {
			editor: unknown;
			editorContainer: { clear(): void; addChild(child: unknown): void; detachChild?(child: unknown): void };
			ui: { setFocus(component: unknown): void; requestRender(force?: boolean): void };
			restoreComposer?: () => void;
			mainRoot?: unknown;
		};
		context.mainRoot = createMainRootStub({
			editor: context.editor,
			editorContainer,
			ui: context.ui,
			getRestoreComposer: () => context.restoreComposer,
		});
		const controller = new ExtensionUiController(ctx);
		// The real controller asks the main editor for autocomplete even before inline entry.
		Object.assign(editor, { getAutocompleteProvider: () => undefined });
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-real-inline",
			{ questions },
			undefined,
			undefined,
			createContext({
				select: (prompt, options, dialogOptions) => controller.showHookSelector(prompt, options, dialogOptions),
			}),
		);
		const selector = await current();
		expect(ctx.hookSelector).toBeDefined();
		ctx.hookSelector!.handleInput("\x1b[B");
		ctx.hookSelector!.handleInput("\x1b[B");
		ctx.hookSelector!.handleInput("\r");
		const inline = await current();
		expect(inline.id).not.toBe(selector.id);
		expect(inline.questionId).toBe(selector.questionId);
		expect(inline.interaction).toBe("custom_editor");
		ctx.hookSelector!.handleInput("\x1b");
		const back = await current();
		expect(back.id).not.toBe(inline.id);
		expect(back.questionId).toBe(selector.questionId);
		expect(back.interaction).toBe("selector");
		ctx.hookSelector!.handleInput("\r");
		const reopened = await current();
		expect(reopened.interaction).toBe("custom_editor");
		await answerPendingAsk(sessionId, reopened.id, { kind: "value", value: "Purple" });
		expect((await execution).details?.customInput).toBe("Purple");
		expect(ctx.hookSelector).toBeUndefined();
		expect(listPendingAsks(sessionId)).toEqual([]);
	});

	it("marks hook selector chrome temporary until it closes", async () => {
		const editor = new Container();
		const editorContainer = new Container();
		editorContainer.addChild(editor);
		const setTemporaryBottomChrome = vi.fn();
		const ctx = {
			editor,
			editorContainer,
			ui: {
				terminal: { rows: 40, columns: 100 },
				setFocus: () => {},
				requestRender: () => {},
				getShowHardwareCursor: () => false,
				setTemporaryBottomChrome,
			},
		} as unknown as InteractiveModeContext;
		const context = ctx as unknown as {
			editor: unknown;
			editorContainer: { clear(): void; addChild(child: unknown): void; detachChild?(child: unknown): void };
			ui: { setFocus(component: unknown): void; requestRender(force?: boolean): void };
			mainRoot?: unknown;
		};
		context.mainRoot = createMainRootStub({ editor: context.editor, editorContainer, ui: context.ui });
		const controller = new ExtensionUiController(ctx);
		const promise = controller.showHookSelector("Confirm?", ["Yes", "No"]);
		for (let attempt = 0; attempt < 200 && !ctx.hookSelector; attempt++) await Bun.sleep(1);
		expect(ctx.hookSelector).toBeDefined();
		expect(setTemporaryBottomChrome.mock.calls).toEqual([[true]]);
		ctx.hookSelector!.handleInput("\x1b");
		await promise;
		expect(setTemporaryBottomChrome.mock.calls).toEqual([[true], [false]]);
	});

	it("answers the real attended selector without replacing notification sources", async () => {
		let localAborted = false;
		let notificationAborted = false;
		const tool = new AskTool(
			createSession({
				getSessionId: () => sessionId,
				getAskAnswerSource: () => ({
					awaitAnswer: async (_question, _options, signal) => {
						const deferred = Promise.withResolvers<string | undefined>();
						signal?.addEventListener(
							"abort",
							() => {
								notificationAborted = true;
								deferred.resolve(undefined);
							},
							{ once: true },
						);
						return deferred.promise;
					},
				}),
			}),
		);
		const execution = tool.execute(
			"ask-public",
			{ questions },
			undefined,
			undefined,
			createContext({
				select: async (_prompt, _options, options) => {
					const deferred = Promise.withResolvers<string | undefined>();
					options?.signal?.addEventListener(
						"abort",
						() => {
							localAborted = true;
							deferred.resolve(undefined);
						},
						{ once: true },
					);
					return deferred.promise;
				},
			}),
		);
		const request = await current();
		expect(request).toMatchObject({ sessionId, question: "Which color?", interaction: "selector", multi: false });
		expect(request.options).toContain("Blue");
		await expect(
			answerPendingAsk("other-session", request.id, { kind: "value", value: "Blue" }),
		).rejects.toMatchObject({ code: "stale_request" });
		await expect(answerPendingAsk(sessionId, request.id, { kind: "value", value: "unknown" })).rejects.toMatchObject({
			code: "invalid_input",
		});
		expect(listPendingAsks(sessionId)[0]?.id).toBe(request.id);
		expect(await answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" })).toMatchObject({
			settlement: { kind: "commit" },
		});
		expect((await execution).details?.selectedOptions).toEqual(["Blue"]);
		expect(localAborted).toBe(true);
		expect(notificationAborted).toBe(true);
		expect(listPendingAsks(sessionId)).toEqual([]);
		await expect(answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" })).rejects.toMatchObject({
			code: "stale_request",
		});
	});

	it("rotates identity for local inline editors and rejects the old selector answer", async () => {
		let changeMode: ((mode: "selector" | "custom_editor" | "clarification_editor") => void) | undefined;
		const submitted: string[] = [];
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-editor",
			{ questions },
			undefined,
			undefined,
			createContext({
				select: async (_prompt, _options, options) => {
					changeMode = options?.onInputModeChange;
					const originalSubmit = options?.customInput?.onSubmit;
					if (options?.customInput)
						options.customInput.onSubmit = text => {
							submitted.push(text);
							originalSubmit?.(text);
						};
					const deferred = Promise.withResolvers<string | undefined>();
					options?.signal?.addEventListener("abort", () => deferred.resolve(undefined), { once: true });
					return deferred.promise;
				},
			}),
		);
		const selector = await current();
		expect(changeMode).toBeDefined();
		changeMode!("custom_editor");
		const editor = await current();
		expect(editor.id).not.toBe(selector.id);
		expect(editor.questionId).toBe(selector.questionId);
		expect(editor).toMatchObject({
			interaction: "custom_editor",
			options: [],
			editor: { title: "Enter your response:", prefill: "" },
		});
		await expect(answerPendingAsk(sessionId, selector.id, { kind: "value", value: "Red" })).rejects.toMatchObject({
			code: "stale_request",
		});
		await expect(answerPendingAsk(sessionId, editor.id, { kind: "value", value: "  " })).rejects.toMatchObject({
			code: "invalid_input",
		});
		await answerPendingAsk(sessionId, editor.id, { kind: "value", value: "A custom answer" });
		expect((await execution).details?.customInput).toBe("A custom answer");
		expect(submitted).toEqual(["A custom answer"]);
		expect(listPendingAsks(sessionId)).toEqual([]);
	});

	it("opens a fresh editor request after a remote Other transition", async () => {
		const waitForAbort = (signal?: AbortSignal) => {
			const deferred = Promise.withResolvers<string | undefined>();
			signal?.addEventListener("abort", () => deferred.resolve(undefined), { once: true });
			return deferred.promise;
		};
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-remote-other",
			{ questions },
			undefined,
			undefined,
			createContext({
				select: (_prompt, _options, options) => waitForAbort(options?.signal),
				editor: (_title, _prefill, options) => waitForAbort(options?.signal),
			}),
		);
		const selector = await current();
		expect(
			await answerPendingAsk(sessionId, selector.id, { kind: "value", value: "Other (type your own)" }),
		).toMatchObject({ settlement: { kind: "resolve_without_commit", reason: "other_transition" } });
		const editor = await current();
		expect(editor.id).not.toBe(selector.id);
		expect(editor.interaction).toBe("custom_editor");
		expect(editor.questionId).toBe(selector.questionId);
		await answerPendingAsk(sessionId, editor.id, { kind: "value", value: "Green\nwith blue" });
		expect((await execution).details?.customInput).toBe("Green\nwith blue");
		expect(listPendingAsks(sessionId)).toEqual([]);
	});

	it("keeps question identity through editor back navigation and distinguishes identical-text questions and tool calls", async () => {
		const seen: Array<{ id: string; questionId: string; question: string }> = [];
		const paired = [questions[0]!, { ...questions[0]!, id: "another-color" }];
		let visits = 0;
		const tool = new AskTool(createSession({ getSessionId: () => sessionId }));
		const context = createContext({
			select: async (_prompt, options, dialogOptions) => {
				const selector = listPendingAsks(sessionId)[0]!;
				seen.push(selector);
				if (visits++ === 0) {
					dialogOptions?.onInputModeChange?.("custom_editor");
					seen.push(listPendingAsks(sessionId)[0]!);
					dialogOptions?.onInputModeChange?.("selector");
					seen.push(listPendingAsks(sessionId)[0]!);
				}
				return options[0];
			},
		});
		await tool.execute("logical-first-call", { questions: paired }, undefined, undefined, context);
		await tool.execute("logical-second-call", { questions }, undefined, undefined, context);
		expect(seen).toHaveLength(5);
		expect(new Set(seen.map(request => request.id)).size).toBe(5);
		expect(seen[0]!.questionId).toEqual(expect.any(String));
		expect(seen[1]!.questionId).toBe(seen[0]!.questionId);
		expect(seen[2]!.questionId).toBe(seen[0]!.questionId);
		expect(seen[3]!.question).toBe(seen[0]!.question);
		expect(seen[3]!.questionId).not.toBe(seen[0]!.questionId);
		expect(seen[4]!.question).toBe(seen[0]!.question);
		expect(seen[4]!.questionId).not.toBe(seen[0]!.questionId);
		expect(seen[4]!.questionId).not.toBe(seen[3]!.questionId);
	});

	it("lets a local answer win and retires its public binding", async () => {
		const local = Promise.withResolvers<string | undefined>();
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-local",
			{ questions },
			undefined,
			undefined,
			createContext({ select: () => local.promise }),
		);
		const request = await current();
		local.resolve("Red");
		expect((await execution).details?.selectedOptions).toEqual(["Red"]);
		expect(listPendingAsks(sessionId)).toEqual([]);
		await expect(answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" })).rejects.toMatchObject({
			code: "stale_request",
		});
	});

	it("settles a same-tick local/SDK race only once", async () => {
		const local = Promise.withResolvers<string | undefined>();
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-race",
			{ questions },
			undefined,
			undefined,
			createContext({ select: () => local.promise }),
		);
		const request = await current();
		local.resolve("Red");
		const remote = answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" });
		expect((await execution).details?.selectedOptions).toEqual(["Red"]);
		expect(await remote).toMatchObject({ settlement: { kind: "resolve_without_commit", reason: "aborted" } });
		expect(listPendingAsks(sessionId)).toEqual([]);
	});

	for (const interaction of ["selector", "custom_editor"] as const) {
		for (const stop of ["cancel", "shutdown"] as const) {
			it(`ends the ${interaction} wait on ${stop} even when the local renderer ignores abort`, async () => {
				const toolController = new AbortController();
				const local = Promise.withResolvers<string | undefined>();
				const mounted = Promise.withResolvers<void>();
				const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
					`ask-uncooperative-${interaction}-${stop}`,
					{ questions },
					toolController.signal,
					undefined,
					createContext({
						select: () => {
							if (interaction === "custom_editor") return Promise.resolve("Other (type your own)");
							mounted.resolve();
							return local.promise;
						},
						editor: () => {
							mounted.resolve();
							return local.promise;
						},
					}),
				);
				await mounted.promise;
				const request = await current();
				expect(request.interaction).toBe(interaction);
				const rejection = execution.catch(error => error);
				if (stop === "cancel") toolController.abort();
				else closePendingAsks(sessionId);
				expect(await rejection).toMatchObject({ message: expect.stringMatching(/cancelled/u) });
				expect(listPendingAsks(sessionId)).toEqual([]);
				await expect(
					answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" }),
				).rejects.toMatchObject({ code: "stale_request" });
				local.resolve(undefined);
			});
		}

		it(`settles a submitted SDK receipt when the local ${interaction} rejects first in the same tick`, async () => {
			const local = Promise.withResolvers<string | undefined>();
			const editorMounted = Promise.withResolvers<void>();
			const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
				`ask-rejection-${interaction}`,
				{ questions },
				undefined,
				undefined,
				createContext({
					select: () => (interaction === "selector" ? local.promise : Promise.resolve("Other (type your own)")),
					editor: () => {
						editorMounted.resolve();
						return local.promise;
					},
				}),
			);
			if (interaction === "custom_editor") await editorMounted.promise;
			const request = await current();
			expect(request.interaction).toBe(interaction);
			const rejection = execution.catch(error => error);
			// No await between these operations: rejection handlers have not run yet.
			local.reject(new Error("local renderer rejected"));
			const remote = answerPendingAsk(sessionId, request.id, {
				kind: "value",
				value: interaction === "selector" ? "Blue" : "Custom blue",
			});
			expect(await rejection).toMatchObject({ message: "local renderer rejected" });
			expect(await remote).toMatchObject({ settlement: { kind: "resolve_without_commit", reason: "aborted" } });
			expect(listPendingAsks(sessionId)).toEqual([]);
			await expect(answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" })).rejects.toMatchObject({
				code: "stale_request",
			});
		});
	}

	it("removes the public request when the tool signal is cancelled", async () => {
		const controller = new AbortController();
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-cancel",
			{ questions },
			controller.signal,
			undefined,
			createContext({
				select: async (_prompt, _options, options) => {
					const deferred = Promise.withResolvers<string | undefined>();
					options?.signal?.addEventListener("abort", () => deferred.resolve(undefined), { once: true });
					return deferred.promise;
				},
			}),
		);
		const request = await current();
		const rejected = execution.catch(error => error);
		controller.abort();
		expect(await rejected).toBeInstanceOf(ToolAbortError);
		expect(listPendingAsks(sessionId)).toEqual([]);
		await expect(answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" })).rejects.toMatchObject({
			code: "stale_request",
		});
	});

	it("fences a submitted remote answer when the session shuts down before the race settles", async () => {
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-shutdown-race",
			{ questions },
			undefined,
			undefined,
			createContext({
				select: async (_prompt, _options, options) => {
					const deferred = Promise.withResolvers<string | undefined>();
					options?.signal?.addEventListener("abort", () => deferred.resolve(undefined), { once: true });
					return deferred.promise;
				},
			}),
		);
		const request = await current();
		const remote = answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" });
		const rejection = execution.catch(error => error);
		closePendingAsks(sessionId);
		expect(await rejection).toMatchObject({ message: expect.stringMatching(/cancelled/u) });
		expect(await remote).toMatchObject({ settlement: { kind: "resolve_without_commit", reason: "shutdown" } });
		expect(listPendingAsks(sessionId)).toEqual([]);
	});

	it("cleans the request after a synchronous local renderer failure", async () => {
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-render-error",
			{ questions },
			undefined,
			undefined,
			createContext({
				select: () => {
					throw new Error("renderer unavailable");
				},
			}),
		);
		await expect(execution).rejects.toThrow("renderer unavailable");
		expect(listPendingAsks(sessionId)).toEqual([]);
	});

	it("removes the public request after the local selector times out", async () => {
		let expire: (() => void) | undefined;
		const execution = new AskTool(
			createSession({ getSessionId: () => sessionId, settings: Settings.isolated({ "ask.timeout": 0.001 }) }),
		).execute(
			"ask-timeout",
			{ questions },
			undefined,
			undefined,
			createContext({
				select: async (_prompt, options, dialogOptions) => {
					const deferred = Promise.withResolvers<string | undefined>();
					expire = () => {
						dialogOptions?.onTimeout?.();
						deferred.resolve(options[0]);
					};
					return deferred.promise;
				},
			}),
		);
		const request = await current();
		expire!();
		expect((await execution).details?.selectedOptions).toEqual(["Red"]);
		expect(listPendingAsks(sessionId)).toEqual([]);
		await expect(answerPendingAsk(sessionId, request.id, { kind: "value", value: "Blue" })).rejects.toMatchObject({
			code: "stale_request",
		});
	});

	it("publishes a new multi-select state after each toggle and commits only on Done", async () => {
		const execution = new AskTool(createSession({ getSessionId: () => sessionId })).execute(
			"ask-multi",
			{ questions: [{ ...questions[0]!, multi: true }] },
			undefined,
			undefined,
			createContext({
				select: async (_prompt, _options, options) => {
					const deferred = Promise.withResolvers<string | undefined>();
					options?.signal?.addEventListener("abort", () => deferred.resolve(undefined), { once: true });
					return deferred.promise;
				},
			}),
		);
		const first = await current();
		expect(await answerPendingAsk(sessionId, first.id, { kind: "value", value: "Blue" })).toMatchObject({
			settlement: { kind: "resolve_without_commit", reason: "toggle" },
		});
		const second = await current();
		expect(second.id).not.toBe(first.id);
		expect(second.questionId).toBe(first.questionId);
		expect(second.selectedOptions).toEqual(["Blue"]);
		expect(second.controls).toContainEqual({
			id: "navigation_forward",
			kind: "navigation",
			label: "Done",
			enabled: true,
		});
		await answerPendingAsk(sessionId, second.id, { kind: "control", controlId: "navigation_forward" });
		expect((await execution).details?.selectedOptions).toEqual(["Blue"]);
		expect(listPendingAsks(sessionId)).toEqual([]);
	});
});

describe("AskTool execution integrity", () => {
	it("reports the current UI state instead of the session startup snapshot", () => {
		let uiAttached = true;
		const tool = new AskTool(
			createSession({
				hasUI: true,
				getToolUIContext: () => ({ hasUI: uiAttached, ui: uiAttached ? {} : undefined }),
			}),
		);

		expect(tool.description).toContain("An interactive or remote answer channel is available");
		uiAttached = false;
		expect(tool.description).toContain("No interactive or remote answer channel is available");
		uiAttached = true;
		expect(tool.description).toContain("An interactive or remote answer channel is available");
	});

	it("reports and enforces whether a headless answer channel is available", async () => {
		const gateEmitter = new BrokerWorkflowGateEmitter("ask-answer-channel-test", new MemoryGateStore());
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getWorkflowGateEmitter: () => gateEmitter,
			}),
		);
		expect(tool.description).toContain("No interactive or remote answer channel is available");
		await expect(
			tool.execute(
				"headless-without-answer-channel",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }] }] },
				undefined,
				undefined,
				undefined,
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(gateEmitter.listPendingGates()).toEqual([]);

		const disposeObserver = gateEmitter.onGateEmitted(() => {});
		expect(tool.description).toContain("No interactive or remote answer channel is available");
		const disposeResponder = gateEmitter.registerRemoteGateAnswerChannel();
		expect(tool.description).toContain("An interactive or remote answer channel is available");
		disposeResponder();
		expect(tool.description).toContain("No interactive or remote answer channel is available");
		disposeObserver();
		gateEmitter.fence();
	});

	it("rechecks a workflow-gate answer channel immediately before opening the gate", async () => {
		const hasAnswerChannel = vi
			.fn()
			.mockReturnValueOnce(true)
			.mockReturnValueOnce(true)
			.mockReturnValueOnce(true)
			.mockReturnValueOnce(true)
			.mockReturnValueOnce(false);
		const emitGate = vi.fn(async () => ({ selected: ["Yes"] }));
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getWorkflowGateEmitter: () => ({
					supportsRemoteGateAnswers: () => true,
					hasRemoteGateAnswerChannel: hasAnswerChannel,
					emitGate,
				}),
			}),
		);

		await expect(
			tool.execute(
				"channel-disappeared",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }] }] },
				undefined,
				undefined,
				undefined,
			),
		).rejects.toThrow("active workflow-gate answer channel");
		expect(hasAnswerChannel).toHaveBeenCalledTimes(5);
		expect(emitGate).not.toHaveBeenCalled();
	});

	it("revokes a pending workflow gate when the last remote answer channel is lost", async () => {
		const store = new MemoryGateStore();
		const gateEmitter = new BrokerWorkflowGateEmitter("ask-gate-channel-lost", store);
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getWorkflowGateEmitter: () => gateEmitter,
			}),
		);
		const disposeFirst = gateEmitter.registerRemoteGateAnswerChannel();
		const disposeSecond = gateEmitter.registerRemoteGateAnswerChannel();
		let firstDisposed = false;
		let secondDisposed = false;
		try {
			const pending = tool.execute(
				"channel-lost",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }] }] },
				undefined,
				undefined,
				undefined,
			);
			const gate = await waitForAskGate(gateEmitter, "confirm");
			expect(store.get(gate.gate_id)?.status).toBe("pending");
			firstDisposed = true;
			disposeFirst();
			expect(store.get(gate.gate_id)?.status).toBe("pending");
			secondDisposed = true;
			disposeSecond();
			await expect(pending).rejects.toThrow("no active workflow-gate answer channel");
			expect(store.get(gate.gate_id)?.status).toBe("quarantined");
		} finally {
			if (!firstDisposed) disposeFirst();
			if (!secondDisposed) disposeSecond();
			gateEmitter.fence();
		}
	});

	it("rejects empty ordinary bodies before local or remote UI side effects", async () => {
		const select = vi.fn(async () => "yes");
		const awaitAnswer = vi.fn(async () => "yes");
		const tool = new AskTool(createSession({ getAskAnswerSource: () => ({ awaitAnswer }) }));
		for (const question of ["", " \t\n"]) {
			await expect(
				tool.execute(
					"blank",
					{ questions: [{ id: "metadata", question, options: [] }] },
					undefined,
					undefined,
					createContext({ select }),
				),
			).rejects.toThrow("remove empty extra questions");
		}
		expect(select).not.toHaveBeenCalled();
		expect(awaitAnswer).not.toHaveBeenCalled();
	});

	it("rejects encoded interview defects before selector, answer registration, gate or recorder", async () => {
		const select = vi.fn(async () => "Yes");
		const awaitAnswer = vi.fn(async () => "Yes");
		const getAskAnswerSource = vi.fn(() => ({ awaitAnswer }));
		const emitGate = vi.fn(async () => ({ selected: ["Yes"] }));
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound");
		const tool = new AskTool(
			createSession({
				getDeepInterviewAskStage: () => "topology",
				getAskAnswerSource,
				getWorkflowGateEmitter: () => ({ supportsRemoteGateAnswers: () => true, emitGate }),
			}),
		);
		const question = { id: "q", question: "Continue?", options: [{ label: "Yes" }] };
		for (const questions of [
			[question],
			[{ ...question, deepInterview: null }],
			[question, { id: "metadata", question: " \t\n", options: [] }],
		]) {
			const malformed = { questions: JSON.stringify(questions) } as unknown as AskToolInput;
			await expect(
				tool.execute("encoded-defect", malformed, undefined, undefined, createContext({ select })),
			).rejects.toThrow("raw arguments rejected before coercion");
		}
		expect(select).not.toHaveBeenCalled();
		expect(getAskAnswerSource).not.toHaveBeenCalled();
		expect(awaitAnswer).not.toHaveBeenCalled();
		expect(emitGate).not.toHaveBeenCalled();
		expect(recorder).not.toHaveBeenCalled();
	});

	it("preserves ordinary multi-question free-text answers", async () => {
		let answerIndex = 0;
		const answers = ["SDK only", "No shell"];
		const tool = new AskTool(createSession());
		const result = await tool.execute(
			"ordinary-free",
			{
				questions: [
					{ id: "first", question: "Name the first boundary", options: [] },
					{ id: "second", question: "Name the second boundary", options: [] },
				],
			},
			undefined,
			undefined,
			createContext({
				select: async (_prompt, options) => options.find(option => option.includes("Other")),
				editor: async () => answers[answerIndex++],
			}),
		);
		expect(result.details?.results?.map(answer => answer.customInput)).toEqual(["SDK only", "No shell"]);
	});

	it("rechecks the current phase before opening a previously validated ask", async () => {
		let stage: "topology" | "post-topology" = "topology";
		const select = vi.fn(async () => "Looks right");
		const tool = new AskTool(createSession({ getDeepInterviewAskStage: () => stage }));
		const payload = {
			questions: [
				{
					id: "topology",
					question: "Confirm scope?",
					options: [{ label: "Looks right" }],
					deepInterview: {
						round: 0,
						component: "review-topology",
						dimension: "topology",
						ambiguity: 1,
						intent_contract: {
							items: [{ id: "artifact:report", category: "artifact", statement: "Produce report" }],
							confirmation_options: ["Looks right"],
						},
					},
				},
			],
		};
		const parsed = askSchema.parse(
			validateToolArguments(tool, { type: "toolCall", id: "phase-race", name: "ask", arguments: payload }),
		);
		stage = "post-topology";
		await expect(tool.execute("phase-race", parsed, undefined, undefined, createContext({ select }))).rejects.toThrow(
			'Validation failed for tool "ask"',
		);
		expect(select).not.toHaveBeenCalled();
	});
});

describe("AskTool cancellation", () => {
	it("aborts a headless foreground turn when the remote ask is cancelled", async () => {
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getAskAnswerSource: () => ({
					awaitAnswer: async () => undefined,
					awaitAnswerRequest: async () => undefined,
				}),
			}),
		);
		const abort = vi.fn();
		const context = { hasUI: false, abort } as unknown as AgentToolContext;

		await expect(
			tool.execute(
				"call-remote-cancel",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }] }] },
				undefined,
				undefined,
				context,
			),
		).rejects.toThrow("Ask was cancelled by the remote client");
		expect(abort).toHaveBeenCalledTimes(1);
	});

	it("aborts the turn when the user cancels selection", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const context = createContext({
			select: async () => undefined,
			abort,
		});

		expect(
			tool.execute(
				"call-1",
				{
					questions: [
						{
							id: "confirm",
							question: "Proceed?",
							options: [{ label: "yes" }, { label: "no" }],
						},
					],
				},
				undefined,
				undefined,
				context,
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(abort).toHaveBeenCalledTimes(1);
	});

	it("registers the remote ask before opening the local selector (Telegram buttons at invocation)", async () => {
		const order: string[] = [];
		// Remote source never resolves on its own; we only assert it was invoked
		// (i.e. action_needed was broadcast) BEFORE the local selector opened.
		const source = {
			awaitAnswer: (_q: string, _opts: string[], _signal?: AbortSignal) => {
				order.push("remote");
				return new Promise<string | undefined>(() => {});
			},
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source } as Partial<ToolSession>));
		const context = createContext({
			select: async () => {
				order.push("local");
				return "yes";
			},
		});

		const result = await tool.execute(
			"call-remote-emit",
			{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
			undefined,
			undefined,
			context,
		);

		// The remote ask must be registered first so the notification is emitted at
		// invocation, not only after the ask is finalized locally.
		expect(order[0]).toBe("remote");
		expect(order).toContain("local");
		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type === "text") expect(result.content[0].text).toContain("yes");
	});

	it("resolves the ask from a remote (Telegram) answer that wins the race", async () => {
		const source = {
			awaitAnswer: (_q: string, _opts: string[], _signal?: AbortSignal) => Promise.resolve("yes"),
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source } as Partial<ToolSession>));
		const context = createContext({
			// Local selector never resolves: only the remote answer can finish the ask.
			select: () => new Promise<string | undefined>(() => {}),
		});

		const result = await tool.execute(
			"call-remote-answer",
			{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
			undefined,
			undefined,
			context,
		);

		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type === "text") expect(result.content[0].text).toContain("yes");
	});

	it("closes (aborts) the local selector when a remote answer wins the race", async () => {
		const source = {
			awaitAnswer: (_q: string, _opts: string[], _signal?: AbortSignal) => Promise.resolve("yes"),
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source } as Partial<ToolSession>));
		let localAborted = false;
		const context = createContext({
			// The local selector only ends when its signal is aborted — proving the
			// remote win actually tears the TUI dialog down instead of leaving it open.
			select: (_prompt, _options, dialogOptions) =>
				new Promise<string | undefined>(resolve => {
					dialogOptions?.signal?.addEventListener("abort", () => {
						localAborted = true;
						resolve(undefined);
					});
				}),
		});

		const result = await tool.execute(
			"call-remote-closes-local",
			{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
			undefined,
			undefined,
			context,
		);

		expect(localAborted).toBe(true);
		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type === "text") expect(result.content[0].text).toContain("yes");
	});

	it("treats an unmatched remote answer as provide-my-own custom input", async () => {
		const source = {
			awaitAnswer: (_q: string, _opts: string[], _signal?: AbortSignal) => Promise.resolve("ship it tomorrow"),
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source } as Partial<ToolSession>));
		const context = createContext({
			// Local selector never resolves; the remote free-text answer wins.
			select: () => new Promise<string | undefined>(() => {}),
		});

		const result = await tool.execute(
			"call-remote-custom",
			{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
			undefined,
			undefined,
			context,
		);

		expect(result.details?.customInput).toBe("ship it tomorrow");
		expect(result.details?.selectedOptions).toEqual([]);
		if (result.content[0]?.type === "text") expect(result.content[0].text).toContain("custom input");
	});

	it("treats a remote answer that matches an option as a selection (not custom input)", async () => {
		const source = {
			awaitAnswer: (_q: string, _opts: string[], _signal?: AbortSignal) => Promise.resolve("no"),
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source } as Partial<ToolSession>));
		const context = createContext({
			select: () => new Promise<string | undefined>(() => {}),
		});

		const result = await tool.execute(
			"call-remote-match",
			{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
			undefined,
			undefined,
			context,
		);

		expect(result.details?.selectedOptions).toEqual(["no"]);
		expect(result.details?.customInput).toBeUndefined();
	});

	it("defaults to no timeout when ask.timeout is unset", async () => {
		// Regression for the surprise-auto-select report: a fresh install must let the user
		// deliberate indefinitely. The dialog timeout is opt-in via the `ask.timeout` setting.
		const tool = new AskTool(createSession());
		const select = vi.fn(
			async (_prompt: string, options: string[], _dialogOptions?: { initialIndex?: number; timeout?: number }) =>
				options[0],
		);
		const context = createContext({ select });

		await tool.execute(
			"call-default-no-timeout",
			{
				questions: [
					{
						id: "confirm",
						question: "Proceed?",
						options: [{ label: "yes" }, { label: "no" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(select).toHaveBeenCalledTimes(1);
		expect(select.mock.calls[0]?.[2]?.timeout).toBeUndefined();
	});

	it("still aborts when user explicitly cancels with timeout configured", async () => {
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 30 }),
			}),
		);
		const abort = vi.fn();
		const context = createContext({
			select: async () => undefined,
			abort,
		});

		expect(
			tool.execute(
				"call-timeout-cancel",
				{
					questions: [
						{
							id: "confirm",
							question: "Proceed?",
							options: [{ label: "yes" }, { label: "no" }],
						},
					],
				},
				undefined,
				undefined,
				context,
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(abort).toHaveBeenCalledTimes(1);
	});
	it("auto-selects the recommended option on ask timeout", async () => {
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
			}),
		);
		const abort = vi.fn();
		const select = vi.fn(
			async (
				_prompt: string,
				options: string[],
				dialogOptions?: { initialIndex?: number; timeout?: number; onTimeout?: () => void },
			) => {
				const timeout = dialogOptions?.timeout ?? 1;
				await Bun.sleep(timeout + 5);
				dialogOptions?.onTimeout?.();
				return options[dialogOptions?.initialIndex ?? 0];
			},
		);
		const context = createContext({
			select,
			abort,
		});

		const result = await tool.execute(
			"call-2",
			{
				questions: [
					{
						id: "confirm",
						question: "Proceed?",
						options: [{ label: "yes" }, { label: "no" }],
						recommended: 1,
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") {
			throw new Error("Expected text result");
		}
		expect(result.content[0].text).toContain("User selected: no");
		expect(result.details?.selectedOptions).toEqual(["no"]);
		expect(abort).not.toHaveBeenCalled();
		expect(select).toHaveBeenCalledTimes(1);
		expect(select.mock.calls[0]?.[2]?.initialIndex).toBe(1);
		expect(select.mock.calls[0]?.[2]?.timeout).toBeGreaterThan(0);
	});

	it("does not turn a timed-out explicit-answer question into a selection", async () => {
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
			}),
		);
		const abort = vi.fn();
		const select = vi.fn(
			async (_prompt: string, _options: string[], dialogOptions?: { timeout?: number; onTimeout?: () => void }) => {
				expect(dialogOptions?.timeout).toBeUndefined();
				dialogOptions?.onTimeout?.();
				return undefined;
			},
		);

		await expect(
			tool.execute(
				"explicit-answer-timeout",
				{
					questions: [
						{
							id: "handoff",
							question: "How should the research continue?",
							options: [{ label: "ralplan" }, { label: "stop" }],
							requireExplicitAnswer: true,
						},
					],
				},
				undefined,
				undefined,
				createContext({ select, abort }),
			),
		).rejects.toThrow("Ask timed out without an explicit user answer");
		expect(abort).toHaveBeenCalledTimes(1);
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("does not mark a single option as recommended", async () => {
		const tool = new AskTool(createSession());
		const select = vi.fn(async (_prompt: string, options: string[], dialogOptions) => {
			expect(options).toEqual(["yes", "Other (type your own)"]);
			expect(dialogOptions?.initialIndex).toBeUndefined();
			return "yes";
		});

		await tool.execute(
			"call-single-option-no-recommendation",
			{
				questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }], recommended: 0 }],
			},
			undefined,
			undefined,
			createContext({ select }),
		);
	});

	it("auto-selects the first option when timeout elapses without a selected option", async () => {
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
			}),
		);
		const abort = vi.fn();
		const context = createContext({
			select: async (_prompt, _options, dialogOptions) => {
				const timeout = dialogOptions?.timeout ?? 1;
				await Bun.sleep(timeout + 5);
				dialogOptions?.onTimeout?.();
				return undefined;
			},
			abort,
		});

		const result = await tool.execute(
			"call-timeout-none",
			{
				questions: [
					{
						id: "confirm",
						question: "Proceed?",
						options: [{ label: "yes" }, { label: "no" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") {
			throw new Error("Expected text result");
		}
		expect(result.content[0].text).toContain("User selected: yes");
		expect(result.details?.selectedOptions).toEqual(["yes"]);
		expect(abort).not.toHaveBeenCalled();
	});

	it("routes custom input through editor with promptStyle after choosing Other", async () => {
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
			}),
		);
		const abort = vi.fn();
		const editor = vi.fn(
			async (
				_title: string,
				_prefill?: string,
				_dialogOptions?: unknown,
				editorOptions?: { promptStyle?: boolean },
			) => {
				// Verify promptStyle is passed
				expect(editorOptions?.promptStyle).toBe(true);
				return "custom response";
			},
		);
		const select = vi.fn(async () => "Other (type your own)");
		const context = createContext({
			select,
			editor,
			abort,
		});

		const result = await tool.execute(
			"call-custom-input",
			{
				questions: [
					{
						id: "confirm",
						question: "Proceed?",
						options: [{ label: "yes" }, { label: "no" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") {
			throw new Error("Expected text result");
		}
		expect(result.content[0].text).toContain("custom response");
		expect(result.details?.selectedOptions).toEqual([]);
		expect(result.details?.customInput).toBe("custom response");
		expect((select.mock.calls[0] as unknown[])?.[2] as Record<string, unknown>).toHaveProperty("timeout");
		expect(editor).toHaveBeenCalledTimes(1);
		expect(abort).not.toHaveBeenCalled();
	});

	it("rejects oversized deep-interview custom input before recorder persistence", async () => {
		const appendSpy = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound");
		const tool = new AskTool(createSession());
		const oversized = "😀".repeat(10_001);
		const context = createContext({
			select: async (_prompt, options, dialogOptions) => {
				dialogOptions?.customInput?.onSubmit(oversized);
				return options[2];
			},
		});

		await expect(
			tool.execute(
				"call-oversized-deep-input",
				{ questions: [singleDeepInterviewQuestion()] },
				undefined,
				undefined,
				context,
			),
		).rejects.toThrow("user_response exceeds max length 10000");
		expect(appendSpy).not.toHaveBeenCalled();
	});

	it("accepts exactly 10000 emoji custom-input characters and invalidates a 10001-character remote reply", async () => {
		const appendSpy = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		const exact = "😀".repeat(10_000);
		const local = new AskTool(createSession({ getSessionId: () => "test-session" }));
		const localContext = createContext({
			select: async (_prompt, options, dialogOptions) => {
				dialogOptions?.customInput?.onSubmit(exact);
				return options[2];
			},
		});
		await expect(
			local.execute(
				"call-exact-emoji-deep-input",
				{ questions: [singleDeepInterviewQuestion()] },
				undefined,
				undefined,
				localContext,
			),
		).resolves.toBeDefined();
		appendSpy.mockClear();

		const settlements: unknown[] = [];
		const remote = new AskTool(
			createSession({
				getAskAnswerSource: () => ({
					awaitAnswer: async () => undefined,
					awaitAnswerRequest: async () => ({
						source: "remote" as const,
						interaction: { kind: "value" as const, value: "😀".repeat(10_001) },
						settle: async settlement => {
							settlements.push(settlement);
							return { kind: "resolved_without_commit" as const };
						},
					}),
				}),
			}),
		);
		await expect(
			remote.execute(
				"call-remote-oversized-emoji-deep-input",
				{ questions: [singleDeepInterviewQuestion()] },
				undefined,
				undefined,
				createContext({ select: () => new Promise<string | undefined>(() => {}) }),
			),
		).rejects.toThrow("user_response exceeds max length 10000");
		expect(settlements).toEqual([{ kind: "invalid", reason: "invalid_structured_answer" }]);
		expect(appendSpy).not.toHaveBeenCalled();
	});

	it("rejects oversized legacy formatted deep-interview input before tool output", async () => {
		const appendSpy = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound");
		const oversized = "한".repeat(10_001);
		const tool = new AskTool(createSession());
		const context = createContext({
			select: async (_prompt, options, dialogOptions) => {
				dialogOptions?.customInput?.onSubmit(oversized);
				return options.find(option => option === dialogOptions?.customInput?.optionLabel);
			},
		});

		await expect(
			tool.execute(
				"call-oversized-legacy-deep-input",
				{
					questions: [
						{
							id: "legacy-deep",
							question:
								"Round 1 | Component: Scope | Targeting: Constraints | Why now: unresolved boundary | Ambiguity: 42%\n\nWhat is the boundary?",
							options: [{ label: "Known" }],
						},
					],
				},
				undefined,
				undefined,
				context,
			),
		).rejects.toThrow("user_response exceeds max length 10000");
		const settlements: unknown[] = [];
		const remote = new AskTool(
			createSession({
				getAskAnswerSource: () => ({
					awaitAnswer: async () => undefined,
					awaitAnswerRequest: async () => ({
						source: "remote" as const,
						interaction: { kind: "value" as const, value: oversized },
						settle: async settlement => {
							settlements.push(settlement);
							return { kind: "resolved_without_commit" as const };
						},
					}),
				}),
			}),
		);
		await expect(
			remote.execute(
				"call-remote-oversized-legacy-deep-input",
				{
					questions: [
						{
							id: "legacy-deep",
							question:
								"Round 1 | Component: Scope | Targeting: Constraints | Why now: unresolved boundary | Ambiguity: 42%\n\nWhat is the boundary?",
							options: [{ label: "Known" }],
						},
					],
				},
				undefined,
				undefined,
				createContext({ select: () => new Promise<string | undefined>(() => {}) }),
			),
		).rejects.toThrow("user_response exceeds max length 10000");
		expect(settlements).toEqual([{ kind: "invalid", reason: "invalid_structured_answer" }]);
		expect(appendSpy).not.toHaveBeenCalled();
	});

	it("does not enter custom input when timeout resolves to Other in multi-select", async () => {
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
			}),
		);
		const abort = vi.fn();
		const editor = vi.fn(async () => "should-not-be-used");
		const context = createContext({
			select: async (_prompt, _options, dialogOptions) => {
				const timeout = dialogOptions?.timeout ?? 1;
				await Bun.sleep(timeout + 5);
				dialogOptions?.onTimeout?.();
				return "Other (type your own)";
			},
			editor,
			abort,
		});

		const result = await tool.execute(
			"call-timeout-other-multi",
			{
				questions: [
					{
						id: "confirm",
						question: "Proceed?",
						options: [{ label: "yes" }, { label: "no" }],
						multi: true,
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") {
			throw new Error("Expected text result");
		}
		expect(result.content[0].text).toContain("User selected: yes");
		expect(result.details?.selectedOptions).toEqual(["yes"]);
		expect(result.details?.customInput).toBeUndefined();
		expect(editor).not.toHaveBeenCalled();
		expect(abort).not.toHaveBeenCalled();
	});

	it("aborts multi-question ask when any question is explicitly cancelled", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const context = createContext({
			select: async prompt => {
				if (prompt.includes("First")) return "one";
				return undefined;
			},
			abort,
		});

		await expect(
			tool.execute(
				"call-3",
				{
					questions: [
						{
							id: "first",
							question: "First",
							options: [{ label: "one" }, { label: "two" }],
						},
						{
							id: "second",
							question: "Second",
							options: [{ label: "alpha" }, { label: "beta" }],
						},
					],
				},
				undefined,
				undefined,
				context,
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(abort).toHaveBeenCalledTimes(1);
	});
});

describe("AskTool remote semantic settlements", () => {
	const abortableUi = (abort?: () => void) =>
		createContext({
			select: (_prompt, _options, dialogOptions) =>
				new Promise<string | undefined>(resolve => {
					dialogOptions?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
				}),
			editor: (_title, _prefill, dialogOptions) =>
				new Promise<string | undefined>(resolve => {
					dialogOptions?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
				}),
			abort,
		});

	it("does not forward ask.timeout to a remote channel for explicit-answer questions", async () => {
		const requests: AskAnswerRequest[] = [];
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: request => {
				requests.push(request);
				return Promise.resolve({
					source: "remote" as const,
					interaction: { kind: "value" as const, value: "ralplan" },
					settle: async () => ({
						kind: "committed" as const,
						ack: { status: "delivered" as const, messageId: 12 },
					}),
				});
			},
		};
		const context = {
			hasUI: false,
			ui: undefined,
			abort: vi.fn(),
		} as unknown as AgentToolContext;
		const tool = new AskTool(
			createSession({
				hasUI: false,
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
				getAskAnswerSource: () => source,
			}),
		);

		const result = await tool.execute(
			"remote-explicit-answer",
			{
				questions: [
					{
						id: "handoff",
						question: "How should the research continue?",
						options: [{ label: "ralplan" }, { label: "stop" }],
						requireExplicitAnswer: true,
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(requests).toHaveLength(1);
		expect(requests[0]?.timeoutMs).toBeUndefined();
		expect(result.details?.selectedOptions).toEqual(["ralplan"]);
	});

	it("bounds repeated remote whitespace custom answers and explains the retry", async () => {
		const requests: AskAnswerRequest[] = [];
		const settlements: AskSettlement[] = [];
		let remoteCalls = 0;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: request => {
				requests.push(request);
				remoteCalls++;
				return Promise.resolve({
					source: "remote" as const,
					interaction: { kind: "value" as const, value: " \t" },
					settle: async (settlement: AskSettlement) => {
						settlements.push(settlement);
						return { kind: "invalid_closed" as const };
					},
				});
			},
		};
		const abort = vi.fn();
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source }));

		await expect(
			tool.execute(
				"remote-whitespace-loop",
				{ questions: [{ id: "choice", question: "Choose", options: [{ label: "yes" }] }] },
				undefined,
				undefined,
				abortableUi(abort),
			),
		).rejects.toThrow("Ask tool was cancelled by the user");

		expect(remoteCalls).toBe(3);
		expect(settlements).toHaveLength(3);
		expect(settlements).toEqual([
			{ kind: "invalid", reason: "empty_custom" },
			{ kind: "invalid", reason: "empty_custom" },
			{ kind: "invalid", reason: "empty_custom" },
		]);
		expect(requests.slice(1).every(request => request.question.includes("Custom input cannot be empty"))).toBe(true);
	});

	it("yields between synchronous invalid remote answers so timers are not starved", async () => {
		let timerRan = false;
		const timer = setTimeout(() => {
			timerRan = true;
		}, 0);
		let remoteCalls = 0;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: () => {
				remoteCalls++;
				return Promise.resolve({
					source: "remote" as const,
					interaction: { kind: "value" as const, value: "   " },
					settle: async () => ({ kind: "invalid_closed" as const }),
				});
			},
		};

		await expect(
			new AskTool(createSession({ getAskAnswerSource: () => source })).execute(
				"remote-whitespace-yield",
				{ questions: [{ id: "choice", question: "Choose", options: [{ label: "yes" }] }] },
				undefined,
				undefined,
				abortableUi(),
			),
		).rejects.toThrow("Ask tool was cancelled by the user");
		clearTimeout(timer);
		expect(timerRan).toBe(true);
		expect(remoteCalls).toBe(3);
	});

	it("awaits a committed visible acknowledgement before returning the answer", async () => {
		const settlementStarted = Promise.withResolvers<void>();
		const releaseSettlement = Promise.withResolvers<void>();
		let completed = false;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: () =>
				Promise.resolve({
					source: "remote" as const,
					interaction: { kind: "value" as const, value: "yes" },
					settle: async settlement => {
						expect(settlement).toEqual({ kind: "commit" });
						settlementStarted.resolve();
						await releaseSettlement.promise;
						return { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 42 } };
					},
				}),
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source }));
		const execution = tool
			.execute(
				"remote-commit-order",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
				undefined,
				undefined,
				abortableUi(),
			)
			.then(result => {
				completed = true;
				return result;
			});
		await settlementStarted.promise;
		expect(completed).toBe(false);
		releaseSettlement.resolve();
		const result = await execution;
		expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain("yes");
	});

	for (const ack of [
		{ status: "failed" as const, reason: "telegram_rejected" as const },
		{ status: "unknown" as const, reason: "host_timeout" as const },
	]) {
		it(`preserves the accepted answer when visible acknowledgement is ${ack.status}`, async () => {
			let settlements = 0;
			const source: AskAnswerSource = {
				awaitAnswer: async () => undefined,
				awaitAnswerRequest: () =>
					Promise.resolve({
						source: "remote" as const,
						interaction: { kind: "value" as const, value: "yes" },
						settle: async settlement => {
							settlements++;
							expect(settlement).toEqual({ kind: "commit" });
							return { kind: "committed" as const, ack };
						},
					}),
			};
			const tool = new AskTool(createSession({ getAskAnswerSource: () => source }));
			const result = await tool.execute(
				`remote-commit-${ack.status}`,
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
				undefined,
				undefined,
				abortableUi(),
			);
			expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain("yes");
			expect(settlements).toBe(1);
		});
	}

	it("atomically selects a same-microtask remote selector receipt over the local value", async () => {
		const settlements: unknown[] = [];
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: () =>
				Promise.resolve({
					source: "remote" as const,
					interaction: { kind: "value" as const, value: "remote" },
					settle: async settlement => {
						settlements.push(settlement);
						return { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 51 } };
					},
				}),
		};
		const result = await new AskTool(createSession({ getAskAnswerSource: () => source })).execute(
			"same-microtask-selector",
			{ questions: [{ id: "choice", question: "Choose", options: [{ label: "remote" }, { label: "local" }] }] },
			undefined,
			undefined,
			createContext({ select: () => Promise.resolve("local") }),
		);
		expect(result.details?.selectedOptions).toEqual(["remote"]);
		expect(settlements).toEqual([{ kind: "commit" }]);
	});
	it("does not leak an aborted remote selector rejection into the next ask", async () => {
		let remoteCalls = 0;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: (_request, signal) => {
				remoteCalls++;
				return new Promise<AskRemoteReceipt | undefined>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
						once: true,
					});
				});
			},
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source }));

		for (const id of ["first", "second"]) {
			const result = await tool.execute(
				`local-wins-${id}`,
				{ questions: [{ id, question: `Choose ${id}`, options: [{ label: "local" }, { label: "remote" }] }] },
				undefined,
				undefined,
				createContext({ select: () => Promise.resolve("local") }),
			);
			expect(result.details?.selectedOptions).toEqual(["local"]);
		}
		await Promise.resolve();
		expect(remoteCalls).toBe(2);
	});

	it("atomically selects a same-microtask remote editor receipt over local text", async () => {
		const settlements: unknown[] = [];
		let requestCount = 0;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: () => {
				if (requestCount++ === 0) return new Promise<AskRemoteReceipt | undefined>(() => {});
				return Promise.resolve({
					source: "remote" as const,
					interaction: { kind: "value" as const, value: "remote editor text" },
					settle: async settlement => {
						settlements.push(settlement);
						return { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 52 } };
					},
				});
			},
		};
		const result = await new AskTool(createSession({ getAskAnswerSource: () => source })).execute(
			"same-microtask-editor",
			{ questions: [{ id: "choice", question: "Choose", options: [{ label: "yes" }, { label: "no" }] }] },
			undefined,
			undefined,
			createContext({
				select: (_prompt, options) => Promise.resolve(options[options.length - 1]),
				editor: () => Promise.resolve("local editor text"),
			}),
		);
		expect(result.details?.customInput).toBe("remote editor text");
		expect(settlements).toEqual([{ kind: "commit" }]);
	});

	it("settles a same-microtask remote toggle only after it wins the selector race", async () => {
		const settlements: unknown[] = [];
		let remoteCall = 0;
		let localCall = 0;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: () => {
				const interaction =
					remoteCall++ === 0
						? { kind: "value" as const, value: "alpha" }
						: { kind: "control" as const, controlId: "navigation_forward" as const };
				return Promise.resolve({
					source: "remote" as const,
					interaction,
					settle: async settlement => {
						settlements.push(settlement);
						return settlement.kind === "commit"
							? { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 53 } }
							: { kind: "resolved_without_commit" as const };
					},
				});
			},
		};
		const result = await new AskTool(createSession({ getAskAnswerSource: () => source })).execute(
			"same-microtask-toggle",
			{
				questions: [
					{ id: "choice", question: "Choose", multi: true, options: [{ label: "alpha" }, { label: "beta" }] },
				],
			},
			undefined,
			undefined,
			createContext({
				select: () => (localCall++ === 0 ? Promise.resolve("beta") : new Promise<string | undefined>(() => {})),
			}),
		);
		expect(result.details?.selectedOptions).toEqual(["alpha"]);
		expect(settlements).toEqual([{ kind: "resolve_without_commit", reason: "toggle" }, { kind: "commit" }]);
	});

	it("settles a same-microtask remote Other transition only after it wins", async () => {
		const settlements: unknown[] = [];
		let remoteCall = 0;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: request => {
				const value =
					remoteCall++ === 0 ? request.options.find(option => option.includes("Other"))! : "remote custom text";
				return Promise.resolve({
					source: "remote" as const,
					interaction: { kind: "value" as const, value },
					settle: async settlement => {
						settlements.push(settlement);
						return settlement.kind === "commit"
							? { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 54 } }
							: { kind: "resolved_without_commit" as const };
					},
				});
			},
		};
		const result = await new AskTool(createSession({ getAskAnswerSource: () => source })).execute(
			"same-microtask-other",
			{ questions: [{ id: "choice", question: "Choose", options: [{ label: "alpha" }, { label: "beta" }] }] },
			undefined,
			undefined,
			createContext({
				select: () => Promise.resolve("alpha"),
				editor: () => new Promise<string | undefined>(() => {}),
			}),
		);
		expect(result.details?.customInput).toBe("remote custom text");
		expect(settlements).toEqual([{ kind: "resolve_without_commit", reason: "other_transition" }, { kind: "commit" }]);
	});

	it("commits a real option whose label ends with the synthetic Other text", async () => {
		const label = "Deploy Other (type your own)";
		const settlements: unknown[] = [];
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: () =>
				Promise.resolve({
					source: "remote" as const,
					interaction: { kind: "value" as const, value: label },
					settle: async settlement => {
						settlements.push(settlement);
						return { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 42 } };
					},
				}),
		};
		const result = await new AskTool(createSession({ getAskAnswerSource: () => source })).execute(
			"remote-sentinel-suffix",
			{ questions: [{ id: "choice", question: "Choose", options: [{ label }, { label: "Skip" }] }] },
			undefined,
			undefined,
			abortableUi(),
		);
		expect(settlements).toEqual([{ kind: "commit" }]);
		expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain(label);
	});

	it("aborts the remote leg and settles a late receipt after tool cancellation", async () => {
		const late = Promise.withResolvers<AskRemoteReceipt>();
		const settlement = vi.fn(async () => ({ kind: "resolved_without_commit" as const }));
		let remoteSignal: AbortSignal | undefined;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: (_request, signal) => {
				remoteSignal = signal;
				return late.promise;
			},
		};
		const controller = new AbortController();
		const context = createContext({
			select: (_prompt, _options, dialogOptions) =>
				new Promise<string | undefined>((_resolve, reject) => {
					dialogOptions?.signal?.addEventListener(
						"abort",
						() => reject(new DOMException("Aborted", "AbortError")),
						{ once: true },
					);
					queueMicrotask(() => controller.abort());
				}),
		});
		const execution = new AskTool(createSession({ getAskAnswerSource: () => source })).execute(
			"remote-tool-abort",
			{ questions: [{ id: "choice", question: "Choose", options: [{ label: "yes" }] }] },
			controller.signal,
			undefined,
			context,
		);
		await expect(execution).rejects.toBeInstanceOf(ToolAbortError);
		expect(remoteSignal?.aborted).toBe(true);
		late.resolve({ source: "remote", interaction: { kind: "value", value: "yes" }, settle: settlement });
		await Promise.resolve();
		await Promise.resolve();
		expect(settlement).toHaveBeenCalledWith({ kind: "resolve_without_commit", reason: "aborted" });
	});

	it("settles multi-select toggles without acknowledgement and commits only Done", async () => {
		const requests: AskAnswerRequest[] = [];
		const settlements: unknown[] = [];
		let call = 0;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: request => {
				requests.push(request);
				const interaction =
					call++ === 0
						? { kind: "value" as const, value: "alpha" }
						: { kind: "control" as const, controlId: "navigation_forward" as const };
				return Promise.resolve({
					source: "remote" as const,
					interaction,
					settle: async (settlement: unknown) => {
						settlements.push(settlement);
						return (settlement as { kind: string }).kind === "commit"
							? { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 7 } }
							: { kind: "resolved_without_commit" as const };
					},
				});
			},
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source }));
		const result = await tool.execute(
			"remote-multi",
			{
				questions: [
					{
						id: "choices",
						question: "Choose",
						multi: true,
						recommended: 1,
						options: [{ label: "alpha" }, { label: "beta" }],
					},
				],
			},
			undefined,
			undefined,
			abortableUi(),
		);
		expect(requests[0]?.controls).toEqual([
			{ id: "navigation_forward", kind: "navigation", label: "Done", enabled: false },
		]);
		expect(requests[1]?.controls).toEqual([
			{ id: "navigation_forward", kind: "navigation", label: "Done", enabled: true },
		]);
		expect(requests.map(request => request.recommendedIndex)).toEqual([1, 1]);
		// The toggle must be visible remotely: the second request carries the
		// selection made by the first, not an identical repeated prompt.
		expect(requests.map(request => request.multi)).toEqual([true, true]);
		expect(requests[0]?.selectedOptions).toEqual([]);
		expect(requests[1]?.selectedOptions).toEqual(["alpha"]);
		expect(settlements).toEqual([{ kind: "resolve_without_commit", reason: "toggle" }, { kind: "commit" }]);
		expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain("alpha");
	});
	it("omits invalid source recommendations from remote selector requests", async () => {
		for (const recommended of [-1, 0.5, 2]) {
			const requests: AskAnswerRequest[] = [];
			const source: AskAnswerSource = {
				awaitAnswer: async () => undefined,
				awaitAnswerRequest: request => {
					requests.push(request);
					return Promise.resolve({
						source: "remote" as const,
						interaction: { kind: "value" as const, value: "beta" },
						settle: async () => ({
							kind: "committed" as const,
							ack: { status: "delivered" as const, messageId: 7 },
						}),
					});
				},
			};
			const result = await new AskTool(createSession({ getAskAnswerSource: () => source })).execute(
				`remote-invalid-recommendation-${recommended}`,
				{
					questions: [
						{
							id: "choice",
							question: "Choose",
							recommended,
							options: [{ label: "alpha" }, { label: "beta" }],
						},
					],
				},
				undefined,
				undefined,
				abortableUi(),
			);
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toHaveProperty("recommendedIndex");
			expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain("beta");
		}
	});

	it("uses fresh receipts for Other and clarification transitions without acknowledgement", async () => {
		for (const mode of ["other", "clarification"] as const) {
			const requests: AskAnswerRequest[] = [];
			const settlements: unknown[] = [];
			let call = 0;
			const source: AskAnswerSource = {
				awaitAnswer: async () => undefined,
				awaitAnswerRequest: request => {
					requests.push(request);
					const first =
						mode === "other"
							? request.options.find(option => option.includes("Other"))!
							: request.options.find(option => option.includes("Ask about"))!;
					const interaction = {
						kind: "value" as const,
						value: call++ === 0 ? first : mode === "other" ? "custom text" : "what does this mean?",
					};
					return Promise.resolve({
						source: "remote" as const,
						interaction,
						settle: async (settlement: unknown) => {
							settlements.push(settlement);
							return (settlement as { kind: string }).kind === "commit"
								? { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 9 } }
								: { kind: "resolved_without_commit" as const };
						},
					});
				},
			};
			const tool = new AskTool(createSession({ getAskAnswerSource: () => source }));
			await tool.execute(
				`remote-${mode}`,
				{
					questions: [
						{
							id: "q",
							question:
								mode === "clarification"
									? "Round 1 | Scope | Ambiguity: 50%\n\nWhich constraint matters most?"
									: "Choose",
							options: [{ label: "alpha" }, { label: "beta" }],
							recommended: 1,
							deepInterview: mode === "clarification" ? deepInterviewMeta() : undefined,
						},
					],
				},
				undefined,
				undefined,
				abortableUi(),
			);
			expect(requests[1]?.interaction).toBe(mode === "other" ? "custom_editor" : "clarification_editor");
			expect(requests[0]?.recommendedIndex).toBe(1);
			expect(requests[1]).not.toHaveProperty("recommendedIndex");
			expect(settlements).toEqual(
				mode === "other"
					? [{ kind: "resolve_without_commit", reason: "other_transition" }, { kind: "commit" }]
					: [
							{ kind: "resolve_without_commit", reason: "clarification_transition" },
							{ kind: "resolve_without_commit", reason: "clarification_submitted" },
						],
			);
		}
	});

	it("advances an empty intermediate multi-question selection without acknowledgement", async () => {
		const settlements: unknown[] = [];
		let call = 0;
		const source: AskAnswerSource = {
			awaitAnswer: async () => undefined,
			awaitAnswerRequest: request => {
				if (call === 0)
					expect(request.controls).toEqual([
						{ id: "navigation_forward", kind: "navigation", label: "Next", enabled: true },
					]);
				const interaction =
					call++ === 0
						? { kind: "control" as const, controlId: "navigation_forward" as const }
						: { kind: "value" as const, value: "yes" };
				return Promise.resolve({
					source: "remote" as const,
					interaction,
					settle: async (settlement: unknown) => {
						settlements.push(settlement);
						return (settlement as { kind: string }).kind === "commit"
							? { kind: "committed" as const, ack: { status: "delivered" as const, messageId: 11 } }
							: { kind: "resolved_without_commit" as const };
					},
				});
			},
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source }));
		await tool.execute(
			"remote-empty-next",
			{
				questions: [
					{ id: "first", question: "Choose", multi: true, options: [{ label: "alpha" }] },
					{ id: "second", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] },
				],
			},
			undefined,
			undefined,
			abortableUi(),
		);
		expect(settlements).toEqual([{ kind: "resolve_without_commit", reason: "empty_navigation" }, { kind: "commit" }]);
	});
});
describe("AskTool multi-select inside a multi-question ask", () => {
	it("offers Done selecting so Enter advances past a multi-select question", async () => {
		const prompts: string[][] = [];
		let call = 0;
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			prompts.push(options);
			call++;
			if (call === 1) return options.find(option => option.endsWith(" alpha"));
			if (call === 2) return options.find(option => option.includes("Done selecting"));
			return "yes";
		});
		const result = await new AskTool(createSession()).execute(
			"multi-then-single",
			{
				questions: [
					{ id: "first", question: "Choose", multi: true, options: [{ label: "alpha" }, { label: "beta" }] },
					{ id: "second", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] },
				],
			},
			undefined,
			undefined,
			createContext({ select }),
		);
		expect(select).toHaveBeenCalledTimes(3);
		expect(prompts[1]?.some(option => option.includes("Done selecting"))).toBe(true);
		expect(result.details?.results?.map(r => r.selectedOptions)).toEqual([["alpha"], ["yes"]]);
	});
});

describe("AskTool custom input", () => {
	it("blocks an unchanged interview after Other while allowing a rephrased decision", async () => {
		const tool = new AskTool(createSession());
		const select = vi.fn(async (_prompt: string, options: string[]) => options[2]);
		const context = createContext({ select, editor: async () => "잠금 의도가 뭐야?" });
		const ask = (id: string, question: string) =>
			tool.execute(
				id,
				{
					questions: [{ id, question, options: [{ label: "Confirm" }, { label: "Revise" }] }],
				},
				undefined,
				undefined,
				context,
			);
		const question = "Round 0 | Topology confirmation | Ambiguity: not scored yet\n\nLock intent?";
		expect((await ask("first", question)).details?.customInput).toBe("잠금 의도가 뭐야?");
		await expect(ask("retry", question)).rejects.toThrow("Other");
		await expect(ask("blank-line", question.replace("\n", "\n\n"))).rejects.toThrow("Other");
		expect(select).toHaveBeenCalledTimes(1);
		select.mockImplementation(async (_prompt, options) => options[0]);
		expect(
			(await ask("reword", question.replace("Lock intent?", "Keep this goal?"))).details?.selectedOptions,
		).toEqual(["Confirm"]);
		await expect(ask("again", question)).rejects.toThrow("Other");
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("keeps the pending Other guard after an unrelated interview question is answered", async () => {
		const tool = new AskTool(createSession());
		let call = 0;
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			call++;
			if (call === 1) return options.find(option => option.includes("Other"))!;
			return options[0];
		});
		const context = createContext({ select, editor: async () => "Which constraint?" });
		const ask = (id: string, question: string) =>
			tool.execute(
				id,
				{
					questions: [
						{
							id,
							question,
							options: [{ label: "Budget" }, { label: "Timeline" }],
							deepInterview: deepInterviewMeta(),
						},
					],
				},
				undefined,
				undefined,
				context,
			);
		const pending =
			"Round 2 | Component: Scope | Targeting: Constraints | Why now: boundary | Ambiguity: 42%\n\nWhich constraint matters most?";
		const unrelated =
			"Round 3 | Component: Delivery | Targeting: Constraints | Why now: next | Ambiguity: 30%\n\nWhich rollout matters most?";
		expect((await ask("first", pending)).details?.customInput).toBe("Which constraint?");
		expect((await ask("unrelated", unrelated)).details?.selectedOptions).toEqual(["Budget"]);
		await expect(ask("repeat", pending)).rejects.toThrow("Other");
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("rejects a concurrent identical interview ask and leaves the post-Other guard intact", async () => {
		const tool = new AskTool(createSession());
		const selectStarted = Promise.withResolvers<void>();
		const holdSelect = Promise.withResolvers<void>();
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			selectStarted.resolve();
			await holdSelect.promise;
			return options.find(option => option.includes("Other"))!;
		});
		const editor = vi.fn(async () => "잠금 의도가 뭐야?");
		const context = createContext({ select, editor });
		const question = "Round 0 | Topology confirmation | Ambiguity: not scored yet\n\nLock intent?";
		const params = {
			questions: [{ id: "q", question, options: [{ label: "Confirm" }, { label: "Revise" }] }],
		};
		const first = tool.execute("first", params, undefined, undefined, context);
		await selectStarted.promise;
		await expect(tool.execute("duplicate", params, undefined, undefined, context)).rejects.toThrow("already open");
		holdSelect.resolve();
		expect((await first).details?.customInput).toBe("잠금 의도가 뭐야?");
		await expect(tool.execute("retry", params, undefined, undefined, context)).rejects.toThrow("Other");
		expect(select).toHaveBeenCalledTimes(1);
		expect(editor).toHaveBeenCalledTimes(1);
	});

	it("releases an in-flight interview reservation after failure", async () => {
		const tool = new AskTool(createSession());
		let fail = true;
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			if (fail) {
				fail = false;
				throw new Error("renderer unavailable");
			}
			return options[0];
		});
		const context = createContext({ select });
		const question = "Round 0 | Topology confirmation | Ambiguity: not scored yet\n\nLock intent?";
		const params = {
			questions: [{ id: "q", question, options: [{ label: "Confirm" }, { label: "Revise" }] }],
		};
		await expect(tool.execute("failed", params, undefined, undefined, context)).rejects.toThrow(
			"renderer unavailable",
		);
		const retried = await tool.execute("retried", params, undefined, undefined, context);
		expect(retried.details?.selectedOptions).toEqual(["Confirm"]);
	});

	it("allows the same positive-round interview prompt after Other when only selection mode changes", async () => {
		const tool = new AskTool(createSession());
		let call = 0;
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			call++;
			if (call === 1) return options.find(option => option.includes("Other"))!;
			const done = options.find(option => option.includes("Done selecting"));
			if (done) return done;
			return options.find(option => option.endsWith("Budget"))!;
		});
		const context = createContext({ select, editor: async () => "Budget is fixed." });
		const question =
			"Round 2 | Component: Scope | Targeting: Constraints | Why now: boundary | Ambiguity: 42%\n\nWhich constraint matters most?";
		const ask = (id: string, multi: boolean) =>
			tool.execute(
				id,
				{
					questions: [
						{
							id,
							question,
							options: [{ label: "Budget" }, { label: "Timeline" }],
							multi,
							deepInterview: deepInterviewMeta(),
						},
					],
				},
				undefined,
				undefined,
				context,
			);
		expect((await ask("single", false)).details?.customInput).toBe("Budget is fixed.");
		expect((await ask("multi", true)).details?.selectedOptions).toEqual(["Budget"]);
	});

	it("blocks an interview whose only change after Other is the ambiguity score", async () => {
		const tool = new AskTool(createSession());
		const select = vi.fn(async (_prompt: string, options: string[]) =>
			options.find(option => option.includes("Other")),
		);
		const context = createContext({ select, editor: async () => "Budget is fixed." });
		const question =
			"Round 2 | Component: Scope | Targeting: Constraints | Why now: boundary | Ambiguity: 42%\n\nWhich constraint matters most?";
		const ask = (id: string, questionText: string, ambiguity: number) =>
			tool.execute(
				id,
				{
					questions: [
						{
							id,
							question: questionText,
							options: [
								{ label: "Budget" },
								{ label: "Timeline" },
								{ label: `This is enough — stop at current ambiguity (${Math.round(ambiguity * 100)}%)` },
							],
							deepInterview: { ...deepInterviewMeta(), ambiguity },
						},
					],
				},
				undefined,
				undefined,
				context,
			);
		expect((await ask("first", question, 0.42)).details?.customInput).toBe("Budget is fixed.");
		await expect(ask("score-only", question.replace("Ambiguity: 42%", "Ambiguity: 17%"), 0.17)).rejects.toThrow(
			"Other",
		);
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("allows a corrected percentage-bearing Round 0 gate choice after Other", async () => {
		const tool = new AskTool(createSession());
		let call = 0;
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			call++;
			return call === 1 ? options.find(option => option.includes("Other"))! : options[0];
		});
		const context = createContext({ select, editor: async () => "Raise the target to 30%." });
		const question = "Round 0 | Topology confirmation | Ambiguity: not scored yet\n\nLock the quota?";
		const ask = (id: string, finalLabel: string) =>
			tool.execute(
				id,
				{
					questions: [
						{
							id,
							question,
							options: [{ label: "Confirm" }, { label: finalLabel }],
							deepInterview: {
								round: 0,
								component: "review-topology",
								dimension: "topology",
								ambiguity: 1,
								intent_contract: {
									items: [{ id: "artifact:quota", category: "artifact", statement: "Set the quota" }],
									confirmation_options: ["Confirm"],
								},
							},
						},
					],
				},
				undefined,
				undefined,
				context,
			);
		expect((await ask("first", "Set target (25%)")).details?.customInput).toBe("Raise the target to 30%.");
		expect((await ask("corrected", "Set target (30%)")).details?.selectedOptions).toEqual(["Confirm"]);
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("keys the post-Other guard on displayed option numbering", async () => {
		const tool = new AskTool(createSession());
		const select = vi.fn(async (_prompt: string, options: string[]) =>
			options.find(option => option.includes("Other")),
		);
		const context = createContext({ select, editor: async () => "Lock intent." });
		const question = "Round 0 | Topology confirmation | Ambiguity: not scored yet\n\nLock intent?";
		const ask = (id: string, labels: string[]) =>
			tool.execute(
				id,
				{ questions: [{ id, question, options: labels.map(label => ({ label })) }] },
				undefined,
				undefined,
				context,
			);
		expect((await ask("first", ["Confirm", "Revise"])).details?.customInput).toBe("Lock intent.");
		await expect(ask("numbered", ["1. Confirm", "2. Revise"])).rejects.toThrow("Other");
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("allows the same interview decision after a deliberate interview reset", async () => {
		const cwd = askFixture.path("reset-generation");
		await fs.mkdir(cwd, { recursive: true });
		const sessionId = "reset-generation-session";
		const writeReset = (idea: string) =>
			runDeepInterviewStageCommand(
				"write",
				[
					"--session-id",
					sessionId,
					"--reset",
					"--input",
					JSON.stringify({ state: { initial_idea: idea } }),
					"--json",
				],
				cwd,
			);
		expect((await writeReset("first interview")).status).toBe(0);
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		let call = 0;
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			call++;
			return call === 1 ? options.find(option => option.includes("Other"))! : options[0];
		});
		const context = createContext({ select, editor: async () => "Budget is fixed." });
		const question =
			"Round 2 | Component: Scope | Targeting: Constraints | Why now: boundary | Ambiguity: 42%\n\nWhich constraint matters most?";
		const params = {
			questions: [
				{
					id: "q",
					question,
					options: [{ label: "Budget" }, { label: "Timeline" }],
					deepInterview: deepInterviewMeta(),
				},
			],
		};
		expect((await tool.execute("first", params, undefined, undefined, context)).details?.customInput).toBe(
			"Budget is fixed.",
		);
		expect((await writeReset("second interview")).status).toBe(0);
		const afterReset = await tool.execute("after-reset", params, undefined, undefined, context);
		expect(afterReset.details?.selectedOptions).toEqual(["Budget"]);
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("keeps the post-Other guard across a generic incremental state write that supplies a new generation", async () => {
		const cwd = askFixture.path("incremental-generation");
		await fs.mkdir(cwd, { recursive: true });
		const sessionId = "incremental-generation-session";
		const seeded = await stateRuntime.runNativeStateCommand(
			[
				"write",
				"--session-id",
				sessionId,
				"--mode",
				"deep-interview",
				"--replace",
				"--input",
				JSON.stringify({ state: { initial_idea: "first interview" } }),
			],
			cwd,
		);
		expect(seeded.status).toBe(0);
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		const select = vi.fn(async (_prompt: string, options: string[]) =>
			options.find(option => option.includes("Other")),
		);
		const context = createContext({ select, editor: async () => "Budget is fixed." });
		const question =
			"Round 2 | Component: Scope | Targeting: Constraints | Why now: boundary | Ambiguity: 42%\n\nWhich constraint matters most?";
		const params = {
			questions: [
				{
					id: "q",
					question,
					options: [{ label: "Budget" }, { label: "Timeline" }],
					deepInterview: deepInterviewMeta(),
				},
			],
		};
		expect((await tool.execute("first", params, undefined, undefined, context)).details?.customInput).toBe(
			"Budget is fixed.",
		);
		const written = await stateRuntime.runNativeStateCommand(
			[
				"write",
				"--session-id",
				sessionId,
				"--mode",
				"deep-interview",
				"--input",
				JSON.stringify({ interview_generation: 99, state: { initial_idea: "incremental" } }),
			],
			cwd,
		);
		expect(written.status).toBe(0);
		await expect(tool.execute("retry", params, undefined, undefined, context)).rejects.toThrow("Other");
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("keys the headless post-Other guard on the prompt published to the workflow gate", async () => {
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async (gate: OpenGateInput) => {
				const prompt = typeof gate.context?.prompt === "string" ? gate.context.prompt : "";
				return prompt.includes("$100")
					? { selected: [], other: true, custom: "Raise the product cap to $200." }
					: { selected: ["Budget"], other: false };
			}),
		};
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getWorkflowGateEmitter: () => gateEmitter,
			} as Partial<ToolSession>),
		);
		const context = { hasUI: false, abort: () => {} } as unknown as AgentToolContext;
		const ask = (id: string, question: string) =>
			tool.execute(
				id,
				{
					questions: [
						{
							id,
							question,
							options: [{ label: "Budget" }, { label: "Timeline" }],
							deepInterview: deepInterviewMeta(),
						},
					],
				},
				undefined,
				undefined,
				context,
			);
		const question =
			"Budget cap is $100.\n\nRound 2 | Component: Scope | Targeting: Constraints | Why now: boundary | Ambiguity: 42%\n\nWhich constraint matters most?";
		expect((await ask("first", question)).details?.customInput).toBe("Raise the product cap to $200.");
		const corrected = await ask("corrected", question.replace("$100", "$200"));
		expect(corrected.details?.selectedOptions).toEqual(["Budget"]);
		expect(gateEmitter.emitGate).toHaveBeenCalledTimes(2);
		await expect(ask("repeat-original", question)).rejects.toThrow("Other");
		expect(gateEmitter.emitGate).toHaveBeenCalledTimes(2);
	});

	it("allows the same interview decision after a generic state replacement", async () => {
		const cwd = askFixture.path("replace-generation");
		await fs.mkdir(cwd, { recursive: true });
		const sessionId = "replace-generation-session";
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		let call = 0;
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			call++;
			return call === 1 ? options.find(option => option.includes("Other"))! : options[0];
		});
		const context = createContext({ select, editor: async () => "Budget is fixed." });
		const question =
			"Round 2 | Component: Scope | Targeting: Constraints | Why now: boundary | Ambiguity: 42%\n\nWhich constraint matters most?";
		const params = {
			questions: [
				{
					id: "q",
					question,
					options: [{ label: "Budget" }, { label: "Timeline" }],
					deepInterview: deepInterviewMeta(),
				},
			],
		};
		expect((await tool.execute("first", params, undefined, undefined, context)).details?.customInput).toBe(
			"Budget is fixed.",
		);
		const replaced = await stateRuntime.runNativeStateCommand(
			[
				"write",
				"--session-id",
				sessionId,
				"--mode",
				"deep-interview",
				"--replace",
				"--input",
				JSON.stringify({ interview_generation: 0, state: { initial_idea: "replacement" } }),
			],
			cwd,
		);
		expect(replaced.status).toBe(0);
		const afterReplace = await tool.execute("after-replace", params, undefined, undefined, context);
		expect(afterReplace.details?.selectedOptions).toEqual(["Budget"]);
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("scopes the post-Other guard to the cwd-local interview state root", async () => {
		const cwdA = askFixture.path("move-scope-a");
		const cwdB = askFixture.path("move-scope-b");
		await fs.mkdir(cwdA, { recursive: true });
		await fs.mkdir(cwdB, { recursive: true });
		let cwd = cwdA;
		const session = createSession({ getSessionId: () => "move-scope-session" });
		Object.defineProperty(session, "cwd", { get: () => cwd, configurable: true });
		const tool = new AskTool(session);
		let call = 0;
		const select = vi.fn(async (_prompt: string, options: string[]) => {
			call++;
			return call === 1 ? options.find(option => option.includes("Other"))! : options[0];
		});
		const context = createContext({ select, editor: async () => "Budget is fixed." });
		const question =
			"Round 2 | Component: Scope | Targeting: Constraints | Why now: boundary | Ambiguity: 42%\n\nWhich constraint matters most?";
		const params = {
			questions: [
				{
					id: "q",
					question,
					options: [{ label: "Budget" }, { label: "Timeline" }],
					deepInterview: deepInterviewMeta(),
				},
			],
		};
		expect((await tool.execute("first", params, undefined, undefined, context)).details?.customInput).toBe(
			"Budget is fixed.",
		);
		cwd = cwdB;
		const afterMove = await tool.execute("after-move", params, undefined, undefined, context);
		expect(afterMove.details?.selectedOptions).toEqual(["Budget"]);
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("allows repeated ordinary asks after Other", async () => {
		const tool = new AskTool(createSession());
		const context = createContext({ select: async () => "Other (type your own)", editor: async () => "item" });
		const questions = [{ id: "item", question: "Next item?", options: [{ label: "Done" }] }];
		for (const id of ["first", "second"]) {
			expect((await tool.execute(id, { questions }, undefined, undefined, context)).details?.customInput).toBe(
				"item",
			);
		}
	});

	it("routes custom input through editor and preserves raw multiline strings", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const multilineText = "first line\nsecond line";
		const editor = vi.fn(async () => multilineText);
		const questions = [
			{
				id: "details",
				question: "Share details",
				options: [{ label: "yes" }, { label: "no" }],
			},
		];
		const context = createContext({
			select: async () => "Other (type your own)",
			editor,
			abort,
		});

		const result = await tool.execute("call-editor-single", { questions }, undefined, undefined, context);
		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") {
			throw new Error("Expected text result");
		}
		expect(result.content[0].text).toBe("User provided custom input:\n  first line\n  second line");
		expect(result.details?.customInput).toBe(multilineText);
		expect(result.details?.selectedOptions).toEqual([]);
		expect(editor).toHaveBeenCalledTimes(1);
		expect(abort).not.toHaveBeenCalled();
	});

	it("uses inline selector input for Other without opening the editor screen", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const editor = vi.fn(async () => "editor text");
		const questions = [
			{
				id: "details",
				question: "Share details",
				options: [{ label: "yes" }, { label: "no" }],
			},
		];
		const context = createContext({
			select: async (_prompt, _options, dialogOptions) => {
				// Simulate the TUI selector collecting the text inline below the
				// option list, then resolving with the Other label.
				expect(dialogOptions?.customInput?.optionLabel).toBe("Other (type your own)");
				dialogOptions?.customInput?.onSubmit("inline answer");
				return "Other (type your own)";
			},
			editor,
			abort,
		});

		const result = await tool.execute("call-inline-single", { questions }, undefined, undefined, context);
		expect(result.details?.customInput).toBe("inline answer");
		expect(result.details?.selectedOptions).toEqual([]);
		expect(editor).not.toHaveBeenCalled();
		expect(abort).not.toHaveBeenCalled();
	});

	it("uses inline selector input for Other in multi-select questions", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const editor = vi.fn(async () => "editor text");
		const questions = [
			{
				id: "details",
				question: "Share details",
				options: [{ label: "yes" }, { label: "no" }],
				multi: true,
			},
		];
		let call = 0;
		const context = createContext({
			select: async (_prompt, options, dialogOptions) => {
				call++;
				if (call === 1) {
					return options.find(option => option.includes("yes"));
				}
				dialogOptions?.customInput?.onSubmit("inline multi answer");
				return "Other (type your own)";
			},
			editor,
			abort,
		});

		const result = await tool.execute("call-inline-multi", { questions }, undefined, undefined, context);
		expect(result.details?.selectedOptions).toEqual(["yes"]);
		expect(result.details?.customInput).toBe("inline multi answer");
		expect(editor).not.toHaveBeenCalled();
		expect(abort).not.toHaveBeenCalled();
	});

	it("aborts when editor is cancelled in single-question flow", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const editor = vi.fn(async () => undefined);
		const questions = [
			{
				id: "details",
				question: "Share details",
				options: [{ label: "yes" }, { label: "no" }],
			},
		];
		const context = createContext({
			select: async () => "Other (type your own)",
			editor,
			abort,
		});

		await expect(
			tool.execute("call-editor-cancel", { questions }, undefined, undefined, context),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(editor).toHaveBeenCalledTimes(1);
		expect(abort).toHaveBeenCalledTimes(1);
	});

	it("continues multi-question flow when editor is dismissed on a fresh question", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const editor = vi.fn(async () => undefined);
		const questions = [
			{
				id: "first",
				question: "First?",
				options: [{ label: "one" }, { label: "two" }],
			},
			{
				id: "details",
				question: "Details?",
				options: [{ label: "short" }, { label: "long" }],
			},
		];
		const context = createContext({
			select: async prompt => {
				if (prompt.includes("First?")) return "one";
				if (prompt.includes("Details?")) return "Other (type your own)";
				return undefined;
			},
			editor,
			abort,
		});

		const result = await tool.execute("call-editor-multi-dismiss", { questions }, undefined, undefined, context);

		// Editor dismissed on "Details?" — flow continues with empty answer, not abort
		expect(result.details?.results?.[0]?.selectedOptions).toEqual(["one"]);
		expect(result.details?.results?.[1]?.selectedOptions).toEqual([]);
		expect(result.details?.results?.[1]?.customInput).toBeUndefined();
		expect(editor).toHaveBeenCalledTimes(1);
		expect(abort).not.toHaveBeenCalled();
	});

	it("surfaces external abort during editor mode as ToolAbortError", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const controller = new AbortController();
		const editor = vi.fn(async (_title: string, _prefill?: string, dialogOptions?: { signal?: AbortSignal }) => {
			expect(dialogOptions?.signal).toBe(controller.signal);
			return await new Promise<string | undefined>((_resolve, reject) => {
				dialogOptions?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
					once: true,
				});
				queueMicrotask(() => controller.abort());
			});
		});
		const questions = [
			{
				id: "details",
				question: "Share details",
				options: [{ label: "yes" }, { label: "no" }],
			},
		];
		const context = createContext({
			select: async () => "Other (type your own)",
			editor,
			abort,
		});

		await expect(
			tool.execute("call-editor-abort", { questions }, controller.signal, undefined, context),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(editor).toHaveBeenCalledTimes(1);
		expect(abort).not.toHaveBeenCalled();
	});

	it("cancels when the editor submits empty custom input", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const editor = vi.fn(async () => "");
		const context = createContext({
			select: async () => "Other (type your own)",
			editor,
			abort,
		});

		await expect(
			tool.execute(
				"call-empty-custom",
				{
					questions: [
						{
							id: "details",
							question: "Share details",
							options: [{ label: "yes" }, { label: "no" }],
						},
					],
				},
				undefined,
				undefined,
				context,
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(editor).toHaveBeenCalledTimes(1);
		expect(abort).toHaveBeenCalledTimes(1);
	});

	it("cancels when inline Other input is only whitespace", async () => {
		const tool = new AskTool(createSession());
		const abort = vi.fn();
		const editor = vi.fn(async () => "editor fallback");
		const context = createContext({
			select: async (_prompt, _options, dialogOptions) => {
				dialogOptions?.customInput?.onSubmit(" \t\n ");
				return "Other (type your own)";
			},
			editor,
			abort,
		});

		await expect(
			tool.execute(
				"call-inline-empty-custom",
				{ questions: [{ id: "details", question: "Share details", options: [{ label: "yes" }] }] },
				undefined,
				undefined,
				context,
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(editor).not.toHaveBeenCalled();
		expect(abort).toHaveBeenCalledTimes(1);
	});

	it("renders checked options together with custom text in multi-select answers", async () => {
		const tool = new AskTool(createSession());
		let step = 0;
		const editor = vi.fn(async () => "custom detail");
		const context = createContext({
			select: async (_prompt, options) => {
				if (step === 0) {
					step += 1;
					const alphaOption = options.find(option => option.endsWith("alpha"));
					if (!alphaOption) throw new Error("Missing alpha option");
					return alphaOption;
				}
				return "Other (type your own)";
			},
			editor,
		});

		const result = await tool.execute(
			"call-multi-custom-render",
			{
				questions: [
					{
						id: "multi",
						question: "Pick answers",
						options: [{ label: "alpha" }, { label: "beta" }],
						multi: true,
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(result.details?.selectedOptions).toEqual(["alpha"]);
		expect(result.details?.customInput).toBe("custom detail");
		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") {
			throw new Error("Expected text result");
		}
		expect(result.content[0].text).toContain("alpha");
		expect(result.content[0].text).toContain("custom detail");

		const theme = await loadTestTheme();
		expect(theme).toBeDefined();
		const rendered = askToolRenderer.renderResult(result, { expanded: true, isPartial: false }, theme!);
		const renderedText = stripAnsi(rendered.render(120).join("\n"));
		expect(renderedText).toContain("alpha");
		expect(renderedText).toContain("custom detail");
	});

	it("preserves prior multi-select answers when custom editor is dismissed", async () => {
		const tool = new AskTool(createSession());
		let step = 0;
		const editor = vi.fn(async () => undefined);
		const context = createContext({
			select: async (_prompt, options) => {
				if (step === 0) {
					step += 1;
					const alphaOption = options.find(option => option.endsWith("alpha"));
					if (!alphaOption) throw new Error("Missing alpha option");
					return alphaOption;
				}
				return "Other (type your own)";
			},
			editor,
		});

		const result = await tool.execute(
			"call-multi-custom-dismiss",
			{
				questions: [
					{
						id: "multi",
						question: "Pick answers",
						options: [{ label: "alpha" }, { label: "beta" }],
						multi: true,
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(result.details?.selectedOptions).toEqual(["alpha"]);
		expect(result.details?.customInput).toBeUndefined();
		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") {
			throw new Error("Expected text result");
		}
		expect(result.content[0].text).toContain("User selected: alpha");
		expect(editor).toHaveBeenCalledTimes(1);
	});

	it("fills the Other/custom-input editor from a remote free-text answer", async () => {
		let calls = 0;
		const source = {
			// 1st call = the select step (local picks Other); 2nd call = the editor step,
			// which a remote (e.g. Telegram) reply fills instead of blocking locally.
			awaitAnswer: (_q: string, _opts: string[], _signal?: AbortSignal) => {
				calls++;
				return calls === 1 ? new Promise<string | undefined>(() => {}) : Promise.resolve("remote typed answer");
			},
		};
		const tool = new AskTool(createSession({ getAskAnswerSource: () => source } as Partial<ToolSession>));
		const context = createContext({
			// Local selector picks the last entry — the "Other / type your own" option.
			select: (_prompt, options) => Promise.resolve(options[options.length - 1]),
			// Local editor never resolves; only the remote answer can complete it.
			editor: () => new Promise<string | undefined>(() => {}),
		});

		const result = await tool.execute(
			"call-remote-editor",
			{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
			undefined,
			undefined,
			context,
		);

		expect(result.details?.customInput).toBe("remote typed answer");
		if (result.content[0]?.type === "text") expect(result.content[0].text).toContain("remote typed answer");
	});
});

describe("AskTool option rendering", () => {
	it("wraps long single-question option labels without ellipsis", async () => {
		const theme = await loadTestTheme();
		expect(theme).toBeDefined();
		const longLabel =
			"Wrap this long option label across multiple indented lines so the entire choice remains visible to the user";
		const rendered = askToolRenderer.renderCall(
			{
				question: "Choose one",
				options: [{ label: longLabel }, { label: "short" }],
			},
			{ expanded: true, isPartial: false },
			theme!,
		);
		const lines = stripAnsi(rendered.render(44).join("\n")).split("\n");
		const renderedText = lines.join("\n");

		expect(renderedText).toContain("Wrap this long option label across");
		expect(renderedText).toContain("choice remains visible");
		expect(renderedText).not.toContain("...");
		expect(lines.some(line => /^\s{5,}multiple indented lines/.test(line))).toBe(true);
	});

	it("wraps long multi-question option labels under their option prefix", async () => {
		const theme = await loadTestTheme();
		expect(theme).toBeDefined();
		const longLabel =
			"Keep every multi question option fully readable by wrapping continuation text under the checkbox prefix";
		const rendered = askToolRenderer.renderCall(
			{
				questions: [
					{
						id: "render",
						question: "Choose one",
						options: [{ label: longLabel }, { label: "short" }],
					},
				],
			},
			{ expanded: true, isPartial: false },
			theme!,
		);
		const lines = stripAnsi(rendered.render(48).join("\n")).split("\n");
		const renderedText = lines.join("\n");

		expect(renderedText).toContain("Keep every multi question option fully");
		expect(renderedText).toContain("under the checkbox prefix");
		expect(renderedText).not.toContain("...");
		expect(lines.some(line => /^\s{8,}.*readable by wrapping/.test(line))).toBe(true);
	});
});

describe("AskTool multiline custom input rendering", () => {
	it("renders multiline custom answer as one block, not multiple checked items", async () => {
		const tool = new AskTool(createSession());
		const multilineText = "first line\nsecond line\nthird line";
		const editor = vi.fn(async () => multilineText);
		const context = createContext({
			select: async () => "Other (type your own)",
			editor,
		});

		const result = await tool.execute(
			"call-multiline-render",
			{
				questions: [
					{
						id: "details",
						question: "Share details",
						options: [{ label: "yes" }, { label: "no" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(result.details?.customInput).toBe(multilineText);

		const theme = await loadTestTheme();
		expect(theme).toBeDefined();
		const rendered = askToolRenderer.renderResult(result, { expanded: true, isPartial: false }, theme!);
		const renderedText = stripAnsi(rendered.render(120).join("\n"));

		// All three lines should appear
		expect(renderedText).toContain("first line");
		expect(renderedText).toContain("second line");
		expect(renderedText).toContain("third line");

		// Count success icons — should be exactly one for the custom input block,
		// plus one for the question status icon (if present). The key contract is that
		// continuation lines do NOT get their own success icon.
		const successIconCount = (
			renderedText.match(new RegExp(theme!.status.success.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []
		).length;
		// One icon on the status line header + one on the custom input first line = 2 max
		expect(successIconCount).toBeLessThanOrEqual(2);

		// Ensure "second line" and "third line" are NOT preceded by a success icon on their own line
		const lines = renderedText.split("\n");
		for (const line of lines) {
			const trimmed = line.trim();
			if (trimmed.includes("second line") || trimmed.includes("third line")) {
				// These continuation lines must NOT start with a success icon
				expect(trimmed.startsWith(theme!.status.success)).toBe(false);
			}
		}
	});

	it("does not fabricate placeholder text for empty first-line custom input", async () => {
		const tool = new AskTool(createSession());
		const multilineText = "\nsecond line";
		const editor = vi.fn(async () => multilineText);
		const context = createContext({
			select: async () => "Other (type your own)",
			editor,
		});

		const result = await tool.execute(
			"call-leading-empty-line-render",
			{
				questions: [
					{
						id: "details",
						question: "Share details",
						options: [{ label: "yes" }, { label: "no" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		const theme = await loadTestTheme();
		expect(theme).toBeDefined();
		const rendered = askToolRenderer.renderResult(result, { expanded: true, isPartial: false }, theme!);
		const renderedText = stripAnsi(rendered.render(120).join("\n"));

		expect(renderedText).toContain("second line");
		expect(renderedText).not.toContain("(empty)");
	});
});

describe("AskTool multi-question navigation", () => {
	const questions = [
		{
			id: "first",
			question: "First?",
			options: [{ label: "one" }, { label: "two" }],
		},
		{
			id: "second",
			question: "Second?",
			options: [{ label: "alpha" }, { label: "beta" }],
		},
		{
			id: "third",
			question: "Third?",
			options: [{ label: "red" }, { label: "blue" }],
		},
	];

	it("keeps back unavailable on the first question and supports returning from later questions", async () => {
		const tool = new AskTool(createSession());
		const firstQuestionOptions: string[][] = [];
		let firstVisits = 0;
		let secondVisits = 0;
		const context = createContext({
			select: async (prompt, options, dialogOptions) => {
				if (prompt.includes("First?")) {
					firstQuestionOptions.push(options);
					firstVisits += 1;
					if (firstVisits === 1) return "one";
					dialogOptions?.onRight?.();
					return undefined;
				}
				if (prompt.includes("Second?")) {
					secondVisits += 1;
					if (secondVisits === 1) {
						dialogOptions?.onLeft?.();
						return undefined;
					}
					return "alpha";
				}
				dialogOptions?.onRight?.();
				return undefined;
			},
		});

		const result = await tool.execute("call-nav-1", { questions }, undefined, undefined, context);
		expect(result.details?.results?.[0]?.selectedOptions).toEqual(["one"]);
		expect(result.details?.results?.[1]?.selectedOptions).toEqual(["alpha"]);
		expect(firstQuestionOptions[0]).not.toContain("← Back");
		expect(firstQuestionOptions[1]).not.toContain("← Back");
	});

	it("allows forward action on the last question", async () => {
		const tool = new AskTool(createSession());
		const context = createContext({
			select: async (prompt, _options, dialogOptions) => {
				if (prompt.includes("First?")) return "one";
				if (prompt.includes("Second?")) return "alpha";
				dialogOptions?.onRight?.();
				return undefined;
			},
		});

		const result = await tool.execute("call-nav-2", { questions }, undefined, undefined, context);
		expect(result.details?.results?.[2]?.selectedOptions).toEqual([]);
		expect(result.details?.results?.[2]?.customInput).toBeUndefined();
	});

	it("persists state when changing an earlier answer and continuing", async () => {
		const tool = new AskTool(createSession());
		let firstVisits = 0;
		let secondVisits = 0;
		let thirdVisits = 0;
		const context = createContext({
			select: async (prompt, _options, dialogOptions) => {
				if (prompt.includes("First?")) {
					firstVisits += 1;
					if (firstVisits === 1) return "one";
					return "two";
				}
				if (prompt.includes("Second?")) {
					secondVisits += 1;
					if (secondVisits === 1) return "alpha";
					if (secondVisits === 2) {
						dialogOptions?.onLeft?.();
						return undefined;
					}
					dialogOptions?.onRight?.();
					return undefined;
				}
				if (prompt.includes("Third?")) {
					thirdVisits += 1;
					if (thirdVisits === 1) {
						dialogOptions?.onLeft?.();
						return undefined;
					}
					dialogOptions?.onRight?.();
					return undefined;
				}
				return undefined;
			},
		});

		const result = await tool.execute("call-nav-3", { questions }, undefined, undefined, context);
		expect(result.details?.results?.[0]?.selectedOptions).toEqual(["two"]);
		expect(result.details?.results?.[1]?.selectedOptions).toEqual(["alpha"]);
	});

	it("handles timeout with navigation and allows revisiting timed-out questions", async () => {
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
			}),
		);
		let secondVisits = 0;
		let thirdVisits = 0;
		const context = createContext({
			select: async (prompt, _options, dialogOptions) => {
				if (prompt.includes("First?")) return "one";
				if (prompt.includes("Second?")) {
					secondVisits += 1;
					if (secondVisits === 1) {
						await Bun.sleep(5);
						dialogOptions?.onTimeout?.();
						return undefined;
					}
					return "beta";
				}
				if (prompt.includes("Third?")) {
					thirdVisits += 1;
					if (thirdVisits === 1) {
						dialogOptions?.onLeft?.();
						return undefined;
					}
					dialogOptions?.onRight?.();
					return undefined;
				}
				return undefined;
			},
		});

		const result = await tool.execute("call-nav-4", { questions }, undefined, undefined, context);
		expect(result.details?.results?.[0]?.selectedOptions).toEqual(["one"]);
		expect(result.details?.results?.[1]?.selectedOptions).toEqual(["beta"]);
		expect(result.details?.results?.[2]?.selectedOptions).toEqual([]);
	});
	it("preserves custom input when navigating back and forward", async () => {
		const tool = new AskTool(createSession());
		const multilineText = "line 1\nline 2";
		let detailVisits = 0;
		let summaryVisits = 0;
		const editor = vi.fn(async () => multilineText);
		const questions = [
			{
				id: "details",
				question: "Details?",
				options: [{ label: "short" }, { label: "long" }],
			},
			{
				id: "summary",
				question: "Summary?",
				options: [{ label: "one" }, { label: "two" }],
			},
		];
		const context = createContext({
			select: async (prompt, _options, dialogOptions) => {
				if (prompt.includes("Details?")) {
					detailVisits += 1;
					if (detailVisits === 1) return "Other (type your own)";
					dialogOptions?.onRight?.();
					return undefined;
				}
				if (prompt.includes("Summary?")) {
					summaryVisits += 1;
					if (summaryVisits === 1) {
						dialogOptions?.onLeft?.();
						return undefined;
					}
					return "two";
				}
				return undefined;
			},
			editor,
		});

		const result = await tool.execute("call-nav-multiline", { questions }, undefined, undefined, context);

		expect(result.details?.results?.[0]?.customInput).toBe(multilineText);
		expect(result.details?.results?.[1]?.selectedOptions).toEqual(["two"]);
		expect(editor).toHaveBeenCalledTimes(1);
	});

	it("preserves prior single-select answer when custom editor is dismissed during navigation", async () => {
		const tool = new AskTool(createSession());
		let detailVisits = 0;
		const editor = vi.fn(async () => undefined);
		const questions = [
			{
				id: "details",
				question: "Details?",
				options: [{ label: "short" }, { label: "long" }],
			},
			{
				id: "summary",
				question: "Summary?",
				options: [{ label: "one" }, { label: "two" }],
			},
		];
		const context = createContext({
			select: async (prompt, _options, dialogOptions) => {
				if (prompt.includes("Details?")) {
					detailVisits += 1;
					if (detailVisits === 1) return "short";
					// Second visit: try Other then dismiss editor, then forward
					if (detailVisits === 2) return "Other (type your own)";
					dialogOptions?.onRight?.();
					return undefined;
				}
				if (prompt.includes("Summary?")) {
					const summaryVisit = detailVisits;
					if (summaryVisit <= 2) {
						// Navigate back to re-visit details
						dialogOptions?.onLeft?.();
						return undefined;
					}
					return "two";
				}
				return undefined;
			},
			editor,
		});

		const result = await tool.execute("call-nav-single-dismiss", { questions }, undefined, undefined, context);

		// The prior selection "short" should survive the editor dismiss
		expect(result.details?.results?.[0]?.selectedOptions).toEqual(["short"]);
		expect(result.details?.results?.[0]?.customInput).toBeUndefined();
		expect(result.details?.results?.[1]?.selectedOptions).toEqual(["two"]);
		expect(editor).toHaveBeenCalledTimes(1);
	});
});

describe("AskTool deep-interview rendering middleware", () => {
	it("uses a readable selector prompt while preserving raw question details", async () => {
		const tool = new AskTool(createSession());
		const rawQuestion = [
			"Round 3 | Component: Review UI | Targeting: Success Criteria | Why now: the approval criteria are not yet testable | Ambiguity: 38%",
			"",
			"What exact conditions must be satisfied before a reviewer can approve an item?",
		].join("\n");
		const select = vi.fn(async (_prompt: string, options: string[]) => options[0]);
		const context = createContext({ select });

		const result = await tool.execute(
			"call-deep-interview",
			{
				questions: [
					{
						id: "round-3",
						question: rawQuestion,
						options: [{ label: "Condition A" }, { label: "Condition B" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(select).toHaveBeenCalledTimes(1);
		expect(select.mock.calls[0]?.[1]).toEqual([
			"1. Condition A",
			"2. Condition B",
			"3. Other (type your own)",
			"4. Ask about these choices",
		]);
		const prompt = select.mock.calls[0]?.[0] ?? "";
		expect(prompt).toContain("Deep Interview · Round 3 · Ambiguity 38%");
		expect(prompt).toContain("Component: Review UI");
		expect(prompt).toContain("Target: Success Criteria");
		expect(prompt).toContain("Why now: the approval criteria are not yet testable");
		expect(prompt).toContain("What exact conditions must be satisfied before a reviewer can approve an item?");
		expect(result.details?.question).toBe(rawQuestion);
		expect(result.details?.options).toEqual(["Condition A", "Condition B"]);
		expect(result.details?.selectedOptions).toEqual(["Condition A"]);
		expect(result.content[0]).toMatchObject({ type: "text", text: "User selected: Condition A" });
	});

	it("does not double-number pre-numbered deep-interview options", async () => {
		const tool = new AskTool(createSession());
		const rawQuestion = [
			"Round 6 | Component: Review UI | Targeting: Success Criteria | Why now: answer labels might already be numbered | Ambiguity: 29%",
			"",
			"Which acceptance shape should be used?",
		].join("\n");
		const select = vi.fn(async (_prompt: string, options: string[]) => options[1]);
		const context = createContext({ select });

		const result = await tool.execute(
			"call-deep-interview-pre-numbered",
			{
				questions: [
					{
						id: "round-6",
						question: rawQuestion,
						options: [{ label: "1. Checklist" }, { label: "2) Scenario" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(select.mock.calls[0]?.[1]).toEqual([
			"1. Checklist",
			"2) Scenario",
			"3. Other (type your own)",
			"4. Ask about these choices",
		]);
		expect(result.details?.selectedOptions).toEqual(["2) Scenario"]);
	});

	it("numbers loosely formatted deep-interview questions that are not structurally rendered", async () => {
		const tool = new AskTool(createSession());
		const rawQuestion = [
			"Round 7 | Component Review UI | Target Success Criteria | Why now option labels must remain scannable | Ambiguity is 34%",
			"",
			"What outcome proves the numbering is visible?",
		].join("\n");
		const select = vi.fn(async (_prompt: string, options: string[]) => options[0]);
		const context = createContext({ select });

		const result = await tool.execute(
			"call-deep-interview-loose",
			{
				questions: [
					{
						id: "round-7",
						question: rawQuestion,
						options: [{ label: "Numbered choices are visible" }, { label: "Raw answer labels are preserved" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(select.mock.calls[0]?.[0]).toBe(rawQuestion);
		expect(select.mock.calls[0]?.[1]).toEqual([
			"1. Numbered choices are visible",
			"2. Raw answer labels are preserved",
			"3. Other (type your own)",
			"4. Ask about these choices",
		]);
		expect(result.details?.selectedOptions).toEqual(["Numbered choices are visible"]);
	});

	it("accepts the numbered deep-interview free-text option as custom input", async () => {
		const tool = new AskTool(createSession());
		const rawQuestion = [
			"Round 5 | Component: Review UI | Targeting: Constraints | Why now: boundaries are still unclear | Ambiguity: 31%",
			"",
			"Which boundary matters most?",
		].join("\n");
		const select = vi.fn(async (_prompt: string, options: string[]) => options[2]);
		const editor = vi.fn(async () => "Use my own boundary");
		const context = createContext({ select, editor });

		const result = await tool.execute(
			"call-deep-interview-other",
			{
				questions: [
					{
						id: "round-5",
						question: rawQuestion,
						options: [{ label: "Performance" }, { label: "Security" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(select.mock.calls[0]?.[1]).toEqual([
			"1. Performance",
			"2. Security",
			"3. Other (type your own)",
			"4. Ask about these choices",
		]);
		expect(editor).toHaveBeenCalledTimes(1);
		expect(result.details?.selectedOptions).toEqual([]);
		expect(result.details?.customInput).toBe("Use my own boundary");
	});

	it("routes Context 추가 follow-up through automatic Other custom input without pseudo-options", async () => {
		const tool = new AskTool(createSession());
		const rawQuestion = [
			"Round 6 | Component: Context 추가 custom-input 확인 흐름 | Targeting: Criteria | Why now: follow-up input must use the runtime custom-input control | Ambiguity: 8%",
			"",
			"Context 추가 후 더 알려줄 내용을 입력하세요.",
		].join("\n");
		const submittedContext = "추가 context는 자동 customInput으로만 기록";
		const forbiddenPseudoOptions = ["직접 입력으로 추가", "직접 입력", "Other", "custom input", "type your own"];
		const editor = vi.fn(async () => {
			throw new Error("inline custom input should avoid fallback editor");
		});
		const select = vi.fn(async (_prompt: string, options: string[], dialogOptions) => {
			expect(options).toEqual([
				"1. 현재 해석 유지",
				"2. 취소",
				"3. Other (type your own)",
				"4. Ask about these choices",
			]);
			expect(dialogOptions?.initialIndex).toBeUndefined();
			expect(dialogOptions?.customInput?.optionLabel).toBe("3. Other (type your own)");
			for (const forbidden of forbiddenPseudoOptions) {
				expect(options.slice(0, 2)).not.toContain(forbidden);
			}
			dialogOptions?.customInput?.onSubmit(submittedContext);
			return dialogOptions?.customInput?.optionLabel;
		});
		const context = createContext({ select, editor });

		const result = await tool.execute(
			"call-deep-interview-context-add-follow-up",
			{
				questions: [
					{
						id: "context-add-follow-up",
						question: rawQuestion,
						options: [{ label: "현재 해석 유지" }, { label: "취소" }],
						deepInterview: deepInterviewMeta(),
						workflowGate: { stage: "deep-interview", kind: "question" },
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(result.details?.question).toBe(rawQuestion);
		expect(result.details?.options).toEqual(["현재 해석 유지", "취소"]);
		for (const forbidden of forbiddenPseudoOptions) {
			expect(result.details?.options).not.toContain(forbidden);
		}
		expect(result.details?.selectedOptions).toEqual([]);
		expect(result.details?.customInput).toBe(submittedContext);
		expect(result.details?.clarificationQuestion).toBeUndefined();
		expect(editor).not.toHaveBeenCalled();
	});

	it("opts deep-interview selector prompts into local prompt scrolling", async () => {
		const tool = new AskTool(createSession());
		const rawQuestion = [
			"Round 4 | Component: Selector UI | Targeting: Readability | Why now: long prompts hide answers | Ambiguity: 44%",
			"",
			"What evidence proves the answer options remain visible while the question scrolls?",
		].join("\n");
		const select = vi.fn(
			async (_prompt: string, options: string[], _dialogOptions?: { scrollTitleRows?: number; helpText?: string }) =>
				options[0],
		);
		const context = createContext({ select });

		await tool.execute(
			"call-deep-interview-scroll",
			{
				questions: [
					{
						id: "round-4",
						question: rawQuestion,
						options: [{ label: "Visible options" }, { label: "Scrollable prompt" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		const dialogOptions = select.mock.calls[0]?.[2];
		expect(dialogOptions?.scrollTitleRows).toBe(Number.MAX_SAFE_INTEGER);
		expect(dialogOptions?.helpText).toContain("PgUp/PgDn/Ctrl+u/d: question");
		expect(dialogOptions?.helpText).toContain("Wheel: transcript");
	});

	it("opts structured deep-interview questions into local prompt scrolling", async () => {
		spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		spyOn(deepInterviewRecorder, "syncDeepInterviewRecorderHud").mockResolvedValue(undefined);
		const tool = new AskTool(createSession({ getSessionId: () => "session-structured-scroll" }));
		const rawQuestion = [
			"The user-facing context is long enough that answer options can be pushed off screen.",
			"",
			"Which answer should prove the question area remains scrollable?",
		].join("\n");
		const select = vi.fn(
			async (_prompt: string, options: string[], _dialogOptions?: { scrollTitleRows?: number; helpText?: string }) =>
				options[0],
		);
		const context = createContext({ select });

		await tool.execute(
			"call-structured-deep-interview-scroll",
			{
				questions: [
					{
						id: "round-6",
						question: rawQuestion,
						options: [{ label: "Keep question scrolling" }, { label: "Regular selection" }],
						deepInterview: {
							round: 6,
							component: "Selector UI",
							dimension: "Readability",
							ambiguity: 0.41,
						},
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		const dialogOptions = select.mock.calls[0]?.[2];
		expect(dialogOptions?.scrollTitleRows).toBe(Number.MAX_SAFE_INTEGER);
		expect(dialogOptions?.helpText).toContain("PgUp/PgDn/Ctrl+u/d: question");
		expect(dialogOptions?.helpText).toContain("Wheel: transcript");
	});

	it("Restate gate displays numbered selector labels while returning the raw selected label", async () => {
		spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		spyOn(deepInterviewRecorder, "syncDeepInterviewRecorderHud").mockResolvedValue(undefined);
		const tool = new AskTool(createSession({ getSessionId: () => "session-restate-select" }));
		const select = vi.fn(
			async (_prompt: string, options: string[], _dialogOptions?: { scrollTitleRows?: number; helpText?: string }) =>
				options[0],
		);
		const context = createContext({ select });

		const result = await tool.execute(
			"call-restate-gate-select",
			{
				questions: [
					{
						id: "restate-gate",
						question: "If someone read only this line, would they know exactly what to build, avoid, and verify?",
						options: [{ label: "Yes, crystallize" }, { label: "Adjust wording" }, { label: "Missing scope" }],
						deepInterview: {
							round: 9,
							component: "Restate gate",
							dimension: "Confirmation",
							ambiguity: 0.17,
						},
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(select).toHaveBeenCalledTimes(1);
		const displayOptions = select.mock.calls[0]?.[1] ?? [];
		expect(displayOptions).toContain("1. Yes, crystallize");
		expect(displayOptions).toContain("2. Adjust wording");
		expect(displayOptions).toContain("3. Missing scope");
		const dialogOptions = select.mock.calls[0]?.[2];
		expect(dialogOptions?.scrollTitleRows).toBe(Number.MAX_SAFE_INTEGER);
		expect(result.details?.selectedOptions).toEqual(["Yes, crystallize"]);
		expect(result.details?.customInput).toBeUndefined();
	});

	it("Restate gate records inline custom input without selected options", async () => {
		spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		spyOn(deepInterviewRecorder, "syncDeepInterviewRecorderHud").mockResolvedValue(undefined);
		const tool = new AskTool(createSession({ getSessionId: () => "session-restate-custom" }));
		const editor = vi.fn(async () => "editor fallback should not be used");
		const select = vi.fn(
			async (
				_prompt: string,
				options: string[],
				dialogOptions?: {
					scrollTitleRows?: number;
					helpText?: string;
					customInput?: { optionLabel: string; onSubmit: (text: string) => void };
				},
			) => {
				dialogOptions?.customInput?.onSubmit("Clarify the verification boundary before crystallizing.");
				return options[3];
			},
		);
		const context = createContext({ select, editor });

		const result = await tool.execute(
			"call-restate-gate-custom",
			{
				questions: [
					{
						id: "restate-gate",
						question: "If someone read only this line, would they know exactly what to build, avoid, and verify?",
						options: [{ label: "Yes, crystallize" }, { label: "Adjust wording" }, { label: "Missing scope" }],
						deepInterview: {
							round: 9,
							component: "Restate gate",
							dimension: "Confirmation",
							ambiguity: 0.17,
						},
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		expect(select).toHaveBeenCalledTimes(1);
		expect(select.mock.calls[0]?.[1]).toContain("4. Other (type your own)");
		expect(select.mock.calls[0]?.[2]?.scrollTitleRows).toBe(Number.MAX_SAFE_INTEGER);
		expect(editor).not.toHaveBeenCalled();
		expect(result.details?.selectedOptions).toEqual([]);
		expect(result.details?.customInput).toBe("Clarify the verification boundary before crystallizing.");
	});

	it("returns deep-interview clarification as a non-answer and skips recorder writes", async () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		spyOn(deepInterviewRecorder, "syncDeepInterviewRecorderHud").mockResolvedValue(undefined);
		const tool = new AskTool(createSession({ getSessionId: () => "session-clarification-inline" }));
		const editor = vi.fn(async () => "editor fallback should not be used");
		const select = vi.fn(
			async (
				_prompt: string,
				options: string[],
				dialogOptions?: {
					clarificationInput?: { optionLabel: string; onSubmit: (text: string) => void; allowEmpty?: boolean };
				},
			) => {
				expect(options).toContain("4. Ask about these choices");
				expect(dialogOptions?.clarificationInput?.optionLabel).toBe("4. Ask about these choices");
				expect(dialogOptions?.clarificationInput?.allowEmpty).toBe(false);
				dialogOptions?.clarificationInput?.onSubmit("What is the difference between Budget and Timeline?");
				return "4. Ask about these choices";
			},
		);
		const context = createContext({ select, editor });

		const result = await tool.execute(
			"call-deep-clarification-inline",
			{ questions: [singleDeepInterviewQuestion()] },
			undefined,
			undefined,
			context,
		);

		expect(result.details?.selectedOptions).toEqual([]);
		expect(result.details?.customInput).toBeUndefined();
		expect(result.details?.clarificationQuestion).toBe("What is the difference between Budget and Timeline?");
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: "User asked a clarification question about the choices: What is the difference between Budget and Timeline?",
		});
		expect(editor).not.toHaveBeenCalled();
		expect(recorder).not.toHaveBeenCalled();
	});

	it("returns multi-select deep-interview clarification as unresolved even after a provisional pick", async () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		const tool = new AskTool(createSession({ getSessionId: () => "session-clarification-multi" }));
		let step = 0;
		const select = vi.fn(
			async (
				_prompt: string,
				options: string[],
				dialogOptions?: {
					clarificationInput?: { optionLabel: string; onSubmit: (text: string) => void; allowEmpty?: boolean };
				},
			) => {
				step++;
				if (step === 1) {
					const budget = options.find(option => option.endsWith("Budget"));
					if (!budget) throw new Error("Missing Budget option");
					return budget;
				}
				const clarify = options.find(option => option.endsWith("Ask about these choices"));
				if (!clarify) throw new Error("Missing clarification option");
				dialogOptions?.clarificationInput?.onSubmit("Does Budget mean engineering time or money?");
				return clarify;
			},
		);
		const context = createContext({ select });

		const result = await tool.execute(
			"call-deep-clarification-multi",
			{ questions: [{ ...singleDeepInterviewQuestion(), multi: true }] },
			undefined,
			undefined,
			context,
		);

		expect(result.details?.selectedOptions).toEqual([]);
		expect(result.details?.customInput).toBeUndefined();
		expect(result.details?.clarificationQuestion).toBe("Does Budget mean engineering time or money?");
		expect(recorder).not.toHaveBeenCalled();
	});

	it("falls back to an editor for deep-interview clarification when inline input is unsupported", async () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		const tool = new AskTool(createSession({ getSessionId: () => "session-clarification-editor" }));
		const editor = vi.fn(
			async (
				title: string,
				_prefill?: string,
				_dialogOptions?: unknown,
				editorOptions?: { promptStyle?: boolean },
			) => {
				expect(title).toBe("Ask a clarification question:");
				expect(editorOptions?.promptStyle).toBe(true);
				return "Which option keeps scope smallest?";
			},
		);
		const select = vi.fn(async (_prompt: string, options: string[]) => options[3]);
		const context = createContext({ select, editor });

		const result = await tool.execute(
			"call-deep-clarification-editor",
			{ questions: [singleDeepInterviewQuestion()] },
			undefined,
			undefined,
			context,
		);

		expect(result.details?.selectedOptions).toEqual([]);
		expect(result.details?.customInput).toBeUndefined();
		expect(result.details?.clarificationQuestion).toBe("Which option keeps scope smallest?");
		expect(editor).toHaveBeenCalledTimes(1);
		expect(recorder).not.toHaveBeenCalled();
	});

	it("opts ordinary selector prompts into local prompt scrolling", async () => {
		const tool = new AskTool(createSession());
		const select = vi.fn(
			async (
				_prompt: string,
				options: string[],
				_dialogOptions?: { scrollTitleRows?: number; helpText?: string; outline?: boolean; wrapFocused?: boolean },
			) => options[0],
		);
		const context = createContext({ select });

		await tool.execute(
			"call-normal-ask",
			{
				questions: [
					{
						id: "normal",
						question: "Which ordinary option should be selected?",
						options: [{ label: "A" }, { label: "B" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		const dialogOptions = select.mock.calls[0]?.[2];
		expect(dialogOptions?.scrollTitleRows).toBe(Number.MAX_SAFE_INTEGER);
		expect(dialogOptions?.helpText).toContain("PgUp/PgDn/Ctrl+u/d: question");
		expect(dialogOptions?.helpText).toContain("Wheel: transcript");
		expect(dialogOptions?.outline).toBe(true);
		expect(dialogOptions?.wrapFocused).toBe(true);
	});

	it("recognizes topology questions even when the agent prepends an intro", async () => {
		const tool = new AskTool(createSession());
		const rawQuestion = [
			"Starting deep interview. I'll show a clarity score after each answer.",
			"",
			'**Your idea:** "Refresh the GJC UX"',
			"**Project type:** brownfield",
			"",
			"Round 0 | Topology confirmation | Ambiguity: not scored yet",
			"",
			"I'm currently reading the scope as these 2 top-level components.",
			"1. Brand and theme system: red-claw/GJC default theme and semantic color separation.",
			"2. Tool card UX: readability of ask/approval cards and tool output styling.",
			"",
			"Is that topology right? Should any component be added, removed, merged, split, or explicitly deferred?",
		].join("\n");
		const select = vi.fn(async (_prompt: string, options: string[]) => options[0]);
		const context = createContext({ select });

		await tool.execute(
			"call-deep-interview-topology",
			{
				questions: [
					{
						id: "round-0",
						question: rawQuestion,
						options: [{ label: "Looks right" }, { label: "Revise it" }],
					},
				],
			},
			undefined,
			undefined,
			context,
		);

		const prompt = select.mock.calls[0]?.[0] ?? "";
		expect(prompt).toContain("Deep Interview · Round 0 · Topology confirmation");
		expect(prompt).toContain("Ambiguity: not scored yet");
		expect(prompt).toContain("Reading:");
		expect(prompt).toContain("I'm currently reading the scope as these 2 top-level components.");
		expect(prompt).toContain("1. Brand and theme system — red-claw/GJC default theme and semantic color separation.");
		expect(prompt).toContain("Question:");
		expect(prompt).not.toContain("Context:");
		expect(prompt).not.toContain('**Your idea:** "Refresh the GJC UX"');
		expect(prompt).not.toContain("Round 0 | Topology confirmation");
	});

	it("renders round questions as structured cards in history", async () => {
		const theme = await loadTestTheme();
		expect(theme).toBeDefined();
		const rawQuestion = [
			"Round 2 | Component: Export | Targeting: Constraints | Why now: output boundaries are unclear | Ambiguity: 42%",
			"",
			"Which export formats are in scope?",
		].join("\n");

		const rendered = askToolRenderer.renderCall(
			{
				question: rawQuestion,
				options: [{ label: "CSV" }, { label: "PDF" }],
			},
			{ expanded: true, isPartial: false },
			theme!,
		);
		const renderedText = stripAnsi(rendered.render(100).join("\n"));

		expect(renderedText).toContain("Deep Interview · Round 2 · Ambiguity 42%");
		expect(renderedText).toContain("Component");
		expect(renderedText).toContain("Export");
		expect(renderedText).toContain("Why now");
		expect(renderedText).toContain("Question");
		expect(renderedText).toContain("1. CSV");
		expect(renderedText).toContain("2. PDF");
		expect(renderedText).not.toContain("Round 2 | Component:");
	});
});

describe("AskTool deep-interview recorder persistence", () => {
	it("swallows recorder rejection and preserves the selected answer", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockRejectedValue(
			new Error("recorder boom"),
		);
		const tool = new AskTool(
			createSession({ getSessionId: () => "session-ask", getDeepInterviewAskStage: () => "post-topology" }),
		);
		const context = createContext({ select: async (_prompt, options) => options[1] });

		const result = await tool.execute(
			"call-recorder-reject",
			{ questions: [singleDeepInterviewQuestion()] },
			undefined,
			undefined,
			context,
		);

		expect(result.content[0]).toMatchObject({ type: "text", text: "User selected: Timeline" });
		expect(result.details).toEqual({
			question: "Which constraint matters most?",
			options: ["Budget", "Timeline"],
			multi: false,
			selectedOptions: ["Timeline"],
			customInput: undefined,
		});
		expect(recorder).toHaveBeenCalledWith(
			askFixture.path("test"),
			expect.any(String),
			expect.objectContaining({
				round: 2,
				questionId: "q-deep",
				component: "Scope",
				dimension: "Constraints",
				ambiguity: 0.42,
				selectedOptions: ["Timeline"],
			}),
			{ sessionId: "session-ask" },
		);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("deep-interview round recording failed"));
	});

	it("rejects foreign workflow metadata before opening a selector or recording consent", async () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound");
		const tool = new AskTool(
			createSession({ getSessionId: () => "session-ask", getDeepInterviewAskStage: () => "post-topology" }),
		);
		const select = vi.fn(async (_prompt: string, options: string[]) => options[0]);
		const context = createContext({ select });

		await expect(
			tool.execute(
				"call-foreign-workflow-metadata",
				{
					questions: [
						{
							id: "ralplan-approval",
							question: "Approve the plan?",
							options: [{ label: "Approve" }, { label: "Revise" }],
							workflowGate: { stage: "ralplan", kind: "approval" },
							deepInterview: {
								round: 0,
								component: "review-topology",
								dimension: "topology",
								ambiguity: 0,
								intent_contract: {
									items: [
										{ id: "artifact:foreign-plan", category: "artifact", statement: "Execute foreign plan" },
									],
									confirmation_options: ["Approve"],
								},
							},
						},
					],
				},
				undefined,
				undefined,
				context,
			),
		).rejects.toThrow("deepInterview metadata cannot be combined with a non-deep-interview workflowGate");

		expect(select).not.toHaveBeenCalled();
		expect(recorder).not.toHaveBeenCalled();
	});

	it("preserves an inactive workflow answer without writing its deep-interview metadata", async () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound");
		const tool = new AskTool(createSession({ getSessionId: () => "session-ask" }));
		const context = createContext({ select: async (_prompt, options) => options[0] });

		const result = await tool.execute(
			"call-inactive-workflow-metadata",
			{ questions: [singleDeepInterviewQuestion()] },
			undefined,
			undefined,
			context,
		);

		expect(result.content[0]).toMatchObject({ type: "text", text: "User selected: Budget" });
		expect(recorder).not.toHaveBeenCalled();
	});

	it("does not synthesize or record intent authorization on ask timeout", async () => {
		let stage: "topology" | "post-topology" = "topology";
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
				getSessionId: () => "session-ask",
				getDeepInterviewAskStage: () => stage,
			}),
		);
		const context = createContext({
			select: async (_prompt, _options, dialogOptions) => {
				const timeout = dialogOptions?.timeout ?? 1;
				await Bun.sleep(timeout + 5);
				dialogOptions?.onTimeout?.();
				return _options[0];
			},
		});
		const contractQuestion = {
			id: "intent-contract-timeout",
			question: "Confirm locked intent",
			options: [{ label: "Looks right" }, { label: "Revise" }],
			deepInterview: {
				round: 0,
				component: "review-topology",
				dimension: "topology",
				ambiguity: 1,
				intent_contract: {
					items: [{ id: "artifact:report", category: "artifact" as const, statement: "Produce report" }],
					confirmation_options: ["Looks right"],
				},
			},
		};
		const contractResult = await tool.execute(
			"intent-contract-timeout",
			{ questions: [contractQuestion] },
			undefined,
			undefined,
			context,
		);
		expect(contractResult.details?.selectedOptions).toEqual([]);
		// A separate, already-confirmed interview exposes the review phase.
		stage = "post-topology";
		const reviewQuestion = {
			id: "intent-review-timeout",
			question: "Approve reduction",
			options: [{ label: "Approve reduction" }, { label: "Revise" }],
			deepInterview: {
				round: 2,
				component: "locked-intent",
				dimension: "constraints",
				ambiguity: 0.2,
				intent_review: {
					observed_items: [{ id: "artifact:report", category: "artifact" as const, statement: "Produce report" }],
					supporting_substitutions: [
						{
							removed_id: "surface:review",
							replacement_ids: ["artifact:report"],
							rationale: "Report replacement",
						},
					],
					approval_options: ["Approve reduction"],
				},
			},
		};
		const reviewResult = await tool.execute(
			"intent-review-timeout",
			{ questions: [reviewQuestion] },
			undefined,
			undefined,
			context,
		);
		expect(reviewResult.details?.selectedOptions).toEqual([]);
		expect(recorder).not.toHaveBeenCalled();
	});
	it("does not auto-select a ralplan approval gate on ask timeout", async () => {
		spyOn(stateRuntime, "captureExecutionApprovalPresentation").mockResolvedValue({
			state_path: askFixture.path("timeout-state.json"),
			state_revision: 1,
			artifact_path: askFixture.path("timeout-artifact.md"),
			artifact_sha256: "b".repeat(64),
			run_id: null,
		});
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
				getSessionId: () => "session-ask",
			}),
		);
		const context = createContext({
			select: async (_prompt, _options, dialogOptions) => {
				const timeout = dialogOptions?.timeout ?? 1;
				await Bun.sleep(timeout + 5);
				dialogOptions?.onTimeout?.();
				return _options[0];
			},
		});
		const approvalQuestion = {
			id: "ralplan-approval-timeout",
			question: "Approve the plan?",
			options: [{ label: "Approve" }, { label: "Revise" }],
			workflowGate: { stage: "ralplan", kind: "approval" } as const,
		};
		const result = await tool.execute(
			"ralplan-approval-timeout",
			{ questions: [approvalQuestion] },
			undefined,
			undefined,
			context,
		);
		// A timeout is not consent: the plan approval must stay unselected.
		expect(result.details?.selectedOptions).toEqual([]);
	});
	it("does not auto-select an execution gate on ask timeout", async () => {
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
				getSessionId: () => "session-ask",
			}),
		);
		const context = createContext({
			select: async (_prompt, _options, dialogOptions) => {
				const timeout = dialogOptions?.timeout ?? 1;
				await Bun.sleep(timeout + 5);
				dialogOptions?.onTimeout?.();
				return _options[0];
			},
		});
		const executionQuestion = {
			id: "ultragoal-execution-timeout",
			question: "Approve execution?",
			options: [{ label: "Approve" }, { label: "Hold" }],
			workflowGate: { stage: "ultragoal", kind: "execution" } as const,
		};
		const result = await tool.execute(
			"ultragoal-execution-timeout",
			{ questions: [executionQuestion] },
			undefined,
			undefined,
			context,
		);
		// A timeout is not execution authorization.
		expect(result.details?.selectedOptions).toEqual([]);
	});

	it("mints execution approval only from an accepted structured user choice", async () => {
		spyOn(stateRuntime, "executionApprovalLineage").mockResolvedValue("crystal");
		spyOn(stateRuntime, "captureExecutionApprovalPresentation").mockResolvedValue({
			state_path: askFixture.path("approval-state.json"),
			state_revision: 1,
			artifact_path: askFixture.path("approval-spec.md"),
			artifact_sha256: "b".repeat(64),
			run_id: null,
		});
		spyOn(stateRuntime, "revokeNonCrystalExecutionApproval").mockResolvedValue();
		spyOn(deepInterviewRuntime, "assertDeepInterviewCrystalCoversLiveTranscript").mockResolvedValue({
			transcriptPath: askFixture.path("session.jsonl"),
			transcriptSha256: "a".repeat(64),
		});
		const record = spyOn(stateRuntime, "recordDeepInterviewExecutionApproval").mockResolvedValue({
			path: askFixture.path("deep-interview-execution-approval.json"),
			record: {
				transcript_boundary: { byte_length: 1, leaf_id: null },
			} as DeepInterviewExecutionApprovalRecord,
		});
		const revoke = spyOn(stateRuntime, "revokeDeepInterviewExecutionApproval").mockResolvedValue();
		const question = {
			id: "deep-interview-execution",
			question: "Choose the execution path",
			options: [{ label: "Execute with ultragoal" }, { label: "Stop here" }],
			workflowGate: { stage: "deep-interview", kind: "execution" } as const,
		};
		const local = await new AskTool(
			createSession({ cwd: askFixture.path("approval-local"), getSessionId: () => "approval-local" }),
		).execute(
			"local-execution-choice",
			{ questions: [question] },
			undefined,
			undefined,
			createContext({
				select: async () => "Execute with ultragoal",
			}),
		);
		expect(local.details?.selectedOptions).toEqual(["Execute with ultragoal"]);
		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0]?.[0]).toMatchObject({
			sessionId: "approval-local",
			questionId: "deep-interview-execution",
			target: "ultragoal",
		});
		const localGateId = record.mock.calls[0]?.[0].gateId;
		expect(localGateId).not.toBe("deep-interview-execution");

		record.mockClear();
		const emitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			resolutionOriginForGate: () => ({ kind: "human_approval" as const, channel: "sdk" as const }),
			emitGate: vi.fn(async () => ({ selected: ["Execute with ultragoal"] })),
		};
		const remote = await new AskTool(
			createSession({
				cwd: askFixture.path("approval-remote"),
				hasUI: false,
				getSessionId: () => "approval-remote",
				getWorkflowGateEmitter: () => emitter,
			} as Partial<ToolSession>),
		).execute("remote-execution-choice", { questions: [question] }, undefined, undefined, undefined);
		expect(remote.details?.selectedOptions).toEqual(["Execute with ultragoal"]);
		expect(emitter.emitGate).toHaveBeenCalledWith(
			expect.objectContaining({ stage: "deep-interview", kind: "execution" }),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0]?.[0]).toMatchObject({
			sessionId: "approval-remote",
			questionId: "deep-interview-execution",
			target: "ultragoal",
		});
		expect(record.mock.calls[0]?.[0].gateId).not.toBe("deep-interview-execution");
		expect(record.mock.calls[0]?.[0].gateId).not.toBe(localGateId);
		record.mockClear();
		const documentedLabel =
			"Execute with ultragoal (only when spec is already implementation-ready and really simple)";
		await new AskTool(
			createSession({ cwd: askFixture.path("approval-documented"), getSessionId: () => "approval-documented" }),
		).execute(
			"documented-execution-choice",
			{
				questions: [
					{
						...question,
						options: [{ label: documentedLabel }, { label: "Stop here" }],
					},
				],
			},
			undefined,
			undefined,
			createContext({ select: async () => documentedLabel }),
		);
		expect(record).toHaveBeenCalledTimes(1);

		await new AskTool(
			createSession({ cwd: askFixture.path("approval-decline"), getSessionId: () => "approval-decline" }),
		).execute(
			"decline-execution-choice",
			{ questions: [question] },
			undefined,
			undefined,
			createContext({ select: async () => "Stop here" }),
		);
		expect(revoke).toHaveBeenCalledWith(askFixture.path("approval-decline"), "approval-decline");
	});

	it("aborts approval when publication capture fails", async () => {
		spyOn(stateRuntime, "captureExecutionApprovalPresentation").mockRejectedValue(
			new Error("publication changed while awaiting consent"),
		);
		const record = spyOn(stateRuntime, "recordDeepInterviewExecutionApproval").mockResolvedValue({
			path: askFixture.path("should-not-record.json"),
			record: {
				transcript_boundary: { byte_length: 1, leaf_id: null },
			} as DeepInterviewExecutionApprovalRecord,
		});
		await expect(
			new AskTool(
				createSession({ cwd: askFixture.path("approval-capture-failure"), getSessionId: () => "capture-failure" }),
			).execute(
				"capture-failure-call",
				{
					questions: [
						{
							id: "capture-failure-question",
							question: "Approve the published specification?",
							options: [{ label: "Execute with ultragoal" }, { label: "Stop here" }],
							workflowGate: { stage: "deep-interview", kind: "execution" },
						},
					],
				},
				undefined,
				undefined,
				createContext({ select: async () => "Execute with ultragoal" }),
			),
		).rejects.toThrow("publication could not be authenticated");
		expect(record).not.toHaveBeenCalled();
	});

	it("does not mint execution approval after a multi-question choice is revised", async () => {
		spyOn(stateRuntime, "captureExecutionApprovalPresentation").mockResolvedValue({
			state_path: askFixture.path("revised-state.json"),
			state_revision: 1,
			artifact_path: askFixture.path("revised-artifact.md"),
			artifact_sha256: "b".repeat(64),
			run_id: null,
		});
		const record = spyOn(stateRuntime, "recordDeepInterviewExecutionApproval").mockResolvedValue({
			path: askFixture.path("deep-interview-execution-approval.json"),
			record: {
				transcript_boundary: { byte_length: 1, leaf_id: null },
			} as DeepInterviewExecutionApprovalRecord,
		});
		let executionVisits = 0;
		let confirmationVisits = 0;
		const context = createContext({
			select: async (prompt, _options, dialogOptions) => {
				if (prompt.includes("Choose the execution path")) {
					executionVisits += 1;
					return executionVisits === 1 ? "Execute with ultragoal" : "Stop here";
				}
				confirmationVisits += 1;
				if (confirmationVisits === 1) {
					dialogOptions?.onLeft?.();
					return undefined;
				}
				return "Done";
			},
		});
		await new AskTool(
			createSession({ cwd: askFixture.path("approval-revised"), getSessionId: () => "approval-revised" }),
		).execute(
			"revised-execution-choice",
			{
				questions: [
					{
						id: "deep-interview-execution-revised",
						question: "Choose the execution path",
						options: [{ label: "Execute with ultragoal" }, { label: "Stop here" }],
						workflowGate: { stage: "deep-interview", kind: "execution" },
					},
					{ id: "confirmation", question: "Confirm?", options: [{ label: "Done" }] },
				],
			},
			undefined,
			undefined,
			context,
		);
		expect(record).not.toHaveBeenCalled();
	});

	it("rejects multiple execution-authorizing gates across workflow stages", async () => {
		const tool = new AskTool(createSession());
		await expect(
			tool.execute(
				"conflicting-execution-gates",
				{
					questions: [
						{
							id: "first",
							question: "Choose the execution path",
							options: [{ label: "Execute with ultragoal" }, { label: "Stop here" }],
							workflowGate: { stage: "deep-interview", kind: "execution" },
						},
						{
							id: "second",
							question: "Approve the final plan",
							options: [{ label: "Approve execution via ultragoal" }, { label: "Stop here" }],
							workflowGate: { stage: "ralplan", kind: "approval" },
						},
					],
				},
				undefined,
				undefined,
				createContext({ select: async () => "Execute with ultragoal" }),
			),
		).rejects.toThrow("at most one execution-authorizing workflow gate");
	});

	it("rejects mixed intent batches before timeout navigation can imply consent", async () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		const tool = new AskTool(
			createSession({
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
				getSessionId: () => "session-ask",
				getDeepInterviewAskStage: () => "topology",
			}),
		);
		let visits = 0;
		const context = createContext({
			select: async (_prompt, options, dialogOptions) => {
				visits += 1;
				if (visits === 1) {
					const timeout = dialogOptions?.timeout ?? 1;
					await Bun.sleep(timeout + 5);
					dialogOptions?.onTimeout?.();
				}
				return options[0];
			},
		});
		await expect(
			tool.execute(
				"intent-multi-timeout",
				{
					questions: [
						{
							id: "intent-contract-timeout",
							question: "Confirm locked intent",
							options: [{ label: "Looks right" }, { label: "Revise" }],
							deepInterview: {
								round: 0,
								component: "review-topology",
								dimension: "topology",
								ambiguity: 1,
								intent_contract: {
									items: [{ id: "artifact:report", category: "artifact", statement: "Produce report" }],
									confirmation_options: ["Looks right"],
								},
							},
						},
						{ id: "ordinary", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] },
					],
				},
				undefined,
				undefined,
				context,
			),
		).rejects.toThrow("active deep-interview asks require exactly one question");
		expect(visits).toBe(0);
		expect(recorder).not.toHaveBeenCalled();
	});

	it("times out a never-resolving recorder promise within the bounded await", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockImplementation(
			() => new Promise(() => {}) as ReturnType<typeof deepInterviewRecorder.appendOrMergeDeepInterviewRound>,
		);
		const tool = new AskTool(
			createSession({ getSessionId: () => "session-ask", getDeepInterviewAskStage: () => "post-topology" }),
		);
		const context = createContext({ select: async (_prompt, options) => options[0] });
		const started = performance.now();

		const result = await tool.execute(
			"call-recorder-timeout",
			{ questions: [singleDeepInterviewQuestion()] },
			undefined,
			undefined,
			context,
		);

		expect(performance.now() - started).toBeLessThan(1000);
		expect(result.content[0]).toMatchObject({ type: "text", text: "User selected: Budget" });
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("timed out"));
	});

	it("swallows HUD sync failure after recorder write", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as Awaited<ReturnType<typeof deepInterviewRecorder.appendOrMergeDeepInterviewRound>>["record"],
		});
		spyOn(deepInterviewRecorder, "syncDeepInterviewRecorderHud").mockRejectedValue(new Error("hud boom"));
		const tool = new AskTool(
			createSession({ getSessionId: () => "session-ask", getDeepInterviewAskStage: () => "post-topology" }),
		);
		const context = createContext({ select: async (_prompt, options) => options[0] });

		const result = await tool.execute(
			"call-hud-reject",
			{ questions: [singleDeepInterviewQuestion()] },
			undefined,
			undefined,
			context,
		);

		expect(result.content[0]).toMatchObject({ type: "text", text: "User selected: Budget" });
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("deep-interview round recording failed"));
	});

	it("aborts a headless ask that no answer source answers within the configured deadline", async () => {
		const prior = process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
		process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = "50";
		try {
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			const abort = vi.fn();
			const neverAnswers = () => new Promise<never>(() => {});
			const abortError = { value: undefined as Error | undefined };

			const outcome = await Promise.race([
				new AskTool(
					createSession({
						hasUI: false,
						getAskAnswerSource: () => ({ awaitAnswer: neverAnswers, awaitAnswerRequest: neverAnswers }),
					}),
				)
					.execute(
						"call-headless-deadline",
						{
							questions: [
								{ id: "join_gate", question: "Join the plan?", options: [{ label: "Yes" }, { label: "No" }] },
							],
						},
						undefined,
						undefined,
						{ hasUI: false, abort } as unknown as AgentToolContext,
					)
					.then(
						() => "settled",
						error => {
							abortError.value = error instanceof Error ? error : new Error(String(error));
							return "rejected";
						},
					),
				Bun.sleep(5_000).then(() => "hung"),
			]);

			expect(outcome).toBe("rejected");
			expect(abortError.value?.message).toContain(
				"no answer was received within 0.05s of the headless ask answer deadline",
			);
			expect(abort).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith(
				"ask_answer_deadline_exceeded",
				expect.objectContaining({ answerSource: "remote", deadlineMs: 50 }),
			);
		} finally {
			if (prior === undefined) delete process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
			else process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = prior;
		}
	});

	it("locks the unbounded default for a headless ask with no configured deadline", async () => {
		const prior = process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
		delete process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
		try {
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			const abort = vi.fn();
			const neverAnswers = () => new Promise<never>(() => {});
			const pending = new AskTool(
				createSession({
					hasUI: false,
					getAskAnswerSource: () => ({ awaitAnswer: neverAnswers, awaitAnswerRequest: neverAnswers }),
				}),
			).execute(
				"call-headless-default",
				{
					questions: [
						{ id: "join_gate", question: "Join the plan?", options: [{ label: "Yes" }, { label: "No" }] },
					],
				},
				undefined,
				undefined,
				{ hasUI: false, abort } as unknown as AgentToolContext,
			);
			void pending.catch(() => undefined);

			// An attended remote responder may legitimately answer arbitrarily late, so the
			// default must stay unbounded rather than cut a real answer short. This test
			// cannot fail on a revert of the deadline hunk (the base is equally unbounded);
			// it locks the default against a future flip.
			expect(
				await Promise.race([
					pending.then(
						() => "settled",
						() => "rejected",
					),
					Bun.sleep(25).then(() => "pending"),
				]),
			).toBe("pending");
			expect(abort).not.toHaveBeenCalled();
			expect(warn).not.toHaveBeenCalledWith("ask_answer_deadline_exceeded", expect.anything());
		} finally {
			if (prior === undefined) delete process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
			else process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = prior;
		}
	});

	it("never applies the headless deadline to an attended ask", async () => {
		const prior = process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
		process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = "1";
		try {
			const abort = vi.fn();
			const result = await new AskTool(createSession()).execute(
				"call-attended-deadline",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
				undefined,
				undefined,
				createContext({ select: async () => "yes", abort }),
			);
			expect(result.details?.selectedOptions).toEqual(["yes"]);
			expect(abort).not.toHaveBeenCalled();
		} finally {
			if (prior === undefined) delete process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
			else process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = prior;
		}
	});

	it("resolves the answer deadline only from a positive integer the runtime timer can represent", () => {
		const env = (value: string) => ({ [GJC_ASK_ANSWER_DEADLINE_MS_ENV]: value });
		expect(resolveAskAnswerDeadlineMs({})).toBeNull();
		expect(resolveAskAnswerDeadlineMs(env(""))).toBeNull();
		expect(resolveAskAnswerDeadlineMs(env("0"))).toBeNull();
		expect(resolveAskAnswerDeadlineMs(env("-1"))).toBeNull();
		expect(resolveAskAnswerDeadlineMs(env("soon"))).toBeNull();
		expect(resolveAskAnswerDeadlineMs(env("1.5"))).toBeNull();
		expect(resolveAskAnswerDeadlineMs(env("NaN"))).toBeNull();
		expect(resolveAskAnswerDeadlineMs(env("250"))).toBe(250);
		// setTimeout silently clamps a longer delay to 1 ms, so a deadline beyond the
		// timer range must be disabled instead of inverting the contract.
		expect(resolveAskAnswerDeadlineMs(env(String(MAX_ASK_ANSWER_DEADLINE_MS)))).toBe(MAX_ASK_ANSWER_DEADLINE_MS);
		expect(resolveAskAnswerDeadlineMs(env(String(MAX_ASK_ANSWER_DEADLINE_MS + 1)))).toBeNull();
		expect(resolveAskAnswerDeadlineMs(env("9007199254740991"))).toBeNull();
	});

	it("records single and SDK answers but rejects batched interview rounds", async () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as Awaited<ReturnType<typeof deepInterviewRecorder.appendOrMergeDeepInterviewRound>>["record"],
		});
		spyOn(deepInterviewRecorder, "syncDeepInterviewRecorderHud").mockResolvedValue(undefined);

		await new AskTool(
			createSession({ getSessionId: () => "single-session", getDeepInterviewAskStage: () => "post-topology" }),
		).execute(
			"call-single-meta",
			{ questions: [singleDeepInterviewQuestion()] },
			undefined,
			undefined,
			createContext({ select: async (_prompt, options) => options[0] }),
		);

		await expect(
			new AskTool(
				createSession({ getSessionId: () => "multi-session", getDeepInterviewAskStage: () => "post-topology" }),
			).execute(
				"call-multi-meta",
				{
					questions: [
						singleDeepInterviewQuestion(),
						{
							...singleDeepInterviewQuestion(),
							id: "q-deep-2",
							deepInterview: { ...deepInterviewMeta(), round: 3 },
						},
					],
				},
				undefined,
				undefined,
				createContext({ select: async (_prompt, options) => options[0] }),
			),
		).rejects.toThrow("active deep-interview asks require exactly one question");

		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Timeline"] })),
		};
		await new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => "gate-session",
				getWorkflowGateEmitter: () => gateEmitter,
				getDeepInterviewAskStage: () => "post-topology",
			}),
		).execute("call-gate-meta", { questions: [singleDeepInterviewQuestion()] }, undefined, undefined, undefined);

		expect(recorder).toHaveBeenCalledTimes(2);
		expect(recorder.mock.calls.map(call => call[2])).toEqual([
			expect.objectContaining({ round: 2, component: "Scope", dimension: "Constraints", ambiguity: 0.42 }),
			expect.objectContaining({ round: 2, component: "Scope", dimension: "Constraints", ambiguity: 0.42 }),
		]);
	});

	it("emits deep-interview question gates by default and honors ralplan approval overrides", async () => {
		spyOn(stateRuntime, "captureExecutionApprovalPresentation").mockResolvedValue({
			state_path: askFixture.path("gate-state.json"),
			state_revision: 1,
			artifact_path: askFixture.path("gate-artifact.md"),
			artifact_sha256: "b".repeat(64),
			run_id: null,
		});
		const defaultGateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Budget"] })),
		};
		await new AskTool(
			createSession({ hasUI: false, getWorkflowGateEmitter: () => defaultGateEmitter } as Partial<ToolSession>),
		).execute(
			"call-default-workflow-gate",
			{
				questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Budget" }, { label: "Timeline" }] }],
			},
			undefined,
			undefined,
			undefined,
		);

		expect(defaultGateEmitter.emitGate).toHaveBeenCalledWith(
			expect.objectContaining({ stage: "deep-interview", kind: "question" }),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);

		let listener: ((gate: WorkflowGate) => void) | undefined;
		let gateSequence = 0;
		const stopObservation = vi.fn(() => {
			listener = undefined;
		});
		const ralplanGateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			resolutionOriginForGate: () => ({ kind: "human_approval" as const, channel: "sdk" as const }),
			onGateEmitted: (onGate: (gate: WorkflowGate) => void) => {
				listener = onGate;
				return stopObservation;
			},
			emitGate: vi.fn(async (input: OpenGateInput) => {
				const gate: WorkflowGate = {
					...input,
					type: "workflow_gate",
					gate_id: `ralplan-run:gate:${++gateSequence}`,
					schema_hash: "a".repeat(64),
					context: input.context ?? {},
					created_at: "2026-09-09T00:00:00Z",
					required: true,
				};
				listener?.(gate);
				// Unrelated emissions must not overwrite the matching durable identity.
				listener?.({ ...gate, gate_id: "wrong-stage", stage: "deep-interview" });
				listener?.({ ...gate, gate_id: "wrong-kind", kind: "execution" });
				listener?.({ ...gate, gate_id: "other-execution", stage: "deep-interview", kind: "execution" });
				listener?.({
					...gate,
					gate_id: "wrong-question",
					context: { ...gate.context, stage_state: { question_id: "other-question" } },
				});
				return { selected: ["Approve execution via ultragoal"] };
			}),
		};
		spyOn(stateRuntime, "executionApprovalLineage").mockResolvedValue("crystal");
		const approvalRecord = spyOn(stateRuntime, "recordDeepInterviewExecutionApproval").mockResolvedValue({
			path: askFixture.path("ralplan-approval.json"),
			record: {
				transcript_boundary: { byte_length: 1, leaf_id: null },
			} as DeepInterviewExecutionApprovalRecord,
		});
		spyOn(deepInterviewRuntime, "assertDeepInterviewCrystalCoversLiveTranscript").mockResolvedValue({
			transcriptPath: askFixture.path("ralplan-approval/session.jsonl"),
			transcriptSha256: "b".repeat(64),
		});
		const approvalTransition = spyOn(stateRuntime, "runNativeStateCommand").mockResolvedValue({
			status: 0,
			stdout: "{}\n",
			stderr: "",
		});
		const tool = new AskTool(
			createSession({
				hasUI: false,
				cwd: askFixture.path("ralplan-approval"),
				getSessionId: () => "ralplan-approval",
				getWorkflowGateEmitter: () => ralplanGateEmitter,
			} as Partial<ToolSession>),
		);
		for (let pass = 1; pass <= 2; pass++) {
			await tool.execute(
				`call-ralplan-workflow-gate-${pass}`,
				{
					questions: [
						{
							id: "final-approval",
							question: `Approve finalized plan pass ${pass}?`,
							options: [{ label: "Refine further" }, { label: "Approve execution via ultragoal" }],
							workflowGate: { stage: "ralplan", kind: "approval" },
						},
					],
				},
				undefined,
				undefined,
				undefined,
			);
		}
		expect(
			approvalRecord.mock.calls.map(([input]) => ({ questionId: input.questionId, gateId: input.gateId })),
		).toEqual([
			{ questionId: "final-approval", gateId: "ralplan-run:gate:1" },
			{ questionId: "final-approval", gateId: "ralplan-run:gate:2" },
		]);
		expect(stopObservation).toHaveBeenCalledTimes(2);
		expect(listener).toBeUndefined();

		expect(ralplanGateEmitter.emitGate).toHaveBeenCalledWith(
			expect.objectContaining({ stage: "ralplan", kind: "approval" }),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(approvalRecord).toHaveBeenCalledWith(expect.objectContaining({ approvalStage: "ralplan" }));
		expect(approvalTransition).not.toHaveBeenCalled();
	});

	it("omits single-option recommendations from workflow gates", async () => {
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Keep current"] })),
		};

		const result = await new AskTool(
			createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
		).execute(
			"call-single-option-workflow-gate",
			{
				questions: [
					{
						id: "single",
						question: "Only one safe action remains.",
						options: [{ label: "Keep current" }],
						recommended: 0,
					},
				],
			},
			undefined,
			undefined,
			undefined,
		);

		const gate = (
			gateEmitter.emitGate.mock.calls as unknown as Array<
				[
					{
						options: Array<{ description?: string; label: string }>;
					},
				]
			>
		)[0]?.[0];
		expect(gate?.options).toHaveLength(1);
		expect(gate?.options[0]?.label).toBe("Keep current");
		expect(gate?.options[0]?.description).toBeUndefined();
		expect(result.details?.selectedOptions).toEqual(["Keep current"]);
	});

	it("fails a workflow-gate ask when its tool signal aborts and quarantines the gate", async () => {
		const store = new MemoryGateStore();
		const gateEmitter = new BrokerWorkflowGateEmitter("gate-abort-session", store);
		gateEmitter.registerRemoteGateAnswerChannel();
		const controller = new AbortController();
		const failure = { value: undefined as unknown };
		const outcome = new AskTool(
			createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
		)
			.execute(
				"call-gate-abort",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] },
				controller.signal,
				undefined,
				undefined,
			)
			.then(
				() => "settled",
				error => {
					failure.value = error;
					return "rejected";
				},
			);
		const gate = await waitForAskGate(gateEmitter, "confirm");

		controller.abort();

		expect(await Promise.race([outcome, Bun.sleep(1_000).then(() => "hung")])).toBe("rejected");
		expect(failure.value).toBeInstanceOf(ToolAbortError);
		expect((failure.value as Error).message).toBe("Ask input was cancelled");
		expect(store.get(gate.gate_id)?.status).toBe("quarantined");
		expect(gateEmitter.listPendingGates()).toEqual([]);
	});

	it("opens no workflow gate for an ask whose signal aborted before the gate branch", async () => {
		const store = new MemoryGateStore();
		const gateEmitter = new BrokerWorkflowGateEmitter("gate-pre-abort-session", store);
		const emitted: string[] = [];
		gateEmitter.onGateEmitted(gate => emitted.push(gate.gate_id));
		const controller = new AbortController();
		controller.abort();

		const failure = await new AskTool(
			createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
		)
			.execute(
				"call-gate-pre-abort",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] },
				controller.signal,
				undefined,
				undefined,
			)
			.then(
				() => undefined,
				(error: unknown) => error,
			);

		expect(failure).toBeInstanceOf(ToolAbortError);
		expect((failure as Error).message).toBe("Ask input was cancelled");
		expect(emitted).toEqual([]);
		expect(store.list()).toEqual([]);
	});

	it("subscribes no gate observer for an ask whose signal aborted before the gate branch", async () => {
		const gateEmitter = new BrokerWorkflowGateEmitter("gate-pre-abort-observer-session", new MemoryGateStore());
		const subscribe = gateEmitter.onGateEmitted.bind(gateEmitter);
		let liveObservers = 0;
		gateEmitter.onGateEmitted = listener => {
			const stop = subscribe(listener);
			liveObservers++;
			return () => {
				liveObservers--;
				stop();
			};
		};
		const controller = new AbortController();
		controller.abort();

		await expect(
			new AskTool(
				createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
			).execute(
				"call-gate-pre-abort-observer",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] },
				controller.signal,
				undefined,
				undefined,
			),
		).rejects.toThrow("Ask input was cancelled");
		expect(liveObservers).toBe(0);
	});

	it("revokes the gate of an injected emitter through its signal when the answer deadline expires", async () => {
		const prior = process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
		process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = "50";
		try {
			spyOn(logger, "warn").mockImplementation(() => {});
			let gateSignal: AbortSignal | undefined;
			const gateEmitter: WorkflowGateEmitter = {
				supportsRemoteGateAnswers: () => true,
				hasRemoteGateAnswerChannel: () => true,
				emitGate: (_input, options) => {
					gateSignal = options?.signal;
					return new Promise(() => {});
				},
			};

			await expect(
				new AskTool(
					createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
				).execute(
					"call-injected-gate-deadline",
					{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] },
					undefined,
					undefined,
					{ hasUI: false, abort: vi.fn() } as unknown as AgentToolContext,
				),
			).rejects.toThrow("headless ask answer deadline");
			expect(gateSignal?.aborted).toBe(true);
		} finally {
			if (prior === undefined) delete process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
			else process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = prior;
		}
	});

	it("quarantines only its own gate when other gates are pending or open during its emission", async () => {
		const store = new MemoryGateStore();
		const gateEmitter = new BrokerWorkflowGateEmitter("gate-identity-session", store);
		gateEmitter.registerRemoteGateAnswerChannel();
		const plainGate: OpenGateInput = {
			stage: "deep-interview",
			kind: "question",
			schema: { type: "string", enum: ["continue"] },
		};
		void gateEmitter.emitGate(plainGate).catch(() => {});
		const [earlierGate] = gateEmitter.listPendingGates();
		let openedNestedGate = false;
		gateEmitter.onGateEmitted(gate => {
			if (gate.gate_id === earlierGate!.gate_id || openedNestedGate) return;
			openedNestedGate = true;
			void gateEmitter.emitGate(plainGate).catch(() => {});
		});
		const controller = new AbortController();
		const outcome = new AskTool(
			createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
		)
			.execute(
				"call-gate-identity",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] },
				controller.signal,
				undefined,
				undefined,
			)
			.then(
				() => "settled",
				() => "rejected",
			);
		const askGate = await waitForAskGate(gateEmitter, "confirm");
		const nestedGateId = gateEmitter
			.listPendingGates()
			.map(gate => gate.gate_id)
			.find(gateId => gateId !== earlierGate!.gate_id && gateId !== askGate.gate_id);
		expect(nestedGateId).toBeDefined();

		controller.abort();

		expect(await Promise.race([outcome, Bun.sleep(1_000).then(() => "hung")])).toBe("rejected");
		expect(store.get(askGate.gate_id)?.status).toBe("quarantined");
		expect(store.get(earlierGate!.gate_id)?.status).toBe("pending");
		expect(store.get(nestedGateId!)?.status).toBe("pending");
	});

	it("quarantines its gate when a gate listener throws during emission", async () => {
		const store = new MemoryGateStore();
		const gateEmitter = new BrokerWorkflowGateEmitter("gate-listener-throw-session", store);
		gateEmitter.registerRemoteGateAnswerChannel();
		gateEmitter.onGateEmitted(() => {
			throw new Error("listener failed");
		});

		await expect(
			new AskTool(
				createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
			).execute(
				"call-gate-listener-throw",
				{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }] },
				undefined,
				undefined,
				undefined,
			),
		).rejects.toThrow("listener failed");
		expect(store.list().map(record => record.status)).toEqual(["quarantined"]);
	});

	it("applies the headless answer deadline to a workflow-gate ask and quarantines the gate", async () => {
		const prior = process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
		process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = "50";
		try {
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			const abort = vi.fn();
			const store = new MemoryGateStore();
			const gateEmitter = new BrokerWorkflowGateEmitter("gate-deadline-session", store);
			gateEmitter.registerRemoteGateAnswerChannel();
			const abortError = { value: undefined as Error | undefined };

			const outcome = await Promise.race([
				new AskTool(
					createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
				)
					.execute(
						"call-gate-deadline",
						{
							questions: [
								{ id: "join_gate", question: "Join the plan?", options: [{ label: "Yes" }, { label: "No" }] },
							],
						},
						undefined,
						undefined,
						{ hasUI: false, abort } as unknown as AgentToolContext,
					)
					.then(
						() => "settled",
						error => {
							abortError.value = error instanceof Error ? error : new Error(String(error));
							return "rejected";
						},
					),
				Bun.sleep(2_000).then(() => "hung"),
			]);

			expect(outcome).toBe("rejected");
			expect(abortError.value?.message).toContain(
				"no answer was received within 0.05s of the headless ask answer deadline",
			);
			expect(abort).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith(
				"ask_answer_deadline_exceeded",
				expect.objectContaining({ answerSource: "workflow_gate", deadlineMs: 50 }),
			);
			expect(store.list().map(record => record.status)).toEqual(["quarantined"]);
			expect(gateEmitter.listPendingGates()).toEqual([]);
		} finally {
			if (prior === undefined) delete process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV];
			else process.env[GJC_ASK_ANSWER_DEADLINE_MS_ENV] = prior;
		}
	});

	it("prefers the local interactive UI over the workflow gate when a UI context is present", async () => {
		// Regression: a durable workflow-gate emitter now exists for every session and
		// its supportsRemoteGateAnswers() is always true. Attended TUI asks must still use the local
		// selector instead of stranding on emitGate() waiting for a remote responder.
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["no"] })),
		};
		const select = vi.fn(async () => "yes");
		const context = createContext({ select });
		const result = await new AskTool(
			createSession({ getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
		).execute(
			"call-attended-no-gate",
			{ questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
			undefined,
			undefined,
			context,
		);
		expect(gateEmitter.emitGate).not.toHaveBeenCalled();
		expect(select).toHaveBeenCalledTimes(1);
		expect(result.details?.selectedOptions).toEqual(["yes"]);
	});

	it("re-routes the next question to a protocol source registered while the prior gate is pending", async () => {
		const sessionId = "ask-gate-protocol-mid-question";
		const gateStarted = Promise.withResolvers<void>();
		const gateAnswer = Promise.withResolvers<{ selected: string[] }>();
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(() => {
				gateStarted.resolve();
				return gateAnswer.promise;
			}),
		};
		const protocol = { awaitAnswer: vi.fn(async () => "OAuth2") };
		let disposeProtocol: (() => void) | undefined;
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => sessionId,
				getWorkflowGateEmitter: () => gateEmitter,
				getAskAnswerSource: () => getAskAnswerSource(sessionId),
			} as Partial<ToolSession>),
		);
		try {
			const pending = tool.execute(
				"call-mid-question-route",
				{
					questions: [
						{ id: "first", question: "First?", options: [{ label: "JWT" }, { label: "OAuth2" }] },
						{ id: "second", question: "Second?", options: [{ label: "JWT" }, { label: "OAuth2" }] },
					],
				},
				undefined,
				undefined,
				{ hasUI: false, abort: () => {} } as unknown as AgentToolContext,
			);
			await gateStarted.promise;
			disposeProtocol = registerAskAnswerSource(sessionId, protocol, "protocol");
			gateAnswer.resolve({ selected: ["JWT"] });
			const result = await pending;
			expect(gateEmitter.emitGate).toHaveBeenCalledTimes(1);
			expect(protocol.awaitAnswer).toHaveBeenCalledTimes(1);
			expect(result.details?.results?.map(entry => entry.selectedOptions)).toEqual([["JWT"], ["OAuth2"]]);
		} finally {
			gateAnswer.resolve({ selected: ["JWT"] });
			disposeProtocol?.();
		}
	});

	it("routes an approval question to a protocol source registered during approval preflight", async () => {
		const sessionId = "ask-gate-protocol-preflight";
		const protocol = { awaitAnswer: vi.fn(async () => "Revise") };
		let disposeProtocol: (() => void) | undefined;
		let registered = false;
		const capture = spyOn(stateRuntime, "captureExecutionApprovalPresentation").mockImplementation(async () => {
			if (!registered) {
				registered = true;
				disposeProtocol = registerAskAnswerSource(sessionId, protocol, "protocol");
			}
			return {
				state_path: askFixture.path("approval-state.json"),
				state_revision: 1,
				artifact_path: askFixture.path("approval.md"),
				artifact_sha256: "a".repeat(64),
				run_id: null,
			};
		});
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Approve"] })),
		};
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => sessionId,
				getWorkflowGateEmitter: () => gateEmitter,
				getAskAnswerSource: () => getAskAnswerSource(sessionId),
			} as Partial<ToolSession>),
		);
		try {
			await expect(
				tool.execute(
					"call-approval-preflight-route",
					{
						questions: [
							{
								id: "ralplan-approval",
								question: "Approve the plan?",
								options: [{ label: "Approve" }, { label: "Revise" }],
								workflowGate: { stage: "ralplan", kind: "approval" },
							},
						],
					},
					undefined,
					undefined,
					{ hasUI: false, abort: () => {} } as unknown as AgentToolContext,
				),
			).rejects.toThrow("Execution approval requires interactive UI or an authenticated human-approval responder");
			expect(gateEmitter.emitGate).not.toHaveBeenCalled();
			expect(protocol.awaitAnswer).not.toHaveBeenCalled();
			expect(capture).toHaveBeenCalledTimes(2);
		} finally {
			disposeProtocol?.();
		}
	});

	it("keeps an interactive source without a workflow-gate bridge on its own answer path", async () => {
		const sessionId = "ask-gate-interactive-no-bridge";
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			emitGate: vi.fn(async () => ({ selected: ["JWT"] })),
		};
		const interactive = { awaitAnswer: vi.fn(async () => "OAuth2") };
		const dispose = registerAskAnswerSource(sessionId, interactive, "interactive");
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => sessionId,
				getWorkflowGateEmitter: () => gateEmitter,
				getAskAnswerSource: () => getAskAnswerSource(sessionId),
			} as Partial<ToolSession>),
		);
		try {
			const result = await tool.execute(
				"call-interactive-no-bridge",
				{ questions: [{ id: "auth", question: "Which auth?", options: [{ label: "JWT" }, { label: "OAuth2" }] }] },
				undefined,
				undefined,
				{ hasUI: false, abort: () => {} } as unknown as AgentToolContext,
			);
			expect(gateEmitter.emitGate).not.toHaveBeenCalled();
			expect(interactive.awaitAnswer).toHaveBeenCalledTimes(1);
			expect(result.details?.selectedOptions).toEqual(["OAuth2"]);
		} finally {
			dispose();
		}
	});

	it("routes a headless ask through the durable gate when the interactive source declares a gate bridge", async () => {
		const sessionId = "ask-gate-interactive-bridge";
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["JWT"] })),
		};
		const interactive = {
			bridgesWorkflowGates: () => true,
			awaitAnswer: vi.fn(async () => "OAuth2"),
		};
		const dispose = registerAskAnswerSource(sessionId, interactive, "interactive");
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => sessionId,
				getWorkflowGateEmitter: () => gateEmitter,
				getAskAnswerSource: () => getAskAnswerSource(sessionId),
			} as Partial<ToolSession>),
		);
		try {
			const result = await tool.execute(
				"call-interactive-bridge",
				{ questions: [{ id: "auth", question: "Which auth?", options: [{ label: "JWT" }, { label: "OAuth2" }] }] },
				undefined,
				undefined,
				{ hasUI: false, abort: () => {} } as unknown as AgentToolContext,
			);
			expect(gateEmitter.emitGate).toHaveBeenCalledTimes(1);
			expect(interactive.awaitAnswer).not.toHaveBeenCalled();
			expect(result.details?.selectedOptions).toEqual(["JWT"]);
		} finally {
			dispose();
		}
	});

	it("falls back to the durable gate when a protocol source is disposed during the second approval preflight", async () => {
		const sessionId = "ask-gate-protocol-disposed-second-preflight";
		const protocol = { awaitAnswer: vi.fn(async () => "Revise") };
		let disposeProtocol: (() => void) | undefined;
		let captureCount = 0;
		const capture = spyOn(stateRuntime, "captureExecutionApprovalPresentation").mockImplementation(async () => {
			captureCount += 1;
			if (captureCount === 1) disposeProtocol = registerAskAnswerSource(sessionId, protocol, "protocol");
			else if (captureCount === 2) {
				disposeProtocol?.();
				disposeProtocol = undefined;
			}
			return {
				state_path: askFixture.path("approval-state.json"),
				state_revision: 1,
				artifact_path: askFixture.path("approval.md"),
				artifact_sha256: "a".repeat(64),
				run_id: null,
			};
		});
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Approve"] })),
		};
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => sessionId,
				getWorkflowGateEmitter: () => gateEmitter,
				getAskAnswerSource: () => getAskAnswerSource(sessionId),
			} as Partial<ToolSession>),
		);
		try {
			const result = await tool.execute(
				"call-approval-preflight-dispose",
				{
					questions: [
						{
							id: "ralplan-approval",
							question: "Approve the plan?",
							options: [{ label: "Approve" }, { label: "Revise" }],
							workflowGate: { stage: "ralplan", kind: "approval" },
						},
					],
				},
				undefined,
				undefined,
				{ hasUI: false, abort: () => {} } as unknown as AgentToolContext,
			);
			expect(gateEmitter.emitGate).toHaveBeenCalledTimes(1);
			expect(protocol.awaitAnswer).not.toHaveBeenCalled();
			expect(capture).toHaveBeenCalledTimes(2);
			expect(result.details?.selectedOptions).toEqual(["Approve"]);
		} finally {
			disposeProtocol?.();
		}
	});

	function deepInterviewQuestionAtPayloadLength(length: number) {
		const question = singleDeepInterviewQuestion();
		question.question = "";
		const paddingLength = length - deepInterviewCharacterCount(JSON.stringify({ questions: [question] }));
		if (paddingLength < 0) throw new Error("deep-interview question base exceeds structured-response limit");
		question.question = "😀".repeat(paddingLength);
		if (deepInterviewCharacterCount(JSON.stringify({ questions: [question] })) !== length)
			throw new Error("unable to construct structured question boundary");
		return question;
	}

	it("accepts exactly 100000 structured question characters and rejects 100001 before gate or recorder advancement", async () => {
		const appendSpy = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		spyOn(deepInterviewRecorder, "syncDeepInterviewRecorderHud").mockResolvedValue(undefined);
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Budget"] })),
		};
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => "test-session",
				getWorkflowGateEmitter: () => gateEmitter,
				getDeepInterviewAskStage: () => "post-topology",
			} as Partial<ToolSession>),
		);
		const exact = deepInterviewQuestionAtPayloadLength(100_000);
		const oversized = deepInterviewQuestionAtPayloadLength(100_001);

		expect(deepInterviewCharacterCount(JSON.stringify({ questions: [exact] }))).toBe(100_000);
		await tool.execute("call-structured-limit-exact", { questions: [exact] }, undefined, undefined, undefined);
		expect(gateEmitter.emitGate).toHaveBeenCalledTimes(1);
		expect(appendSpy).toHaveBeenCalledTimes(1);

		expect(deepInterviewCharacterCount(JSON.stringify({ questions: [oversized] }))).toBe(100_001);
		await expect(
			tool.execute("call-structured-limit-oversized", { questions: [oversized] }, undefined, undefined, undefined),
		).rejects.toThrow("structured deep-interview response exceeds max length 100000");
		expect(gateEmitter.emitGate).toHaveBeenCalledTimes(1);
		expect(appendSpy).toHaveBeenCalledTimes(1);
	});

	it("bounds the complete legacy and multi-question ask payload before any gate emission", async () => {
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["A"] })),
		};
		const tool = new AskTool(
			createSession({ hasUI: false, getWorkflowGateEmitter: () => gateEmitter } as Partial<ToolSession>),
		);
		const payloadAtLength = (length: number) => {
			const questions = [
				{ id: "legacy", question: "", options: [{ label: "A" }] },
				{ id: "second", question: "Continue?", options: [{ label: "A" }] },
			];
			const overhead = deepInterviewCharacterCount(JSON.stringify({ questions }));
			questions[0]!.question = "한".repeat(length - overhead);
			return { questions };
		};
		const exact = payloadAtLength(100_000);
		const oversized = payloadAtLength(100_001);
		expect(deepInterviewCharacterCount(JSON.stringify(exact))).toBe(100_000);
		await tool.execute("call-legacy-aggregate-exact", exact, undefined, undefined, undefined);
		expect(gateEmitter.emitGate).toHaveBeenCalledTimes(2);
		expect(deepInterviewCharacterCount(JSON.stringify(oversized))).toBe(100_001);
		await expect(
			tool.execute("call-legacy-aggregate-oversized", oversized, undefined, undefined, undefined),
		).rejects.toThrow("structured deep-interview response exceeds max length 100000");
		expect(gateEmitter.emitGate).toHaveBeenCalledTimes(2);
	});

	it("forwards bounded inert adapter context through the canonical gate", async () => {
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Continue"] })),
		};
		const adapterContext = {
			confused_terms: ["eventual consistency"],
			references: [
				{
					reference_id: "architecture-note",
					label: "Architecture note",
					origin: "user-provided",
					url: "https://example.test/architecture",
					excerpt: "Compare this design against the proposal.",
				},
			],
		};
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => "test-session",
				getWorkflowGateEmitter: () => gateEmitter,
			} as Partial<ToolSession>),
		);

		await tool.execute(
			"call-adapter-context",
			{
				questions: [
					{
						id: "adapter-context",
						question: "Which contrast should we explore?",
						options: [{ label: "Continue" }],
						deepInterview: { ...deepInterviewMeta(), ...adapterContext },
					},
				],
			},
			undefined,
			undefined,
			undefined,
		);

		const gate = (
			gateEmitter.emitGate.mock.calls as unknown as Array<[{ context: { stage_state: unknown } }]>
		)[0]?.[0];
		expect(gate?.context.stage_state).toMatchObject(adapterContext);
		expect(
			askSchema.safeParse({
				questions: [
					{
						id: "invalid-adapter-context",
						question: "Which contrast should we explore?",
						options: [{ label: "Continue" }],
						deepInterview: { ...deepInterviewMeta(), confused_terms: ["x".repeat(257)] },
					},
				],
			}).success,
		).toBe(false);
	});

	it("uses code-point limits for deep-interview metadata strings", () => {
		const metadata = { ...deepInterviewMeta(), component: "😀".repeat(128), dimension: "😀".repeat(128) };
		expect(
			askSchema.safeParse({
				questions: [
					{ id: "emoji-metadata", question: "Pick?", options: [{ label: "A" }], deepInterview: metadata },
				],
			}).success,
		).toBe(true);
		expect(
			askSchema.safeParse({
				questions: [
					{
						id: "oversized-emoji-metadata",
						question: "Pick?",
						options: [{ label: "A" }],
						deepInterview: { ...metadata, component: "😀".repeat(129) },
					},
				],
			}).success,
		).toBe(false);
	});

	it("keeps deepInterview optional and rejects malformed metadata", () => {
		expect(
			askSchema.safeParse({ questions: [{ id: "q", question: "Pick?", options: [{ label: "A" }] }] }).success,
		).toBe(true);
		expect(
			askSchema.safeParse({
				questions: [
					{
						id: "q",
						question: "Pick?",
						options: [{ label: "A" }],
						deepInterview: { round: "two", component: "Scope", dimension: "Constraints", ambiguity: 1.2 },
					},
				],
			}).success,
		).toBe(false);
	});

	it("preserves deep-interview intent branch and strict metadata validation", () => {
		const contract = {
			items: [{ id: "artifact:report", category: "artifact" as const, statement: "Produce report" }],
			confirmation_options: ["Confirm"],
		};
		const review = {
			observed_items: [{ id: "artifact:report", category: "artifact" as const, statement: "Produce report" }],
			supporting_substitutions: [],
			approval_options: ["Approve"],
		};
		const question = (deepInterview: Record<string, unknown>) => ({
			questions: [
				{ id: "q", question: "Pick?", options: [{ label: "Confirm" }, { label: "Approve" }], deepInterview },
			],
		});

		expect(
			askSchema.safeParse(
				question({
					round: 1,
					component: "review-topology",
					dimension: "topology",
					ambiguity: 0.5,
					intent_contract: contract,
				}),
			).success,
		).toBe(false);
		expect(
			askSchema.safeParse(
				question({
					round: 0,
					component: "review-topology",
					dimension: "topology",
					ambiguity: 0.5,
					intent_contract: contract,
					intent_review: review,
				}),
			).success,
		).toBe(false);
		expect(
			askSchema.safeParse(
				question({ round: 1, component: "Scope", dimension: "Constraints", ambiguity: 0.5, unexpected: true }),
			).success,
		).toBe(false);
	});
	it("narrows provider-facing deep-interview metadata to the persisted workflow stage", () => {
		const contractQuestion = {
			questions: [
				{
					id: "topology",
					question: "Confirm?",
					options: [{ label: "Confirm" }],
					deepInterview: {
						round: 0,
						component: "review-topology",
						dimension: "topology",
						ambiguity: 1,
						intent_contract: {
							items: [{ id: "artifact:report", category: "artifact", statement: "Produce report" }],
							confirmation_options: ["Confirm"],
						},
					},
				},
			],
		};
		const reviewQuestion = {
			questions: [
				{
					id: "review",
					question: "Approve?",
					options: [{ label: "Approve" }],
					deepInterview: {
						round: 1,
						component: "locked-intent",
						dimension: "constraints",
						ambiguity: 0.2,
						intent_review: {
							observed_items: [{ id: "artifact:report", category: "artifact", statement: "Produce report" }],
							supporting_substitutions: [],
							approval_options: ["Approve"],
						},
					},
				},
			],
		};

		const topologyTool = new AskTool(createSession({ getDeepInterviewAskStage: () => "topology" }));
		expect(topologyTool.parameters.safeParse(contractQuestion).success).toBe(true);
		expect(topologyTool.parameters.safeParse(reviewQuestion).success).toBe(false);

		const postTopologyTool = new AskTool(createSession({ getDeepInterviewAskStage: () => "post-topology" }));
		expect(postTopologyTool.parameters.safeParse(contractQuestion).success).toBe(false);
		expect(postTopologyTool.parameters.safeParse(reviewQuestion).success).toBe(true);

		const inactiveTool = new AskTool(createSession());
		const inactiveContract = inactiveTool.parameters.parse(contractQuestion);
		const inactiveReview = inactiveTool.parameters.parse(reviewQuestion);
		expect(inactiveContract.questions[0]).not.toHaveProperty("deepInterview");
		expect(inactiveReview.questions[0]).not.toHaveProperty("deepInterview");
	});
});

describe("AskTool Round-0 intent recovery", () => {
	function roundZeroPair(workflowGate?: Record<string, unknown>) {
		return {
			questions: [
				{
					id: "round-0-intent",
					question: "Confirm the locked intent",
					options: [{ label: "Looks right" }, { label: "Approve reduction" }, { label: "Revise" }],
					...(workflowGate === undefined ? {} : { workflowGate }),
					deepInterview: {
						round: 0,
						component: "review-topology",
						dimension: "topology",
						ambiguity: 1,
						intent_contract: {
							items: [{ id: "artifact:report", category: "artifact", statement: "Produce a report" }],
							confirmation_options: ["Looks right"],
						},
						intent_review: {
							observed_items: [{ id: "artifact:report", category: "artifact", statement: "Produce a report" }],
							supporting_substitutions: [],
							approval_options: ["Approve reduction"],
						},
					},
				},
			],
		};
	}

	function validateAsk(arguments_: Record<string, unknown>, stage: "topology" | "post-topology" = "topology") {
		return validateToolArguments(new AskTool(createSession({ getDeepInterviewAskStage: () => stage })), {
			type: "toolCall",
			id: "ask-round-0",
			name: "ask",
			arguments: arguments_,
		});
	}

	it("recovers only the canonical Round-0 pair and retains the contract", () => {
		const result = validateAsk(roundZeroPair());
		const deepInterview = (result.questions[0] as { deepInterview: Record<string, unknown> }).deepInterview;
		expect(deepInterview.intent_contract).toMatchObject({ confirmation_options: ["Looks right"] });
		expect(deepInterview.intent_review).toBeUndefined();
	});

	it("treats the explicit deep-interview question workflow gate as equivalent", () => {
		const result = validateAsk(roundZeroPair({ stage: "deep-interview", kind: "question" }));
		expect((result.questions[0] as { workflowGate: unknown }).workflowGate).toEqual({
			stage: "deep-interview",
			kind: "question",
		});
	});

	it("normalizes strict-provider null placeholders and preserves bounded adapter context before exact Round-0 recovery", () => {
		const pair = roundZeroPair();
		Object.assign(pair.questions[0], {
			multi: null,
			recommended: null,
			requireExplicitAnswer: null,
			workflowGate: null,
		});
		Object.assign(pair.questions[0].deepInterview, {
			round_id: null,
			confused_terms: ["eventual consistency"],
			references: [{ reference_id: "note", label: "Note", origin: "user", url: null, excerpt: null }],
		});
		const question = validateAsk(pair).questions[0];
		expect(question).toMatchObject({
			deepInterview: {
				intent_contract: expect.any(Object),
				confused_terms: ["eventual consistency"],
				references: [{ reference_id: "note" }],
			},
		});
		expect(question.deepInterview.references?.[0]).not.toHaveProperty("url");
		expect(question.deepInterview.references?.[0]).not.toHaveProperty("excerpt");
		expect(question.deepInterview).not.toHaveProperty("intent_review");
		expect(question.deepInterview).not.toHaveProperty("round_id");
		expect(question).not.toHaveProperty("multi");
		expect(question).not.toHaveProperty("recommended");
		expect(question).not.toHaveProperty("requireExplicitAnswer");
		expect(question).not.toHaveProperty("workflowGate");
	});

	it("normalizes a null optional deepInterview field only outside an active interview", () => {
		const tool = new AskTool(createSession());
		const result = validateToolArguments(tool, {
			type: "toolCall",
			id: "ordinary-null",
			name: "ask",
			arguments: {
				questions: [
					{
						id: "ordinary",
						question: "Choose one",
						options: [{ label: "First" }, { label: "Second" }],
						deepInterview: null,
					},
				],
			},
		});

		expect(result.questions[0]).not.toHaveProperty("deepInterview");
	});

	it("accepts requireExplicitAnswer: null on Round-0 topology ask and strips it", () => {
		const pair = roundZeroPair();
		Object.assign(pair.questions[0], { requireExplicitAnswer: null });
		const question = validateAsk(pair).questions[0];
		expect(question).not.toHaveProperty("requireExplicitAnswer");
		expect(question).toMatchObject({
			deepInterview: { intent_contract: expect.any(Object) },
		});
	});

	it("accepts requireExplicitAnswer: true on Round-0 topology ask and preserves it", () => {
		const pair = roundZeroPair();
		Object.assign(pair.questions[0], { requireExplicitAnswer: true });
		const question = validateAsk(pair).questions[0];
		expect(question).toHaveProperty("requireExplicitAnswer", true);
		expect(question).toMatchObject({
			deepInterview: { intent_contract: expect.any(Object) },
		});
	});

	it("accepts requireExplicitAnswer: null on post-topology intent_review ask and strips it", () => {
		const postRoundReview = roundZeroPair();
		Reflect.deleteProperty(postRoundReview.questions[0].deepInterview, "intent_contract");
		postRoundReview.questions[0].deepInterview.round = 1;
		postRoundReview.questions[0].deepInterview.component = "locked-intent";
		postRoundReview.questions[0].deepInterview.dimension = "constraints";
		Object.assign(postRoundReview.questions[0], { requireExplicitAnswer: null });
		const question = validateAsk(postRoundReview, "post-topology").questions[0];
		expect(question).not.toHaveProperty("requireExplicitAnswer");
		expect(question).toMatchObject({
			deepInterview: { intent_review: expect.any(Object) },
		});
	});

	it("accepts requireExplicitAnswer: true on post-topology intent_review ask and preserves it", () => {
		const postRoundReview = roundZeroPair();
		Reflect.deleteProperty(postRoundReview.questions[0].deepInterview, "intent_contract");
		postRoundReview.questions[0].deepInterview.round = 1;
		postRoundReview.questions[0].deepInterview.component = "locked-intent";
		postRoundReview.questions[0].deepInterview.dimension = "constraints";
		Object.assign(postRoundReview.questions[0], { requireExplicitAnswer: true });
		const question = validateAsk(postRoundReview, "post-topology").questions[0];
		expect(question).toHaveProperty("requireExplicitAnswer", true);
		expect(question).toMatchObject({
			deepInterview: { intent_review: expect.any(Object) },
		});
	});

	it("returns bounded corrections for strict-wire intent constraints that local validation must enforce", () => {
		const roundZeroReview = roundZeroPair();
		Reflect.deleteProperty(roundZeroReview.questions[0].deepInterview, "intent_contract");
		roundZeroReview.questions[0].deepInterview.intent_review.observed_items = [];
		roundZeroReview.questions[0].deepInterview.intent_review.approval_options = [];
		expect(() => validateAsk(roundZeroReview)).toThrow(
			"deepInterview.intent_review is post-Round-0 only and requires a positive round",
		);

		const emptyContract = roundZeroPair();
		Reflect.deleteProperty(emptyContract.questions[0].deepInterview, "intent_review");
		emptyContract.questions[0].deepInterview.intent_contract.items = [];
		emptyContract.questions[0].deepInterview.intent_contract.confirmation_options = [];
		expect(() => validateAsk(emptyContract)).toThrow(
			"deepInterview.intent_contract requires non-empty items and confirmation_options",
		);

		const foreignWorkflowContract = roundZeroPair({ stage: "ralplan", kind: "approval" });
		Reflect.deleteProperty(foreignWorkflowContract.questions[0].deepInterview, "intent_review");
		expect(() => validateAsk(foreignWorkflowContract)).toThrow(
			"deepInterview metadata cannot be combined with a non-deep-interview workflowGate",
		);
	});
	it("terminally rejects every recovery-shaped near-miss before coercion", () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound");
		const gateEmitter = { supportsRemoteGateAnswers: () => true, emitGate: vi.fn() };
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getWorkflowGateEmitter: () => gateEmitter,
				getDeepInterviewAskStage: () => "topology",
			} as Partial<ToolSession>),
		);
		const execute = spyOn(tool, "execute");
		const validateCandidate = (arguments_: Record<string, unknown>) =>
			validateToolArguments(tool, {
				type: "toolCall",
				id: "ask-round-0-rejected",
				name: "ask",
				arguments: arguments_,
			});
		const prototypeRoot = Object.assign(Object.create({ inherited: true }), roundZeroPair());
		const prototypeQuestion = roundZeroPair();
		prototypeQuestion.questions[0] = Object.assign(
			Object.create({ inherited: true }),
			prototypeQuestion.questions[0],
		);
		const prototypeDeep = roundZeroPair();
		prototypeDeep.questions[0].deepInterview = Object.assign(
			Object.create({ inherited: true }),
			prototypeDeep.questions[0].deepInterview,
		);
		const extraRoot = { ...roundZeroPair(), extra: true };
		const extraQuestion = roundZeroPair();
		Object.assign(extraQuestion.questions[0], { extra: true });
		const extraDeep = roundZeroPair();
		Object.assign(extraDeep.questions[0].deepInterview, { extra: true });
		const duplicateOptions = roundZeroPair();
		duplicateOptions.questions[0].options = [{ label: "Looks right" }, { label: "Looks right" }];
		const ownUndefinedGate = roundZeroPair();
		ownUndefinedGate.questions[0].workflowGate = undefined;
		const reviewOnlyRoundZero = roundZeroPair();
		Reflect.deleteProperty(reviewOnlyRoundZero.questions[0].deepInterview, "intent_contract");
		const multipleQuestions = roundZeroPair();
		multipleQuestions.questions.push(structuredClone(multipleQuestions.questions[0]));
		const invalidLabels = roundZeroPair();
		invalidLabels.questions[0].deepInterview.intent_contract.confirmation_options = ["Looks right", "Looks right"];
		const encodedRoot = JSON.stringify(roundZeroPair()) as unknown as Record<string, unknown>;
		const encodedQuestions = roundZeroPair();
		encodedQuestions.questions = JSON.stringify(encodedQuestions.questions) as never;
		const encodedQuestion = roundZeroPair();
		encodedQuestion.questions[0] = JSON.stringify(encodedQuestion.questions[0]) as never;
		const encodedDeepInterview = roundZeroPair();
		encodedDeepInterview.questions[0].deepInterview = JSON.stringify(
			encodedDeepInterview.questions[0].deepInterview,
		) as never;
		const nullQuestions = { questions: null } as unknown as Record<string, unknown>;
		const malformedContractOnly = roundZeroPair();
		Reflect.deleteProperty(malformedContractOnly.questions[0].deepInterview, "intent_review");
		malformedContractOnly.questions[0].deepInterview.round = 1;
		const malformedReviewOnly = roundZeroPair();
		Reflect.deleteProperty(malformedReviewOnly.questions[0].deepInterview, "intent_contract");
		malformedReviewOnly.questions[0].deepInterview.round = 1;
		malformedReviewOnly.questions[0].deepInterview.component = "locked-intent";
		malformedReviewOnly.questions[0].deepInterview.dimension = "constraints";
		malformedReviewOnly.questions[0].deepInterview.intent_review.approval_options = ["Not displayed"];
		const sparseAdapterContext = roundZeroPair();
		Object.assign(sparseAdapterContext.questions[0].deepInterview, { confused_terms: new Array(1) });

		const invalidGates: unknown[] = [
			"deep-interview/question",
			[],
			{ stage: "deep-interview" },
			{ kind: "question" },
			{ stage: "deep-interview", kind: "question", extra: true },
			{ stage: "Deep-Interview", kind: "question" },
			{ stage: "deep-interview ", kind: "question" },
			{ stage: "ralplan", kind: "question" },
			{ stage: "ralplan", kind: "approval" },
			{ stage: "ultragoal", kind: "question" },
			{ stage: "ultragoal", kind: "execution" },
		];
		const malformedIntentMetadata: unknown[] = [null, "{}", [], { items: [] }, { items: [], extra: true }];

		for (const arguments_ of [
			prototypeRoot,
			prototypeQuestion,
			prototypeDeep,
			extraRoot,
			extraQuestion,
			extraDeep,
			duplicateOptions,
			ownUndefinedGate,
			reviewOnlyRoundZero,
			multipleQuestions,
			invalidLabels,
			encodedRoot,
			encodedQuestions,
			encodedQuestion,
			encodedDeepInterview,
			nullQuestions,
			malformedContractOnly,
			malformedReviewOnly,
			sparseAdapterContext,
		]) {
			expect(() => validateCandidate(arguments_)).toThrow("raw arguments rejected before coercion");
		}
		for (const workflowGate of invalidGates) {
			const pair = roundZeroPair();
			pair.questions[0].workflowGate = workflowGate as Record<string, unknown>;
			expect(() => validateCandidate(pair)).toThrow("raw arguments rejected before coercion");
		}
		for (const intentContract of malformedIntentMetadata) {
			const pair = roundZeroPair();
			pair.questions[0].deepInterview.intent_contract = intentContract as never;
			expect(() => validateCandidate(pair)).toThrow("raw arguments rejected before coercion");
		}
		for (const intentReview of malformedIntentMetadata) {
			const pair = roundZeroPair();
			pair.questions[0].deepInterview.intent_review = intentReview as never;
			expect(() => validateCandidate(pair)).toThrow("raw arguments rejected before coercion");
		}
		expect(execute).not.toHaveBeenCalled();
		expect(gateEmitter.emitGate).not.toHaveBeenCalled();
		expect(recorder).not.toHaveBeenCalled();
	});

	it("recovers the canonical pair once, emits its exact gate, and records only the contract", async () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound").mockResolvedValue({
			action: "created",
			record: {} as AppendOrMergeResult["record"],
		});
		spyOn(deepInterviewRecorder, "syncDeepInterviewRecorderHud").mockResolvedValue(undefined);
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Looks right"] })),
		};
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => "round-zero",
				getWorkflowGateEmitter: () => gateEmitter,
				getDeepInterviewAskStage: () => "topology",
			}),
		);
		const rawHook = spyOn(tool, "rawArgumentValidation");
		const execute = spyOn(tool, "execute");
		const recovered = askSchema.parse(
			validateToolArguments(tool, {
				type: "toolCall",
				id: "ask-round-0-recovered",
				name: "ask",
				arguments: roundZeroPair(),
			}),
		);

		await tool.execute("ask-round-0-recovered", recovered, undefined, undefined, undefined);

		expect(rawHook).toHaveBeenCalledTimes(1);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(gateEmitter.emitGate).toHaveBeenCalledTimes(1);
		expect((gateEmitter.emitGate.mock.calls as unknown as Array<[unknown]>)[0]?.[0]).toMatchObject({
			stage: "deep-interview",
			kind: "question",
		});
		expect(recorder).toHaveBeenCalledTimes(1);
		expect(recorder.mock.calls[0]?.[2]).toMatchObject({
			intent_contract: { confirmation_options: ["Looks right"] },
			intent_review: undefined,
		});
	});

	it("leaves valid contract-only Round 0 and post-Round-0 review validation unchanged", () => {
		const contractOnly = roundZeroPair();
		Reflect.deleteProperty(contractOnly.questions[0].deepInterview, "intent_review");
		expect(validateAsk(contractOnly).questions[0]).toMatchObject({
			deepInterview: { intent_contract: expect.any(Object) },
		});
		const postRoundReview = roundZeroPair();
		Reflect.deleteProperty(postRoundReview.questions[0].deepInterview, "intent_contract");
		postRoundReview.questions[0].deepInterview.round = 1;
		postRoundReview.questions[0].deepInterview.component = "locked-intent";
		postRoundReview.questions[0].deepInterview.dimension = "constraints";
		expect(validateAsk(postRoundReview, "post-topology").questions[0]).toMatchObject({
			deepInterview: { intent_review: expect.any(Object) },
		});
	});

	it("coerces JSON-string containers for single-sided deep-interview asks", () => {
		const contractOnly = roundZeroPair();
		Reflect.deleteProperty(contractOnly.questions[0].deepInterview, "intent_review");
		const encodedQuestions = { questions: JSON.stringify(contractOnly.questions) } as unknown as Record<
			string,
			unknown
		>;
		expect(validateAsk(encodedQuestions).questions[0]).toMatchObject({
			deepInterview: { intent_contract: expect.any(Object) },
		});

		const postRoundReview = roundZeroPair();
		Reflect.deleteProperty(postRoundReview.questions[0].deepInterview, "intent_contract");
		postRoundReview.questions[0].deepInterview.round = 1;
		postRoundReview.questions[0].deepInterview.component = "locked-intent";
		postRoundReview.questions[0].deepInterview.dimension = "constraints";
		const encodedReview = { questions: JSON.stringify(postRoundReview.questions) } as unknown as Record<
			string,
			unknown
		>;
		expect(validateAsk(encodedReview, "post-topology").questions[0]).toMatchObject({
			deepInterview: { intent_review: expect.any(Object) },
		});
	});

	it("rejects an incomplete Round-0 topology object with a targeted correction, not generic coercion errors (#4649)", () => {
		const incomplete = roundZeroPair();
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "intent_review");
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "intent_contract");
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "ambiguity");
		// The incident shape: the deepInterview object is present with Round-0
		// topology identity, but ambiguity and intent_contract are omitted. Before
		// the fix this passthrough into generic Zod validation, whose message named
		// no contract and no correction, and a metadata-only retry repeated the
		// invalid shape.
		let message = "";
		try {
			validateAsk(incomplete);
			throw new Error("expected a raw-argument rejection");
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("raw arguments rejected before coercion");
		expect(message).toContain("Round 0 review-topology deepInterview metadata requires every topology field");
		expect(message).toContain('rejected keys: "deepInterview.ambiguity", "deepInterview.intent_contract"');
		expect(message).toContain("intent_contract = { items: [{ id, category, statement }], confirmation_options }");
		expect(message).not.toContain("Received arguments:");
	});

	it("names only the actually-missing Round-0 topology fields", () => {
		const missingContractOnly = roundZeroPair();
		Reflect.deleteProperty(missingContractOnly.questions[0].deepInterview, "intent_review");
		Reflect.deleteProperty(missingContractOnly.questions[0].deepInterview, "intent_contract");
		expect(() => validateAsk(missingContractOnly)).toThrow('rejected key: "deepInterview.intent_contract"');

		const missingAmbiguityOnly = roundZeroPair();
		Reflect.deleteProperty(missingAmbiguityOnly.questions[0].deepInterview, "intent_review");
		Reflect.deleteProperty(missingAmbiguityOnly.questions[0].deepInterview, "ambiguity");
		expect(() => validateAsk(missingAmbiguityOnly)).toThrow('rejected key: "deepInterview.ambiguity"');
	});

	it("keeps the Round-0 topology-field rejection scoped to the topology stage and topology identity", () => {
		const incomplete = roundZeroPair();
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "intent_review");
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "intent_contract");
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "ambiguity");
		// Outside the topology stage the targeted rejection does not fire; the
		// ordinary stage schema (no deepInterview key at all) reports it instead.
		expect(() => validateAsk(incomplete, "post-topology")).toThrow('Validation failed for tool "ask"');
		// A positive-round deepInterview object is not the Round-0 topology shape;
		// it keeps its existing ordinary validation behavior.
		const positiveRound = {
			questions: [
				{
					id: "round-1",
					question: "Clarify scope",
					options: [{ label: "A" }],
					deepInterview: { round: 1, component: "scope", dimension: "constraints" },
				},
			],
		};
		expect(() => validateAsk(positiveRound)).toThrow('Validation failed for tool "ask"');
		expect(() => validateAsk(positiveRound, "post-topology")).toThrow('Validation failed for tool "ask"');
		// Round 0 with a wrong component or wrong dimension is not the incident
		// topology identity; the targeted rejection must not broaden to it, and
		// those payloads keep their ordinary validation behavior.
		const wrongComponent = {
			questions: [
				{
					id: "round-0-wrong-component",
					question: "Clarify scope",
					options: [{ label: "A" }],
					deepInterview: { round: 0, component: "scope", dimension: "topology" },
				},
			],
		};
		expect(() => validateAsk(wrongComponent)).toThrow('Validation failed for tool "ask"');
		const wrongDimension = {
			questions: [
				{
					id: "round-0-wrong-dimension",
					question: "Clarify scope",
					options: [{ label: "A" }],
					deepInterview: { round: 0, component: "review-topology", dimension: "constraints" },
				},
			],
		};
		expect(() => validateAsk(wrongDimension)).toThrow('Validation failed for tool "ask"');
	});

	it("rejects an incomplete Round-0 topology object before the deferred registry loads the tool", () => {
		const recorder = spyOn(deepInterviewRecorder, "appendOrMergeDeepInterviewRound");
		const gateEmitter = { supportsRemoteGateAnswers: () => true, emitGate: vi.fn() };
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getWorkflowGateEmitter: () => gateEmitter,
				getDeepInterviewAskStage: () => "topology",
			} as Partial<ToolSession>),
		);
		const incomplete = roundZeroPair();
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "intent_review");
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "intent_contract");
		Reflect.deleteProperty(incomplete.questions[0].deepInterview, "ambiguity");
		expect(() =>
			validateToolArguments(tool, {
				type: "toolCall",
				id: "ask-round-0-incomplete",
				name: "ask",
				arguments: incomplete,
			}),
		).toThrow("requires every topology field");
		expect(gateEmitter.emitGate).not.toHaveBeenCalled();
		expect(recorder).not.toHaveBeenCalled();
	});
});

describe("AskTool autoresearch handoff choice metadata", () => {
	it("records the selected verdict-handoff restriction in trusted mission state", async () => {
		const sessionId = "ask-autoresearch-handoff";
		const cwd = askFixture.path(".");
		await autoresearchWrite({
			cwd,
			sessionId,
			objective: "Choose the next workflow",
			mode: "web",
			slug: "asked-handoff-mission",
		});
		await autoresearchIssueVerdict({
			cwd,
			sessionId,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		const questions = [
			{
				id: "verdict-handoff",
				question: "Choose the next step",
				requireExplicitAnswer: true,
				options: [
					{
						label: "ralplan",
						handoff_choice: { target: "ralplan" as const, execution_boundary: "plan-only" as const },
					},
					{ label: "deep-interview", handoff_choice: { target: "deep-interview" as const } },
					{
						label: "Implementation plan (approval required)",
						handoff_choice: { target: "ralplan" as const, execution_boundary: "approval-required" as const },
					},
					{ label: "stop", handoff_choice: { target: "stop" as const } },
				],
			},
		];
		const result = await tool.execute(
			"ask-autoresearch-choice",
			{ questions },
			undefined,
			undefined,
			createContext({ select: async () => "Implementation plan (approval required)" }),
		);
		expect(result.details?.selectedOptions).toEqual(["Implementation plan (approval required)"]);
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.handoffChoice).toMatchObject({
			target: "ralplan",
			executionBoundary: "approval-required",
			selectedOption: "Implementation plan (approval required)",
		});
	});

	it("does not treat canonical handoff labels without metadata as trusted handoff evidence", async () => {
		const sessionId = "ask-autoresearch-fallback";
		const cwd = askFixture.path(".");
		await autoresearchWrite({
			cwd,
			sessionId,
			objective: "Choose the next workflow",
			mode: "web",
			slug: "asked-fallback-mission",
		});
		await autoresearchIssueVerdict({
			cwd,
			sessionId,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		const result = await tool.execute(
			"ask-autoresearch-fallback",
			{
				questions: [
					{
						id: "verdict-handoff",
						question: "Choose the next step",
						requireExplicitAnswer: true,
						options: [
							{ label: "ralplan" },
							{ label: "deep-interview" },
							{ label: "Implementation plan (approval required)" },
							{ label: "stop" },
						],
					},
				],
			},
			undefined,
			undefined,
			createContext({ select: async () => "ralplan" }),
		);
		expect(result.details?.selectedOptions).toEqual(["ralplan"]);
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.handoffChoice).toBeUndefined();
	});

	it("establishes a generation and records a marked handoff choice for a legacy mission", async () => {
		const sessionId = "ask-autoresearch-legacy";
		const cwd = askFixture.path(".");
		const paths = getAutoresearchPaths(cwd, sessionId);
		await fs.mkdir(paths.dir, { recursive: true });
		await fs.writeFile(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "legacy-mission",
				intake: "cold",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:30.000Z",
			}),
			"utf-8",
		);
		const legacyVerdict = {
			eventId: "legacy-verdict",
			event: "verdict_issued",
			timestamp: "2026-01-01T00:01:00.000Z",
			slug: "legacy-mission",
			verdictReceipt: {
				receiptId: "legacy-receipt",
				status: { disposition: "conclusive" },
				evidence: ["legacy verdict"],
				caveats: [],
				evaluator: "mission-agent",
				issuedAt: "2026-01-01T00:01:00.000Z",
			},
		};
		await fs.writeFile(paths.ledgerPath, `${JSON.stringify(legacyVerdict)}\n`, "utf-8");
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));

		const result = await tool.execute(
			"ask-autoresearch-legacy",
			{
				questions: [
					{
						id: "verdict-handoff",
						question: "Choose the next step",
						requireExplicitAnswer: true,
						options: [
							{
								label: "ralplan",
								handoff_choice: { target: "ralplan" as const, execution_boundary: "plan-only" as const },
							},
							{ label: "deep-interview", handoff_choice: { target: "deep-interview" as const } },
							{
								label: "Implementation plan (approval required)",
								handoff_choice: {
									target: "ralplan" as const,
									execution_boundary: "approval-required" as const,
								},
							},
							{ label: "stop", handoff_choice: { target: "stop" as const } },
						],
					},
				],
			},
			undefined,
			undefined,
			createContext({ select: async () => "ralplan" }),
		);
		expect(result.details?.selectedOptions).toEqual(["ralplan"]);
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.missionId).toBeDefined();
		expect(state.mission?.handoffChoice).toMatchObject({
			target: "ralplan",
			executionBoundary: "plan-only",
			selectedOption: "ralplan",
		});
	});

	it("records a generation-bound marked handoff choice for a slugless legacy conclusive verdict", async () => {
		const sessionId = "ask-autoresearch-legacy-slugless";
		const cwd = askFixture.path("legacy-slugless");
		const paths = getAutoresearchPaths(cwd, sessionId);
		await fs.mkdir(paths.dir, { recursive: true });
		await fs.writeFile(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "legacy-mission",
				intake: "cold",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:30.000Z",
			}),
			"utf-8",
		);
		await fs.writeFile(
			paths.ledgerPath,
			`${JSON.stringify({
				eventId: "legacy-verdict-without-slug",
				event: "verdict_issued",
				timestamp: "2026-01-01T00:01:00.000Z",
				verdictReceipt: {
					receiptId: "legacy-receipt",
					status: { disposition: "conclusive" },
					evidence: ["legacy verdict"],
					caveats: [],
					evaluator: "mission-agent",
					issuedAt: "2026-01-01T00:01:00.000Z",
				},
			})}\n`,
			"utf-8",
		);
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		const result = await tool.execute(
			"ask-autoresearch-legacy-slugless",
			{
				questions: [
					{
						id: "verdict-handoff",
						question: "Choose the next step",
						requireExplicitAnswer: true,
						options: [
							{
								label: "ralplan",
								handoff_choice: { target: "ralplan" as const, execution_boundary: "plan-only" as const },
							},
							{ label: "deep-interview", handoff_choice: { target: "deep-interview" as const } },
							{
								label: "Implementation plan (approval required)",
								handoff_choice: {
									target: "ralplan" as const,
									execution_boundary: "approval-required" as const,
								},
							},
							{ label: "stop", handoff_choice: { target: "stop" as const } },
						],
					},
				],
			},
			undefined,
			undefined,
			createContext({ select: async () => "ralplan" }),
		);
		expect(result.details?.selectedOptions).toEqual(["ralplan"]);
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.missionId).toBeDefined();
		expect(state.mission?.handoffChoice).toMatchObject({
			target: "ralplan",
			executionBoundary: "plan-only",
			selectedOption: "ralplan",
		});
	});

	it("does not capture a legacy verdict after an A->B->A slug history", async () => {
		const sessionId = "ask-autoresearch-recycled-legacy";
		const cwd = askFixture.path("recycled-legacy");
		const paths = getAutoresearchPaths(cwd, sessionId);
		await fs.mkdir(paths.dir, { recursive: true });
		await fs.writeFile(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy A mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "tokenizer-mission",
				intake: "cold",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:03:00.000Z",
			}),
			"utf-8",
		);
		const legacyVerdict = {
			eventId: "legacy-verdict",
			event: "verdict_issued",
			timestamp: "2026-01-01T00:01:00.000Z",
			slug: "tokenizer-mission",
			verdictReceipt: {
				receiptId: "legacy-receipt",
				status: { disposition: "conclusive" },
				evidence: ["stale legacy verdict"],
				caveats: [],
				evaluator: "mission-agent",
				issuedAt: "2026-01-01T00:01:00.000Z",
			},
		};
		await fs.writeFile(paths.ledgerPath, `${JSON.stringify(legacyVerdict)}\n`, "utf-8");
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));

		const result = await tool.execute(
			"ask-autoresearch-recycled-legacy",
			{
				questions: [
					{
						id: "verdict-handoff",
						question: "Choose the next step",
						requireExplicitAnswer: true,
						options: [{ label: "ralplan" }, { label: "stop" }],
					},
				],
			},
			undefined,
			undefined,
			createContext({ select: async () => "ralplan" }),
		);
		expect(result.details?.selectedOptions).toEqual(["ralplan"]);
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.handoffChoice).toBeUndefined();
	});

	it("does not persist a custom Other answer as a handoff choice", async () => {
		const sessionId = "ask-autoresearch-custom";
		const cwd = askFixture.path(".");
		await autoresearchWrite({
			cwd,
			sessionId,
			objective: "Choose the next workflow",
			mode: "web",
			slug: "asked-custom-mission",
		});
		await autoresearchIssueVerdict({
			cwd,
			sessionId,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		const result = await tool.execute(
			"ask-autoresearch-custom",
			{
				questions: [
					{
						id: "verdict-handoff",
						question: "Choose the next step",
						requireExplicitAnswer: true,
						options: [
							{
								label: "ralplan",
								handoff_choice: { target: "ralplan" as const, execution_boundary: "plan-only" as const },
							},
							{ label: "stop", handoff_choice: { target: "stop" as const } },
						],
					},
				],
			},
			undefined,
			undefined,
			createContext({
				select: async () => "Other (type your own)",
				editor: async () => "plan it without committing a fixed choice",
			}),
		);
		expect(result.details?.customInput).toBe("plan it without committing a fixed choice");
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.handoffChoice).toBeUndefined();
	});

	it("rejects a delayed handoff answer after the mission generation changes", async () => {
		const sessionId = "ask-autoresearch-stale-generation";
		const cwd = askFixture.path(".");
		await autoresearchWrite({
			cwd,
			sessionId,
			objective: "Choose the next workflow",
			mode: "web",
			slug: "origin-handoff-mission",
		});
		await autoresearchIssueVerdict({
			cwd,
			sessionId,
			status: { disposition: "conclusive" },
			evidence: ["origin mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		const opened = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<string | undefined>();
		const run = tool.execute(
			"ask-autoresearch-stale-generation",
			{
				questions: [
					{
						id: "verdict-handoff",
						question: "Choose the next step",
						requireExplicitAnswer: true,
						options: [
							{
								label: "ralplan",
								handoff_choice: { target: "ralplan" as const, execution_boundary: "plan-only" as const },
							},
							{ label: "stop", handoff_choice: { target: "stop" as const } },
						],
					},
				],
			},
			undefined,
			undefined,
			createContext({
				select: async () => {
					opened.resolve();
					return await answer.promise;
				},
			}),
		);
		await opened.promise;
		await autoresearchWrite({
			cwd,
			sessionId,
			objective: "Successor mission",
			mode: "web",
			slug: "successor-handoff-mission",
		});
		answer.resolve("ralplan");

		await expect(run).rejects.toThrow("mission generation changed");
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.slug).toBe("successor-handoff-mission");
		expect(state.mission?.handoffChoice).toBeUndefined();
	});

	it("validates complete handoff metadata and explicit answers", () => {
		const validQuestion = {
			id: "verdict-handoff",
			question: "Choose the next step",
			requireExplicitAnswer: true,
			options: [
				{ label: "ralplan", handoff_choice: { target: "ralplan", execution_boundary: "plan-only" } },
				{ label: "stop", handoff_choice: { target: "stop" } },
			],
		};
		expect(askSchema.safeParse({ questions: [validQuestion] }).success).toBe(true);
		expect(
			askSchema.safeParse({
				questions: [{ ...validQuestion, requireExplicitAnswer: false }],
			}).success,
		).toBe(false);
		expect(
			askSchema.safeParse({
				questions: [
					{
						...validQuestion,
						options: [validQuestion.options[0], { label: "stop" }],
					},
				],
			}).success,
		).toBe(false);
		expect(
			askSchema.safeParse({
				questions: [
					{
						...validQuestion,
						options: [{ label: "ralplan", handoff_choice: { target: "ralplan" } }, validQuestion.options[1]],
					},
				],
			}).success,
		).toBe(false);
	});
});

describe("AskTool execution approval review regressions", () => {
	it("does not mint execution approval provenance from a generic broker origin", async () => {
		const sessionId = "ask-approval-generic-origin";
		spyOn(stateRuntime, "executionApprovalLineage").mockResolvedValue("crystal");
		spyOn(stateRuntime, "captureExecutionApprovalPresentation").mockResolvedValue({
			state_path: askFixture.path("generic-state.json"),
			state_revision: 1,
			artifact_path: askFixture.path("generic-spec.md"),
			artifact_sha256: "b".repeat(64),
			run_id: null,
		});
		spyOn(deepInterviewRuntime, "assertDeepInterviewCrystalCoversLiveTranscript").mockResolvedValue({
			transcriptPath: askFixture.path("session.jsonl"),
			transcriptSha256: "a".repeat(64),
		});
		const record = spyOn(stateRuntime, "recordDeepInterviewExecutionApproval").mockResolvedValue({
			path: askFixture.path("deep-interview-execution-approval.json"),
			record: { transcript_boundary: { byte_length: 1, leaf_id: null } } as DeepInterviewExecutionApprovalRecord,
		});
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			hasExecutionApprovalAnswerChannel: () => true,
			resolutionOriginForGate: () => ({ kind: "generic" as const, channel: "sdk" as const }),
			emitGate: vi.fn(async () => ({ selected: ["Execute with ultragoal"] })),
		};
		const tool = new AskTool(
			createSession({
				cwd: askFixture.path("approval-generic-origin"),
				hasUI: false,
				getSessionId: () => sessionId,
				getWorkflowGateEmitter: () => gateEmitter,
			} as Partial<ToolSession>),
		);
		await expect(
			tool.execute(
				"generic-origin-execution-choice",
				{
					questions: [
						{
							id: "deep-interview-execution",
							question: "Choose the execution path",
							options: [{ label: "Execute with ultragoal" }, { label: "Stop here" }],
							workflowGate: { stage: "deep-interview", kind: "execution" } as const,
						},
					],
				},
				undefined,
				undefined,
				undefined,
			),
		).rejects.toThrow("authenticated human-origin answer provenance");
		expect(record).not.toHaveBeenCalled();
	});

	it("rejects a headless execution approval when only a generic gate channel exists", async () => {
		const sessionId = "ask-approval-no-human-channel";
		const gateEmitter = {
			supportsRemoteGateAnswers: () => true,
			hasRemoteGateAnswerChannel: () => true,
			emitGate: vi.fn(async () => ({ selected: ["Approve"] })),
		};
		const tool = new AskTool(
			createSession({
				hasUI: false,
				getSessionId: () => sessionId,
				getWorkflowGateEmitter: () => gateEmitter,
			} as Partial<ToolSession>),
		);
		await expect(
			tool.execute(
				"call-approval-no-human-channel",
				{
					questions: [
						{
							id: "ralplan-approval",
							question: "Approve the plan?",
							options: [{ label: "Approve" }, { label: "Revise" }],
							workflowGate: { stage: "ralplan", kind: "approval" },
						},
					],
				},
				undefined,
				undefined,
				{ hasUI: false, abort: () => {} } as unknown as AgentToolContext,
			),
		).rejects.toThrow("Execution approval requires interactive UI or an authenticated human-approval responder");
		expect(gateEmitter.emitGate).not.toHaveBeenCalled();
	});

	it("records a marked handoff choice for an inconclusive verdict", async () => {
		const sessionId = "ask-autoresearch-inconclusive";
		const cwd = askFixture.path("inconclusive");
		await autoresearchWrite({
			cwd,
			sessionId,
			objective: "Choose the next workflow",
			mode: "web",
			slug: "inconclusive-handoff-mission",
		});
		await autoresearchIssueVerdict({
			cwd,
			sessionId,
			status: { disposition: "inconclusive" },
			evidence: ["follow-up remains"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		const result = await tool.execute(
			"ask-autoresearch-inconclusive",
			{
				questions: [
					{
						id: "verdict-handoff",
						question: "Choose the next step",
						requireExplicitAnswer: true,
						options: [
							{
								label: "ralplan",
								handoff_choice: { target: "ralplan" as const, execution_boundary: "plan-only" as const },
							},
							{ label: "stop", handoff_choice: { target: "stop" as const } },
						],
					},
				],
			},
			undefined,
			undefined,
			createContext({ select: async () => "ralplan" }),
		);
		expect(result.details?.selectedOptions).toEqual(["ralplan"]);
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.handoffChoice).toMatchObject({
			target: "ralplan",
			executionBoundary: "plan-only",
			selectedOption: "ralplan",
		});
	});

	it("does not persist a timed-out canonical-label question as a handoff choice", async () => {
		const sessionId = "ask-autoresearch-timeout-handoff";
		const cwd = askFixture.path("timeout-handoff");
		await autoresearchWrite({
			cwd,
			sessionId,
			objective: "Choose the next workflow",
			mode: "web",
			slug: "timed-out-handoff-mission",
		});
		await autoresearchIssueVerdict({
			cwd,
			sessionId,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const tool = new AskTool(
			createSession({
				cwd,
				getSessionId: () => sessionId,
				settings: Settings.isolated({ "ask.timeout": 0.001 }),
			}),
		);
		const result = await tool.execute(
			"ask-autoresearch-timeout",
			{
				questions: [
					{
						id: "ordinary-question",
						question: "Choose the next step",
						options: [
							{ label: "ralplan" },
							{ label: "deep-interview" },
							{ label: "Implementation plan (approval required)" },
							{ label: "stop" },
						],
					},
				],
			},
			undefined,
			undefined,
			createContext({
				select: async (_prompt, options, dialogOptions) => {
					await Bun.sleep((dialogOptions?.timeout ?? 1) + 5);
					dialogOptions?.onTimeout?.();
					return options[0];
				},
			}),
		);
		expect(result.details?.timedOut).toBe(true);
		expect(result.details?.selectedOptions).toEqual(["ralplan"]);
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.handoffChoice).toBeUndefined();
	});

	it("does not record a marked verdict-handoff choice before a verdict", async () => {
		const sessionId = "ask-autoresearch-pre-verdict";
		const cwd = askFixture.path(".");
		await autoresearchWrite({
			cwd,
			sessionId,
			objective: "Choose the next workflow",
			mode: "web",
			slug: "pre-verdict-mission",
		});
		const tool = new AskTool(createSession({ cwd, getSessionId: () => sessionId }));
		await tool.execute(
			"ask-pre-verdict",
			{
				questions: [
					{
						id: "verdict-handoff",
						question: "Choose the next step",
						requireExplicitAnswer: true,
						options: [
							{
								label: "ralplan",
								handoff_choice: { target: "ralplan" as const, execution_boundary: "plan-only" as const },
							},
						],
					},
				],
			},
			undefined,
			undefined,
			createContext({ select: async () => "ralplan" }),
		);
		const state = await autoresearchRead(cwd, sessionId);
		expect(state.mission?.handoffChoice).toBeUndefined();
	});
});
