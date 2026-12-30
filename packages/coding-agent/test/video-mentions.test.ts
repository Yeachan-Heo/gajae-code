import { afterEach, describe, expect, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import type { VideoReferenceContent } from "@gajae-code/ai/core";
import { pruneStaleFileMentions } from "@gajae-code/coding-agent/session/file-mention-pruning";
import { convertToLlm, type FileMentionMessage } from "@gajae-code/coding-agent/session/messages";
import type { SessionEntry } from "@gajae-code/coding-agent/session/session-manager";
import { generateFileMentionMessages } from "@gajae-code/coding-agent/utils/file-mentions";
import { createVideoReference, videoMimeType } from "@gajae-code/coding-agent/utils/video";

const tempDirs: string[] = [];
const RAW_BINARY_SENTINEL = "RAW_BINARY_SENTINEL";

afterEach(async () => {
	for (const dir of tempDirs.splice(0, tempDirs.length)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

async function createTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-video-mentions-"));
	tempDirs.push(dir);
	return dir;
}

function videoBytes(): Buffer {
	return Buffer.concat([
		Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
		Buffer.from(RAW_BINARY_SENTINEL),
	]);
}

function mentionFiles(messages: AgentMessage[]): FileMentionMessage["files"] {
	const first = messages[0];
	if (first?.role !== "fileMention") {
		throw new Error("expected file mention message");
	}
	return first.files;
}

function symlinkCreationAllowed(): boolean {
	const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-video-symlink-probe-"));
	try {
		fsSync.symlinkSync(dir, path.join(dir, "link"));
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EPERM" || code === "EACCES") return false;
		throw error;
	} finally {
		fsSync.rmSync(dir, { recursive: true, force: true });
	}
}

const canCreateSymlink = symlinkCreationAllowed();

describe("video attachment helpers", () => {
	test("maps video extensions case-insensitively", () => {
		expect(videoMimeType("clip.mp4")).toBe("video/mp4");
		expect(videoMimeType("clip.MOV")).toBe("video/quicktime");
		expect(videoMimeType("clip.mkv")).toBe("video/x-matroska");
		expect(videoMimeType("clip.webm")).toBe("video/webm");
		expect(videoMimeType("clip.m4v")).toBe("video/x-m4v");
		expect(videoMimeType("clip.avi")).toBe("video/x-msvideo");
		expect(videoMimeType("clip.wmv")).toBe("video/x-ms-wmv");
		expect(videoMimeType("clip.txt")).toBeUndefined();
		expect(videoMimeType("clip")).toBeUndefined();
	});

	test("creates a reference with canonical path and an opaque fresh id", async () => {
		const cwd = await createTempDir();
		const filePath = path.join(cwd, "clip.mp4");
		await Bun.write(filePath, videoBytes());

		const first = await createVideoReference(filePath);
		const second = await createVideoReference(filePath);

		expect(first).toBeDefined();
		expect(first?.type).toBe("video");
		expect(first?.mimeType).toBe("video/mp4");
		expect(first?.sourcePath).toBe(await fs.realpath(filePath));
		expect(first?.videoId.length).toBeGreaterThan(0);
		expect(Buffer.byteLength(first?.videoId ?? "", "utf-8")).toBeLessThanOrEqual(64);
		expect(second?.videoId).not.toBe(first?.videoId);
	});

	test("returns undefined for missing, unsupported, or non-regular paths", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "notes.txt"), "text");
		await fs.mkdir(path.join(cwd, "folder.mp4"));

		expect(await createVideoReference(path.join(cwd, "missing.mp4"))).toBeUndefined();
		expect(await createVideoReference(path.join(cwd, "notes.txt"))).toBeUndefined();
		expect(await createVideoReference(path.join(cwd, "folder.mp4"))).toBeUndefined();
	});

	test.skipIf(!canCreateSymlink)("canonicalizes a symlinked video path", async () => {
		const cwd = await createTempDir();
		const target = path.join(cwd, "real.mp4");
		const link = path.join(cwd, "link.mp4");
		await Bun.write(target, videoBytes());
		await fs.symlink(target, link);

		const reference = await createVideoReference(link);
		expect(reference?.sourcePath).toBe(await fs.realpath(target));
	});
});

describe("video file mentions", () => {
	test("attaches an exact video mention when the model supports video reads", async () => {
		const cwd = await createTempDir();
		const filePath = path.join(cwd, "clip.mp4");
		await Bun.write(filePath, videoBytes());

		const messages = await generateFileMentionMessages(["clip.mp4"], cwd, undefined, true);
		const files = mentionFiles(messages);

		expect(files).toHaveLength(1);
		expect(files[0]?.video).toMatchObject({
			type: "video",
			mimeType: "video/mp4",
			sourcePath: await fs.realpath(filePath),
		});
		expect(files[0]?.content).toContain("clip.mp4");
		expect(files[0]?.content).not.toContain(RAW_BINARY_SENTINEL);
	});

	test("keeps text-only behavior and never reads video bytes as text when unsupported", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "clip.mp4"), videoBytes());
		await Bun.write(path.join(cwd, "notes.txt"), "PLAIN_TEXT_OK");

		const messages = await generateFileMentionMessages(["clip.mp4", "notes.txt"], cwd);
		const files = mentionFiles(messages);

		expect(files).toHaveLength(2);
		expect(files[0]?.video).toBeUndefined();
		expect(files[0]?.content).toContain("clip.mp4");
		expect(files[0]?.content).toContain("(video not attached: video input is unavailable for this request;");
		expect(files[0]?.content).not.toContain(RAW_BINARY_SENTINEL);
		expect(files[1]?.content).toContain("PLAIN_TEXT_OK");
	});

	test("does not resolve a video mention through prefix or fuzzy matching", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "clip.mp4"), videoBytes());

		expect(await generateFileMentionMessages(["clip"], cwd, undefined, true)).toHaveLength(0);
		expect(await generateFileMentionMessages(["clipmp4"], cwd, undefined, true)).toHaveLength(0);
	});

	test.skipIf(!canCreateSymlink)("accepts an in-workspace symlink only when its target stays inside", async () => {
		const cwd = await createTempDir();
		const insideTarget = path.join(cwd, "real.mp4");
		const insideLink = path.join(cwd, "inside-link.mp4");
		await Bun.write(insideTarget, videoBytes());
		await fs.symlink(insideTarget, insideLink);

		const insideMessages = await generateFileMentionMessages(["inside-link.mp4"], cwd, undefined, true);
		const insideFiles = mentionFiles(insideMessages);
		expect(insideFiles[0]?.video?.sourcePath).toBe(await fs.realpath(insideTarget));

		const outsideDir = await createTempDir();
		const outsideTarget = path.join(outsideDir, "secret.mp4");
		const outsideLink = path.join(cwd, "outside-link.mp4");
		await Bun.write(outsideTarget, videoBytes());
		await fs.symlink(outsideTarget, outsideLink);

		expect(await generateFileMentionMessages(["outside-link.mp4"], cwd, undefined, true)).toHaveLength(0);
	});
});

describe("video projection and pruning", () => {
	test("projects file mention videos into user.videoReferences alongside the text summary", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "clip.mp4"), videoBytes());
		const messages = await generateFileMentionMessages(["clip.mp4"], cwd, undefined, true);
		const video = mentionFiles(messages)[0]?.video;
		if (!video) throw new Error("expected a video reference");

		const llm = convertToLlm(messages);
		expect(llm).toHaveLength(1);
		const message = llm[0];
		if (message?.role !== "user") throw new Error("expected user message");

		expect(message.videoReferences).toEqual([video]);
		const text = Array.isArray(message.content)
			? message.content
					.filter((block): block is { type: "text"; text: string } => block.type === "text")
					.map(block => block.text)
					.join("\n")
			: message.content;
		expect(text).toContain("Video attached: clip.mp4");
		expect(text).not.toContain(RAW_BINARY_SENTINEL);
	});

	test("preserves direct user.videoReferences through convertToLlm", () => {
		const reference: VideoReferenceContent = {
			type: "video",
			videoId: "direct-video-id",
			mimeType: "video/webm",
			sourcePath: "/tmp/direct.webm",
		};
		const llm = convertToLlm([
			{
				role: "user",
				content: [{ type: "text", text: "direct video" }],
				videoReferences: [reference],
				timestamp: 1,
			},
		]);
		const message = llm[0];
		if (message?.role !== "user") throw new Error("expected user message");
		expect(message.videoReferences).toEqual([reference]);
		expect(message.attribution).toBe("user");
	});

	test("keeps the video reference when a stale mention is pruned", () => {
		const reference: VideoReferenceContent = {
			type: "video",
			videoId: "pruned-video-id",
			mimeType: "video/mp4",
			sourcePath: "/tmp/old.mp4",
		};
		const entries = [
			{
				type: "message",
				id: "m0",
				message: {
					role: "fileMention",
					files: [{ path: "clip.mp4", content: "Video attached: clip.mp4", video: reference }],
					timestamp: 0,
				},
			},
			{
				type: "message",
				id: "m1",
				message: {
					role: "fileMention",
					files: [{ path: "clip.mp4", content: "newer mention" }],
					timestamp: 1,
				},
			},
		] as unknown as SessionEntry[];

		const result = pruneStaleFileMentions(entries, p => (p.startsWith("/") ? p : `/cwd/${p}`));
		expect(result.changed).toHaveLength(1);

		const prunedMessage = (entries[0] as unknown as { message: FileMentionMessage }).message;
		const prunedFile = prunedMessage.files[0];
		expect(prunedFile?.pruned).toBe(true);
		expect(prunedFile?.content).toContain("pruned");
		expect(prunedFile?.video).toEqual(reference);

		const llm = convertToLlm([prunedMessage]);
		const message = llm[0];
		if (message?.role !== "user") throw new Error("expected user message");
		expect(message.videoReferences).toEqual([reference]);
	});
});
