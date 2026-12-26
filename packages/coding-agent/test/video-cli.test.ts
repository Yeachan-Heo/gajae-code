import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ImageContent, VideoReferenceContent } from "@gajae-code/ai/core";
import type { Args } from "../src/cli/args";
import { processFileArguments } from "../src/cli/file-processor";
import { buildInitialMessage } from "../src/cli/initial-message";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-video-cli-"));
	tempDirs.push(dir);
	return dir;
}

function createArgs(messages: string[] = []): Args {
	return { messages: [...messages], fileArgs: [] } as unknown as Args;
}

const videoBytes = () => new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
const pngBytes = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nS8AAAAASUVORK5CYII="),
	c => c.charCodeAt(0),
);

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("CLI video @file processing", () => {
	it("attaches a reference and placeholder text without reading video bytes as text", async () => {
		const cwd = await createTempDir();
		const videoPath = path.join(cwd, "clip.mp4");
		await Bun.write(videoPath, videoBytes());

		const result = await processFileArguments([videoPath]);

		expect(result.videos).toHaveLength(1);
		expect(result.videos[0]).toMatchObject({
			type: "video",
			mimeType: "video/mp4",
			sourcePath: await fs.realpath(videoPath),
		});
		expect(result.text).toContain("clip.mp4");
		expect(result.text).not.toContain(cwd);
		expect(result.text).toContain("(video, video/mp4");
		expect(result.text).not.toContain("\u0000");
		expect(result.images).toEqual([]);
	});

	it("allows explicit video paths outside the workspace", async () => {
		const outside = await createTempDir();
		const videoPath = path.join(outside, "outside.mov");
		await Bun.write(videoPath, videoBytes());

		const result = await processFileArguments([videoPath]);

		expect(result.videos).toHaveLength(1);
		expect(result.videos[0]?.mimeType).toBe("video/quicktime");
	});

	it("handles mixed text, image, and video inputs", async () => {
		const cwd = await createTempDir();
		const textPath = path.join(cwd, "notes.txt");
		const imagePath = path.join(cwd, "pixel.png");
		const videoPath = path.join(cwd, "clip.webm");
		await Bun.write(textPath, "hello notes");
		await Bun.write(imagePath, pngBytes);
		await Bun.write(videoPath, videoBytes());

		const result = await processFileArguments([textPath, imagePath, videoPath], { autoResizeImages: false });

		expect(result.text).toContain("hello notes");
		expect(result.images).toHaveLength(1);
		expect(result.videos).toHaveLength(1);
		expect(result.videos[0]?.mimeType).toBe("video/webm");
	});

	it("keeps placeholder text without attaching a reference for an unsupported video", async () => {
		const cwd = await createTempDir();
		const fakePath = path.join(cwd, "dir.mp4");
		await fs.mkdir(fakePath);

		const result = await processFileArguments([fakePath]);

		expect(result.videos).toEqual([]);
		expect(result.text).toContain("(video not attached:");
	});
});

describe("buildInitialMessage with videos", () => {
	const video: VideoReferenceContent = {
		type: "video",
		videoId: "video-1",
		mimeType: "video/mp4",
		sourcePath: "/tmp/clip.mp4",
	};
	const image: ImageContent = { type: "image", data: "abc", mimeType: "image/png" };

	it("carries videos alongside images and text", () => {
		const parsed = createArgs(["prompt", "next"]);
		const result = buildInitialMessage({
			parsed,
			fileText: '<file name="/tmp/clip.mp4">(video, video/mp4, 12 B)</file>\n',
			fileImages: [image],
			fileVideos: [video],
		});

		expect(result.initialMessage).toContain("/tmp/clip.mp4");
		expect(result.initialImages).toEqual([image]);
		expect(result.initialVideos).toEqual([video]);
		expect(parsed.messages).toEqual(["next"]);
	});

	it("does not drop a video-only initial message", () => {
		const parsed = createArgs([]);
		const result = buildInitialMessage({ parsed, fileVideos: [video] });

		expect(result.initialMessage).toBe("");
		expect(result.initialVideos).toEqual([video]);
		expect(result.initialImages).toBeUndefined();
	});

	it("leaves plain prompts untouched without files", () => {
		const parsed = createArgs(["first"]);
		const result = buildInitialMessage({ parsed });

		expect(result.initialMessage).toBeUndefined();
		expect(result.initialVideos).toBeUndefined();
		expect(parsed.messages).toEqual(["first"]);
	});
});
