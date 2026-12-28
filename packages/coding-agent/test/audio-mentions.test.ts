import { afterEach, describe, expect, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import type { AudioAttachment, UserMessage } from "@gajae-code/ai/core";
import { VideoMediaBudget } from "@gajae-code/ai/video-limits";
import { pruneStaleFileMentions } from "@gajae-code/coding-agent/session/file-mention-pruning";
import { convertToLlm, type FileMentionMessage } from "@gajae-code/coding-agent/session/messages";
import type { SessionEntry } from "@gajae-code/coding-agent/session/session-manager";
import { extractFileMentions, generateFileMentionMessages } from "@gajae-code/coding-agent/utils/file-mentions";

const tempDirs: string[] = [];
const RAW_AUDIO_SENTINEL = "RAW_AUDIO_SENTINEL";

afterEach(async () => {
	for (const dir of tempDirs.splice(0, tempDirs.length)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

async function createTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-audio-mentions-"));
	tempDirs.push(dir);
	return dir;
}

function mentionFiles(messages: AgentMessage[]): FileMentionMessage["files"] {
	const first = messages[0];
	if (first?.role !== "fileMention") {
		throw new Error("expected file mention message");
	}
	return first.files;
}

function symlinkCreationAllowed(): boolean {
	const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-audio-symlink-probe-"));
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

function runFfmpeg(args: string[]): void {
	const result = Bun.spawnSync(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		throw new Error(`Generated fixture ffmpeg failed: ${new TextDecoder().decode(result.stderr)}`);
	}
}

function canEncodeFixture(args: string[]): boolean {
	if (Bun.which("ffmpeg") === null || Bun.which("ffprobe") === null) return false;
	const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-audio-ffmpeg-probe-"));
	try {
		runFfmpeg([...args, path.join(dir, "probe")]);
		return true;
	} catch {
		return false;
	} finally {
		fsSync.rmSync(dir, { recursive: true, force: true });
	}
}

const hasFfmpeg = Bun.which("ffmpeg") !== null && Bun.which("ffprobe") !== null;

const canEncodeWebm = canEncodeFixture([
	"-f",
	"lavfi",
	"-i",
	"sine=frequency=440:duration=0.25",
	"-c:a",
	"libopus",
	"-f",
	"webm",
]);
const videoWebmArgs = [
	"-f",
	"lavfi",
	"-i",
	"color=c=black:s=16x16:r=5:d=0.25",
	"-f",
	"lavfi",
	"-i",
	"sine=frequency=440:duration=0.25",
	"-c:v",
	"libvpx",
	"-c:a",
	"libopus",
	"-shortest",
	"-f",
	"webm",
];
const canCreateSymlink = symlinkCreationAllowed();

function writeWav(filePath: string): void {
	runFfmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.25", "-ar", "16000", "-ac", "1", filePath]);
}

function writeAudioOnlyWebm(filePath: string): void {
	runFfmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.25", "-c:a", "libopus", "-f", "webm", filePath]);
}

function messageText(message: UserMessage): string {
	return Array.isArray(message.content)
		? message.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map(block => block.text)
				.join("\n")
		: message.content;
}

describe("audio file mentions", () => {
	test("never reads audio bytes as text when audio input is unsupported", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "voice.mp3"), Buffer.from(RAW_AUDIO_SENTINEL));

		const files = mentionFiles(await generateFileMentionMessages(["voice.mp3"], cwd));
		expect(files).toHaveLength(1);
		expect(files[0]?.audio).toBeUndefined();
		expect(files[0]?.content).toContain("audio not attached");
		expect(files[0]?.content).not.toContain(RAW_AUDIO_SENTINEL);
	});

	test("does not resolve an audio mention through prefix or fuzzy matching", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "track.mp3"), Buffer.from(RAW_AUDIO_SENTINEL));

		expect(await generateFileMentionMessages(["track"], cwd, { supportsAudioInput: true })).toHaveLength(0);
		expect(await generateFileMentionMessages(["trackmp3"], cwd, { supportsAudioInput: true })).toHaveLength(0);
	});

	test.skipIf(!canCreateSymlink)("accepts an in-workspace symlink only when its target stays inside", async () => {
		const cwd = await createTempDir();
		const insideTarget = path.join(cwd, "real.mp3");
		const insideLink = path.join(cwd, "inside-link.mp3");
		await Bun.write(insideTarget, Buffer.from(RAW_AUDIO_SENTINEL));
		await fs.symlink(insideTarget, insideLink);

		const insideFiles = mentionFiles(await generateFileMentionMessages(["inside-link.mp3"], cwd));
		expect(insideFiles).toHaveLength(1);
		expect(insideFiles[0]?.content).toContain("inside-link.mp3");
		expect(insideFiles[0]?.content).not.toContain(RAW_AUDIO_SENTINEL);

		const outsideDir = await createTempDir();
		const outsideTarget = path.join(outsideDir, "secret.mp3");
		const outsideLink = path.join(cwd, "outside-link.mp3");
		await Bun.write(outsideTarget, Buffer.from(RAW_AUDIO_SENTINEL));
		await fs.symlink(outsideTarget, outsideLink);

		expect(await generateFileMentionMessages(["outside-link.mp3"], cwd, { supportsAudioInput: true })).toHaveLength(
			0,
		);
	});

	test.skipIf(!canCreateSymlink)("does not reinterpret clipboard media as a linked file at submission", async () => {
		const cwd = await createTempDir();
		const name = "clipboard-2026-12-29-123456-abcd.mp4";
		const target = path.join(cwd, "note.txt");
		await Bun.write(target, "fixture");
		await fs.symlink(target, path.join(cwd, name));
		expect(await generateFileMentionMessages([name], cwd)).toEqual([]);
	});

	test("requires a regular single-link file for automatic clipboard media", async () => {
		const cwd = await createTempDir();
		const name = "clipboard-2026-12-29-123456-abcd.wav";
		const file = path.join(cwd, name);
		await fs.mkdir(file);
		expect(await generateFileMentionMessages([name], cwd)).toEqual([]);
		await fs.rmdir(file);
		await Bun.write(file, RAW_AUDIO_SENTINEL);
		expect(mentionFiles(await generateFileMentionMessages([name], cwd))[0]?.path).toBe(name);
		await fs.link(file, path.join(cwd, "copy.wav"));
		expect(await generateFileMentionMessages([name], cwd)).toEqual([]);
	});

	test("parses a dragged audio file containing spaces as a single exact mention", () => {
		expect(extractFileMentions('Summarize @"recordings/first take.wav" then @second.mp3')).toEqual([
			"recordings/first take.wav",
			"second.mp3",
		]);
	});

	test.skipIf(!hasFfmpeg)("attaches an exact audio mention with concise metadata and no binary text", async () => {
		const cwd = await createTempDir();
		const filePath = path.join(cwd, "voice.wav");
		writeWav(filePath);

		const messages = await generateFileMentionMessages(["voice.wav"], cwd, { supportsAudioInput: true });
		const files = mentionFiles(messages);
		expect(files).toHaveLength(1);
		expect(files[0]?.audio?.audio_url.startsWith("data:audio/")).toBe(true);
		expect(files[0]?.content).toContain("Audio attached: voice.wav");
		expect(files[0]?.content).toMatch(/\d+(\.\d+)?s/);
		expect(files[0]?.content).not.toContain("base64");
		expect(files[0]?.content).not.toContain(cwd);
		expect(files[0]?.content).not.toContain(await fs.realpath(filePath));
	});

	test.skipIf(!hasFfmpeg)("reserves space for the last audio mention without reordering the files", async () => {
		const cwd = await createTempDir();
		const paths = ["earlier.wav", "latest.wav"];
		for (const name of paths) writeWav(path.join(cwd, name));
		const budget = new VideoMediaBudget();
		const audio = `data:audio/mpeg;base64,${"A".repeat(4 * Math.floor((budget.remainingAudioBytes - 8400) / 6))}`;
		expect(budget.consume(audio, true)).toBe(true);
		expect(budget.consume(audio, true)).toBe(true);
		const files = mentionFiles(
			await generateFileMentionMessages(paths, cwd, { supportsAudioInput: true, audioBudget: budget }),
		);
		expect(files.map(file => file.path)).toEqual(paths);
		expect(files[0]?.audio).toBeUndefined();
		expect(files[0]?.content).toContain("audio not attached");
		expect(files[1]?.audio?.audio_url.startsWith("data:audio/wav;")).toBe(true);
	});

	test.skipIf(!hasFfmpeg || !canEncodeWebm)("attaches an audio-only WebM mention", async () => {
		const cwd = await createTempDir();
		writeAudioOnlyWebm(path.join(cwd, "voice.webm"));
		for (const supportsVideoRead of [false, true]) {
			const files = mentionFiles(
				await generateFileMentionMessages(["voice.webm"], cwd, { supportsAudioInput: true }, supportsVideoRead),
			);
			expect(files).toHaveLength(1);
			expect(files[0]?.audio?.audio_url.startsWith("data:audio/webm;base64,")).toBe(true);
			expect(files[0]?.content).toContain("Audio attached: voice.webm");
			expect(files[0]?.content).toContain("audio/webm");
			expect(files[0]?.video).toBeUndefined();
		}
	});

	test.skipIf(!canEncodeFixture(videoWebmArgs))("keeps WebM with a video track on the video path", async () => {
		const cwd = await createTempDir();
		const videoPath = path.join(cwd, "clip.webm");
		runFfmpeg([...videoWebmArgs, videoPath]);
		const files = mentionFiles(
			await generateFileMentionMessages(["clip.webm"], cwd, { supportsAudioInput: true }, true),
		);
		expect(files[0]?.audio).toBeUndefined();
		expect(files[0]?.video?.mimeType).toBe("video/webm");
		expect(files[0]?.video?.sourcePath).toBe(await fs.realpath(videoPath));
		expect(files[0]?.content).toContain("Video attached: clip.webm");
	});
});

describe("audio projection and pruning", () => {
	const audioPayload = "QUJD".repeat(200);
	const audio: AudioAttachment = {
		audio_url: `data:audio/mpeg;base64,${audioPayload}`,
		durationSeconds: 1.25,
	};

	test("projects file mention audio into user.audioAttachments alongside the text summary", () => {
		const messages = [
			{
				role: "fileMention",
				files: [{ path: "voice.mp3", content: "Audio attached: voice.mp3 (audio/mpeg, 1.2 KB, 1.25s)", audio }],
				timestamp: 1,
			},
		] as unknown as AgentMessage[];
		const llm = convertToLlm(messages);
		expect(llm).toHaveLength(1);
		const message = llm[0];
		if (message?.role !== "user") throw new Error("expected user message");
		expect(message.audioAttachments).toEqual([audio]);
		expect(messageText(message)).not.toContain(audio.audio_url);
	});

	test("preserves direct user.audioAttachments through convertToLlm", () => {
		const llm = convertToLlm([
			{
				role: "user",
				content: [{ type: "text", text: "direct audio" }],
				audioAttachments: [audio],
				timestamp: 1,
			},
		]);
		const message = llm[0];
		if (message?.role !== "user") throw new Error("expected user message");
		expect(message.audioAttachments).toEqual([audio]);
		expect(message.attribution).toBe("user");
	});

	test("detaches audio from stale mentions while keeping duration and format metadata", () => {
		const entries = [
			{
				type: "message",
				id: "m0",
				message: {
					role: "fileMention",
					files: [{ path: "voice.mp3", content: "Audio attached: voice.mp3", audio }],
					timestamp: 0,
				},
			},
			{
				type: "message",
				id: "m1",
				message: {
					role: "fileMention",
					files: [{ path: "voice.mp3", content: "newer mention" }],
					timestamp: 1,
				},
			},
		] as unknown as SessionEntry[];

		const result = pruneStaleFileMentions(entries, p => (p.startsWith("/") ? p : `/cwd/${p}`));
		expect(result.changed).toHaveLength(1);
		expect(result.bytesSaved).toBeGreaterThan(0);

		const prunedMessage = (entries[0] as unknown as { message: FileMentionMessage }).message;
		const prunedFile = prunedMessage.files[0];
		expect(prunedFile?.pruned).toBe(true);
		expect(prunedFile?.audio).toBeUndefined();
		expect(prunedFile?.content).toContain("1.25s");
		expect(prunedFile?.content).toContain("audio/mpeg");
		expect(prunedFile?.content).not.toContain(audioPayload);
		expect(prunedFile?.content).not.toContain("/cwd/voice.mp3");

		const llm = convertToLlm([prunedMessage]);
		const message = llm[0];
		if (message?.role !== "user") throw new Error("expected user message");
		expect(message.audioAttachments).toBeUndefined();
	});
});
