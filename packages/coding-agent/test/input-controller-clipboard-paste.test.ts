import { describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@gajae-code/ai/core";
import type { ClipboardImage } from "@gajae-code/natives";
import { InputController } from "../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import type { LoadedPastedImageBatch } from "../src/utils/pasted-image-loading";
import { formatPastedImageReference } from "../src/utils/pasted-image-path";

function createController(options: { fileUrls?: string[]; text?: string }) {
	const inserted: string[] = [];
	const showStatus = vi.fn();
	const showHookSelector = vi.fn(async (): Promise<string | undefined> => "Attach images");
	const ctx = {
		isBashMode: false,
		isPythonMode: false,
		pendingImages: [] as InteractiveModeContext["pendingImages"],
		sessionManager: { getCwd: () => "/workspace" },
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
		showStatus,
		showHookSelector,
		readMacFileUrls,
		readImage,
		readText,
		loadPastedImageBatch,
	};
}

describe("InputController Ctrl+V smart paste", () => {
	it("requires confirmation for a pasted audio path, unlike a Finder selection", async () => {
		const model = getBundledModel("openai-codex", "gpt-6.3-astra");
		const audio = "/workspace/voice.wav";
		const finder = createController({ fileUrls: [audio] });
		Object.assign(finder.ctx, { session: { model, canReadAudio: () => true } });
		await finder.controller.handleImagePaste();
		expect(finder.inserted).toEqual(["@voice.wav "]);
		expect(finder.showHookSelector).not.toHaveBeenCalled();
		const paste = createController({ text: audio });
		Object.assign(paste.ctx, { session: { model, canReadAudio: () => true } });
		paste.showHookSelector.mockResolvedValueOnce("Paste paths literally");
		await paste.controller.handleImagePaste();
		expect(paste.showHookSelector).toHaveBeenCalledTimes(1);
		expect(paste.inserted).toEqual([audio]);
		const blocked = createController({ text: audio });
		Object.assign(blocked.ctx, { session: { model, canReadAudio: () => false } });
		await blocked.controller.handleImagePaste();
		expect(blocked.showHookSelector).not.toHaveBeenCalled();
		expect(blocked.inserted).toEqual([audio]);
	});
	it.skipIf(process.platform === "win32")(
		"keeps Windows audio paths literal on POSIX instead of workspace mentions",
		async () => {
			for (const text of [String.raw`C:\Users\sam\voice.wav`, "C:/Users/sam/voice.wav"]) {
				const paste = createController({ text });
				Object.assign(paste.ctx, { session: { canReadAudio: () => true } });
				expect(await paste.controller.handleImagePaste()).toBe(true);
				expect(paste.showHookSelector).not.toHaveBeenCalled();
				expect(paste.inserted).toEqual([text]);
			}
		},
	);

	it("asks for media consent before turning pasted WebM into a mention", async () => {
		const text = '"/workspace/voice note.WEBM"';
		const paste = createController({ text });
		Object.assign(paste.ctx, { session: { canReadAudio: () => true } });
		paste.showHookSelector.mockResolvedValueOnce("Attach media");
		await paste.controller.handleImagePaste();
		expect(paste.showHookSelector).toHaveBeenCalledWith(
			expect.stringContaining("audio or video"),
			["Attach media", "Paste paths literally"],
			expect.anything(),
		);
		expect(paste.inserted).toEqual(['@"voice note.WEBM" ']);
		expect(paste.showStatus).toHaveBeenCalledWith("Added media path: voice note.WEBM", expect.anything());
		const declined = createController({ text });
		Object.assign(declined.ctx, { session: { canReadAudio: () => true } });
		declined.showHookSelector.mockResolvedValueOnce("Paste paths literally");
		await declined.controller.handleImagePaste();
		expect(declined.inserted).toEqual([text]);
	});

	it("keeps the literal WebM path when media confirmation fails", async () => {
		const text = "/workspace/clip.webm";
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
