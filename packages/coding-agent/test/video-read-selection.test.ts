import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { VideoReferenceContent } from "@gajae-code/ai/core";
import { VIDEO_LIMIT_DIAGNOSTIC } from "@gajae-code/ai/video-limits";
import { TempDir } from "@gajae-code/utils/temp";
import { createVideoReference } from "../src/utils/video";
import { readVideoSelection, type VideoSelection } from "../src/utils/video-read";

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

function averageColor(dataUrl: string): [number, number, number] {
	const prefix = "data:image/jpeg;base64,";
	if (!dataUrl.startsWith(prefix)) throw new Error("Expected a JPEG data URL");
	const jpeg = Buffer.from(dataUrl.slice(prefix.length), "base64");
	const result = Bun.spawnSync(
		[
			"ffmpeg",
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"image2pipe",
			"-i",
			"pipe:0",
			"-frames:v",
			"1",
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
			"pipe:1",
		],
		{ stdin: jpeg, stdout: "pipe", stderr: "pipe" },
	);
	if (result.exitCode !== 0) {
		throw new Error(`Frame decode failed: ${new TextDecoder().decode(result.stderr)}`);
	}
	const raw = result.stdout;
	let red = 0;
	let green = 0;
	let blue = 0;
	let count = 0;
	for (let offset = 0; offset + 2 < raw.byteLength; offset += 3) {
		red += raw[offset]!;
		green += raw[offset + 1]!;
		blue += raw[offset + 2]!;
		count++;
	}
	if (!count) throw new Error("Decoded frame has no pixels");
	return [red / count, green / count, blue / count];
}

function classifyColor(dataUrl: string): "red" | "green" | "blue" {
	const [red, green, blue] = averageColor(dataUrl);
	if (red > 180 && green < 60 && blue < 60) return "red";
	if (green > 180 && red < 60 && blue < 60) return "green";
	if (blue > 180 && red < 60 && green < 60) return "blue";
	throw new Error(`Unexpected frame color: ${red.toFixed(1)}, ${green.toFixed(1)}, ${blue.toFixed(1)}`);
}

describe("video_read selection", () => {
	let testDir: TempDir;
	let missingRef: VideoReferenceContent;
	let color: VideoReferenceContent;
	let vfr: VideoReferenceContent;
	let large: VideoReferenceContent;
	let broken: VideoReferenceContent;

	async function attach(file: string): Promise<VideoReferenceContent> {
		const ref = await createVideoReference(file);
		if (!ref) throw new Error("Failed to attach test clip");
		return ref;
	}

	beforeAll(async () => {
		testDir = TempDir.createSync("@gjc-video-read-selection-test-");
		const missingPath = path.join(testDir.path(), "missing.mp4");
		missingRef = { type: "video", videoId: "missing", mimeType: "video/mp4", sourcePath: missingPath };
		if (!hasMediaBinaries) return;
		const colorPath = path.join(testDir.path(), "colors.mp4");
		const vfrPath = path.join(testDir.path(), "vfr.mp4");
		const largePath = path.join(testDir.path(), "large.mp4");
		const brokenPath = path.join(testDir.path(), "broken.mp4");
		await Bun.write(brokenPath, "not a video\n");
		runFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"color=c=red:s=64x48:r=5:d=1",
			"-f",
			"lavfi",
			"-i",
			"color=c=lime:s=64x48:r=5:d=1",
			"-f",
			"lavfi",
			"-i",
			"color=c=blue:s=64x48:r=5:d=1",
			"-filter_complex",
			"[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]",
			"-map",
			"[v]",
			"-c:v",
			"mpeg4",
			// FFmpeg 7 can pass concat's microsecond time base to MPEG-4, which rejects it.
			"-enc_time_base",
			"1:5",
			"-q:v",
			"2",
			colorPath,
		]);
		runFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"color=c=red:s=32x24:r=5:d=1",
			"-f",
			"lavfi",
			"-i",
			"color=c=lime:s=32x24:r=5:d=1",
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0,setpts='PTS+if(gte(N,5),0.25/TB,0)',format=yuv420p[v]",
			"-map",
			"[v]",
			"-c:v",
			"mpeg4",
			"-enc_time_base",
			"1:5",
			"-q:v",
			"2",
			"-fps_mode",
			"vfr",
			vfrPath,
		]);
		runFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"color=c=red:s=1600x900:r=1:d=1",
			"-an",
			"-c:v",
			"mpeg4",
			"-q:v",
			"2",
			largePath,
		]);
		color = await attach(colorPath);
		vfr = await attach(vfrPath);
		large = await attach(largePath);
		broken = await attach(brokenPath);
	});

	afterAll(() => {
		testDir.removeSync();
	});

	it("cancels an already aborted selection before touching the file", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(readVideoSelection(missingRef, { frame: 0 }, { signal: controller.signal })).resolves.toBe(
			"The video read was cancelled.",
		);
	});

	describe.skipIf(!hasMediaBinaries)("with ffmpeg and ffprobe", () => {
		it("reports frame PTS on the same timeline as time-based seeks for offset containers", async () => {
			const file = path.join(testDir.path(), "offset.mp4");
			runFfmpeg(["-i", color.sourcePath, "-c", "copy", "-output_ts_offset", "5", file]);
			const ref = await attach(file);
			for (const frame of [0, 2, 7]) {
				const selected = await readVideoSelection(ref, { frame });
				if (typeof selected === "string") throw new Error(selected);
				const seconds = selected.frames[0].timestamp_seconds;
				expect(seconds).toBeCloseTo(frame / 5, 3);
				const sought = await readVideoSelection(ref, { seconds });
				if (typeof sought === "string") throw new Error(sought);
				expect(classifyColor(sought.frames[0].image_url)).toBe(classifyColor(selected.frames[0].image_url));
			}
		});

		it("reads one exact frame number, its colors, and its real display timestamp", async () => {
			const result = await readVideoSelection(color, { frame: 7 });
			if (typeof result === "string") throw new Error(result);
			expect(result.metadata.width).toBe(64);
			expect(result.metadata.height).toBe(48);
			expect(result.metadata.has_audio).toBe(false);
			expect(result.metadata.duration_seconds).toBeCloseTo(3, 2);
			expect(result.frames).toHaveLength(1);
			expect(result.frames[0]!.timestamp_seconds).toBeCloseTo(1.4, 3);
			expect(classifyColor(result.frames[0]!.image_url)).toBe("green");

			const first = await readVideoSelection(color, { frame: 2 });
			if (typeof first === "string") throw new Error(first);
			expect(classifyColor(first.frames[0]!.image_url)).toBe("red");
			expect(first.frames[0]!.timestamp_seconds).toBeCloseTo(0.4, 3);

			const last = await readVideoSelection(color, { frame: 14 });
			if (typeof last === "string") throw new Error(last);
			expect(classifyColor(last.frames[0]!.image_url)).toBe("blue");
			expect(last.frames[0]!.timestamp_seconds).toBeCloseTo(2.8, 3);
		});

		it("selects VFR frame indexes exactly and reports the real presentation time", async () => {
			const result = await readVideoSelection(vfr, { frame: 5 });
			if (typeof result === "string") throw new Error(result);
			const fps = result.metadata.source_fps;
			expect(fps ?? 0).toBeGreaterThan(4);
			// The gap at the color change distinguishes decoded PTS from the fallback.
			expect(5 / fps!).not.toBeCloseTo(1.2, 3);
			expect(result.frames).toHaveLength(1);
			expect(classifyColor(result.frames[0]!.image_url)).toBe("green");
			expect(result.frames[0]!.timestamp_seconds).toBeCloseTo(1.2, 3);
		});

		it("reads one frame at a selected timestamp", async () => {
			const result = await readVideoSelection(color, { seconds: 1.4 });
			if (typeof result === "string") throw new Error(result);
			expect(result.frames).toHaveLength(1);
			expect(result.frames[0]!.timestamp_seconds).toBeCloseTo(1.4, 5);
			expect(classifyColor(result.frames[0]!.image_url)).toBe("green");

			const blue = await readVideoSelection(color, { seconds: 2.2 });
			if (typeof blue === "string") throw new Error(blue);
			expect(classifyColor(blue.frames[0]!.image_url)).toBe("blue");
		});

		it("samples up to eight frames across a selected interval", async () => {
			const result = await readVideoSelection(color, { startSeconds: 0, endSeconds: 3 });
			if (typeof result === "string") throw new Error(result);
			expect(result.frames).toHaveLength(8);
			expect(result.frames[0]!.timestamp_seconds).toBe(0);
			expect(result.frames[result.frames.length - 1]!.timestamp_seconds).toBeLessThan(3);
			let prior = Number.NEGATIVE_INFINITY;
			for (const frame of result.frames) {
				expect(frame.timestamp_seconds).toBeGreaterThan(prior);
				prior = frame.timestamp_seconds;
			}
			const sampledColors = result.frames.map(frame => classifyColor(frame.image_url));
			expect(sampledColors).toContain("red");
			expect(sampledColors).toContain("green");
			expect(sampledColors).toContain("blue");

			const narrow = await readVideoSelection(color, { startSeconds: 1, endSeconds: 2 });
			if (typeof narrow === "string") throw new Error(narrow);
			expect(narrow.frames).toHaveLength(5);
			for (const frame of narrow.frames) {
				expect(classifyColor(frame.image_url)).toBe("green");
				expect(frame.timestamp_seconds).toBeGreaterThanOrEqual(1);
				expect(frame.timestamp_seconds).toBeLessThan(2);
			}
		});

		it("bounds selected frame dimensions while preserving source metadata", async () => {
			const result = await readVideoSelection(large, { frame: 0 });
			if (typeof result === "string") throw new Error(result);
			expect(result.metadata.width).toBe(1600);
			expect(result.metadata.height).toBe(900);
			expect(jpegDimensionsFromBase64(result.frames[0]!.image_url)).toEqual({ width: 1280, height: 720 });
			expect(classifyColor(result.frames[0]!.image_url)).toBe("red");

			const atTime = await readVideoSelection(large, { seconds: 0 });
			if (typeof atTime === "string") throw new Error(atTime);
			expect(jpegDimensionsFromBase64(atTime.frames[0]!.image_url)).toEqual({ width: 1280, height: 720 });
		});

		it("returns short path-free diagnostics for invalid selections and media", async () => {
			const cases: [VideoSelection, string][] = [
				[{ frame: -1 }, "Choose a non-negative whole frame number."],
				[{ frame: 1.5 }, "Choose a non-negative whole frame number."],
				[{ frame: 15 }, "Choose a frame number inside the video."],
				[{ seconds: -1 }, "Choose a timestamp inside the video."],
				[{ seconds: 3 }, "Choose a timestamp inside the video."],
				[{ seconds: Number.NaN }, "Choose a timestamp inside the video."],
				[{ startSeconds: 2, endSeconds: 1 }, "Choose a nonempty interval inside the video."],
				[{ startSeconds: -1, endSeconds: 1 }, "Choose a nonempty interval inside the video."],
				[{ startSeconds: 0, endSeconds: Number.NaN }, "Specify a finite start and end time."],
			];
			for (const [selection, message] of cases) {
				const result = await readVideoSelection(color, selection);
				expect(result).toBe(message);
				expect(result).not.toContain(testDir.path());
			}
			const unknown = await readVideoSelection(color, {} as unknown as VideoSelection);
			expect(unknown).toBe("Choose a frame, timestamp, or interval.");

			const missing = await readVideoSelection(
				{ ...color, sourcePath: path.join(testDir.path(), "missing.mp4") },
				{ frame: 0 },
			);
			expect(typeof missing).toBe("string");
			expect(missing as string).not.toContain(testDir.path());
			expect(missing as string).not.toContain("missing.mp4");
			const invalid = await readVideoSelection(broken, { frame: 0 });
			expect(typeof invalid).toBe("string");
			expect(invalid as string).not.toContain(testDir.path());
		});

		it("enforces inline byte budgets for selected frames", async () => {
			await expect(readVideoSelection(color, { frame: 2 }, { remainingInlineBytes: 0 })).resolves.toBe(
				VIDEO_LIMIT_DIAGNOSTIC,
			);
			await expect(readVideoSelection(color, { frame: 2 }, { remainingInlineBytes: Number.NaN })).resolves.toBe(
				VIDEO_LIMIT_DIAGNOSTIC,
			);
			const frame = await readVideoSelection(color, { frame: 2 });
			if (typeof frame === "string") throw new Error(frame);
			const length = frame.frames[0]!.image_url.length;
			await expect(readVideoSelection(color, { frame: 2 }, { remainingInlineBytes: length - 1 })).resolves.toBe(
				VIDEO_LIMIT_DIAGNOSTIC,
			);
			const exact = await readVideoSelection(color, { frame: 2 }, { remainingInlineBytes: length });
			if (typeof exact === "string") throw new Error(exact);
			expect(exact.frames[0]!.image_url.length).toBe(length);
		});

		it("uses inherited file handles rather than attachment paths", async () => {
			const spawn = vi.spyOn(Bun, "spawn");
			try {
				const result = await readVideoSelection(color, { frame: 2 });
				if (typeof result === "string") throw new Error(result);
				expect(spawn.mock.calls.length).toBeGreaterThanOrEqual(2);
				for (const [argv, options] of spawn.mock.calls) {
					expect(argv).not.toContain(color.sourcePath);
					expect(typeof options?.stdin).toBe("number");
				}
			} finally {
				spawn.mockRestore();
			}
		});

		it("cancels a selection aborted while decoding", async () => {
			const controller = new AbortController();
			const pending = readVideoSelection(color, { frame: 7 }, { signal: controller.signal });
			controller.abort();
			await expect(pending).resolves.toBe("The video read was cancelled.");
		});
	});
});
