import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { VideoReferenceContent } from "@gajae-code/ai/core";
import { Settings } from "../src/config/settings";
import * as transcriber from "../src/stt/transcriber";
import type { ToolSession } from "../src/tools";
import { ReadTool } from "../src/tools/read";
import { ToolError } from "../src/tools/tool-errors";

const JPEG_PREFIX = "data:image/jpeg;base64,";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIDEO_ID_RE = /video_id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

type VideoFrame = { timestamp_seconds: number; image_url: string };
type VideoFileOutput = { reference: VideoReferenceContent; frames?: VideoFrame[] | null };

const hasMediaBinaries = Bun.which("ffmpeg") !== null && Bun.which("ffprobe") !== null;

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
	if (!hasMediaBinaries) return false;
	const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "read-video-ffmpeg-probe-"));
	try {
		const result = Bun.spawnSync(
			["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args, path.join(dir, "probe")],
			{ stdout: "pipe", stderr: "pipe" },
		);
		return result.exitCode === 0;
	} finally {
		fsSync.rmSync(dir, { recursive: true, force: true });
	}
}

function wavPcm(bytes: Uint8Array): Uint8Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 12;
	while (offset + 8 <= bytes.length) {
		const id = new TextDecoder().decode(bytes.subarray(offset, offset + 4));
		const size = view.getUint32(offset + 4, true);
		if (id === "data") return bytes.subarray(offset + 8, Math.min(bytes.length, offset + 8 + size));
		offset += 8 + size + (size % 2);
	}
	throw new Error("WAV has no data chunk");
}

function symlinkCreationAllowed(): boolean {
	const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "read-video-symlink-probe-"));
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

const canEncodeWebm = canEncodeFixture([
	"-f",
	"lavfi",
	"-i",
	"sine=frequency=440:duration=0.5",
	"-c:a",
	"libopus",
	"-f",
	"webm",
]);
const canEncodeVideoWebm = canEncodeFixture([
	"-f",
	"lavfi",
	"-i",
	"color=size=64x48:duration=0.5",
	"-f",
	"lavfi",
	"-i",
	"sine=frequency=440:duration=0.5",
	"-c:v",
	"libvpx",
	"-c:a",
	"libopus",
	"-f",
	"webm",
]);
const canCreateSymlink = symlinkCreationAllowed();

let tempDir = "";
let workspaceDir = "";
let outsideDir = "";
let videoPath = "";
let outsideVideoPath = "";

beforeAll(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-video-")));
	workspaceDir = path.join(tempDir, "workspace");
	outsideDir = path.join(tempDir, "outside");
	await fs.mkdir(workspaceDir);
	await fs.mkdir(outsideDir);
	if (hasMediaBinaries) {
		videoPath = path.join(workspaceDir, "clip.mp4");
		outsideVideoPath = path.join(outsideDir, "outside.mp4");
		runFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"testsrc=size=64x48:rate=5:duration=2",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:sample_rate=24000:duration=2",
			"-c:v",
			"mpeg4",
			"-q:v",
			"5",
			"-c:a",
			"aac",
			"-b:a",
			"64k",
			"-shortest",
			videoPath,
		]);
		videoPath = await fs.realpath(videoPath);
		await fs.copyFile(videoPath, outsideVideoPath);
		outsideVideoPath = await fs.realpath(outsideVideoPath);
	}
});

afterAll(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
});

function createSession(
	cwd: string,
	options: {
		canReadVideo?: boolean;
		useSampledVideoFrames?: boolean;
		canReadAudio?: boolean;
		settings?: Record<string, unknown>;
	} = {},
): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async (toolType: string) => ({
			id: `video-${toolType}`,
			path: path.join(cwd, `video-${toolType}.log`),
		}),
		settings: Settings.isolated({ "read.summarize.enabled": false, ...options.settings }),
		...(options.canReadVideo !== undefined ? { canReadVideo: () => options.canReadVideo === true } : {}),
		...(options.useSampledVideoFrames !== undefined
			? { useSampledVideoFrames: () => options.useSampledVideoFrames === true }
			: {}),
		...(options.canReadAudio !== undefined ? { canReadAudio: () => options.canReadAudio === true } : {}),
	} as unknown as ToolSession;
}

function textOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

function expectTextOnly(result: { content: Array<{ type: string; text?: string }> }): void {
	expect(result.content.length).toBeGreaterThan(0);
	for (const block of result.content) {
		expect(block.type).toBe("text");
		expect(block.text ?? "").not.toContain("data:image");
		expect(block.text ?? "").not.toContain("base64");
	}
}

function runRead(session: ToolSession, pathArg: string, toolCallId = "read-video-test", transcriptLanguage?: string) {
	return new ReadTool(session).execute(toolCallId, {
		path: pathArg,
		...(transcriptLanguage === undefined ? {} : { transcriptLanguage }),
	});
}

function expectVideoFile(result: {
	content: Array<{ type: string; text?: string }>;
	providerMetadata?: unknown;
}): VideoFileOutput {
	const meta = result.providerMetadata as unknown as
		| { type?: string; execution?: string; output?: VideoFileOutput }
		| undefined;
	expect(meta?.type).toBe("video_file");
	expect(meta?.execution).toBe("client");
	if (!meta?.output) throw new Error("Expected video_file providerMetadata output");
	return meta.output;
}

function expectNoMedia(result: { content: Array<{ type: string; text?: string }>; providerMetadata?: unknown }): void {
	expect(result.providerMetadata).toBeUndefined();
	expectTextOnly(result);
	expect(textOutput(result).trim().length).toBeGreaterThan(0);
}

function expectVideoId(text: string, videoId: string): void {
	expect(videoId).toMatch(UUID_RE);
	const match = VIDEO_ID_RE.exec(text);
	expect(match?.[1]).toBe(videoId);
}

function expectJpegFrames(frames: VideoFrame[] | null | undefined, bounds: { min: number; max: number }): VideoFrame[] {
	expect(Array.isArray(frames)).toBe(true);
	if (!Array.isArray(frames)) throw new Error("Expected video frames");
	expect(frames.length).toBeGreaterThanOrEqual(bounds.min);
	expect(frames.length).toBeLessThanOrEqual(bounds.max);
	for (const frame of frames) {
		expect(Number.isFinite(frame.timestamp_seconds)).toBe(true);
		expect(frame.image_url.startsWith(JPEG_PREFIX)).toBe(true);
		expect(frame.image_url.length).toBeGreaterThan(JPEG_PREFIX.length);
	}
	return frames;
}

function expectVideoPreviewFrames(reference: VideoReferenceContent): VideoFrame[] {
	const preview = reference.codexPreview;
	expect(preview !== undefined && typeof preview === "object").toBe(true);
	if (!preview || typeof preview === "string") throw new Error("Expected a prepared video preview");
	expect(preview.durationSeconds).toBeGreaterThan(0);
	return preview.frames;
}

describe("read tool video files", () => {
	test.skipIf(!hasMediaBinaries)("bare native read returns only a video reference and a video_id line", async () => {
		const result = await runRead(createSession(workspaceDir, { canReadVideo: true }), "clip.mp4");
		const output = expectVideoFile(result);

		expect(output.frames).toBeUndefined();
		expect(output.reference.codexPreview).toBeUndefined();
		expect(output.reference.type).toBe("video");
		expect(output.reference.mimeType).toBe("video/mp4");
		expect(output.reference.sourcePath).toBe(videoPath);
		expectVideoId(textOutput(result), output.reference.videoId);
		expectTextOnly(result);
	});

	test.skipIf(!hasMediaBinaries)("bare Codex read keeps frames in reference.codexPreview only", async () => {
		const session = createSession(workspaceDir, { canReadVideo: true, useSampledVideoFrames: true });
		const result = await runRead(session, "clip.mp4");
		const output = expectVideoFile(result);

		expect(output.frames).toBeUndefined();
		const frames = expectJpegFrames(expectVideoPreviewFrames(output.reference), { min: 1, max: 8 });
		expect(frames.length).toBeGreaterThan(0);
		expectVideoId(textOutput(result), output.reference.videoId);
		expectTextOnly(result);
	});

	test.skipIf(!hasMediaBinaries)(":0 selects exactly one frame", async () => {
		const result = await runRead(createSession(workspaceDir, { canReadVideo: true }), "clip.mp4:0");
		const output = expectVideoFile(result);

		expect(output.reference.codexPreview).toBeUndefined();
		const frames = expectJpegFrames(output.frames, { min: 1, max: 1 });
		expect(frames[0]!.timestamp_seconds).toBeGreaterThanOrEqual(0);
		expect(frames[0]!.timestamp_seconds).toBeLessThan(0.5);
		expectVideoId(textOutput(result), output.reference.videoId);
		expectTextOnly(result);
	});

	test.skipIf(!hasMediaBinaries)("distinguishes explicit frame indexes from timestamps", async () => {
		const session = createSession(workspaceDir, { canReadVideo: true });
		for (const suffix of ["f3", "frame3"]) {
			const result = expectVideoFile(await runRead(session, `clip.mp4:${suffix}`));
			expect(result.frames?.[0]?.timestamp_seconds).toBeCloseTo(0.6, 3);
		}
	});

	test.skipIf(!hasMediaBinaries)(":0:01 and :1s select one frame at one second", async () => {
		const session = createSession(workspaceDir, { canReadVideo: true });
		for (const pathArg of ["clip.mp4:0:01", "clip.mp4:1s"]) {
			const result = await runRead(session, pathArg);
			const output = expectVideoFile(result);

			expect(output.reference.codexPreview).toBeUndefined();
			const frames = expectJpegFrames(output.frames, { min: 1, max: 1 });
			expect(Math.abs(frames[0]!.timestamp_seconds - 1)).toBeLessThan(0.5);
			expectVideoId(textOutput(result), output.reference.videoId);
			expectTextOnly(result);
		}
	});

	test.skipIf(!hasMediaBinaries)("clock intervals return bounded frames inside the requested interval", async () => {
		const name = "clock-interval.mp4";
		runFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"testsrc=size=64x48:rate=1:duration=152",
			"-c:v",
			"mpeg4",
			path.join(workspaceDir, name),
		]);
		const session = createSession(workspaceDir, { canReadVideo: true });
		const result = await runRead(session, `${name}:1:30-2:30`);
		const output = expectVideoFile(result);

		expect(output.reference.codexPreview).toBeUndefined();
		const frames = expectJpegFrames(output.frames, { min: 8, max: 8 });
		for (const frame of frames) {
			expect(frame.timestamp_seconds).toBeGreaterThanOrEqual(90);
			expect(frame.timestamp_seconds).toBeLessThan(150);
		}
		expectVideoId(textOutput(result), output.reference.videoId);
		expectTextOnly(result);
	});

	test.skipIf(!hasMediaBinaries)("Codex explicit selection stores selected frames in codexPreview only", async () => {
		const session = createSession(workspaceDir, { canReadVideo: true, useSampledVideoFrames: true });
		const result = await runRead(session, "clip.mp4:0-1");
		const output = expectVideoFile(result);

		expect(output.frames).toBeUndefined();
		const frames = expectJpegFrames(expectVideoPreviewFrames(output.reference), { min: 1, max: 8 });
		for (const frame of frames) {
			expect(frame.timestamp_seconds).toBeGreaterThanOrEqual(0);
			expect(frame.timestamp_seconds).toBeLessThan(1);
		}
		expectVideoId(textOutput(result), output.reference.videoId);
		expectTextOnly(result);
	});

	test.skipIf(!hasMediaBinaries)(
		"transcribes only the selected audio and returns text even without video capability",
		async () => {
			let audioPath = "";
			using transcribe = spyOn(transcriber, "transcribe").mockImplementation(async file => {
				audioPath = file;
				expect(path.relative(os.tmpdir(), file)).toMatch(/^gjc-video-transcript-/);
				const wav = await Bun.file(file).bytes();
				expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
				expect(wav.length).toBeGreaterThan(32_000);
				expect(wav.length).toBeLessThan(33_024);
				return "Speech fixture.";
			});
			const session = createSession(workspaceDir);
			const result = await runRead(session, "clip.mp4:0:00-0:01:transcript");
			expect(textOutput(result)).toBe("Speech fixture.");
			expect(result.providerMetadata).toBeUndefined();
			expect(await Bun.file(audioPath).exists()).toBe(false);
			const blocked = createSession(workspaceDir, { settings: { "images.blockImages": true } });
			expect(textOutput(await runRead(blocked, "clip.mp4:transcript"))).toContain("transcript unavailable");
			expect(textOutput(await runRead(session, `${outsideVideoPath}:transcript`))).toContain(
				"inside this workspace",
			);
			expect(textOutput(await runRead(session, "clip.mp4:1:30-2:30:transcript"))).toContain("inside the video");
			await expect(runRead(session, "clip.mp4:2:30-1:30:transcript")).rejects.toThrow("Invalid transcript interval");
			expect(transcribe).toHaveBeenCalledTimes(1);
		},
	);

	test.skipIf(!hasMediaBinaries)("passes the extracted audio duration to the transcriber", async () => {
		let receivedDuration: number | undefined;
		using transcribe = spyOn(transcriber, "transcribe").mockImplementation(async (_file, options) => {
			receivedDuration = options?.audioDurationSeconds;
			return "Speech fixture.";
		});
		const result = await runRead(createSession(workspaceDir), "clip.mp4:0:00-0:01:transcript");
		expect(textOutput(result)).toBe("Speech fixture.");
		expect(receivedDuration).toBeCloseTo(1, 3);
		expect(transcribe).toHaveBeenCalledTimes(1);
	});

	test.skipIf(!hasMediaBinaries)(
		"returns specific safe transcription failure reasons without leaking stderr",
		async () => {
			using transcribe = spyOn(transcriber, "transcribe");
			const cases = [
				{ code: "whisper-missing", expected: "gjc setup stt" },
				{ code: "python-missing", expected: "gjc setup stt" },
				{ code: "timeout", expected: "timed out" },
				{ code: "output-too-large", expected: "too large" },
				{ code: "unsupported-audio", expected: "unsupported audio" },
				{ code: "failed", expected: "Transcription failed" },
			] as const;
			for (const { code, expected } of cases) {
				transcribe.mockRejectedValueOnce(
					new transcriber.TranscriptionError(code, "Traceback /var/tmp/secret-path/stderr.py line 1"),
				);
				const result = textOutput(await runRead(createSession(workspaceDir), "clip.mp4:transcript"));
				expect(result).toContain(expected);
				expect(result).not.toContain("secret-path");
				expect(result).not.toContain("Traceback");
			}
		},
	);

	test.skipIf(!hasMediaBinaries)("preserves the opening PCM samples when transcribing MP4/AAC audio", async () => {
		let productWav: Uint8Array | undefined;
		using transcribe = spyOn(transcriber, "transcribe").mockImplementation(async file => {
			productWav = await Bun.file(file).bytes();
			return "Speech fixture.";
		});
		const result = await runRead(createSession(workspaceDir), "clip.mp4:0-1:transcript");
		expect(textOutput(result)).toBe("Speech fixture.");
		expect(transcribe).toHaveBeenCalledTimes(1);
		if (!productWav) throw new Error("Expected extracted transcript WAV");

		const directPath = path.join(tempDir, "direct-start.wav");
		runFfmpeg([
			"-nostdin",
			"-abort_on",
			"empty_output",
			"-i",
			videoPath,
			"-ss",
			"0.000000",
			"-t",
			"1.000000",
			"-vn",
			"-ac",
			"1",
			"-ar",
			"16000",
			"-map",
			"0:a:0",
			"-c:a",
			"pcm_s16le",
			directPath,
		]);
		const directWav = await Bun.file(directPath).bytes();
		expect(wavPcm(productWav)).toEqual(wavPcm(directWav));
	});

	test.skipIf(!canEncodeVideoWebm)("transcribes a whole video WebM without a media-capable model", async () => {
		const name = "video-speech.webm";
		runFfmpeg(["-i", videoPath, "-c:v", "libvpx", "-c:a", "libopus", path.join(workspaceDir, name)]);
		using transcribe = spyOn(transcriber, "transcribe").mockResolvedValue("Whole speech.");
		const result = await runRead(createSession(workspaceDir), `${name}:transcript`);
		expect(textOutput(result)).toBe("Whole speech.");
		expectTextOnly(result);
		expect(result.providerMetadata).toBeUndefined();
		expect(transcribe).toHaveBeenCalledTimes(1);
	});

	test.skipIf(!canEncodeVideoWebm)("accepts a bounded clip of a WebM with no declared duration", async () => {
		const name = "live-speech.webm";
		runFfmpeg(["-i", videoPath, "-c:v", "libvpx", "-c:a", "libopus", "-live", "1", path.join(workspaceDir, name)]);
		using transcribe = spyOn(transcriber, "transcribe").mockResolvedValue("Bounded speech.");
		const session = createSession(workspaceDir);
		expect(textOutput(await runRead(session, `${name}:transcript`))).toContain("transcript unavailable");
		expect(textOutput(await runRead(session, `${name}:0-1:transcript`))).toBe("Bounded speech.");
		expect(transcribe).toHaveBeenCalledTimes(1);
	});

	test.skipIf(!hasMediaBinaries)(
		"preserves a UTF-8 prefix when a single transcript line exceeds the output limit",
		async () => {
			using transcribe = spyOn(transcriber, "transcribe").mockResolvedValue("음성 ".repeat(20_000));
			const result = textOutput(await runRead(createSession(workspaceDir), "clip.mp4:transcript"));
			expect(result).toStartWith("음성 음성 ");
			expect(result).toContain("Transcript truncated");
			expect(result).not.toContain("�");
			expect(Buffer.byteLength(result)).toBeLessThanOrEqual(50 * 1024);
			expect(transcribe).toHaveBeenCalledTimes(1);
		},
	);

	test.skipIf(!hasMediaBinaries)("resolves transcript language and Whisper model variants in a table", async () => {
		using transcribe = spyOn(transcriber, "transcribe").mockResolvedValue("Speech fixture.");
		const cases = [
			{
				transcriptLanguage: undefined,
				settings: {},
				expected: { language: "auto", modelName: "base" },
			},
			{
				transcriptLanguage: undefined,
				settings: { "stt.language": "en" },
				expected: { language: "en", modelName: "base.en" },
			},
			{
				transcriptLanguage: undefined,
				settings: { "stt.language": "ko" },
				expected: { language: "ko", modelName: "base" },
			},
			{
				transcriptLanguage: "ja",
				settings: { "stt.language": "ko" },
				expected: { language: "ja", modelName: "base" },
			},
			{
				transcriptLanguage: "auto",
				settings: { "stt.language": "ko" },
				expected: { language: "auto", modelName: "base" },
			},
			{
				transcriptLanguage: undefined,
				settings: { "stt.modelName": "small.en", "stt.language": "ko" },
				expected: { language: "ko", modelName: "small" },
			},
			{
				transcriptLanguage: "auto",
				settings: { "stt.modelName": "small.en", "stt.language": "en" },
				expected: { language: "auto", modelName: "small" },
			},
		] as const;
		for (const [index, testCase] of cases.entries()) {
			const session = createSession(workspaceDir, { settings: testCase.settings });
			const result = await runRead(
				session,
				"clip.mp4:0-1:transcript",
				"read-video-language-case",
				testCase.transcriptLanguage,
			);
			expect(textOutput(result)).toBe("Speech fixture.");
			expect(transcribe.mock.calls[index]?.[1]).toMatchObject(testCase.expected);
		}
		expect(transcribe).toHaveBeenCalledTimes(cases.length);
	});

	test.skipIf(!hasMediaBinaries)(
		"keeps settings unchanged after a language override and reuses the configuration later",
		async () => {
			using transcribe = spyOn(transcriber, "transcribe").mockResolvedValue("Speech fixture.");
			const session = createSession(workspaceDir, { settings: { "stt.language": "ko" } });
			const configuredModel = session.settings.get("stt.modelName");

			const overridden = await runRead(session, "clip.mp4:0-1:transcript", "read-video-language-override", "ja");
			expect(textOutput(overridden)).toBe("Speech fixture.");
			expect(session.settings.get("stt.language")).toBe("ko");
			expect(session.settings.get("stt.modelName")).toBe(configuredModel);

			const subsequent = await runRead(session, "clip.mp4:0-1:transcript", "read-video-language-after-override");
			expect(textOutput(subsequent)).toBe("Speech fixture.");
			expect(session.settings.get("stt.language")).toBe("ko");
			expect(session.settings.get("stt.modelName")).toBe(configuredModel);
			expect(transcribe).toHaveBeenCalledTimes(2);
			expect(transcribe.mock.calls[0]?.[1]).toMatchObject({ language: "ja", modelName: "base" });
			expect(transcribe.mock.calls[1]?.[1]).toMatchObject({ language: "ko", modelName: "base" });
		},
	);

	test.skipIf(!hasMediaBinaries)("rejects invalid transcriptLanguage values with ToolError", async () => {
		using transcribe = spyOn(transcriber, "transcribe").mockResolvedValue("Speech fixture.");
		const session = createSession(workspaceDir, { canReadVideo: true });
		for (const transcriptLanguage of ["korean", "ko/KR", "--", ""]) {
			await expect(
				runRead(session, "clip.mp4:transcript", "read-video-invalid-language", transcriptLanguage),
			).rejects.toBeInstanceOf(ToolError);
		}
		expect(transcribe).not.toHaveBeenCalled();
	});

	test.skipIf(!hasMediaBinaries)(
		"rejects transcriptLanguage outside local video :transcript reads with ToolError",
		async () => {
			const session = createSession(workspaceDir, { canReadVideo: true });
			for (const pathArg of [
				"clip.mp4",
				"clip.mp4:0-1",
				"https://example.test/demo.mp4:transcript",
				"agent://foo/demo.mp4:transcript",
			]) {
				await expect(
					runRead(session, pathArg, "read-video-language-without-transcript", "ko"),
				).rejects.toBeInstanceOf(ToolError);
			}
		},
	);

	test.skipIf(!hasMediaBinaries)("reads a transcript from a file URL with %2E encoding", async () => {
		using transcribe = spyOn(transcriber, "transcribe").mockResolvedValue("Speech fixture.");
		const fileUrl = pathToFileURL(videoPath).href.replace(/\.mp4$/, "%2Emp4");
		for (const url of [fileUrl, fileUrl.replace(/^file:/, "FiLe:")]) {
			const result = await runRead(createSession(workspaceDir), `${url}:transcript`, "read-video-file-url", "ko");
			expect(textOutput(result)).toBe("Speech fixture.");
		}
		expect(transcribe).toHaveBeenCalledTimes(2);
		expect(transcribe.mock.calls[0]?.[1]).toMatchObject({ language: "ko", modelName: "base" });
	});

	test.skipIf(!hasMediaBinaries)("rejects non-head explicit truncation for video transcripts", async () => {
		using transcribe = spyOn(transcriber, "transcribe").mockResolvedValue("Speech fixture.");
		const tool = new ReadTool(createSession(workspaceDir, { canReadVideo: true }));
		for (const truncation of ["last", "both"] as const) {
			await expect(
				tool.execute("read-video-transcript-truncation", { path: "clip.mp4:transcript", truncation }),
			).rejects.toBeInstanceOf(ToolError);
		}
		expect(transcribe).not.toHaveBeenCalled();
	});

	test.skipIf(!hasMediaBinaries)("rejects a negative video selector with ToolError", async () => {
		const tool = new ReadTool(createSession(workspaceDir, { canReadVideo: true }));

		await expect(tool.execute("read-video-negative", { path: "clip.mp4:-1" })).rejects.toBeInstanceOf(ToolError);
	});

	test.skipIf(!hasMediaBinaries)("out-of-range frame and interval selectors return no video metadata", async () => {
		const session = createSession(workspaceDir, { canReadVideo: true });
		for (const pathArg of ["clip.mp4:999", "clip.mp4:5-9"]) {
			const result = await runRead(session, pathArg);
			expectNoMedia(result);
		}
	});

	test.skipIf(!hasMediaBinaries)("rejects outside-workspace paths without video metadata", async () => {
		const session = createSession(workspaceDir, { canReadVideo: true });
		for (const pathArg of [outsideVideoPath, "../outside/outside.mp4"]) {
			const result = await runRead(session, pathArg);
			expectNoMedia(result);
		}
	});

	test.skipIf(!hasMediaBinaries || !canCreateSymlink)(
		"rejects an outside symlink without video metadata",
		async () => {
			const linkPath = path.join(workspaceDir, "outside-link.mp4");
			await fs.symlink(outsideVideoPath, linkPath);
			try {
				const result = await runRead(createSession(workspaceDir, { canReadVideo: true }), "outside-link.mp4");
				expectNoMedia(result);
			} finally {
				await fs.rm(linkPath, { force: true });
			}
		},
	);

	test.skipIf(!hasMediaBinaries)(
		"returns text without video metadata when video capability is unavailable",
		async () => {
			const sessions = [createSession(workspaceDir), createSession(workspaceDir, { canReadVideo: false })];
			for (const session of sessions) {
				for (const pathArg of ["clip.mp4", "clip.mp4:0-1"]) {
					const result = await runRead(session, pathArg);
					expectNoMedia(result);
				}
			}
		},
	);

	test.skipIf(!hasMediaBinaries)("honors images.blockImages for native and Codex video reads", async () => {
		const sessions = [
			createSession(workspaceDir, {
				canReadVideo: true,
				settings: { "images.blockImages": true },
			}),
			createSession(workspaceDir, {
				canReadVideo: true,
				useSampledVideoFrames: true,
				settings: { "images.blockImages": true },
			}),
		];
		for (const session of sessions) {
			const result = await runRead(session, "clip.mp4:0-1");
			expectNoMedia(result);
		}
	});

	test.skipIf(!canEncodeWebm)("preserves audio-only WebM reads on the audio path", async () => {
		const voicePath = path.join(workspaceDir, "voice.webm");
		runFfmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:a", "libopus", "-f", "webm", voicePath]);
		try {
			for (const sampledVideoFrames of [false, true]) {
				const session = createSession(workspaceDir, {
					canReadVideo: true,
					useSampledVideoFrames: sampledVideoFrames,
					canReadAudio: true,
				});
				const result = await runRead(session, "voice.webm");
				const meta = result.providerMetadata as unknown as
					| { type?: string; execution?: string; output?: { audio_url?: string } }
					| undefined;

				expect(meta?.type).toBe("audio_read");
				expect(meta?.execution).toBe("client");
				expect(meta?.output?.audio_url?.startsWith("data:audio/")).toBe(true);
				expectTextOnly(result);
			}
		} finally {
			await fs.rm(voicePath, { force: true });
		}
	});
});
