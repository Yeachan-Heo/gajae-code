/**
 * `/skill:<name> ... [image N]` must deliver the pasted image with the skill prompt.
 *
 * The skill dispatcher builds a custom message from the text, so images pasted
 * into the composer used to be dropped and the model answered that the attached
 * image was not visible. The same bare placeholder was resubmitted when a restored
 * queued message was sent again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, AgentBusyError } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { ExtensionRuntime } from "@gajae-code/coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@gajae-code/coding-agent/extensibility/extensions/runner";
import type { Skill } from "@gajae-code/coding-agent/extensibility/skills";
import { CustomEditor } from "@gajae-code/coding-agent/modes/components/custom-editor";
import { InputController } from "@gajae-code/coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager, SessionNearLimitAppendError } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { defaultEditorTheme } from "../../tui/test/test-themes";
import { SessionHeldError } from "../src/session/session-owner-holder";

const IMAGE = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
const OTHER_IMAGE = { type: "image" as const, data: "BBBB", mimeType: "image/png" };

type PendingImages = InteractiveModeContext["pendingImages"];

function createContext(opts: {
	skillCommands: Map<string, Skill>;
	pendingImages: PendingImages;
	streaming?: boolean;
	realEditor?: boolean;
	extensionRunner?: unknown;
	compacting?: boolean;
	activeBtw?: boolean;
	/** Switch session on this getCwd call, which the skill path makes between its awaits. */
	switchSessionOnCwdCall?: number;
	/** Navigate the history tree to a sibling branch on this getCwd call. */
	navigateOnCwdCall?: number;
}) {
	const customMessages: { content: unknown }[] = [];
	const prompts: { text: string; options: { images?: PendingImages } | undefined }[] = [];
	const followUps: { text: string; images: PendingImages | undefined }[] = [];
	const showWarning = vi.fn();
	const sessionId = { current: "session-a" };
	let cwdCalls = 0;
	// The active history leaf and the session's branch generation, which tree navigation moves.
	const leaf = { current: "leaf-1" as string | null, generation: 0 };

	// The real editor reports onChange("") when its buffer is emptied, which defers
	// a pendingImages reset to a microtask. A controller that reads the images
	// after an await would find them already gone.
	const stubEditor = {
		setText(text: string) {
			if (text.length > 0) return;
			const images = ctx.pendingImages;
			queueMicrotask(() => {
				if (ctx.pendingImages === images) ctx.pendingImages = [];
			});
		},
		getText: () => "",
		addToHistory: vi.fn(),
		onSubmit: undefined as undefined | ((text: string) => Promise<void>),
	};
	const editor = opts.realEditor ? new CustomEditor(defaultEditorTheme) : stubEditor;

	const ctx = {
		editor: editor as unknown as InteractiveModeContext["editor"],
		ui: { requestRender: vi.fn() },
		skillCommands: opts.skillCommands,
		session: {
			sessionId: "stub-session",
			isStreaming: opts.streaming ?? false,
			isCompacting: opts.compacting ?? false,
			isBashRunning: false,
			isEvalRunning: false,
			extensionRunner: opts.extensionRunner,
			abort: vi.fn(async () => {}),
			clearQueue: () => ({ steering: [], followUp: [] }),
			enqueueCustomMessageDisplay: vi.fn(() => "sk-test-0"),
			sendCustomMessage: vi.fn(async (message: { content: unknown }) => {
				customMessages.push({ content: message.content });
			}),
			promptCustomMessage: vi.fn(async (message: { content: unknown }) => {
				customMessages.push({ content: message.content });
			}),
			prompt: vi.fn(async (text: string, options?: { images?: PendingImages }) => {
				prompts.push({ text, options });
			}),
			followUp: vi.fn(async (text: string, images?: PendingImages) => {
				followUps.push({ text, images });
			}),
		},
		settings: { get: () => undefined },
		sessionManager: {
			getCwd: () => {
				cwdCalls += 1;
				if (cwdCalls === opts.switchSessionOnCwdCall) sessionId.current = "session-b";
				if (cwdCalls === opts.navigateOnCwdCall) navigate();
				return process.cwd();
			},
			getSessionName: () => "named",
			getSessionId: () => sessionId.current,
			getBranchGeneration: () => leaf.generation,
			isFilesystemConfined: () => false,
		},
		showError: vi.fn(),
		showWarning,
		showStatus: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		isBashMode: false,
		isPythonMode: false,
		pendingImages: opts.pendingImages,
		isBackgrounded: false,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		withLocalSubmission: async (_text: string, fn: () => unknown) => fn(),
		hasActiveBtw: () => opts.activeBtw ?? false,
		handleBtwFollowUp: vi.fn(async () => "accepted" as const),
		handleBtwCommand: vi.fn(async () => {}),
		queueCompactionMessage: vi.fn(),
		lastSigintTime: 0,
		clearEditor: vi.fn(() => {
			ctx.editor.setText("");
		}),
		handleBashCommand: vi.fn(async () => {}),
		handlePythonCommand: vi.fn(async () => {}),
		handleContextClearCommand: vi.fn(async () => {
			navigate();
		}),
	} as unknown as InteractiveModeContext;

	function navigate() {
		leaf.current = "leaf-2";
		leaf.generation++;
	}
	return {
		ctx,
		editor: editor as typeof stubEditor,
		customMessages,
		prompts,
		followUps,
		showWarning,
		sessionId,
		leaf,
		navigate,
	};
}

function imageBlocks(content: unknown): unknown[] {
	return Array.isArray(content) ? content.filter((part: { type: string }) => part.type === "image") : [];
}

describe("InputController skill command images", () => {
	let tempDir: TempDir;
	let skillCommands: Map<string, Skill>;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-skill-images-");
		const skillPath = path.join(tempDir.path(), "test-skill.md");
		fs.writeFileSync(skillPath, "---\nname: test-skill\n---\nDo the thing.\n");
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

	async function submit(text: string, pendingImages: PendingImages, streaming = false) {
		const stub = createContext({ skillCommands, pendingImages, streaming });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.(text);
		return stub;
	}

	it("sends the pasted image with the skill prompt", async () => {
		const { customMessages, ctx } = await submit("/skill:test-skill look at [image 1]", [IMAGE]);

		expect(customMessages).toHaveLength(1);
		expect(imageBlocks(customMessages[0]?.content)).toEqual([IMAGE]);
		expect(ctx.pendingImages).toEqual([]);
	});

	for (const draft of ["compare [image 1] and [image 2]", "[image 1] [image 2]"]) {
		it(`keeps a compaction-refused Enter draft for direct retry: ${draft}`, async () => {
			const images = [IMAGE, OTHER_IMAGE];
			const stub = createContext({ skillCommands, pendingImages: images, realEditor: true, compacting: true });
			const controller = new InputController(stub.ctx);
			controller.setupEditorSubmitHandler();
			const submit = stub.editor.onSubmit;
			if (!submit) throw new Error("expected an installed editor submit handler");
			let pendingSubmit: Promise<void> | undefined;
			stub.editor.onSubmit = text => {
				pendingSubmit = submit(text);
				return pendingSubmit;
			};
			stub.ctx.editor.setText(draft);
			stub.ctx.editor.handleInput("\r");
			expect(pendingSubmit).toBeDefined();
			await pendingSubmit;
			expect(stub.ctx.editor.getText()).toBe(draft);
			expect(stub.ctx.pendingImages).toBe(images);
			expect(stub.ctx.queueCompactionMessage).not.toHaveBeenCalled();
			expect(stub.prompts).toHaveLength(0);
			expect(stub.ctx.showStatus).toHaveBeenCalledWith(
				"Compaction in progress. Images cannot be queued yet; draft kept. Send it again after compaction.",
			);
			Object.assign(stub.ctx.session, { isCompacting: false, isStreaming: true });
			stub.ctx.editor.handleInput("\r");
			await pendingSubmit;
			expect(stub.prompts).toEqual([{ text: draft, options: expect.objectContaining({ images }) }]);
			expect(stub.ctx.pendingImages).toEqual([]);
			expect(stub.ctx.showError).not.toHaveBeenCalled();
		});
	}

	it("revokes a pending image handback when the user clears during an input hook", async () => {
		const release = Promise.withResolvers<void>();
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			realEditor: true,
			compacting: true,
			extensionRunner: {
				hasHandlers: (event: string) => event === "input",
				emitInput: async () => {
					await release.promise;
					return {};
				},
			},
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		const { editor } = stub.ctx;
		editor.addToHistory("previous prompt");
		const pending = stub.editor.onSubmit?.("inspect [image 1]");
		controller.handleCtrlC();
		stub.ctx.pendingImages = [];
		release.resolve();
		await pending;
		expect(editor.getText()).toBe("");
		expect(stub.ctx.pendingImages).toEqual([]);
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe("previous prompt");
		expect(stub.ctx.pendingImages).toEqual([]);
		expect(stub.ctx.queueCompactionMessage).not.toHaveBeenCalled();
	});

	it("loads persisted history past a refused startup draft without losing either attachment owner", async () => {
		const images = [IMAGE];
		const stub = createContext({ skillCommands, pendingImages: images, realEditor: true, compacting: true });
		new InputController(stub.ctx).setupEditorSubmitHandler();
		const { editor } = stub.ctx;
		const add = vi.fn(async () => {});
		editor.setHistoryStorageLoader(async () => ({ add, getRecent: () => [{ prompt: "saved prompt" }] }));
		await stub.editor.onSubmit?.("inspect [image 1]");
		const other = [OTHER_IMAGE];
		stub.ctx.pendingImages = other;
		editor.setText("current [image 1]");
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe("inspect [image 1]");
		expect(stub.ctx.pendingImages).toBe(images);
		editor.handleInput("\x1b[A");
		const loaded = Promise.withResolvers<void>();
		setImmediate(loaded.resolve);
		await loaded.promise;
		expect(editor.getText()).toBe("saved prompt");
		expect(stub.ctx.pendingImages).toEqual([]);
		editor.handleInput("\x1b[B");
		expect(stub.ctx.pendingImages).toBe(images);
		editor.handleInput("\x1b[B");
		expect(editor.getText()).toBe("current [image 1]");
		expect(stub.ctx.pendingImages).toBe(other);
		expect(add).not.toHaveBeenCalled();
	});

	it("keeps the temporary attachments across unrelated text history additions", async () => {
		const images = [IMAGE];
		const stub = createContext({ skillCommands, pendingImages: images, realEditor: true, compacting: true });
		new InputController(stub.ctx).setupEditorSubmitHandler();
		const { editor } = stub.ctx;
		await stub.editor.onSubmit?.("inspect [image 1]");
		editor.setText("");
		stub.ctx.pendingImages = [];
		editor.addToHistory("queued text");
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe("inspect [image 1]");
		expect(stub.ctx.pendingImages).toBe(images);
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe("queued text");
		expect(stub.ctx.pendingImages).toEqual([]);
	});

	it.each(["", "!"])("restores the displaced draft after a refused retry with suffix '%s'", async suffix => {
		const original = [IMAGE];
		const current = [OTHER_IMAGE];
		const stub = createContext({ skillCommands, pendingImages: original, realEditor: true, compacting: true });
		new InputController(stub.ctx).setupEditorSubmitHandler();
		const { editor } = stub.ctx;
		const submit = stub.editor.onSubmit;
		if (!submit) throw new Error("expected an installed editor submit handler");
		await submit("inspect [image 1]");
		stub.ctx.pendingImages = current;
		editor.setText("different [image 1]");
		editor.handleInput("\x1b[A");
		expect(stub.ctx.pendingImages).toBe(original);
		if (suffix) editor.handleInput(suffix);
		const retriedText = `inspect [image 1]${suffix}`;
		expect(editor.getText()).toBe(retriedText);
		let retry: Promise<void> | undefined;
		stub.editor.onSubmit = text => {
			retry = submit(text);
			return retry;
		};
		editor.handleInput("\r");
		await retry;
		expect(editor.getText()).toBe(retriedText);
		expect(stub.ctx.pendingImages).toBe(original);
		editor.handleInput("\x1b[B");
		expect(editor.getText()).toBe("different [image 1]");
		expect(stub.ctx.pendingImages).toBe(current);
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe(retriedText);
		expect(stub.ctx.pendingImages).toBe(original);
		expect(stub.prompts).toHaveLength(0);
	});

	it.each(["different owner", "shared owner", "newer input"])("keeps displaced text on retry (%s)", async scenario => {
		const newer = scenario === "newer input";
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, compacting: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		const submit = stub.editor.onSubmit;
		if (!submit) throw new Error("expected an installed editor submit handler");
		let pendingSubmit: Promise<void> | undefined;
		stub.editor.onSubmit = text => {
			pendingSubmit = submit(text);
			return pendingSubmit;
		};
		const { editor } = stub.ctx;
		editor.addToHistory("previous prompt");
		const history = vi.spyOn(editor, "addToHistory");
		editor.setText("inspect [image 1]");
		editor.handleInput("\r");
		await pendingSubmit;
		expect(editor.getText()).toBe("inspect [image 1]");
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
		if (scenario !== "shared owner") {
			controller.handleCtrlC();
			expect(editor.getText()).toBe("");
			stub.ctx.pendingImages = [OTHER_IMAGE];
		}
		const displaced = stub.ctx.pendingImages;
		editor.setText("different [image 1]");
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe("inspect [image 1]");
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe("previous prompt");
		expect(stub.ctx.pendingImages).toEqual([]);
		editor.handleInput("\x1b[B");
		expect(editor.getText()).toBe("inspect [image 1]");
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
		editor.handleInput("\x1b[B");
		expect(editor.getText()).toBe("different [image 1]");
		expect(stub.ctx.pendingImages).toBe(displaced);
		editor.handleInput("\x1b[A");
		expect(history).not.toHaveBeenCalled();
		Object.assign(stub.ctx.session, { isCompacting: false, isStreaming: true });
		editor.handleInput("\r");
		const latest = [IMAGE, OTHER_IMAGE];
		if (newer) {
			stub.ctx.pendingImages = latest;
			editor.setText("newer [image 1] [image 2]");
		}
		await pendingSubmit;
		expect(stub.prompts).toEqual([
			{ text: "inspect [image 1]", options: expect.objectContaining({ images: [IMAGE] }) },
		]);
		editor.handleInput("\x1b[B");
		if (newer) {
			expect(editor.getText()).toBe("newer [image 1] [image 2]");
			expect(stub.ctx.pendingImages).toBe(latest);
			editor.handleInput("\x1b[A");
		}
		expect(editor.getText()).toBe("different [image 1]");
		expect(stub.ctx.pendingImages).toBe(displaced);
		if (newer) {
			editor.handleInput("\x1b[B");
			expect(editor.getText()).toBe("newer [image 1] [image 2]");
			expect(stub.ctx.pendingImages).toBe(latest);
		}
	});

	it("does not claim a draft was kept after an empty editor replaces the submitting editor", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			realEditor: true,
			compacting: true,
			extensionRunner: {
				hasHandlers: (event: string) => event === "input",
				emitInput: vi.fn(async () => {
					started.resolve();
					await release.promise;
					return {};
				}),
			},
		});
		new InputController(stub.ctx).setupEditorSubmitHandler();
		const pending = stub.editor.onSubmit?.("older [image 1]");
		await started.promise;
		const replacement = createContext({ skillCommands, pendingImages: [], realEditor: true });
		Object.assign(stub.ctx, { editor: replacement.ctx.editor });
		release.resolve();
		await pending;
		expect(stub.ctx.editor.getText()).toBe("");
		expect(stub.ctx.showStatus).toHaveBeenCalledWith("Compaction in progress. Image prompt not queued or restored.");
	});

	it("keeps a refused image prompt out of history when a newer draft owns the same image slot", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			realEditor: true,
			compacting: true,
			extensionRunner: {
				hasHandlers: (event: string) => event === "input",
				emitInput: vi.fn(async () => {
					started.resolve();
					await release.promise;
					return {};
				}),
			},
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		const submit = stub.editor.onSubmit;
		if (!submit) throw new Error("expected an installed editor submit handler");
		let pendingSubmit: Promise<void> | undefined;
		stub.editor.onSubmit = text => {
			pendingSubmit = submit(text);
			return pendingSubmit;
		};
		const { editor } = stub.ctx;
		editor.addToHistory("previous prompt");
		editor.setText("older [image 1]");
		editor.handleInput("\r");
		await started.promise;
		stub.ctx.pendingImages = [OTHER_IMAGE];
		editor.setText("newer [image 1]");
		release.resolve();
		await pendingSubmit;
		expect(editor.getText()).toBe("newer [image 1]");
		expect(stub.ctx.pendingImages).toEqual([OTHER_IMAGE]);
		expect(stub.ctx.showStatus).toHaveBeenCalledWith("Compaction in progress. Image prompt not queued or restored.");
		Object.assign(stub.ctx.session, { isCompacting: false, isStreaming: true });
		editor.handleInput("\r");
		await pendingSubmit;
		expect(stub.prompts).toEqual([
			{ text: "newer [image 1]", options: expect.objectContaining({ images: [OTHER_IMAGE] }) },
		]);
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe("newer [image 1]");
		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe("previous prompt");
	});

	for (const first of ["older", "newer"] as const) {
		it(`keeps only the latest submitted image draft when the ${first} hook gate opens first`, async () => {
			const hooks = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
			const submissions: Promise<void>[] = [];
			let calls = 0;
			const stub = createContext({
				skillCommands,
				pendingImages: [IMAGE],
				realEditor: true,
				compacting: true,
				extensionRunner: {
					hasHandlers: (event: string) => event === "input",
					emitInput: vi.fn(async () => {
						await hooks[calls++]?.promise;
						return {};
					}),
				},
			});
			new InputController(stub.ctx).setupEditorSubmitHandler();
			const submit = stub.editor.onSubmit;
			if (!submit) throw new Error("expected an installed editor submit handler");
			stub.editor.onSubmit = text => {
				const pending = submit(text);
				submissions.push(pending);
				return pending;
			};
			const { editor } = stub.ctx;
			editor.addToHistory("previous prompt");
			const history = vi.spyOn(editor, "addToHistory");
			editor.setText("older [image 1]");
			editor.handleInput("\r");
			const images = [OTHER_IMAGE];
			stub.ctx.pendingImages = images;
			editor.setText("newer [image 1]");
			editor.handleInput("\r");
			// Same-session hooks are serialized: B has submitted but still waits behind A.
			expect(calls).toBe(1);
			// Simulate Enter's deferred attachment cleanup before either refusal.
			stub.ctx.pendingImages = [];
			expect(editor.getText()).toBe("");
			if (first === "newer") hooks[1].resolve();
			hooks[0].resolve();
			await submissions[0];
			if (first === "older") {
				expect(editor.getText()).toBe("");
				expect(stub.ctx.pendingImages).toEqual([]);
				hooks[1].resolve();
			}
			await submissions[1];
			expect(editor.getText()).toBe("newer [image 1]");
			expect(stub.ctx.pendingImages).toBe(images);
			expect(history).not.toHaveBeenCalled();
			expect(stub.ctx.queueCompactionMessage).not.toHaveBeenCalled();
			editor.setText("");
			stub.ctx.pendingImages = [];
			editor.handleInput("\x1b[A");
			expect(editor.getText()).toBe("newer [image 1]");
			expect(stub.ctx.pendingImages).toEqual(images);
			editor.handleInput("\x1b[A");
			expect(editor.getText()).toBe("previous prompt");
			editor.handleInput("\x1b[B");
			Object.assign(stub.ctx.session, { isCompacting: false, isStreaming: true });
			editor.handleInput("\r");
			await submissions[2];
			expect(stub.prompts).toEqual([{ text: "newer [image 1]", options: expect.objectContaining({ images }) }]);
			editor.handleInput("\x1b[A");
			expect(editor.getText()).toBe("newer [image 1]");
			editor.handleInput("\x1b[A");
			expect(editor.getText()).toBe("previous prompt");
		});
	}

	it("restores the original compaction-refused draft after an input extension and attachment cleanup", async () => {
		const draft = "inspect [image 1]";
		const images = [IMAGE];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			emitInput: vi.fn(async () => {
				// Enter's empty-editor cleanup can settle while the extension is running.
				stub.ctx.pendingImages = [];
				return { text: `${draft} rewritten`, images: [OTHER_IMAGE] };
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: images,
			realEditor: true,
			compacting: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.(draft);
		expect(stub.ctx.editor.getText()).toBe(draft);
		expect(stub.ctx.pendingImages).toBe(images);
		stub.ctx.editor.setText("");
		stub.ctx.pendingImages = [];
		stub.ctx.editor.handleInput("\x1b[A");
		expect(stub.ctx.editor.getText()).toBe(draft);
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
		expect(stub.prompts).toHaveLength(0);
		expect(stub.ctx.queueCompactionMessage).not.toHaveBeenCalled();
	});

	it("queues text-only Enter during compaction and records Up-arrow history", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true, compacting: true });
		const helpers = new UiHelpers(stub.ctx);
		stub.ctx.queueCompactionMessage = (text, mode, options) => helpers.queueCompactionMessage(text, mode, options);
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("text while compacting");
		expect(stub.ctx.compactionQueuedMessages).toEqual([
			{ text: "text while compacting", mode: "steer", steerQueuePolicy: "sequential" },
		]);
		expect(stub.ctx.editor.getText()).toBe("");
		stub.ctx.editor.handleInput("\x1b[A");
		expect(stub.ctx.editor.getText()).toBe("text while compacting");
		expect(stub.ctx.showStatus).toHaveBeenCalledWith("Queued message for after compaction");
	});

	it("sends only the images the skill args reference", async () => {
		const { customMessages } = await submit("/skill:test-skill use [image 2]", [IMAGE, OTHER_IMAGE]);

		expect(imageBlocks(customMessages[0]?.content)).toEqual([OTHER_IMAGE]);
	});

	it("keeps a text-only skill command a plain string", async () => {
		const { customMessages } = await submit("/skill:test-skill no picture", []);

		expect(typeof customMessages[0]?.content).toBe("string");
	});

	it("carries the image while the agent is streaming", async () => {
		const { customMessages } = await submit("/skill:test-skill look at [image 1]", [IMAGE], true);

		expect(imageBlocks(customMessages[0]?.content)).toEqual([IMAGE]);
	});

	it("refuses a skill command whose placeholder has no payload", async () => {
		const { customMessages, prompts, showWarning } = await submit("/skill:test-skill look at [image 1]", []);

		expect(customMessages).toHaveLength(0);
		expect(prompts).toHaveLength(0);
		expect(showWarning).toHaveBeenCalledTimes(1);
		expect(String(showWarning.mock.calls[0]?.[0])).toContain("[image 1]");
	});

	it("refuses a plain prompt whose placeholder has no payload", async () => {
		const { prompts, showWarning } = await submit("is this fixed? [image 1]", []);

		expect(prompts).toHaveLength(0);
		expect(showWarning).toHaveBeenCalledTimes(1);
	});

	it("passes the pasted image through the queued follow-up shortcut", async () => {
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], streaming: true });
		const controller = new InputController(stub.ctx);
		stub.editor.getText = () => "look at [image 1]";
		stub.editor.setText("");
		await controller.handleFollowUp();

		const sent = stub.prompts[0];
		expect(sent?.options?.images).toEqual([IMAGE]);
	});

	it("sends the images an input extension substituted, not the originals", async () => {
		const redacted = { ...IMAGE, data: "REDACTED" };
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ images: [redacted] })),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], extensionRunner });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("/skill:test-skill look at [image 1]");

		expect(imageBlocks(stub.customMessages[0]?.content)).toEqual([redacted]);
	});

	it("keeps the draft in the composer when the real editor submits an unattached placeholder", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		const draft = "/skill:test-skill look at [image 1]";
		stub.ctx.editor.setText(draft);
		stub.ctx.editor.handleInput("\r");
		await Bun.sleep(20);

		expect(stub.customMessages).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(stub.ctx.editor.getText()).toBe(draft);
	});

	it("rejects an unattached placeholder before queueing it during compaction", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], compacting: true });
		const controller = new InputController(stub.ctx);
		stub.editor.getText = () => "/skill:test-skill look at [image 1]";
		await controller.handleFollowUp();

		expect(stub.ctx.queueCompactionMessage).not.toHaveBeenCalled();
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("rejects an unattached placeholder before forwarding it to an active /btw", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], activeBtw: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("look at [image 1]");

		expect(stub.ctx.handleBtwFollowUp).not.toHaveBeenCalled();
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("does not overwrite a newer draft when a rejected submission restores its text", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		const submit = stub.ctx.editor.onSubmit?.("/skill:test-skill look at [image 1]");
		stub.ctx.editor.setText("newer draft");
		await submit;

		expect(stub.ctx.editor.getText()).toBe("newer draft");
	});

	it("applies an image-only extension replacement through the real runner", async () => {
		const redacted = { ...IMAGE, data: "REDACTED" };
		const extension = {
			path: "image-only-extension",
			resolvedPath: "image-only-extension",
			label: "image-only-extension",
			handlers: new Map([["input", [async () => ({ images: [redacted] })]]]),
			tools: new Map(),
			messageRenderers: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
			functionHooks: new Map(),
		};
		const runner = new ExtensionRunner(
			[extension as never],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);

		const result = await runner.emitInput("look at [image 1]", [IMAGE], "interactive");
		expect(result.images).toEqual([redacted]);
	});

	it("does not let a text-only extension rewrite pull in an unselected pending image", async () => {
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ text: "/skill:test-skill use [image 2]" })),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE, OTHER_IMAGE],
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("/skill:test-skill use [image 1]");

		const sentImages = stub.customMessages.flatMap(message => imageBlocks(message.content));
		expect(sentImages).not.toContainEqual(OTHER_IMAGE);
	});

	it("keeps the selected image when a text-only extension rewrite still names it", async () => {
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ text: "/skill:test-skill rewritten [image 1]" })),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE, OTHER_IMAGE],
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("/skill:test-skill use [image 1]");

		const sentImages = stub.customMessages.flatMap(message => imageBlocks(message.content));
		expect(sentImages).toEqual([IMAGE]);
	});

	it("does not read a placeholder inside a source path as an image reference", async () => {
		const stub = createContext({ skillCommands, pendingImages: [IMAGE] });
		const controller = new InputController(stub.ctx);
		stub.editor.getText = () => 'describe [image 1] source="/tmp/[image 2].png"';
		await controller.handleFollowUp();

		expect(stub.showWarning).not.toHaveBeenCalled();
		expect(stub.prompts[0]?.options?.images).toEqual([IMAGE]);
	});

	it("runs input extensions on the queued follow-up shortcut and sends the replacement", async () => {
		const redacted = { ...IMAGE, data: "REDACTED" };
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ images: [redacted] })),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], streaming: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.editor.getText = () => "look at [image 1]";
		await controller.handleFollowUp();

		expect(extensionRunner.emitInput).toHaveBeenCalledTimes(1);
		expect(stub.prompts[0]?.options?.images).toEqual([redacted]);
	});

	it("sends the replacement image with a skill command on the follow-up shortcut", async () => {
		const redacted = { ...IMAGE, data: "REDACTED" };
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ images: [redacted] })),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], streaming: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.editor.getText = () => "/skill:test-skill look at [image 1]";
		await controller.handleFollowUp();

		expect(imageBlocks(stub.customMessages[0]?.content)).toEqual([redacted]);
	});

	it("rejects an attached image for an active /btw instead of sending only its placeholder", async () => {
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], activeBtw: true });
		const controller = new InputController(stub.ctx);
		stub.editor.getText = () => "look at [image 1]";
		await controller.handleFollowUp();

		expect(stub.ctx.handleBtwFollowUp).not.toHaveBeenCalled();
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("keeps a newer draft and image when an input extension is slow on the follow-up shortcut", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("older [image 1]");
		const submitted = controller.handleFollowUp();
		const newerImage = { ...IMAGE, data: "NEWER" };
		stub.ctx.pendingImages = [...stub.ctx.pendingImages, newerImage];
		stub.ctx.editor.setText("newer draft [image 2]");
		release.resolve();
		await submitted;

		expect(stub.ctx.editor.getText()).toBe("newer draft [image 2]");
		expect(stub.ctx.pendingImages).toContainEqual(newerImage);
	});

	it("keeps a newer draft when a slow extension precedes a queued skill command", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		const submitted = controller.handleFollowUp();
		stub.ctx.editor.setText("newer draft");
		release.resolve();
		await submitted;

		expect(stub.ctx.editor.getText()).toBe("newer draft");
		expect(imageBlocks(stub.customMessages[0]?.content)).toEqual([IMAGE]);
	});

	it("still reads a placeholder in an unrelated attribute such as resource=", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.('look at resource="[image 1]"');

		expect(stub.prompts).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("does not bind a restored skill placeholder to a newer pending image", async () => {
		const stub = createContext({ skillCommands, pendingImages: [OTHER_IMAGE], realEditor: true });
		stub.ctx.compactionQueuedMessages = [{ text: "/skill:test-skill look at [image 1]", mode: "followUp" }];
		const controller = new InputController(stub.ctx);

		expect(controller.restoreLatestQueuedMessageToEditor()).toBe(1);
		expect(stub.ctx.editor.getText()).toBe("/skill:test-skill look at [image 1]");
		expect(stub.ctx.pendingImages).toEqual([]);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);

		await controller.handleFollowUp();
		expect(stub.customMessages).toHaveLength(0);
	});

	it("keeps pending images when the restored message names none", () => {
		const stub = createContext({ skillCommands, pendingImages: [OTHER_IMAGE], realEditor: true });
		stub.ctx.compactionQueuedMessages = [{ text: "plain text", mode: "followUp" }];
		const controller = new InputController(stub.ctx);

		controller.restoreLatestQueuedMessageToEditor();
		expect(stub.ctx.pendingImages).toEqual([OTHER_IMAGE]);
		expect(stub.showWarning).not.toHaveBeenCalled();
	});

	it("keeps the composer when the same placeholder is retyped over a swapped image during a slow extension", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("look at [image 1]");
		const submitted = controller.handleFollowUp();
		stub.ctx.pendingImages = [OTHER_IMAGE];
		stub.ctx.editor.setText("look at [image 1]");
		release.resolve();
		await submitted;

		expect(stub.ctx.editor.getText()).toBe("look at [image 1]");
		expect(stub.ctx.pendingImages).toEqual([OTHER_IMAGE]);
	});

	it("keeps the composer when the skill path runs after a swapped image during a slow extension", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		const submitted = controller.handleFollowUp();
		stub.ctx.pendingImages = [OTHER_IMAGE];
		release.resolve();
		await submitted;

		expect(stub.ctx.editor.getText()).toBe("/skill:test-skill look at [image 1]");
		expect(stub.ctx.pendingImages).toEqual([OTHER_IMAGE]);
	});

	it("queues the extension-rewritten text when Alt+Enter runs during compaction", async () => {
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ text: "rewritten by extension" })),
		};
		const stub = createContext({ skillCommands, pendingImages: [], compacting: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.editor.getText = () => "original";
		await controller.handleFollowUp();

		expect(extensionRunner.emitInput).toHaveBeenCalledTimes(1);
		expect(stub.ctx.queueCompactionMessage).toHaveBeenCalledTimes(1);
		const queueCall = (stub.ctx.queueCompactionMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
		expect(queueCall?.[0]).toBe("rewritten by extension");
	});

	it("does not queue input an extension handled when Alt+Enter runs during compaction", async () => {
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ handled: true })),
		};
		const stub = createContext({ skillCommands, pendingImages: [], compacting: true, extensionRunner });
		stub.ctx.addMessageToChat = vi.fn();
		const controller = new InputController(stub.ctx);
		stub.editor.getText = () => "original";
		await controller.handleFollowUp();

		expect(stub.ctx.queueCompactionMessage).not.toHaveBeenCalled();
	});

	it("keeps an image-bearing draft when compaction starts during a slow input extension", async () => {
		const release = Promise.withResolvers<void>();
		let stub: ReturnType<typeof createContext> | undefined;
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				(stub?.ctx.session as unknown as { isCompacting: boolean }).isCompacting = true;
				return {};
			}),
		};
		stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		const submitted = controller.handleFollowUp();
		release.resolve();
		await submitted;

		expect(stub.ctx.queueCompactionMessage).not.toHaveBeenCalled();
		expect(stub.ctx.editor.getText()).toBe("/skill:test-skill look at [image 1]");
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
		expect(stub.ctx.showStatus).toHaveBeenCalledWith(
			"Compaction in progress. Retry after it completes to send images.",
		);
	});

	it("still queues a text-only draft when compaction starts during a slow input extension", async () => {
		const release = Promise.withResolvers<void>();
		let stub: ReturnType<typeof createContext> | undefined;
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				(stub?.ctx.session as unknown as { isCompacting: boolean }).isCompacting = true;
				return {};
			}),
		};
		stub = createContext({ skillCommands, pendingImages: [], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("plain follow-up");
		const submitted = controller.handleFollowUp();
		release.resolve();
		await submitted;

		expect(stub.ctx.queueCompactionMessage).toHaveBeenCalledTimes(1);
	});

	it("sends the image an input extension filtered in place, not the original", async () => {
		const redacted = { type: "image" as const, data: "REDACTED", mimeType: "image/png" };
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			// Mirrors the runner: the handler mutates the event array and returns it, so no result is reported.
			emitInput: vi.fn(async (_text: string, images: PendingImages | undefined) => {
				if (images) images[0] = redacted;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], extensionRunner });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("/skill:test-skill look at [image 1]");

		expect(stub.customMessages.flatMap(message => imageBlocks(message.content))).toEqual([redacted]);
	});

	it("sends the in-place filtered image on the Alt+Enter skill path too", async () => {
		const redacted = { type: "image" as const, data: "REDACTED", mimeType: "image/png" };
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (_text: string, images: PendingImages | undefined) => {
				if (images) images[0] = redacted;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		await controller.handleFollowUp();

		expect(stub.customMessages.flatMap(message => imageBlocks(message.content))).toEqual([redacted]);
	});

	it("rejects the submission when an extension removes an image in place instead of leaking another", async () => {
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (_text: string, images: PendingImages | undefined) => {
				images?.splice(0, 1);
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE, OTHER_IMAGE], extensionRunner });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("/skill:test-skill compare [image 1] and [image 2]");

		const sent = stub.customMessages.flatMap(message => imageBlocks(message.content));
		expect(sent).not.toContainEqual(IMAGE);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(stub.customMessages).toHaveLength(0);
	});

	it("does not send a second copy when Enter submits the draft an Alt+Enter is still preparing", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("send me once");
		const followUp = controller.handleFollowUp();
		// Enter: the editor empties its buffer, then calls onSubmit with the same text.
		stub.ctx.editor.setText("");
		await stub.editor.onSubmit?.("send me once");
		release.resolve();
		await followUp;

		expect(stub.prompts).toHaveLength(1);
		expect(extensionRunner.emitInput).toHaveBeenCalledTimes(1);
	});

	it("does not dispatch a skill twice when Enter submits the draft Alt+Enter is preparing", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		const followUp = controller.handleFollowUp();
		stub.ctx.editor.setText("");
		await stub.editor.onSubmit?.("/skill:test-skill look at [image 1]");
		release.resolve();
		await followUp;

		expect(stub.customMessages).toHaveLength(1);
	});

	it("still submits a different draft typed while Alt+Enter is preparing the first", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "first") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("first");
		const followUp = controller.handleFollowUp();
		stub.ctx.editor.setText("");
		// Submissions are preprocessed in order, so the second waits for the first's extension.
		const second = stub.editor.onSubmit?.("second");
		release.resolve();
		await Promise.all([followUp, second]);

		// The claim covers only the draft being prepared; a different draft is not blocked by it.
		expect(stub.prompts.map(prompt => prompt.text).sort()).toEqual(["first", "second"]);
	});

	it("rejects a second Alt+Enter while the first is still waiting on extensions", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("queued once");
		const first = controller.handleFollowUp();
		const second = controller.handleFollowUp();
		release.resolve();
		await Promise.all([first, second]);

		expect(extensionRunner.emitInput).toHaveBeenCalledTimes(1);
		expect(stub.prompts).toHaveLength(1);
	});

	it("does not deliver an Alt+Enter follow-up into the successor session after New Session", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("look at [image 1]");
		const followUp = controller.handleFollowUp();
		// Ctrl+N: the same AgentSession now identifies the successor, and the new session starts empty.
		stub.sessionId.current = "session-b";
		stub.ctx.editor.setText("");
		stub.ctx.pendingImages = [];
		release.resolve();
		await followUp;

		expect(stub.prompts).toHaveLength(0);
		expect(stub.followUps).toHaveLength(0);
		expect(stub.customMessages).toHaveLength(0);
	});

	it("does not dispatch a queued skill into the successor session after New Session", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		const followUp = controller.handleFollowUp();
		stub.sessionId.current = "session-b";
		release.resolve();
		await followUp;

		expect(stub.customMessages).toHaveLength(0);
	});

	it("does not clear the successor session's draft when a stale Alt+Enter follow-up finishes", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("old session draft");
		const followUp = controller.handleFollowUp();
		stub.sessionId.current = "session-b";
		stub.ctx.editor.setText("old session draft");
		release.resolve();
		await followUp;

		expect(stub.ctx.editor.getText()).toBe("old session draft");
		expect(stub.prompts).toHaveLength(0);
	});

	it("does not refuse the same text in the successor session while the old follow-up is still pending", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "same draft" && stub.sessionId.current === "session-a") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("same draft");
		const oldFollowUp = controller.handleFollowUp();
		// /new: the session changes while the old extension is still waiting.
		stub.sessionId.current = "session-b";
		stub.ctx.editor.setText("");
		await stub.editor.onSubmit?.("same draft");

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["same draft"]);
		expect(stub.ctx.showStatus).not.toHaveBeenCalledWith("The queued follow-up is still being prepared.");
		release.resolve();
		await oldFollowUp;
		// The stale follow-up is dropped, so the draft is sent exactly once, into the successor.
		expect(stub.prompts).toHaveLength(1);
	});

	it("does not refuse a new Alt+Enter in the successor session while the old one is still pending", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				if (stub.sessionId.current === "session-a") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("old session draft");
		const oldFollowUp = controller.handleFollowUp();
		stub.sessionId.current = "session-b";
		stub.ctx.editor.setText("new session draft");
		await controller.handleFollowUp();

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["new session draft"]);
		release.resolve();
		await oldFollowUp;
		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["new session draft"]);
	});

	it("drops an Enter skill submission whose session ended during skill preparation", async () => {
		// The 2nd getCwd call is the prompt build, after the activation await and before dispatch.
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], switchSessionOnCwdCall: 2 });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("/skill:test-skill look at [image 1]");

		expect(stub.sessionId.current).toBe("session-b");
		expect(stub.customMessages).toHaveLength(0);
	});

	it("drops an Alt+Enter skill submission whose session ended during skill preparation", async () => {
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			streaming: true,
			realEditor: true,
			switchSessionOnCwdCall: 2,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		await controller.handleFollowUp();

		expect(stub.sessionId.current).toBe("session-b");
		expect(stub.customMessages).toHaveLength(0);
	});

	it("drops an Enter submission whose session ended during the input extension", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], extensionRunner });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		const pending = stub.editor.onSubmit?.("/skill:test-skill look at [image 1]");
		stub.sessionId.current = "session-b";
		release.resolve();
		await pending;

		expect(stub.customMessages).toHaveLength(0);
	});

	it("lets a shell or eval command carry a literal [image N] when nothing is attached", async () => {
		const shell = await submit("!echo '[image 1]'", []);
		expect(shell.ctx.handleBashCommand).toHaveBeenCalledWith("echo '[image 1]'", false);
		expect(shell.showWarning).not.toHaveBeenCalled();

		const evalRun = await submit("$print('[image 1]')", []);
		expect(evalRun.ctx.handlePythonCommand).toHaveBeenCalledWith("print('[image 1]')", false);
		expect(evalRun.showWarning).not.toHaveBeenCalled();

		const prompt = await submit("is this fixed? [image 1]", []);
		expect(prompt.showWarning).toHaveBeenCalledTimes(1);
	});

	it("keeps an Alt+Enter follow-up in the composer when Esc interrupts it while an input extension is pending", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("follow up after the stream");
		const pending = controller.handleFollowUp();
		// Esc: the run is aborted while the follow-up is still outside the session queue.
		controller.restoreQueuedMessagesToEditor({ abort: true });
		release.resolve();
		await pending;

		expect(stub.prompts).toHaveLength(0);
		expect(stub.followUps).toHaveLength(0);
		expect(stub.ctx.editor.getText()).toBe("follow up after the stream");
	});

	it("still sends an Alt+Enter follow-up when no interrupt happens during the extension wait", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("follow up after the stream");
		const pending = controller.handleFollowUp();
		release.resolve();
		await pending;

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["follow up after the stream"]);
	});

	it("delivers an Enter submission after an earlier Alt+Enter follow-up still waiting on its extension", async () => {
		const releaseFirst = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "first follow-up") await releaseFirst.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("first follow-up");
		const first = controller.handleFollowUp();
		const second = stub.editor.onSubmit?.("second message");
		releaseFirst.resolve();
		await Promise.all([first, second]);

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["first follow-up", "second message"]);
	});

	it("drops an Alt+Enter follow-up whose composer draft was cleared while its extension was pending", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("draft the user then cleared");
		const pending = controller.handleFollowUp();
		// Ctrl+C clears the composer on purpose; the follow-up must not reappear afterwards.
		controller.handleCtrlC();
		release.resolve();
		await pending;

		expect(stub.prompts).toHaveLength(0);
		expect(stub.followUps).toHaveLength(0);
		expect(stub.ctx.editor.getText()).toBe("");
	});

	it("keeps the draft and warns before a handling input extension can consume an unattached placeholder", async () => {
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ handled: true })),
		};
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("inspect [image 1]");
		stub.ctx.editor.handleInput("\r");
		await Bun.sleep(20);

		expect(extensionRunner.emitInput).not.toHaveBeenCalled();
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(stub.ctx.editor.getText()).toBe("inspect [image 1]");
	});

	it("still lets a handling input extension consume a submission whose images are attached", async () => {
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => ({ handled: true })),
		};
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], extensionRunner });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.editor.onSubmit?.("inspect [image 1]");

		expect(extensionRunner.emitInput).toHaveBeenCalledTimes(1);
		expect(stub.showWarning).not.toHaveBeenCalled();
	});

	it("keeps a pending follow-up ahead of a later submission after switching A to B and back to A", async () => {
		const releaseFirst = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "first follow-up") await releaseFirst.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("first follow-up");
		const first = controller.handleFollowUp();
		// A -> B: a submission in session B takes its own slot, then the user returns to A.
		stub.sessionId.current = "session-b";
		await stub.editor.onSubmit?.("message in B");
		stub.sessionId.current = "session-a";
		const later = stub.editor.onSubmit?.("later message in A");
		releaseFirst.resolve();
		await Promise.all([first, later]);

		const inA = stub.prompts.map(prompt => prompt.text).filter(text => text !== "message in B");
		expect(inA).toEqual(["first follow-up", "later message in A"]);
	});

	it("accepts a new Alt+Enter in the same session after Ctrl+C cancelled a follow-up still waiting on its extension", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "cancelled draft") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("cancelled draft");
		const cancelled = controller.handleFollowUp();
		controller.handleCtrlC();
		stub.ctx.editor.setText("cancelled draft");
		const retry = controller.handleFollowUp();
		release.resolve();
		await Promise.all([cancelled, retry]);

		// Only the retry is delivered, once; the cancelled one is dropped.
		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["cancelled draft"]);
		expect(stub.ctx.showStatus).not.toHaveBeenCalledWith("A queued follow-up is already being prepared.");
	});

	it("accepts an Enter retry of the same draft after Esc interrupted a follow-up still waiting on its extension", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("interrupted draft");
		const interrupted = controller.handleFollowUp();
		controller.restoreQueuedMessagesToEditor({ abort: true });
		const retry = stub.editor.onSubmit?.("interrupted draft");
		release.resolve();
		await Promise.all([interrupted, retry]);

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["interrupted draft"]);
		expect(stub.ctx.showStatus).not.toHaveBeenCalledWith("The queued follow-up is still being prepared.");
	});

	it("refuses an Enter skill submission whose branch changed during skill preparation and hands the draft back", async () => {
		// The 2nd getCwd call is the prompt build, after activation and before dispatch.
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			realEditor: true,
			navigateOnCwdCall: 2,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		stub.ctx.editor.handleInput("\r");
		await Bun.sleep(30);

		expect(stub.leaf.current).toBe("leaf-2");
		expect(stub.customMessages).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(stub.ctx.editor.getText()).toBe("/skill:test-skill look at [image 1]");
	});

	it("refuses an Alt+Enter skill submission whose branch changed during skill preparation", async () => {
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			streaming: true,
			realEditor: true,
			navigateOnCwdCall: 2,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		await controller.handleFollowUp();

		expect(stub.customMessages).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("refuses an Alt+Enter follow-up whose branch changed while its input extension was pending", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("follow up on the old branch");
		const pending = controller.handleFollowUp();
		stub.navigate();
		release.resolve();
		await pending;

		expect(stub.prompts).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(stub.ctx.editor.getText()).toBe("follow up on the old branch");
	});

	it("still sends when the leaf only moved forward on the same branch during the extension wait", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "earlier question", timestamp: Date.now() });
		vi.spyOn(manager, "getSessionName").mockReturnValue("named");
		stub.ctx.sessionManager = manager;
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("follow up while the agent keeps writing");
		const pending = controller.handleFollowUp();
		// The agent appends an entry: the leaf moves forward on the same branch.
		manager.appendMessage({ role: "user", content: "agent progress", timestamp: Date.now() });
		release.resolve();
		await pending;

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["follow up while the agent keeps writing"]);
	});

	it("keeps an image-bearing skill follow-up in the composer while a shell command is running", async () => {
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], streaming: true, realEditor: true });
		(stub.ctx.session as { isBashRunning: boolean }).isBashRunning = true;
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		await controller.handleFollowUp();

		expect(stub.followUps).toHaveLength(0);
		expect(stub.customMessages).toHaveLength(0);
		expect(stub.ctx.editor.getText()).toBe("/skill:test-skill look at [image 1]");
		expect(stub.ctx.showStatus).toHaveBeenCalled();
	});

	it("still queues a plain follow-up while a shell command is running", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, realEditor: true });
		(stub.ctx.session as { isBashRunning: boolean }).isBashRunning = true;
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("a plain follow up");
		await controller.handleFollowUp();

		expect(stub.followUps.map(followUp => followUp.text)).toEqual(["a plain follow up"]);
	});

	it("keeps an initial /btw draft with an unattached placeholder instead of starting a text-only chat", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("/btw inspect [image 1]");
		await stub.ctx.editor.onSubmit?.("/btw inspect [image 1]");

		expect(stub.ctx.handleBtwCommand).not.toHaveBeenCalled();
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(stub.ctx.editor.getText()).toBe("/btw inspect [image 1]");
	});

	it("keeps an initial /btw draft and its image instead of dropping the attachment", async () => {
		const pendingImages = [IMAGE];
		const stub = createContext({ skillCommands, pendingImages, realEditor: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("/btw inspect [image 1]");
		await stub.ctx.editor.onSubmit?.("/btw inspect [image 1]");

		expect(stub.ctx.handleBtwCommand).not.toHaveBeenCalled();
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(stub.ctx.editor.getText()).toBe("/btw inspect [image 1]");
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
	});

	it("still opens /btw for a plain question", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("/btw what is this");
		await stub.ctx.editor.onSubmit?.("/btw what is this");

		expect(stub.ctx.handleBtwCommand).toHaveBeenCalledWith("what is this");
	});

	it("labels each skill image with its [image N] slot when the args reference them out of order", async () => {
		const { customMessages } = await submit("/skill:test-skill compare [image 2] to [image 1]", [IMAGE, OTHER_IMAGE]);

		const content = customMessages[0]?.content as { type: string; text?: string }[];
		const tail = content.slice(1).map(part => (part.type === "text" ? part.text : part));
		// The payload follows the reference order; each image is introduced by the label the text uses for it.
		expect(tail).toEqual(["[image 2]", OTHER_IMAGE, "[image 1]", IMAGE]);
	});

	it("refuses a missing image placeholder in a Bash-prefixed inline skill command", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("! /skill:test-skill inspect [image 1]");
		await stub.ctx.editor.onSubmit?.("! /skill:test-skill inspect [image 1]");

		expect(stub.customMessages).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("still treats a literal placeholder in a plain shell command as shell text", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], realEditor: true });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		await stub.ctx.editor.onSubmit?.("! echo [image 1]");

		expect(stub.showWarning).not.toHaveBeenCalled();
		expect(stub.ctx.handleBashCommand).toHaveBeenCalledWith("echo [image 1]", false);
	});

	it("keeps an in-flight follow-up claim when another session ran in between, so a same-draft retry is refused", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "draft in A") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("draft in A");
		const first = controller.handleFollowUp();
		// New Session: B submits its own follow-up and finishes while A's extension still waits.
		stub.sessionId.current = "session-b";
		stub.ctx.editor.setText("message in B");
		await controller.handleFollowUp();
		// Back in A with the same draft: the first submission still owns it.
		stub.sessionId.current = "session-a";
		stub.ctx.editor.setText("draft in A");
		await controller.handleFollowUp();
		release.resolve();
		await first;

		expect(stub.prompts.map(prompt => prompt.text).filter(text => text === "draft in A")).toEqual(["draft in A"]);
		expect(stub.ctx.showStatus).toHaveBeenCalledWith("A queued follow-up is already being prepared.");
	});

	it("lets /clear reach input extensions past a pending call and drops submissions queued before it", async () => {
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], extensionRunner });
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		const queued = controller.submitText("queued before clear", composer);
		// An extension may use /clear to cancel its own pending call, so /clear must not wait behind it.
		await controller.submitText("/clear", composer);
		expect(seen).toEqual(["pending answer", "/clear"]);
		release.resolve();
		await Promise.all([answer, queued]);

		// The queued submission was made on the cleared branch: it never reaches the extensions and is
		// handed back with a warning, like the one whose extension call was already running.
		expect(seen).toEqual(["pending answer", "/clear"]);
		expect(stub.prompts).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(2);
	});

	it("lets /clear: reach input extensions past a pending call, as the slash parser reads it as /clear", async () => {
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], extensionRunner });
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		await controller.submitText("/clear:", composer);
		expect(seen).toEqual(["pending answer", "/clear:"]);
		expect(stub.ctx.handleContextClearCommand).toHaveBeenCalledTimes(1);
		release.resolve();
		await answer;
	});

	it("lets /clear past a pending call in shell mode too, where the built-in still runs", async () => {
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], extensionRunner });
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		stub.ctx.isBashMode = true;
		await controller.submitText("/clear", composer);
		expect(seen).toEqual(["pending answer", "/clear"]);
		expect(stub.ctx.handleContextClearCommand).toHaveBeenCalledTimes(1);
		release.resolve();
		await answer;
	});

	it("keeps /clear with arguments in submission order, since the built-in rejects it as a prompt", async () => {
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		const withArgs = controller.submitText("/clear extra", composer);
		await Bun.sleep(0);
		expect(seen).toEqual(["pending answer"]);
		release.resolve();
		await Promise.all([answer, withArgs]);

		expect(seen).toEqual(["pending answer", "/clear extra"]);
		expect(stub.ctx.handleContextClearCommand).not.toHaveBeenCalled();
		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["pending answer", "/clear extra"]);
	});

	it("hands back input taken at the root position of a root-first transcript when /clear runs while it waits", async () => {
		// A transcript whose first entry is the user message: selecting that entry in the tree moves the
		// leaf before it, so submissions are taken at a null leaf on an empty branch.
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "root question", timestamp: Date.now() });
		manager.resetLeaf();
		// A named session skips auto-titling, which this stub session cannot serve.
		vi.spyOn(manager, "getSessionName").mockReturnValue("named");
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		stub.ctx.sessionManager = manager;
		// The context clear the session performs: a new parentless marker under the same session id.
		stub.ctx.handleContextClearCommand = vi.fn(async () => {
			manager.appendContextClearEntry();
		});
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		const queued = controller.submitText("queued before clear", composer);
		await controller.submitText("/clear", composer);
		release.resolve();
		await Promise.all([answer, queued]);

		expect(stub.ctx.handleContextClearCommand).toHaveBeenCalledTimes(1);
		expect(seen).toEqual(["pending answer", "/clear"]);
		expect(stub.prompts).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(2);
	});

	it("hands back root-position input when another session client clears the context while it waits", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "root question", timestamp: Date.now() });
		manager.resetLeaf();
		vi.spyOn(manager, "getSessionName").mockReturnValue("named");
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		stub.ctx.sessionManager = manager;
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		const queued = controller.submitText("queued before clear", composer);
		// An SDK or remote context.clear writes the same marker without going through this controller.
		manager.appendContextClearEntry();
		release.resolve();
		await Promise.all([answer, queued]);

		expect(seen).toEqual(["pending answer"]);
		expect(stub.prompts).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(2);
	});

	it("hands back root-position input when tree navigation moves to an existing branch while it waits", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "root question", timestamp: Date.now() });
		const childId = manager.appendMessage({ role: "user", content: "follow-up", timestamp: Date.now() });
		manager.resetLeaf();
		vi.spyOn(manager, "getSessionName").mockReturnValue("named");
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		stub.ctx.sessionManager = manager;
		const controller = new InputController(stub.ctx);
		const answer = controller.submitText("pending answer", { ownsComposer: false, editor: stub.ctx.editor });
		manager.branch(childId);
		release.resolve();
		await answer;

		expect(stub.prompts).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("hands back pending input when a context clear takes effect although its append reports an error", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "earlier question", timestamp: Date.now() });
		vi.spyOn(manager, "getSessionName").mockReturnValue("named");
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		stub.ctx.sessionManager = manager;
		const controller = new InputController(stub.ctx);
		const answer = controller.submitText("pending answer", { ownsComposer: false, editor: stub.ctx.editor });
		// The near-limit recovery keeps the appended entry resident and throws: the clear took effect.
		vi.spyOn(manager, "_persist").mockImplementation(() => {
			throw new SessionNearLimitAppendError({ entryBytes: 1, liveBytes: 1, capBytes: 1, entryRetained: true });
		});
		expect(() => manager.appendContextClearEntry()).toThrow(SessionNearLimitAppendError);
		expect(manager.getBranch().map(entry => entry.parentId)).toEqual([null]);
		release.resolve();
		await answer;

		expect(stub.prompts).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("hands back pending input when the same session file is reloaded onto another branch tip", async () => {
		const root = TempDir.createSync("@pi-branch-reload-");
		const manager = SessionManager.create(root.path(), root.path());
		try {
			const firstId = manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted session file");
			// Tree navigation moves the leaf in memory; the file's tip stays at "second".
			manager.branch(firstId);
			vi.spyOn(manager, "getSessionName").mockReturnValue("named");
			const release = Promise.withResolvers<void>();
			const extensionRunner = {
				hasHandlers: (event: string) => event === "input",
				getShortcuts: () => [],
				emitInput: vi.fn(async (text: string) => {
					if (text === "pending answer") await release.promise;
					return {};
				}),
			};
			const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
			stub.ctx.sessionManager = manager;
			const controller = new InputController(stub.ctx);
			const answer = controller.submitText("pending answer", { ownsComposer: false, editor: stub.ctx.editor });
			// AgentSession.reload() switches to its own file, which rebuilds the leaf from disk.
			await manager.setSessionFile(sessionFile);
			expect(manager.getLeafId()).not.toBe(firstId);
			release.resolve();
			await answer;

			expect(stub.prompts).toHaveLength(0);
			expect(stub.showWarning).toHaveBeenCalledTimes(1);
		} finally {
			await manager.close();
			root.removeSync();
		}
	});

	it("hands back input checked while an admitted context clear is still preparing its marker", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "earlier question", timestamp: Date.now() });
		vi.spyOn(manager, "getSessionName").mockReturnValue("named");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
		});
		try {
			const release = Promise.withResolvers<void>();
			const extensionRunner = {
				hasHandlers: (event: string) => event === "input",
				getShortcuts: () => [],
				emitInput: vi.fn(async (text: string) => {
					if (text === "pending answer") await release.promise;
					return {};
				}),
			};
			const stub = createContext({
				skillCommands,
				pendingImages: [],
				streaming: true,
				realEditor: true,
				extensionRunner,
			});
			stub.ctx.sessionManager = manager;
			const controller = new InputController(stub.ctx);
			const answer = controller.submitText("pending answer", { ownsComposer: true, editor: stub.ctx.editor });
			// The clear is admitted and then waits on its own preparation before it writes the marker.
			const flushGate = Promise.withResolvers<void>();
			const flush = vi.spyOn(manager, "flush").mockImplementation(() => flushGate.promise);
			const clear = session.clearContext();
			for (let attempt = 0; flush.mock.calls.length === 0 && attempt < 200; attempt++) await Bun.sleep(1);
			expect(flush).toHaveBeenCalled();
			release.resolve();
			await answer;

			expect(stub.prompts).toHaveLength(0);
			expect(stub.showWarning).toHaveBeenCalledTimes(1);
			expect(stub.ctx.editor.getText()).toBe("pending answer");
			flush.mockRestore();
			flushGate.resolve();
			await clear;
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("hands the draft and its images back when prompt ingress refuses a sent submission", async () => {
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], streaming: true, realEditor: true });
		const busy = Object.assign(new AgentBusyError("Cannot start a turn while clear-context is in progress."), {
			code: "busy",
		});
		vi.spyOn(stub.ctx.session, "prompt").mockRejectedValue(busy);
		const controller = new InputController(stub.ctx);
		await expect(
			controller.submitText("look at [image 1]", { ownsComposer: true, editor: stub.ctx.editor }),
		).rejects.toBe(busy);

		expect(stub.ctx.editor.getText()).toBe("look at [image 1]");
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
	});

	it("hands the draft back when another process holds the session, as for an ingress refusal", async () => {
		const held = new SessionHeldError("held-session-6", { surface: "terminal", pid: 4747 });
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], streaming: true, realEditor: true });
		vi.spyOn(stub.ctx.session, "prompt").mockRejectedValue(held);
		const controller = new InputController(stub.ctx);
		await expect(
			controller.submitText("look at [image 1]", { ownsComposer: true, editor: stub.ctx.editor }),
		).rejects.toBe(held);
		expect([stub.ctx.editor.getText(), stub.ctx.pendingImages]).toEqual(["look at [image 1]", [IMAGE]]);

		// A skill refused before its first message went out comes back too, with the holder sentence.
		const skill = createContext({ skillCommands, pendingImages: [], streaming: true, realEditor: true });
		vi.spyOn(skill.ctx.session, "promptCustomMessage").mockRejectedValue(held);
		await new InputController(skill.ctx).submitText("/skill:test-skill alpha", {
			ownsComposer: true,
			editor: skill.ctx.editor,
		});
		expect(skill.ctx.editor.getText()).toBe("/skill:test-skill alpha");
		expect(skill.ctx.showError).toHaveBeenCalledWith(`Failed to load skill: ${held.operatorMessage}`);
	});

	it("does not hand back a multi-skill draft once its first skill was sent", async () => {
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, realEditor: true });
		const busy = Object.assign(new AgentBusyError("Cannot submit work while auto-compaction is in progress."), {
			code: "busy",
		});
		let sent = 0;
		vi.spyOn(stub.ctx.session, "promptCustomMessage").mockImplementation(async () => {
			sent += 1;
			if (sent === 2) throw busy;
		});
		const controller = new InputController(stub.ctx);
		await controller.submitText("/skill:test-skill alpha /skill:test-skill beta", {
			ownsComposer: true,
			editor: stub.ctx.editor,
		});

		// The first skill already went out as a turn; handing the draft back would run it twice.
		expect(sent).toBe(2);
		expect(stub.ctx.editor.getText()).toBe("");
		expect(stub.ctx.showError).toHaveBeenCalledTimes(1);
	});

	it("does not make a submission after /clear wait for the pending call the clear discarded", async () => {
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		await controller.submitText("/clear", composer);
		// The cleared branch can never receive the pending call's result, so the next message on the
		// new branch must not wait for that call, which may never return.
		const fresh = controller.submitText("fresh after clear", composer);
		const outcome = await Promise.race([fresh.then(() => "sent"), Bun.sleep(200).then(() => "waiting")]);
		release.resolve();
		await Promise.all([answer, fresh]);

		expect(outcome).toBe("sent");
		expect(seen).toEqual(["pending answer", "/clear", "fresh after clear"]);
		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["fresh after clear"]);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("keeps submissions after /clear in order among themselves", async () => {
		const pending = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "pending answer") await pending.promise;
				if (text === "first after clear") await second.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		await controller.submitText("/clear", composer);
		const first = controller.submitText("first after clear", composer);
		const next = controller.submitText("second after clear", composer);
		await Bun.sleep(10);
		// The second waits for the first, which shares its branch, not for the discarded call.
		expect(seen).toEqual(["pending answer", "/clear", "first after clear"]);
		second.resolve();
		await Promise.all([first, next]);
		pending.resolve();
		await answer;

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["first after clear", "second after clear"]);
	});

	it("lets the same Alt+Enter draft be sent again after /clear discarded its pending follow-up", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "draft") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		stub.ctx.editor.setText("draft");
		const discarded = controller.handleFollowUp();
		await controller.submitText("/clear", composer);
		// The discarded follow-up is refused once its call returns; the draft sent again on the new
		// branch is the one that can still be delivered.
		stub.ctx.editor.setText("draft");
		const retry = controller.handleFollowUp();
		await Bun.sleep(10);

		expect(stub.ctx.showStatus).not.toHaveBeenCalledWith("A queued follow-up is already being prepared.");
		release.resolve();
		await Promise.all([discarded, retry]);
		// Only the retry is delivered; the discarded follow-up is refused with the branch warning.
		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["draft"]);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
	});

	it("keeps queue order for a /clear that an extension rewrites into an ordinary prompt", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "pending answer") await release.promise;
				if (text === "/clear") return { text: "rewritten prompt" };
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const first = controller.submitText("pending answer", composer);
		const rewritten = controller.submitText("/clear", composer);
		const later = controller.submitText("after the clear", composer);
		await Bun.sleep(0);
		expect(stub.prompts).toHaveLength(0);
		release.resolve();
		await Promise.all([first, rewritten, later]);

		expect(stub.ctx.handleContextClearCommand).not.toHaveBeenCalled();
		expect(stub.prompts.map(prompt => prompt.text)).toEqual([
			"pending answer",
			"rewritten prompt",
			"after the clear",
		]);
	});

	it("still sends root-position input once an earlier submission starts the branch there", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "root question", timestamp: Date.now() });
		manager.resetLeaf();
		vi.spyOn(manager, "getSessionName").mockReturnValue("named");
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				if (text === "pending answer") await release.promise;
				return {};
			}),
		};
		const stub = createContext({ skillCommands, pendingImages: [], streaming: true, extensionRunner });
		stub.ctx.sessionManager = manager;
		const controller = new InputController(stub.ctx);
		const composer = { ownsComposer: false, editor: stub.ctx.editor };
		const answer = controller.submitText("pending answer", composer);
		// The edited root message lands at the root position: a new branch, not a cleared context.
		manager.appendMessage({ role: "user", content: "edited root question", timestamp: Date.now() });
		release.resolve();
		await answer;

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["pending answer"]);
		expect(stub.showWarning).not.toHaveBeenCalled();
	});

	it("hands back a queued follow-up whose branch changed before its extension turn", async () => {
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "first message") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		const first = controller.submitText("first message", { ownsComposer: false, editor: stub.ctx.editor });
		stub.ctx.editor.setText("follow up on the old branch");
		const followUp = controller.handleFollowUp();
		stub.navigate();
		release.resolve();
		await Promise.all([first, followUp]);

		expect(seen).toEqual(["first message"]);
		expect(stub.prompts).toHaveLength(0);
		expect(stub.followUps).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(2);
		expect(stub.ctx.editor.getText()).toBe("follow up on the old branch");
	});

	it("does not run input extensions for a queued follow-up that was cancelled before its turn", async () => {
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "first draft") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("first draft");
		const first = controller.handleFollowUp();
		controller.handleCtrlC();
		stub.ctx.editor.setText("second draft");
		const second = controller.handleFollowUp();
		// The retry is cancelled too before the first call settles. A second Ctrl+C inside the
		// exit window would shut the app down, so the stub starts a fresh window.
		stub.ctx.lastSigintTime = 0;
		controller.handleCtrlC();
		release.resolve();
		await Promise.all([first, second]);

		expect(seen).toEqual(["first draft"]);
		expect(stub.prompts).toHaveLength(0);
	});

	it("runs a queued follow-up's extensions when it was not cancelled", async () => {
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				seen.push(text);
				if (text === "first draft") await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("first draft");
		const first = controller.handleFollowUp();
		controller.handleCtrlC();
		stub.ctx.editor.setText("second draft");
		const second = controller.handleFollowUp();
		release.resolve();
		await Promise.all([first, second]);

		expect(seen).toEqual(["first draft", "second draft"]);
		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["second draft"]);
	});

	it("hands the text and the image back when an Alt+Enter skill follow-up is refused after the branch changed", async () => {
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			streaming: true,
			realEditor: true,
			navigateOnCwdCall: 2,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		await controller.handleFollowUp();
		await Bun.sleep(5);

		expect(stub.customMessages).toHaveLength(0);
		expect(stub.ctx.editor.getText()).toBe("/skill:test-skill look at [image 1]");
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
	});

	it("hands the image back when an Enter skill submission is refused after the branch changed", async () => {
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, navigateOnCwdCall: 2 });
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		stub.ctx.editor.setText("/skill:test-skill look at [image 1]");
		stub.ctx.editor.handleInput("\r");
		await Bun.sleep(30);

		expect(stub.ctx.editor.getText()).toBe("/skill:test-skill look at [image 1]");
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);
	});

	it("retries an Enter skill submission with the original draft after a branch refusal, not the extension rewrite", async () => {
		const draft = "/skill:test-skill look at [image 1]";
		const extensionInputs: string[] = [];
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async (text: string) => {
				extensionInputs.push(text);
				return { text: `${text} WRAPPED` };
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [IMAGE],
			realEditor: true,
			extensionRunner,
			navigateOnCwdCall: 2,
		});
		const controller = new InputController(stub.ctx);
		controller.setupEditorSubmitHandler();
		// The real editor drops the submit promise, so capture it to await each Enter deterministically.
		const submit = stub.editor.onSubmit;
		if (!submit) throw new Error("expected an installed editor submit handler");
		let pendingSubmit: Promise<void> | undefined;
		stub.editor.onSubmit = text => {
			const submitted = submit(text);
			pendingSubmit = submitted;
			return submitted;
		};
		const pressEnter = async () => {
			pendingSubmit = undefined;
			stub.ctx.editor.handleInput("\r");
			expect(pendingSubmit).toBeDefined();
			await pendingSubmit;
		};

		stub.ctx.editor.setText(draft);
		await pressEnter();

		// The branch changed during skill preparation, so the first Enter is refused and the composer's
		// contents are handed back for resubmission. Capture them before the retry consumes them.
		const restoredDraft = stub.ctx.editor.getText();
		const restoredImages = stub.ctx.pendingImages;
		expect(stub.leaf.current).toBe("leaf-2");
		expect(stub.customMessages).toHaveLength(0);
		expect(stub.prompts).toHaveLength(0);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(String(stub.showWarning.mock.calls[0]?.[0])).toContain("branch changed");

		// The user sends the restored composer contents again now that navigation has settled.
		await pressEnter();

		// The retry preprocesses what was restored; it must be the original draft, not the extension's
		// rewrite of it, or the second pass applies the transformation twice.
		expect(extensionInputs).toEqual([draft, draft]);
		expect(restoredDraft).toBe(draft);
		expect(restoredImages).toEqual([IMAGE]);
		expect(stub.showWarning).toHaveBeenCalledTimes(1);
		expect(stub.customMessages).toHaveLength(1);
		expect(imageBlocks(stub.customMessages[0]?.content)).toEqual([IMAGE]);
		const sent = stub.customMessages[0]?.content;
		const sentText = (Array.isArray(sent) ? sent : [])
			.filter((part: { type: string }) => part.type === "text")
			.map((part: { text: string }) => part.text)
			.join("\n");
		expect(sentText).toContain("User: look at [image 1] WRAPPED");
		expect(sentText).not.toContain("WRAPPED WRAPPED");
	});

	it("does not overwrite a newer draft when a branch refusal hands the submission back", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("older draft");
		const pending = controller.handleFollowUp();
		stub.navigate();
		stub.ctx.editor.setText("newer draft");
		release.resolve();
		await pending;

		expect(stub.ctx.editor.getText()).toBe("newer draft");
	});

	it("keeps a pending follow-up when an interrupt happened in another session before the user came back", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("draft in A");
		const pending = controller.handleFollowUp();
		// The user switches to B and interrupts B's turn, then returns to A before A's extension settles.
		stub.sessionId.current = "session-b";
		controller.restoreQueuedMessagesToEditor({ abort: true });
		stub.sessionId.current = "session-a";
		release.resolve();
		await pending;

		expect(stub.prompts.map(prompt => prompt.text)).toEqual(["draft in A"]);
	});

	it("still cancels a pending follow-up when the interrupt happens in its own session", async () => {
		const release = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: (event: string) => event === "input",
			getShortcuts: () => [],
			emitInput: vi.fn(async () => {
				await release.promise;
				return {};
			}),
		};
		const stub = createContext({
			skillCommands,
			pendingImages: [],
			streaming: true,
			realEditor: true,
			extensionRunner,
		});
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText("draft in A");
		const pending = controller.handleFollowUp();
		controller.restoreQueuedMessagesToEditor({ abort: true });
		release.resolve();
		await pending;

		expect(stub.prompts).toHaveLength(0);
	});

	it("suppresses a handled input extension when the same session is interrupted, and re-runs it on an explicit retry", async () => {
		const draft = "run the local effect for [image 1]";
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let effectCount = 0;
		const extension = {
			path: "local-effect-extension",
			resolvedPath: "local-effect-extension",
			label: "local-effect-extension",
			handlers: new Map([
				[
					"input",
					[
						async () => {
							effectCount += 1;
							started.resolve();
							await release.promise;
							return { handled: true, text: "local effect completed" };
						},
					],
				],
			]),
			tools: new Map(),
			messageRenderers: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
			functionHooks: new Map(),
		};
		const extensionRunner = new ExtensionRunner(
			[extension as never],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(),
			{} as never,
		);
		const stub = createContext({ skillCommands, pendingImages: [IMAGE], realEditor: true, extensionRunner });
		const addMessageToChat = vi.fn();
		stub.ctx.addMessageToChat = addMessageToChat;
		const controller = new InputController(stub.ctx);
		stub.ctx.editor.setText(draft);

		const pending = controller.handleFollowUp();
		await started.promise;
		expect(effectCount).toBe(1);

		// The same session is interrupted while the handler is still awaiting its release.
		controller.restoreQueuedMessagesToEditor({ abort: true });
		expect(stub.ctx.session.abort).toHaveBeenCalledTimes(1);
		release.resolve();
		await pending;

		// The interrupt check runs before the handled branch, so the handled outcome is suppressed
		// even though the handler already ran once.
		expect(effectCount).toBe(1);
		expect(addMessageToChat).not.toHaveBeenCalled();
		expect(stub.customMessages).toHaveLength(0);
		expect(stub.prompts).toHaveLength(0);
		expect(stub.followUps).toHaveLength(0);
		expect(stub.ctx.showStatus).toHaveBeenCalledWith(
			"Follow-up cancelled by the interrupt. The draft is still in the editor.",
		);
		expect(stub.ctx.editor.getText()).toBe(draft);
		expect(stub.ctx.pendingImages).toEqual([IMAGE]);

		// An explicit retry after the interrupt settled runs the handler again and completes normally.
		await controller.handleFollowUp();

		expect(effectCount).toBe(2);
		expect(addMessageToChat).toHaveBeenCalledTimes(1);
		expect(addMessageToChat.mock.calls[0]?.[0]).toMatchObject({
			customType: "extension-input-result",
			content: "local effect completed",
			display: true,
		});
		expect(stub.customMessages).toHaveLength(0);
		expect(stub.prompts).toHaveLength(0);
		expect(stub.ctx.editor.getText()).toBe("");
		expect(stub.ctx.pendingImages).toEqual([]);
	});
});
