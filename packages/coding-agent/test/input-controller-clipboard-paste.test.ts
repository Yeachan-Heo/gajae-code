import { describe, expect, it, vi } from "bun:test";

import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai/core";
import type { ClipboardImage } from "@gajae-code/natives";
import type { PasteTextContext } from "../src/modes/components/custom-editor";
import { InputController } from "../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import type { LoadedPastedImageBatch } from "../src/utils/pasted-image-loading";
import { formatPastedImageReference } from "../src/utils/pasted-image-path";

function pasteTextContext(signal = new AbortController().signal): PasteTextContext {
	return { signal, commit: commit => commit(), waitForChoice: choose => choose() };
}

function createController(options: { fileUrls?: string[]; text?: string; cwd?: string }) {
	const inserted: string[] = [];
	const showStatus = vi.fn();
	const showHookSelector = vi.fn(async (): Promise<string | undefined> => "Attach images");
	const sessionState = { sessionId: "session-1" };
	const cwd = options.cwd ?? "/workspace";
	const ctx = {
		isBashMode: false,
		isPythonMode: false,
		pendingImages: [] as InteractiveModeContext["pendingImages"],
		sessionManager: {
			getCwd: () => cwd,
			getSessionId: () => sessionState.sessionId,
		},
		settings: { get: () => false },
		editor: {
			getText: () => inserted.join(""),
			insertText: (text: string) => inserted.push(text),
		},
		ui: { requestRender: vi.fn() },
		showStatus,
		showHookSelector,
	} as unknown as InteractiveModeContext;
	const readMacFileUrls = vi.fn(async () => options.fileUrls ?? []);
	const readImage = vi.fn(async (): Promise<ClipboardImage | null> => null);
	const readText = vi.fn(async () => options.text ?? "");
	const loadPastedImageBatch = vi.fn(
		async (loadOptions: { paths: readonly string[]; sourcePolicy?: string }): Promise<LoadedPastedImageBatch> => ({
			images: loadOptions.paths.map(() => ({ type: "image", data: "x", mimeType: "image/png" })),
			loadedInputs: [],
			sourcePaths: [...loadOptions.paths],
		}),
	);
	const controller = new InputController(ctx, {
		loadPastedImageBatch,
		clipboard: { readMacFileUrls, readImage, readText },
	});
	return {
		controller,
		ctx,
		inserted,
		sessionState,
		showStatus,
		showHookSelector,
		readMacFileUrls,
		readImage,
		readText,
		loadPastedImageBatch,
	};
}

describe("InputController Ctrl+V smart paste", () => {
	it("requires confirmation for multiple pasted audio paths, unlike a Finder selection", async () => {
		const model = getBundledModel("openai-codex", "gpt-6.3-astra");
		const audio = "/workspace/voice.wav";
		const finder = createController({ fileUrls: [audio] });
		Object.assign(finder.ctx, { session: { model, canReadAudio: () => true } });
		await finder.controller.handleImagePaste();
		expect(finder.inserted).toEqual(["@voice.wav "]);
		expect(finder.showHookSelector).not.toHaveBeenCalled();
		const text = "/workspace/voice.wav /workspace/second.wav";
		const paste = createController({ text });
		Object.assign(paste.ctx, { session: { model, canReadAudio: () => true } });
		paste.showHookSelector.mockResolvedValueOnce("Paste paths literally");
		await paste.controller.handleImagePaste();
		expect(paste.showHookSelector).toHaveBeenCalledTimes(1);
		expect(paste.inserted).toEqual([text]);
		const blocked = createController({ text });
		Object.assign(blocked.ctx, { session: { model, canReadAudio: () => false } });
		await blocked.controller.handleImagePaste();
		expect(blocked.showHookSelector).not.toHaveBeenCalled();
		expect(blocked.inserted).toEqual([text]);
	});
	it.skipIf(process.platform === "win32")(
		"keeps Windows audio and video paths literal on POSIX instead of workspace mentions",
		async () => {
			for (const text of [
				String.raw`C:\Users\sam\voice.wav`,
				"C:/Users/sam/voice.wav",
				String.raw`C:\Users\sam\clip.mp4`,
				"C:/Users/sam/clip.mp4",
			]) {
				const paste = createController({ text });
				Object.assign(paste.ctx, { session: { canReadAudio: () => true, canReadVideo: () => true } });
				expect(await paste.controller.handleImagePaste()).toBe(true);
				expect(paste.showHookSelector).not.toHaveBeenCalled();
				expect(paste.inserted).toEqual([text]);
			}
		},
	);

	it("asks for media consent before turning pasted WebMs into mentions", async () => {
		const text = '"/workspace/voice note.WEBM" /workspace/take.webm';
		const paste = createController({ text });
		Object.assign(paste.ctx, { session: { canReadAudio: () => true } });
		paste.showHookSelector.mockResolvedValueOnce("Attach media");
		await paste.controller.handleImagePaste();
		expect(paste.showHookSelector).toHaveBeenCalledWith(
			expect.stringContaining("audio or video"),
			["Attach media", "Paste paths literally"],
			expect.anything(),
		);
		expect(paste.inserted).toEqual(['@"voice note.WEBM" @take.webm ']);
		expect(paste.showStatus).toHaveBeenCalledWith("Added 2 media paths", expect.anything());
		const declined = createController({ text });
		Object.assign(declined.ctx, { session: { canReadAudio: () => true } });
		declined.showHookSelector.mockResolvedValueOnce("Paste paths literally");
		await declined.controller.handleImagePaste();
		expect(declined.inserted).toEqual([text]);
	});

	it("keeps the literal WebM paths when media confirmation fails", async () => {
		const text = "/workspace/clip.webm /workspace/take.webm";
		const paste = createController({ text });
		Object.assign(paste.ctx, { session: { canReadAudio: () => true } });
		paste.showHookSelector.mockRejectedValueOnce(new Error("private details"));
		await paste.controller.handleImagePaste();
		expect(paste.inserted).toEqual([text]);
		expect(paste.showStatus).toHaveBeenCalledWith("Failed to attach pasted media");
	});

	it("uses Finder WebM URLs as media mentions instead of falling back to the generic file icon", async () => {
		const finder = createController({ fileUrls: ["/workspace/take.webm"] });
		Object.assign(finder.ctx, { session: { canReadAudio: () => true } });
		expect(await finder.controller.handleImagePaste()).toBe(true);
		expect(finder.inserted).toEqual(["@take.webm "]);
		expect(finder.showHookSelector).not.toHaveBeenCalled();
		expect(finder.readImage).not.toHaveBeenCalled();
		expect(finder.readText).not.toHaveBeenCalled();
		expect(finder.showStatus).toHaveBeenCalledWith("Added media path: take.webm", expect.anything());
	});

	it("requires media consent before turning pasted videos into mentions", async () => {
		const text = "/workspace/clip.mp4 /workspace/second.mp4";
		const paste = createController({ text });
		Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
		paste.showHookSelector.mockResolvedValueOnce("Attach media");
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.showHookSelector).toHaveBeenCalledWith(
			expect.stringMatching(/Attach 2 pasted media files\?[\s\S]*audio[\s\S]*frames/),
			["Attach media", "Paste paths literally"],
			expect.anything(),
		);
		expect(paste.inserted).toEqual(["@clip.mp4 @second.mp4 "]);
		expect(paste.showStatus).toHaveBeenCalledWith("Added 2 media paths", expect.anything());

		const declined = createController({ text });
		Object.assign(declined.ctx, { session: { canReadVideo: () => true } });
		declined.showHookSelector.mockResolvedValueOnce("Paste paths literally");
		expect(await declined.controller.handleImagePaste()).toBe(true);
		expect(declined.inserted).toEqual([text]);
	});

	it("keeps pasted video paths literal without video read permission", async () => {
		for (const session of [{ canReadAudio: () => true }, { canReadVideo: () => false }, {}]) {
			const text = "/workspace/clip.mp4 /workspace/second.mp4";
			const paste = createController({ text });
			Object.assign(paste.ctx, { session });
			expect(await paste.controller.handleImagePaste()).toBe(true);
			expect(paste.showHookSelector).not.toHaveBeenCalled();
			expect(paste.inserted).toEqual([text]);
			expect(paste.showStatus).not.toHaveBeenCalled();
		}
	});

	it("keeps pasted audio literal without audio permission even when video is readable", async () => {
		const text = "/workspace/voice.wav /workspace/second.wav";
		const paste = createController({ text });
		Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.showHookSelector).not.toHaveBeenCalled();
		expect(paste.inserted).toEqual([text]);
	});

	it("accepts WebM when either audio or video reads are available", async () => {
		for (const session of [{ canReadAudio: () => true }, { canReadVideo: () => true }]) {
			const text = "/workspace/take.webm /workspace/second.webm";
			const paste = createController({ text });
			Object.assign(paste.ctx, { session });
			paste.showHookSelector.mockResolvedValueOnce("Attach media");
			expect(await paste.controller.handleImagePaste()).toBe(true);
			expect(paste.inserted).toEqual(["@take.webm @second.webm "]);
		}
		const blocked = createController({ text: "/workspace/take.webm /workspace/second.webm" });
		Object.assign(blocked.ctx, { session: { canReadAudio: () => false, canReadVideo: () => false } });
		expect(await blocked.controller.handleImagePaste()).toBe(true);
		expect(blocked.showHookSelector).not.toHaveBeenCalled();
		expect(blocked.inserted).toEqual(["/workspace/take.webm /workspace/second.webm"]);
	});

	it("uses Finder video URLs as media mentions only with video permission", async () => {
		const allowed = createController({ fileUrls: ["/workspace/take.mp4"] });
		Object.assign(allowed.ctx, { session: { canReadVideo: () => true } });
		expect(await allowed.controller.handleImagePaste()).toBe(true);
		expect(allowed.inserted).toEqual(["@take.mp4 "]);
		expect(allowed.showHookSelector).not.toHaveBeenCalled();
		expect(allowed.showStatus).toHaveBeenCalledWith("Added media path: take.mp4", expect.anything());

		const denied = createController({ fileUrls: ["/workspace/take.mp4"] });
		Object.assign(denied.ctx, { session: { canReadAudio: () => true } });
		expect(await denied.controller.handleImagePaste()).toBe(true);
		expect(denied.inserted).toEqual(["/workspace/take.mp4"]);
		expect(denied.showStatus).not.toHaveBeenCalled();
	});

	it("does not paste Finder media paths that would mention another file", async () => {
		for (const file of ["/workspace/clip @.env take.mp4", '/workspace/clip @".env" take.wav']) {
			const paste = createController({ fileUrls: [file] });
			Object.assign(paste.ctx, { session: { canReadAudio: () => true, canReadVideo: () => true } });
			expect(await paste.controller.handleImagePaste()).toBe(true);
			expect(paste.inserted).toEqual([]);
			expect(paste.showStatus).toHaveBeenCalledWith(expect.stringContaining("Path not pasted"));
		}
		const plain = createController({ fileUrls: ["/workspace/voice@home.mp4"] });
		Object.assign(plain.ctx, { session: { canReadVideo: () => true } });
		expect(await plain.controller.handleImagePaste()).toBe(true);
		expect(plain.inserted).toEqual(["/workspace/voice@home.mp4"]);
	});

	it("quotes workspace video paths with spaces after confirmation", async () => {
		const text = '"/workspace/clip name.mp4" /workspace/second.mp4';
		const paste = createController({ text });
		Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
		paste.showHookSelector.mockResolvedValueOnce("Attach media");
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.inserted).toEqual(['@"clip name.mp4" @second.mp4 ']);
	});

	it("keeps video paths literal when mention formatting falls back", async () => {
		for (const text of [
			"/outside/clip.mp4 /workspace/second.mp4",
			"/workspace/voice@home.mp4 /workspace/second.mp4",
		]) {
			const paste = createController({ text });
			Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
			expect(await paste.controller.handleImagePaste()).toBe(true);
			expect(paste.showHookSelector).not.toHaveBeenCalled();
			expect(paste.inserted).toEqual([text]);
		}
	});

	it("attaches mixed Finder images and video mentions together", async () => {
		const image = "/workspace/scene.png";
		const paste = createController({ fileUrls: [image, "/workspace/clip.mp4", "/workspace/take.mov"] });
		Object.assign(paste.ctx, { session: { canReadAudio: () => true, canReadVideo: () => true } });
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.ctx.pendingImages).toHaveLength(1);
		expect(paste.inserted).toEqual([`${formatPastedImageReference("[image 1]", image)} @clip.mp4 @take.mov `]);
		expect(paste.showHookSelector).not.toHaveBeenCalled();
	});

	it("reports omitted Finder video when video permission is absent or revoked during image loading", async () => {
		const image = "/workspace/scene.png";
		const denied = createController({ fileUrls: [image, "/workspace/clip.mp4"] });
		Object.assign(denied.ctx, { session: { canReadAudio: () => true } });
		expect(await denied.controller.handleImagePaste()).toBe(true);
		expect(denied.inserted).toEqual([`${formatPastedImageReference("[image 1]", image)} `]);
		expect(denied.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("Media not attached: 1"),
			expect.anything(),
		);

		const revoked = createController({ fileUrls: [image, "/workspace/clip.mp4"] });
		let canVideo = true;
		Object.assign(revoked.ctx, { session: { canReadVideo: () => canVideo } });
		revoked.loadPastedImageBatch.mockImplementationOnce(async () => {
			canVideo = false;
			return {
				images: [{ type: "image", data: "x", mimeType: "image/png" }],
				loadedInputs: [],
				sourcePaths: [image],
			};
		});
		expect(await revoked.controller.handleImagePaste()).toBe(true);
		expect(revoked.inserted).toEqual([`${formatPastedImageReference("[image 1]", image)} `]);
		expect(revoked.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("Media not attached: 1"),
			expect.anything(),
		);
	});

	it("rechecks audio and video Finder mentions independently at commit", async () => {
		const image = "/workspace/scene.png";
		const paste = createController({ fileUrls: [image, "/workspace/voice.wav", "/workspace/clip.mp4"] });
		let canVideo = true;
		Object.assign(paste.ctx, { session: { canReadAudio: () => true, canReadVideo: () => canVideo } });
		paste.loadPastedImageBatch.mockImplementationOnce(async () => {
			canVideo = false;
			return {
				images: [{ type: "image", data: "x", mimeType: "image/png" }],
				loadedInputs: [],
				sourcePaths: [image],
			};
		});
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.inserted).toEqual([`${formatPastedImageReference("[image 1]", image)} @voice.wav `]);
		expect(paste.showStatus).toHaveBeenCalledWith(expect.stringContaining("Added media paths: 1"), expect.anything());
		expect(paste.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("Media not attached: 1"),
			expect.anything(),
		);
	});

	it("discards Finder results when the paste owner changes before lookup completes", async () => {
		for (const files of [["/workspace/clip.mp4"], ["/workspace/clip.mp4", "/workspace/image.png"]]) {
			const paste = createController({});
			Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
			const selection = Promise.withResolvers<string[]>();
			paste.readMacFileUrls.mockReturnValueOnce(selection.promise);
			const pending = paste.controller.handleImagePaste();
			paste.sessionState.sessionId = "session-2";
			selection.resolve(files);
			expect(await pending).toBe(false);
			expect(paste.loadPastedImageBatch).not.toHaveBeenCalled();
			expect(paste.inserted).toEqual([]);
			expect(paste.ctx.pendingImages).toHaveLength(0);
		}
	});

	it("does not attach Finder media after the session changes during image loading", async () => {
		const image = "/workspace/scene.png";
		const paste = createController({ fileUrls: [image, "/workspace/clip.mp4"] });
		Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
		paste.loadPastedImageBatch.mockImplementationOnce(async () => {
			paste.sessionState.sessionId = "session-2";
			return {
				images: [{ type: "image", data: "x", mimeType: "image/png" }],
				loadedInputs: [],
				sourcePaths: [image],
			};
		});
		expect(await paste.controller.handleImagePaste()).toBe(false);
		expect(paste.inserted).toEqual([]);
		expect(paste.ctx.pendingImages).toHaveLength(0);
	});

	it("does not commit pasted media after the session changes during confirmation", async () => {
		const text = "/workspace/clip.mp4 /workspace/second.mp4";
		const paste = createController({ text });
		Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
		paste.showHookSelector.mockImplementationOnce(async () => {
			paste.sessionState.sessionId = "session-2";
			return "Attach media";
		});
		expect(await paste.controller.handleImagePaste()).toBe(false);
		expect(paste.inserted).toEqual([]);
		expect(paste.showStatus).not.toHaveBeenCalled();
	});

	it("confirms mixed audio and video terminal paths as media only when both are permitted", async () => {
		const text = "/workspace/voice.wav /workspace/clip.mp4";
		const allowed = createController({ text });
		Object.assign(allowed.ctx, { session: { canReadAudio: () => true, canReadVideo: () => true } });
		allowed.showHookSelector.mockResolvedValueOnce("Attach media");
		expect(await allowed.controller.handleImagePaste()).toBe(true);
		expect(allowed.showHookSelector).toHaveBeenCalledWith(
			expect.stringContaining("Attach 2 pasted media files?"),
			["Attach media", "Paste paths literally"],
			expect.anything(),
		);
		expect(allowed.inserted).toEqual(["@voice.wav @clip.mp4 "]);
		expect(allowed.showStatus).toHaveBeenCalledWith("Added 2 media paths", expect.anything());

		const partial = createController({ text });
		Object.assign(partial.ctx, { session: { canReadAudio: () => true } });
		expect(await partial.controller.handleImagePaste()).toBe(true);
		expect(partial.showHookSelector).not.toHaveBeenCalled();
		expect(partial.inserted).toEqual([text]);
	});

	it("respects images.blockImages for pasted video", async () => {
		const text = "/workspace/clip.mp4 /workspace/second.mp4";
		const paste = createController({ text });
		Object.assign(paste.ctx, {
			session: { canReadVideo: () => true },
			settings: { get: (key: string) => key === "images.blockImages" },
		});
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.showHookSelector).not.toHaveBeenCalled();
		expect(paste.inserted).toEqual([text]);
	});

	it("leaves a single regular media path literal without confirmation", async () => {
		const texts = [
			"/workspace/voice.wav",
			"/workspace/clip.mp4",
			"/workspace/take.webm",
			`'/workspace/.ovis/mixed-20261228-154938-a90a57fd.mp4' `,
		];
		for (const text of texts) {
			const paste = createController({ text });
			Object.assign(paste.ctx, { session: { canReadAudio: () => true, canReadVideo: () => true } });
			expect(await paste.controller.handleImagePaste()).toBe(true);
			expect(paste.showHookSelector).not.toHaveBeenCalled();
			expect(paste.showStatus).not.toHaveBeenCalled();
			expect(paste.inserted).toEqual([text]);

			const terminal = createController({});
			Object.assign(terminal.ctx, { session: { canReadAudio: () => true, canReadVideo: () => true } });
			expect(await terminal.controller.handleTextPaste(text, pasteTextContext())).toBe(false);
			expect(terminal.showHookSelector).not.toHaveBeenCalled();
			expect(terminal.showStatus).not.toHaveBeenCalled();
			expect(terminal.inserted).toEqual([]);
		}
	});

	it("auto-mentions a single clipboard-temp media path in the workspace under os.tmpdir", async () => {
		const cwd = path.join(os.tmpdir(), "workspace");
		const cases = [
			{ file: "clipboard-2026-12-29-123456-abcd.mp4", session: { canReadVideo: () => true }, kind: "media" },
			{ file: "clipboard-2026-12-29-123456-abcd.wav", session: { canReadAudio: () => true }, kind: "audio" },
			{ file: "clipboard-2026-12-29-123456-abcd.webm", session: { canReadVideo: () => true }, kind: "media" },
		];
		for (const { file, session, kind } of cases) {
			const mediaPath = path.join(cwd, file);
			const mention = `@${file} `;
			const paste = createController({ text: mediaPath, cwd });
			Object.assign(paste.ctx, { session });
			expect(await paste.controller.handleImagePaste()).toBe(true);
			expect(paste.showHookSelector).not.toHaveBeenCalled();
			expect(paste.inserted).toEqual([mention]);
			expect(paste.showStatus).toHaveBeenCalledWith(`Added ${kind} path: ${file}`, { dim: true });

			const terminal = createController({ cwd });
			Object.assign(terminal.ctx, { session });
			expect(await terminal.controller.handleTextPaste(mediaPath, pasteTextContext())).toBe(true);
			expect(terminal.showHookSelector).not.toHaveBeenCalled();
			expect(terminal.inserted).toEqual([mention]);
			expect(terminal.showStatus).toHaveBeenCalledWith(`Added ${kind} path: ${file}`, { dim: true });
		}
	});

	it("auto-mentions a clipboard-temp media path in a workspace subdirectory", async () => {
		const cwd = path.join(os.tmpdir(), "workspace");
		const relative = path.join("nested", "clipboard-2026-12-29-123456-abcd.mp4");
		const mediaPath = path.join(cwd, relative);
		const mention = `@${relative.split(path.sep).join("/")} `;
		const paste = createController({ text: mediaPath, cwd });
		Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.showHookSelector).not.toHaveBeenCalled();
		expect(paste.inserted).toEqual([mention]);
	});

	it("keeps clipboard-temp-named media literal outside the workspace or os.tmpdir", async () => {
		const cwd = path.join(os.tmpdir(), "workspace");
		const cases = [
			{ cwd, text: path.join(os.tmpdir(), "clipboard-2026-12-29-123456-abcd.mp4") },
			{ cwd: "/workspace", text: "/workspace/clipboard-2026-12-29-123456-abcd.mp4" },
			{ cwd, text: path.join(cwd, "plain.mp4") },
		];
		for (const { cwd: workspace, text } of cases) {
			const paste = createController({ text, cwd: workspace });
			Object.assign(paste.ctx, { session: { canReadVideo: () => true } });
			expect(await paste.controller.handleImagePaste()).toBe(true);
			expect(paste.showHookSelector).not.toHaveBeenCalled();
			expect(paste.showStatus).not.toHaveBeenCalled();
			expect(paste.inserted).toEqual([text]);

			const terminal = createController({ cwd: workspace });
			Object.assign(terminal.ctx, { session: { canReadVideo: () => true } });
			expect(await terminal.controller.handleTextPaste(text, pasteTextContext())).toBe(false);
			expect(terminal.showHookSelector).not.toHaveBeenCalled();
			expect(terminal.showStatus).not.toHaveBeenCalled();
			expect(terminal.inserted).toEqual([]);
		}
	});

	it("keeps a clipboard-temp media path literal without permission or when images are blocked", async () => {
		const cwd = path.join(os.tmpdir(), "workspace");
		const mediaPath = path.join(cwd, "clipboard-2026-12-29-123456-abcd.mp4");
		const cases = [
			{ session: { canReadAudio: () => true }, settings: undefined },
			{ session: { canReadVideo: () => false }, settings: undefined },
			{ session: { canReadVideo: () => true }, settings: { get: (key: string) => key === "images.blockImages" } },
		];
		for (const { session, settings } of cases) {
			const paste = createController({ text: mediaPath, cwd });
			Object.assign(paste.ctx, { session });
			if (settings) Object.assign(paste.ctx, { settings });
			expect(await paste.controller.handleImagePaste()).toBe(true);
			expect(paste.showHookSelector).not.toHaveBeenCalled();
			expect(paste.showStatus).not.toHaveBeenCalled();
			expect(paste.inserted).toEqual([mediaPath]);

			const terminal = createController({ cwd });
			Object.assign(terminal.ctx, { session });
			if (settings) Object.assign(terminal.ctx, { settings });
			expect(await terminal.controller.handleTextPaste(mediaPath, pasteTextContext())).toBe(false);
			expect(terminal.showHookSelector).not.toHaveBeenCalled();
			expect(terminal.showStatus).not.toHaveBeenCalled();
			expect(terminal.inserted).toEqual([]);
		}
	});

	it("still requires confirmation for multiple clipboard-temp media paths", async () => {
		const cwd = path.join(os.tmpdir(), "workspace");
		const first = path.join(cwd, "clipboard-2026-12-29-123456-abcd.mp4");
		const second = path.join(cwd, "clipboard-2026-12-29-123456-abce.wav");
		const text = `${first} ${second}`;
		const paste = createController({ text, cwd });
		Object.assign(paste.ctx, { session: { canReadAudio: () => true, canReadVideo: () => true } });
		paste.showHookSelector.mockResolvedValueOnce("Attach media");
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.showHookSelector).toHaveBeenCalledWith(
			expect.stringContaining("Attach 2 pasted media files?"),
			["Attach media", "Paste paths literally"],
			expect.anything(),
		);
		expect(paste.inserted).toEqual(["@clipboard-2026-12-29-123456-abcd.mp4 @clipboard-2026-12-29-123456-abce.wav "]);
		expect(paste.showStatus).toHaveBeenCalledWith("Added 2 media paths", expect.anything());

		const terminal = createController({ cwd });
		Object.assign(terminal.ctx, { session: { canReadAudio: () => true, canReadVideo: () => true } });
		terminal.showHookSelector.mockResolvedValueOnce("Attach media");
		expect(await terminal.controller.handleTextPaste(text, pasteTextContext())).toBe(true);
		expect(terminal.showHookSelector).toHaveBeenCalledWith(
			expect.stringContaining("Attach 2 pasted media files?"),
			["Attach media", "Paste paths literally"],
			expect.anything(),
		);
		expect(terminal.inserted).toEqual([
			"@clipboard-2026-12-29-123456-abcd.mp4 @clipboard-2026-12-29-123456-abce.wav ",
		]);
	});

	it("inserts clipboard text when the clipboard holds no image", async () => {
		const { controller, inserted, showStatus } = createController({ text: "just some text" });

		expect(await controller.handleImagePaste()).toBe(true);

		expect(inserted).toEqual(["just some text"]);
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("reports an empty clipboard", async () => {
		const { controller, inserted, showStatus } = createController({});

		expect(await controller.handleImagePaste()).toBe(false);

		expect(inserted).toEqual([]);
		expect(showStatus).toHaveBeenCalledWith("Clipboard is empty");
	});

	it("attaches Finder-copied image files before reading the bitmap", async () => {
		const { controller, ctx, inserted, readImage, readText, loadPastedImageBatch, showHookSelector } =
			createController({
				fileUrls: ["/Users/me/Pictures/a b.png", "/Users/me/Documents/notes.txt"],
			});

		expect(await controller.handleImagePaste()).toBe(true);

		expect(loadPastedImageBatch).toHaveBeenCalledTimes(1);
		expect(loadPastedImageBatch.mock.calls[0]?.[0].paths).toEqual(["/Users/me/Pictures/a b.png"]);
		// Copying the file and pressing the image-paste key is already an explicit choice.
		expect(showHookSelector).not.toHaveBeenCalled();
		expect(loadPastedImageBatch.mock.calls[0]?.[0].sourcePolicy).toBe("confirmed");
		expect(readImage).not.toHaveBeenCalled();
		expect(readText).not.toHaveBeenCalled();
		expect(ctx.pendingImages).toHaveLength(1);
		expect(inserted).toEqual([`${formatPastedImageReference("[image 1]", "/Users/me/Pictures/a b.png")} `]);
	});

	it("commits Finder images and audio mentions together without reading the icon or clipboard text", async () => {
		const image = "/workspace/scene.png";
		const paste = createController({ fileUrls: ["/workspace/voice note.wav", image, "/workspace/b.mp3"] });
		Object.assign(paste.ctx, { session: { canReadAudio: () => true } });
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.ctx.pendingImages).toHaveLength(1);
		expect(paste.inserted).toEqual([`${formatPastedImageReference("[image 1]", image)} @"voice note.wav" @b.mp3 `]);
		expect(paste.showHookSelector).not.toHaveBeenCalled();
		expect(paste.readImage).not.toHaveBeenCalled();
		expect(paste.readText).not.toHaveBeenCalled();
	});

	it("reports omitted audio when a mixed Finder image fails to load", async () => {
		const paste = createController({ fileUrls: ["/workspace/broken.png", "/workspace/voice.wav"] });
		Object.assign(paste.ctx, { session: { canReadAudio: () => true } });
		paste.loadPastedImageBatch.mockRejectedValueOnce(new Error("private details"));
		expect(await paste.controller.handleImagePaste()).toBe(false);
		expect(paste.inserted).toEqual([]);
		expect(paste.ctx.pendingImages).toHaveLength(0);
		expect(paste.showStatus).toHaveBeenCalledWith("Failed to attach pasted image · Audio not attached: 1");
	});

	it("keeps valid Finder mentions without inserting out-of-workspace paths", async () => {
		const image = "/workspace/scene.png";
		const paste = createController({ fileUrls: [image, "/workspace/voice.wav", "/other/secret.wav"] });
		Object.assign(paste.ctx, { session: { canReadAudio: () => true } });
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.inserted).toEqual([`${formatPastedImageReference("[image 1]", image)} @voice.wav `]);
		expect(paste.showStatus).toHaveBeenCalledWith(expect.stringContaining("Audio not attached: 1"), { dim: false });
	});

	it("does not attach audio after eligibility changes during Finder image loading", async () => {
		const image = "/workspace/scene.png";
		const paste = createController({ fileUrls: [image, "/workspace/voice.wav"] });
		let enabled = true;
		Object.assign(paste.ctx, { session: { canReadAudio: () => enabled } });
		paste.loadPastedImageBatch.mockImplementationOnce(async () => {
			enabled = false;
			return {
				images: [{ type: "image", data: "x", mimeType: "image/png" }],
				loadedInputs: [],
				sourcePaths: [image],
			};
		});
		expect(await paste.controller.handleImagePaste()).toBe(true);
		expect(paste.inserted).toEqual([`${formatPastedImageReference("[image 1]", image)} `]);
		expect(paste.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("Audio not attached: 1"),
			expect.anything(),
		);
	});

	it("falls through to clipboard text when the pasteboard files are not images", async () => {
		const { controller, inserted, loadPastedImageBatch } = createController({
			fileUrls: ["/Users/me/Documents/notes.txt"],
			text: "plain",
		});

		expect(await controller.handleImagePaste()).toBe(true);

		expect(loadPastedImageBatch).not.toHaveBeenCalled();
		expect(inserted).toEqual(["plain"]);
	});
});
