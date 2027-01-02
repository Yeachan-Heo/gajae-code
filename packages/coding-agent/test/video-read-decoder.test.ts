import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { VideoReferenceContent } from "@gajae-code/ai/core";
import { MAX_VIDEO_FRAMES, VIDEO_LIMIT_DIAGNOSTIC } from "@gajae-code/ai/video-limits";
import * as shellConfig from "@gajae-code/utils/shell-config";
import { TempDir } from "@gajae-code/utils/temp";
import { createVideoReference, videoFileIdentity } from "../src/utils/video";
import {
	executeVideoRead,
	prepareVideoPreview,
	probeVideoReadMetadata,
	readSampledVideoFrames,
} from "../src/utils/video-read";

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

function jpegDimensionsFromBase64(dataUrl: string): { width: number; height: number } | undefined {
	const prefix = "data:image/jpeg;base64,";
	if (!dataUrl.startsWith(prefix)) return undefined;
	const bytes = Buffer.from(dataUrl.slice(prefix.length), "base64");
	if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
	let offset = 2;
	while (offset + 9 < bytes.byteLength) {
		if (bytes[offset] !== 0xff) {
			offset++;
			continue;
		}
		let marker = bytes[offset + 1]!;
		while (marker === 0xff) {
			offset++;
			marker = bytes[offset + 1]!;
		}
		if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			offset += 2;
			continue;
		}
		const segmentLength = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
		if (segmentLength < 2) return undefined;
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
			const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
			return { width, height };
		}
		offset += 2 + segmentLength;
	}
	return undefined;
}

describe("video_read decoder", () => {
	let testDir: TempDir;
	let video: VideoReferenceContent;
	let silent: VideoReferenceContent;
	let invalidRef: VideoReferenceContent;
	let playlistRef: VideoReferenceContent;
	let symlink: VideoReferenceContent;
	let large: VideoReferenceContent;
	let long: VideoReferenceContent;
	async function attach(file: string): Promise<VideoReferenceContent> {
		const ref = await createVideoReference(file);
		if (!ref) throw new Error("Failed to attach test clip");
		return ref;
	}

	beforeAll(async () => {
		testDir = TempDir.createSync("@gjc-video-read-decoder-test-");
		const videoPath = path.join(testDir.path(), "clip.mp4");
		const silentPath = path.join(testDir.path(), "silent.mp4");
		const invalidPath = path.join(testDir.path(), "not-a-video.mp4");
		const playlistPath = path.join(testDir.path(), "playlist.mp4");
		const symlinkPath = path.join(testDir.path(), "clip-link.mp4");
		await Bun.write(invalidPath, "not a video\n");
		await Bun.write(playlistPath, "#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:9/segment.ts\n");

		invalidRef = await attach(invalidPath);
		playlistRef = await attach(playlistPath);
		if (hasMediaBinaries) {
			runFfmpeg([
				"-f",
				"lavfi",
				"-i",
				"testsrc=size=64x48:rate=5:duration=1",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:sample_rate=24000:duration=1",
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
			runFfmpeg([
				"-f",
				"lavfi",
				"-i",
				"testsrc=size=32x24:rate=5:duration=1",
				"-an",
				"-c:v",
				"mpeg4",
				"-q:v",
				"5",
				silentPath,
			]);
			const largePath = path.join(testDir.path(), "large.mp4");
			const longPath = path.join(testDir.path(), "long.mp4");
			runFfmpeg([
				"-f",
				"lavfi",
				"-i",
				"testsrc=size=1600x900:rate=2:duration=1",
				"-an",
				"-c:v",
				"mpeg4",
				"-q:v",
				"5",
				largePath,
			]);
			runFfmpeg([
				"-f",
				"lavfi",
				"-i",
				"testsrc=size=160x90:rate=2:duration=12",
				"-an",
				"-c:v",
				"mpeg4",
				"-q:v",
				"5",
				longPath,
			]);
			video = await attach(videoPath);
			silent = await attach(silentPath);
			large = await attach(largePath);
			long = await attach(longPath);
			if (process.platform !== "win32") {
				await fsp.copyFile(videoPath, symlinkPath);
				symlink = await attach(symlinkPath);
				await fsp.unlink(symlinkPath);
				await fsp.symlink(videoPath, symlinkPath);
			}
		}
	});

	afterAll(() => {
		testDir.removeSync();
	});

	it("cancels before touching the file when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(probeVideoReadMetadata(invalidRef, controller.signal)).resolves.toBe(
			"The video read was cancelled.",
		);
		await expect(
			executeVideoRead(
				invalidRef,
				{ startSeconds: 0, endSeconds: 1, modalities: ["frames"], frames: { fps: 1 } },
				{ signal: controller.signal },
			),
		).resolves.toBe("The video read was cancelled.");
	});

	it("returns a sanitized diagnostic for a missing path", async () => {
		const missingPath = path.join(testDir.path(), "missing.mp4");
		const result = await probeVideoReadMetadata({ ...invalidRef, sourcePath: missingPath });
		expect(typeof result).toBe("string");
		expect(result).not.toContain(testDir.path());
		expect(result).not.toContain("missing.mp4");
	});

	it("rejects a replaced or rewritten file after attachment and session serialization", async () => {
		const file = path.join(testDir.path(), "changed.mp4");
		await Bun.write(file, "clip A");
		const original = JSON.parse(JSON.stringify(await attach(file)));
		await fsp.rename(file, `${file}.old`);
		await Bun.write(file, "clip B");
		expect(await probeVideoReadMetadata(original)).toContain("Attach the file again");
		const replaced = await attach(file);
		await Bun.write(file, "changed contents");
		expect(await executeVideoRead(replaced, { startSeconds: 0, endSeconds: 1, modalities: ["audio"] })).toContain(
			"Attach the file again",
		);
	});

	it("accepts a changed device number only on Darwin and still checks birth time there", async () => {
		if (!invalidRef.sourceIdentity) throw new Error("Missing attachment identity");
		const stat = await fsp.stat(invalidRef.sourcePath, { bigint: true });
		const rebooted = videoFileIdentity({ ...stat, dev: stat.dev + 1n });
		if (process.platform === "darwin") {
			expect(rebooted).toBe(invalidRef.sourceIdentity);
			expect(videoFileIdentity({ ...stat, birthtimeNs: stat.birthtimeNs + 1n })).not.toBe(invalidRef.sourceIdentity);
		} else {
			expect(rebooted).not.toBe(invalidRef.sourceIdentity);
		}
	});

	describe.skipIf(!hasMediaBinaries)("with ffmpeg and ffprobe", () => {
		it("pins probe, seek and audio extraction to inherited handles rather than the attachment path", async () => {
			const spawn = vi.spyOn(Bun, "spawn");
			try {
				const output = await executeVideoRead(video, {
					startSeconds: 0.2,
					endSeconds: 0.8,
					modalities: ["frames", "audio"],
					frames: { fps: 2 },
				});
				if (typeof output === "string") throw new Error(output);
				expect(output.frames?.length).toBeGreaterThan(0);
				expect(output.audio?.audio_url).toStartWith("data:audio/");
				expect(spawn.mock.calls).toHaveLength(3);
				for (const [argv, options] of spawn.mock.calls) {
					expect(argv).not.toContain(video.sourcePath);
					expect(typeof options?.stdin).toBe("number");
					if (process.platform === "win32") expect(argv).toContain("fd:");
				}
			} finally {
				spawn.mockRestore();
			}
		});

		it("passes the project-safe spawn environment to ffprobe and ffmpeg", async () => {
			const spawn = vi.spyOn(Bun, "spawn");
			const safeEnv = vi.spyOn(shellConfig, "projectSafeSpawnEnv");
			try {
				const output = await executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 0.5,
					modalities: ["frames"],
					frames: { fps: 1 },
				});
				if (typeof output === "string") throw new Error(output);
				expect(output.frames?.length).toBe(1);
				expect(spawn.mock.calls.length).toBeGreaterThanOrEqual(2);
				expect(spawn.mock.calls.length).toBe(safeEnv.mock.calls.length);
				for (const [index, [, options]] of spawn.mock.calls.entries()) {
					const filtered = safeEnv.mock.results[index]?.value;
					expect(filtered).toBeDefined();
					// Compare identities without printing process environment values on failure.
					expect(options?.env === filtered).toBe(true);
				}
			} finally {
				safeEnv.mockRestore();
				spawn.mockRestore();
			}
		});

		it("probes display metadata without leaking local paths", async () => {
			const result = await probeVideoReadMetadata(video);
			expect(typeof result).not.toBe("string");
			if (typeof result === "string") return;
			expect(result.width).toBe(64);
			expect(result.height).toBe(48);
			expect(result.source_fps).toBeCloseTo(5, 1);
			expect(result.duration_seconds).toBeGreaterThan(0.8);
			expect(result.duration_seconds).toBeLessThan(1.2);
			expect(result.has_audio).toBe(true);
		});

		it.skipIf(process.platform === "win32")("rejects a canonical attachment replaced by a symlink", async () => {
			const result = await probeVideoReadMetadata(symlink);
			if (typeof result !== "string") throw new Error("Replaced attachment was accepted");
			expect(result).not.toContain(video.sourcePath);
			const read = await executeVideoRead(symlink, { startSeconds: 0, endSeconds: 1, modalities: ["audio"] });
			expect(read).toBe(result);
		});

		it("extracts JPEG frames with timestamps and bounded data URLs", async () => {
			const output = await executeVideoRead(video, {
				startSeconds: 0,
				endSeconds: 1,
				modalities: ["frames"],
				frames: { fps: 2 },
			});
			expect(typeof output).not.toBe("string");
			if (typeof output === "string") return;
			expect(output.frames?.length).toBe(2);
			expect(output.audio).toBeUndefined();
			let prior = Number.NEGATIVE_INFINITY;
			for (const frame of output.frames ?? []) {
				expect(frame.timestamp_seconds).toBeGreaterThanOrEqual(0);
				expect(frame.timestamp_seconds).toBeLessThan(1);
				expect(frame.timestamp_seconds).toBeGreaterThan(prior);
				prior = frame.timestamp_seconds;
				expect(frame.image_url.startsWith("data:image/jpeg;base64,")).toBe(true);
				const jpeg = Buffer.from(frame.image_url.slice("data:image/jpeg;base64,".length), "base64");
				expect(jpeg.byteLength).toBeGreaterThan(2);
				expect(jpeg[0]).toBe(0xff);
				expect(jpeg[1]).toBe(0xd8);
				expect(jpegDimensionsFromBase64(frame.image_url)).toEqual({ width: 64, height: 48 });
			}
		});

		it("applies crop and size and returns frames with the requested dimensions", async () => {
			const output = await executeVideoRead(video, {
				startSeconds: 0,
				endSeconds: 0.5,
				modalities: ["frames"],
				frames: { fps: 1, crop: { x: 8, y: 6, width: 32, height: 24 }, size: { width: 16, height: 12 } },
			});
			expect(typeof output).not.toBe("string");
			if (typeof output === "string") return;
			expect(output.frames?.length).toBe(1);
			expect(jpegDimensionsFromBase64(output.frames![0]!.image_url)).toEqual({ width: 16, height: 12 });
		});

		it("extracts a 24 kHz mono WAV audio slice", async () => {
			const output = await executeVideoRead(video, {
				startSeconds: 0,
				endSeconds: 0.5,
				modalities: ["audio"],
			});
			expect(typeof output).not.toBe("string");
			if (typeof output === "string") return;
			expect(output.frames).toBeUndefined();
			expect(output.audio?.start_seconds).toBe(0);
			expect(output.audio?.audio_url.startsWith("data:audio/wav;base64,")).toBe(true);
			const wav = Buffer.from(output.audio!.audio_url.slice("data:audio/wav;base64,".length), "base64");
			expect(wav.byteLength).toBeGreaterThan(44);
			expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
			expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
			expect(wav.readUInt16LE(22)).toBe(1);
			expect(wav.readUInt32LE(24)).toBe(24_000);
		});

		it("extracts frames and audio together while charging both against the byte budget", async () => {
			const output = await executeVideoRead(video, {
				startSeconds: 0,
				endSeconds: 0.5,
				modalities: ["frames", "audio"],
				frames: { fps: 1 },
			});
			expect(typeof output).not.toBe("string");
			if (typeof output === "string") return;
			expect(output.frames?.length).toBe(1);
			expect(output.audio?.audio_url.startsWith("data:audio/wav;base64,")).toBe(true);
			const frameBytes = output.frames![0].image_url.length;
			const totalBytes = frameBytes + output.audio!.audio_url.length;
			const constrained = (remainingInlineBytes: number) =>
				executeVideoRead(
					video,
					{ startSeconds: 0, endSeconds: 0.5, modalities: ["frames", "audio"], frames: { fps: 1 } },
					{ remainingInlineBytes },
				);
			// WAV header sizes vary by build. A shorter header can trigger the M4A fallback instead.
			const tight = await constrained(totalBytes - 1);
			if (typeof tight === "string") expect(tight).toBe(VIDEO_LIMIT_DIAGNOSTIC);
			else {
				expect(tight.audio?.audio_url).toStartWith("data:audio/mp4;base64,");
				expect(tight.frames![0].image_url.length + tight.audio!.audio_url.length).toBeLessThan(totalBytes);
			}
			// Even 0.5 s of 96 kbps AAC needs 8,000 base64 bytes plus the URL prefix.
			await expect(constrained(frameBytes + 8_000)).resolves.toBe(VIDEO_LIMIT_DIAGNOSTIC);
		});

		it("rejects invalid times, modalities, frame rates, crop, and size", async () => {
			await expect(
				executeVideoRead(video, {
					startSeconds: Number.NaN,
					endSeconds: 1,
					modalities: ["audio"],
				}),
			).resolves.toBe("Specify a finite start and end time.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 1,
					endSeconds: 2,
					modalities: ["audio"],
				}),
			).resolves.toBe("Choose a nonempty interval inside the video.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: [],
				}),
			).resolves.toBe("Invalid modalities or frame options.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
				}),
			).resolves.toBe("Invalid modalities or frame options.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
					frames: { fps: 0 },
				}),
			).resolves.toBe("Choose a positive frame rate.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
					frames: { fps: 1, crop: { x: -1, y: 0, width: 10, height: 10 } },
				}),
			).resolves.toBe("Choose a crop inside the display dimensions.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
					frames: { fps: 1, crop: { x: 60, y: 0, width: 10, height: 10 } },
				}),
			).resolves.toBe("Choose a crop inside the display dimensions.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
					frames: { fps: 1, size: { width: 0, height: 10 } },
				}),
			).resolves.toBe("Choose positive frame dimensions.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
					frames: { fps: 1, size: { width: 100_000, height: 10 } },
				}),
			).resolves.toBe("Choose smaller frame dimensions.");

			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 0.001,
					modalities: ["audio"],
				}),
			).resolves.toBe("Request at least 12.5 milliseconds of audio.");

			await expect(
				executeVideoRead(silent, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["audio"],
				}),
			).resolves.toBe("This video has no audio track.");
		});

		it("rejects a soundtrack request over 20 minutes on both routes before extracting audio", async () => {
			const file = path.join(testDir.path(), "long-gap.mp4");
			// Two frames separated by a timestamp gap avoid encoding a twenty-minute fixture.
			runFfmpeg([
				"-f",
				"lavfi",
				"-i",
				"color=black:size=16x16:rate=1:duration=2",
				"-f",
				"lavfi",
				"-i",
				"anullsrc=r=8000:cl=mono:d=1",
				"-vf",
				"setpts=PTS*1202",
				"-fps_mode",
				"vfr",
				"-c:v",
				"mpeg4",
				"-c:a",
				"aac",
				file,
			]);
			const reference = await prepareVideoPreview(await attach(file));
			for (const read of [executeVideoRead, readSampledVideoFrames]) {
				await expect(
					read(reference, { startSeconds: 0, endSeconds: 1201, modalities: ["audio"] }),
				).resolves.toContain("20 minutes");
			}
		});

		it("enforces frame-count and inline-budget limits", async () => {
			await expect(
				executeVideoRead(video, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
					frames: { fps: MAX_VIDEO_FRAMES + 1 },
				}),
			).resolves.toBe(VIDEO_LIMIT_DIAGNOSTIC);

			await expect(
				executeVideoRead(
					video,
					{
						startSeconds: 0,
						endSeconds: 1,
						modalities: ["frames"],
						frames: { fps: 1 },
					},
					{ remainingInlineBytes: 100 },
				),
			).resolves.toBe(VIDEO_LIMIT_DIAGNOSTIC);

			await expect(
				executeVideoRead(
					video,
					{
						startSeconds: 0,
						endSeconds: 0.5,
						modalities: ["audio"],
					},
					{ remainingInlineBytes: 1_000 },
				),
			).resolves.toBe(VIDEO_LIMIT_DIAGNOSTIC);
		});

		it("rejects non-video and playlist inputs with sanitized diagnostics", async () => {
			const invalid = await probeVideoReadMetadata(invalidRef);
			expect(typeof invalid).toBe("string");
			expect(invalid).not.toContain(testDir.path());
			expect(invalid).not.toContain("not-a-video");

			const playlist = await probeVideoReadMetadata(playlistRef);
			expect(typeof playlist).toBe("string");
			expect(playlist).not.toContain(testDir.path());
			expect(playlist).not.toContain("http://");

			const readPlaylist = await executeVideoRead(playlistRef, {
				startSeconds: 0,
				endSeconds: 1,
				modalities: ["frames"],
				frames: { fps: 1 },
			});
			expect(typeof readPlaylist).toBe("string");
			expect(readPlaylist).not.toContain(testDir.path());
			expect(readPlaylist).not.toContain("http://");
		});

		it("timestamps begin at the requested offset and exclude the end", async () => {
			const result = await executeVideoRead(video, {
				startSeconds: 0.2,
				endSeconds: 0.8,
				modalities: ["frames"],
				frames: { fps: 5 },
			});
			if (typeof result === "string") throw new Error(result);
			expect(result.frames?.map(frame => Number(frame.timestamp_seconds.toFixed(2)))).toEqual([0.2, 0.4, 0.6]);
		});

		describe("Codex Astra sampled frames", () => {
			it("prepares bounded 1 fps previews without upscaling or mutating the reference", async () => {
				const prepared = await prepareVideoPreview(video);
				expect(prepared).not.toBe(video);
				expect(video.codexPreview).toBeUndefined();
				if (!prepared.codexPreview || typeof prepared.codexPreview === "string") {
					throw new Error("Expected a prepared video preview");
				}
				const preview = prepared.codexPreview;
				expect(preview.durationSeconds).toBeGreaterThan(0.8);
				expect(preview.width).toBe(64);
				expect(preview.height).toBe(48);
				expect(preview.frames.length).toBeGreaterThanOrEqual(1);
				expect(preview.frames.length).toBeLessThanOrEqual(8);
				expect(preview.frames[0]!.timestamp_seconds).toBe(0);
				for (const frame of preview.frames) {
					expect(jpegDimensionsFromBase64(frame.image_url)).toEqual({ width: 64, height: 48 });
				}
				for (let index = 1; index < preview.frames.length; index++) {
					expect(
						preview.frames[index]!.timestamp_seconds - preview.frames[index - 1]!.timestamp_seconds,
					).toBeCloseTo(1, 5);
				}
				const totalBytes = preview.frames.reduce((sum, frame) => sum + frame.image_url.length, 0);
				expect(totalBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
			});

			it("uniformly samples long previews up to 8 frames including late scenes", async () => {
				const prepared = await prepareVideoPreview(long);
				if (!prepared.codexPreview || typeof prepared.codexPreview === "string") {
					throw new Error("Expected a prepared video preview");
				}
				const preview = prepared.codexPreview;
				expect(preview.frames.length).toBe(8);
				const timestamps = preview.frames.map(frame => frame.timestamp_seconds);
				expect(timestamps[0]).toBe(0);
				expect(timestamps[7]!).toBeGreaterThan(preview.durationSeconds * 0.8);
				expect(timestamps[7]!).toBeLessThan(preview.durationSeconds);
				const firstGap = timestamps[1]! - timestamps[0]!;
				for (let index = 1; index < timestamps.length; index++) {
					expect(timestamps[index]! - timestamps[index - 1]!).toBeCloseTo(firstGap, 3);
				}
				for (const frame of preview.frames) {
					expect(jpegDimensionsFromBase64(frame.image_url)).toEqual({ width: 160, height: 90 });
				}
				const totalBytes = preview.frames.reduce((sum, frame) => sum + frame.image_url.length, 0);
				expect(totalBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
			});

			it("caps previews at 640 and follow-ups at 1280 while preserving aspect", async () => {
				const prepared = await prepareVideoPreview(large);
				if (!prepared.codexPreview || typeof prepared.codexPreview === "string") {
					throw new Error("Expected a prepared video preview");
				}
				expect(prepared.codexPreview.width).toBe(1600);
				expect(prepared.codexPreview.height).toBe(900);
				expect(jpegDimensionsFromBase64(prepared.codexPreview.frames[0]!.image_url)).toEqual({
					width: 640,
					height: 360,
				});

				const capped = await readSampledVideoFrames(prepared, {
					startSeconds: 0,
					endSeconds: 0.5,
					modalities: ["frames"],
					frames: { fps: 1 },
				});
				if (typeof capped === "string") throw new Error(capped);
				expect(capped.frames?.length).toBe(1);
				expect(capped.audio).toBeUndefined();
				expect(jpegDimensionsFromBase64(capped.frames![0]!.image_url)).toEqual({ width: 1280, height: 720 });

				const smaller = await readSampledVideoFrames(prepared, {
					startSeconds: 0,
					endSeconds: 0.5,
					modalities: ["frames"],
					frames: { fps: 1, size: { width: 320, height: 180 } },
				});
				if (typeof smaller === "string") throw new Error(smaller);
				expect(jpegDimensionsFromBase64(smaller.frames![0]!.image_url)).toEqual({ width: 320, height: 180 });

				const clamped = await readSampledVideoFrames(prepared, {
					startSeconds: 0,
					endSeconds: 0.5,
					modalities: ["frames"],
					frames: { fps: 1, size: { width: 2560, height: 1440 } },
				});
				if (typeof clamped === "string") throw new Error(clamped);
				expect(jpegDimensionsFromBase64(clamped.frames![0]!.image_url)).toEqual({ width: 1280, height: 720 });
			});

			it("respects fps, accurate offsets for single short intervals, and crop", async () => {
				const prepared = await prepareVideoPreview(video);
				const offset = await readSampledVideoFrames(prepared, {
					startSeconds: 0.4,
					endSeconds: 0.5,
					modalities: ["frames"],
					frames: { fps: 10 },
				});
				if (typeof offset === "string") throw new Error(offset);
				expect(offset.frames?.length).toBe(1);
				expect(offset.frames![0]!.timestamp_seconds).toBeCloseTo(0.4, 5);

				const rate = await readSampledVideoFrames(prepared, {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
					frames: { fps: 3 },
				});
				if (typeof rate === "string") throw new Error(rate);
				expect(rate.frames?.length).toBe(3);
				expect(rate.frames?.map(frame => Number(frame.timestamp_seconds.toFixed(2)))).toEqual([0, 0.33, 0.67]);

				const cropped = await readSampledVideoFrames(prepared, {
					startSeconds: 0,
					endSeconds: 0.5,
					modalities: ["frames"],
					frames: { fps: 1, crop: { x: 8, y: 6, width: 32, height: 24 }, size: { width: 16, height: 12 } },
				});
				if (typeof cropped === "string") throw new Error(cropped);
				expect(jpegDimensionsFromBase64(cropped.frames![0]!.image_url)).toEqual({ width: 16, height: 12 });
			});

			it("enforces the 12-frame cap, audio and inline budgets, and reads without a preview", async () => {
				const prepared = await prepareVideoPreview(video);
				const request = {
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"] as const,
					frames: { fps: 1 },
				};
				const tooMany = await readSampledVideoFrames(prepared, { ...request, frames: { fps: 13 } });
				expect(typeof tooMany).toBe("string");
				expect(tooMany as string).toContain("12");
				await expect(readSampledVideoFrames(prepared, request, { remainingInlineBytes: 100 })).resolves.toBe(
					VIDEO_LIMIT_DIAGNOSTIC,
				);
				const audio = await readSampledVideoFrames(prepared, {
					...request,
					modalities: ["frames", "audio"],
				});
				if (typeof audio === "string") throw new Error(audio);
				expect(audio.frames).toHaveLength(1);
				expect(audio.audio?.audio_url).toStartWith("data:audio/wav;base64,");
				await expect(
					readSampledVideoFrames(
						prepared,
						{ startSeconds: 0, endSeconds: 1, modalities: ["audio"] },
						{ remainingAudioBytes: 100 },
					),
				).resolves.toBe(VIDEO_LIMIT_DIAGNOSTIC);
				// A clip attached on a native route has no preview, but stays readable after a model switch.
				const withoutPreview = await readSampledVideoFrames(video, request);
				if (typeof withoutPreview === "string") throw new Error(withoutPreview);
				expect(withoutPreview.frames).toHaveLength(1);
			});

			it("revalidates the original for a short crop after automatic preview failure", async () => {
				const changedPath = path.join(testDir.path(), "codex-changed.mp4");
				await fsp.copyFile(video.sourcePath, changedPath);
				const failedPreview = { ...(await attach(changedPath)), codexPreview: VIDEO_LIMIT_DIAGNOSTIC };
				const request = {
					startSeconds: 0.4,
					endSeconds: 0.5,
					modalities: ["frames"] as const,
					frames: { fps: 10, crop: { x: 8, y: 6, width: 32, height: 24 }, size: { width: 16, height: 12 } },
				};
				const cropped = await readSampledVideoFrames(failedPreview, request);
				if (typeof cropped === "string") throw new Error(cropped);
				expect(cropped.frames?.length).toBe(1);
				expect(jpegDimensionsFromBase64(cropped.frames![0]!.image_url)).toEqual({ width: 16, height: 12 });

				await Bun.write(changedPath, "changed after attachment");
				await expect(readSampledVideoFrames(failedPreview, request)).resolves.toBe(
					"The attached video changed or is unavailable. Attach the file again.",
				);
			});

			it("handles cancellation and sanitized preview diagnostics", async () => {
				const controller = new AbortController();
				controller.abort();
				const cancelled = await prepareVideoPreview(video, controller.signal);
				expect(cancelled.codexPreview).toBe("The video read was cancelled.");
				expect(video.codexPreview).toBeUndefined();
				const prepared = await prepareVideoPreview(video);
				await expect(
					readSampledVideoFrames(
						prepared,
						{ startSeconds: 0, endSeconds: 0.5, modalities: ["frames"], frames: { fps: 1 } },
						{ signal: controller.signal },
					),
				).resolves.toBe("The video read was cancelled.");
				const missing = await prepareVideoPreview({
					...invalidRef,
					sourcePath: path.join(testDir.path(), "missing.mp4"),
				});
				expect(typeof missing.codexPreview).toBe("string");
				expect(missing.codexPreview as string).not.toContain(testDir.path());
			});
		});
	});
});
