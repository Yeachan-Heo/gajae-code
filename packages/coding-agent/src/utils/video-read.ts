/** Client video decoding adapted from oh-my-pi (MIT), 180c1f056c8d.
 * https://developers.openai.com/api/docs/guides/tools-video-understanding
 */
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	VideoMetadataWireOutput,
	VideoReadFrameOptions,
	VideoReadMediaWireOutput,
	VideoReferenceContent,
} from "@gajae-code/ai/core";
import {
	MAX_VIDEO_FRAMES,
	MAX_VIDEO_INLINE_BYTES,
	MAX_VIDEO_MEDIA_BYTES,
	VIDEO_LIMIT_DIAGNOSTIC,
} from "@gajae-code/ai/video-limits";
import { TempDir } from "@gajae-code/utils/temp";
import { $which } from "@gajae-code/utils/which";
import { videoFileIdentity } from "./video";

const AUDIO_RATE = 24_000;
const CANCELLED = "The video read was cancelled.";
const REATTACH = "The attached video changed or is unavailable. Attach the file again.";
const PROBE_FAILED = "The decoder could not inspect this video.";
const READ_FAILED = "The decoder could not read this interval.";
const JPEG_PREFIX = "data:image/jpeg;base64,";
const CODEX_PREVIEW_MAX_FRAMES = 8;
const CODEX_PREVIEW_MAX_SIDE = 640;
const CODEX_PREVIEW_MAX_INLINE_BYTES = 4 * 1024 * 1024;
const CODEX_FOLLOWUP_MAX_FRAMES = 12;
const CODEX_FOLLOWUP_MAX_SIDE = 1280;
const CODEX_FOLLOWUP_MAX_INLINE_BYTES = 8 * 1024 * 1024;
const CODEX_PREVIEW_UNAVAILABLE = "The video preview is unavailable. Attach the video again.";
const CODEX_FRAMES_ONLY = "The Codex video reader only returns frames.";
const CODEX_FRAME_LIMIT =
	"The Codex video reader supports at most 12 frames. Use a shorter interval or lower frame rate.";
// Never let a file masquerade as a playlist, concat script or network stream.
const INPUT_FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf";

/** Only locally authored, path-free diagnostics may be sent back to the model. */
class VideoDiagnostic extends Error {}

interface VideoInput {
	arg: string;
	fd: number;
	windowsSource?: { file: string; sourceIdentity: string };
	signal?: AbortSignal;
}

interface ProbeStream {
	index: number;
	codec_type: string;
	width: number;
	height: number;
	sample_aspect_ratio?: string;
	avg_frame_rate?: string;
	r_frame_rate?: string;
	duration?: string;
	disposition?: { default?: number; attached_pic?: number };
	tags?: { rotate?: string };
	side_data_list?: { rotation?: number }[];
}

interface VideoInfo {
	metadata: VideoMetadataWireOutput;
	stream: number;
	scalePixels: boolean;
}

export interface VideoReadSegmentRequest {
	readonly startSeconds: number;
	readonly endSeconds: number;
	readonly modalities: readonly ("frames" | "audio")[];
	readonly frames?: VideoReadFrameOptions | null;
}

export interface VideoReadExecutionOptions {
	readonly signal?: AbortSignal;
	readonly remainingInlineBytes?: number;
	readonly remainingAudioBytes?: number;
}

async function matchesVideoFile(file: string, sourceIdentity: string, handle: fs.FileHandle): Promise<boolean> {
	if ((await fs.realpath(file)) !== file) return false;
	const current = await fs.lstat(file, { bigint: true });
	if (!current.isFile() || !current.size || videoFileIdentity(current) !== sourceIdentity) return false;
	// Compare devices only within this live snapshot, never across APFS boots.
	const opened = await handle.stat({ bigint: true });
	return (
		opened.isFile() &&
		opened.size > 0n &&
		opened.dev === current.dev &&
		opened.ino === current.ino &&
		videoFileIdentity(opened) === sourceIdentity
	);
}

async function withVideo<T>(
	{ sourcePath: file, sourceIdentity }: VideoReferenceContent,
	signal: AbortSignal | undefined,
	run: (input: VideoInput, info: VideoInfo) => Promise<T>,
): Promise<T | string> {
	if (signal?.aborted) return CANCELLED;
	let handle: fs.FileHandle | undefined;
	try {
		// Attachments already store canonical paths. Do not follow a replacement symlink.
		if (!sourceIdentity || !path.isAbsolute(file) || (await fs.realpath(file)) !== file) return REATTACH;
		const { constants } = nodeFs;
		const flags = process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
		handle = await fs.open(file, constants.O_RDONLY | flags);
		if (!(await matchesVideoFile(file, sourceIdentity, handle))) return REATTACH;
		const windowsSource = process.platform === "win32" ? { file, sourceIdentity } : undefined;
		const arg = windowsSource ? "fd:" : process.platform === "linux" ? "/proc/self/fd/0" : "/dev/fd/0";
		const input = { arg, fd: handle.fd, windowsSource, signal };
		const info = await probe(input);
		const output = await run(input, info);
		// Discard media if a writer modified the file during the decode.
		if (!(await matchesVideoFile(file, sourceIdentity, handle))) return REATTACH;
		return signal?.aborted ? CANCELLED : output;
	} catch (error) {
		if (signal?.aborted) return CANCELLED;
		return error instanceof VideoDiagnostic ? error.message : handle ? PROBE_FAILED : REATTACH;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/** Consume stdout with backpressure. On cancellation, timeout or overflow, reap the
 * decoder before closing its file descriptor or removing temporary output. */
async function decode(
	input: VideoInput,
	name: "ffprobe" | "ffmpeg",
	args: string[],
	consume: (chunk: Uint8Array) => void,
): Promise<void> {
	const { signal } = input;
	if (signal?.aborted) throw new VideoDiagnostic(CANCELLED);
	const binary = $which(name);
	if (!binary) throw new VideoDiagnostic(`Video reading requires ${name} on PATH.`);
	const failure = name === "ffprobe" ? PROBE_FAILED : READ_FAILED;
	// Windows has no /dev/fd. FFmpeg's seekable fd: consumes the inherited file
	// offset, so give each process its own verified handle, never the pathname.
	const source = input.windowsSource;
	await using handle = source ? await fs.open(source.file, "r") : undefined;
	if (source && handle && !(await matchesVideoFile(source.file, source.sourceIdentity, handle))) {
		throw new VideoDiagnostic(REATTACH);
	}
	if (signal?.aborted) throw new VideoDiagnostic(CANCELLED);
	const options = ["-protocol_whitelist", source ? "fd" : "file", "-format_whitelist", INPUT_FORMATS];
	const child = Bun.spawn([binary, "-v", "error", ...options, ...args], {
		stdin: handle?.fd ?? input.fd,
		stdout: "pipe",
		stderr: "ignore",
	});
	const stop = () => {
		if (child.exitCode === null) child.kill("SIGKILL");
	};
	let timedOut = false;
	const timer = setTimeout(
		() => {
			timedOut = true;
			stop();
		},
		name === "ffprobe" ? 15_000 : 120_000,
	);
	signal?.addEventListener("abort", stop, { once: true });
	try {
		for await (const chunk of child.stdout) consume(chunk);
		if ((await child.exited) !== 0) throw new VideoDiagnostic(failure);
	} catch (error) {
		stop();
		await child.exited;
		if (timedOut) throw new VideoDiagnostic("The video decoder timed out. Try a shorter interval.");
		throw error instanceof VideoDiagnostic ? error : new VideoDiagnostic(failure);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
	}
}

function ratio(value?: string): number {
	const [num, den = 1] = (value ?? "").split(/[:/]/).map(Number);
	const result = num / den;
	return Number.isFinite(result) && result > 0 ? result : 0;
}

function validSize(width: number, height: number): boolean {
	return (
		Number.isSafeInteger(width) &&
		Number.isSafeInteger(height) &&
		width > 0 &&
		height > 0 &&
		width <= 16_384 &&
		height <= 16_384 &&
		width * height <= 64 * 1024 * 1024
	);
}

async function probe(input: VideoInput): Promise<VideoInfo> {
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	await decode(input, "ffprobe", ["-print_format", "json", "-show_format", "-show_streams", input.arg], chunk => {
		bytes += chunk.length;
		if (bytes > 8 * 1024 * 1024) throw new VideoDiagnostic(PROBE_FAILED);
		chunks.push(chunk);
	});
	const { streams, format }: { streams: ProbeStream[]; format: { duration?: string } } = JSON.parse(
		Buffer.concat(chunks).toString(),
	);
	const videos = streams.filter(s => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
	const video = videos.find(s => s.disposition?.default === 1) ?? videos[0];
	if (!video) throw new VideoDiagnostic("The file has no video stream.");
	const duration = Number(format.duration) || Number(video.duration);
	const fps = ratio(video.avg_frame_rate) || ratio(video.r_frame_rate);
	if (!Number.isFinite(duration) || duration <= 0 || !fps)
		throw new VideoDiagnostic("The file needs a positive duration and measurable frame rate.");
	const rotation = Number(
		video.side_data_list?.find(s => s.rotation !== undefined)?.rotation ?? video.tags?.rotate ?? 0,
	);
	if (!Number.isFinite(rotation) || rotation % 90 !== 0)
		throw new VideoDiagnostic("Only right-angle display rotations are supported.");
	const aspect = ratio(video.sample_aspect_ratio) || 1;
	let width = Math.round(video.width * aspect),
		height = video.height;
	if (rotation % 180 !== 0) [width, height] = [height, width];
	if (!validSize(video.width, video.height) || !validSize(width, height))
		throw new VideoDiagnostic("The file has invalid video dimensions.");
	return {
		metadata: {
			duration_seconds: duration,
			width,
			height,
			source_fps: fps,
			has_audio: streams.some(s => s.codec_type === "audio"),
		},
		stream: video.index,
		scalePixels: aspect !== 1,
	};
}

export function probeVideoReadMetadata(
	reference: VideoReferenceContent,
	signal?: AbortSignal,
): Promise<VideoMetadataWireOutput | string> {
	return withVideo(reference, signal, async (_input, info) => info.metadata);
}

async function readFrames(
	input: VideoInput,
	info: VideoInfo,
	start: number,
	end: number,
	options: VideoReadFrameOptions,
	remaining: number,
	// Codex seeks individual samples instead of decoding a whole long recording.
	singleFrameMaxSide?: number,
) {
	const { fps, crop, size } = options;
	if (!Number.isFinite(fps) || fps <= 0) throw new VideoDiagnostic("Choose a positive frame rate.");
	const count = singleFrameMaxSide ? 1 : Math.ceil((end - start) * fps);
	if (count > MAX_VIDEO_FRAMES || remaining <= 0) throw new VideoDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
	const { width, height } = info.metadata;
	const filters = singleFrameMaxSide ? [] : [`fps=${fps}:start_time=0:round=near`];
	if (info.scalePixels) filters.push(`scale=${width}:${height}:flags=bilinear`);
	if (crop) {
		const { x, y, width: w, height: h } = crop;
		if (
			!Number.isSafeInteger(x) ||
			!Number.isSafeInteger(y) ||
			x < 0 ||
			y < 0 ||
			!validSize(w, h) ||
			x + w > width ||
			y + h > height
		)
			throw new VideoDiagnostic("Choose a crop inside the display dimensions.");
		filters.push(`crop=${w}:${h}:${x}:${y}:exact=1`);
	}
	if (size) {
		if (
			!Number.isSafeInteger(size.width) ||
			!Number.isSafeInteger(size.height) ||
			size.width <= 0 ||
			size.height <= 0
		)
			throw new VideoDiagnostic("Choose positive frame dimensions.");
		if (!validSize(size.width, size.height)) throw new VideoDiagnostic("Choose smaller frame dimensions.");
	}
	const original = size ?? crop ?? info.metadata;
	const target = singleFrameMaxSide ? (fitWithin(original.width, original.height, singleFrameMaxSide) ?? size) : size;
	if (target) filters.push(`scale=${target.width}:${target.height}:flags=lanczos`);
	// mpjpeg supplies an exact Content-length per JPEG. Limit each frame before
	// allocation, rather than writing an unbounded directory of temporary frames.
	const frames: NonNullable<VideoReadMediaWireOutput["frames"]> = [];
	let header = "";
	let jpeg: Buffer | undefined;
	let offset = 0;
	await decode(
		input,
		"ffmpeg",
		[
			"-nostdin",
			"-ss",
			start.toFixed(6),
			"-i",
			input.arg,
			"-t",
			(end - start).toFixed(6),
			"-map",
			`0:${info.stream}`,
			...(filters.length ? ["-vf", filters.join(",")] : []),
			"-frames:v",
			String(count),
			"-c:v",
			"mjpeg",
			"-q:v",
			"5",
			"-f",
			"mpjpeg",
			"pipe:1",
		],
		chunk => {
			let cursor = 0;
			while (cursor < chunk.length) {
				if (!jpeg) {
					header += String.fromCharCode(chunk[cursor++]!);
					if (header.length > 512) throw new VideoDiagnostic(READ_FAILED);
					if (!header.endsWith("\r\n\r\n")) continue;
					const length = Number(/Content-length: (\d+)\r\n/i.exec(header)?.[1]);
					if (!Number.isSafeInteger(length) || length <= 0) throw new VideoDiagnostic(READ_FAILED);
					remaining -= JPEG_PREFIX.length + 4 * Math.ceil(length / 3);
					if (length > MAX_VIDEO_MEDIA_BYTES || remaining < 0 || frames.length >= count)
						throw new VideoDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
					jpeg = Buffer.allocUnsafe(length);
					header = "";
					offset = 0;
				}
				const bytes = Math.min(chunk.length - cursor, jpeg.length - offset);
				jpeg.set(chunk.subarray(cursor, cursor + bytes), offset);
				cursor += bytes;
				offset += bytes;
				if (offset === jpeg.length) {
					const timestamp = start + frames.length / fps;
					if (timestamp < end)
						frames.push({ timestamp_seconds: timestamp, image_url: JPEG_PREFIX + jpeg.toBase64() });
					jpeg = undefined;
				}
			}
		},
	);
	if (jpeg || (!frames.length && !singleFrameMaxSide))
		throw new VideoDiagnostic("No complete frame falls inside this interval. Try a wider interval.");
	return { frames, remaining };
}

function codexPreviewTimestamps(duration: number, sourceFps: number): number[] {
	const shortCount = Math.max(1, Math.ceil(duration));
	if (shortCount <= CODEX_PREVIEW_MAX_FRAMES) {
		return Array.from({ length: shortCount }, (_, index) => index);
	}
	const count = CODEX_PREVIEW_MAX_FRAMES;
	const fps = Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : 1;
	const margin = Math.min(duration * 0.25, Math.max(1.5 / fps, duration * 0.001, 0.01));
	const last = Math.max(0, duration - margin);
	return Array.from({ length: count }, (_, index) => (last * index) / (count - 1));
}

function fitWithin(width: number, height: number, maxSide: number): { width: number; height: number } | undefined {
	const longest = Math.max(width, height);
	if (longest <= maxSide) return undefined;
	const scale = maxSide / longest;
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

async function sampleCodexFrames(
	input: VideoInput,
	info: VideoInfo,
	timestamps: number[],
	end: number,
	options: VideoReadFrameOptions,
	remaining: number,
	maxSide: number,
) {
	const frames: NonNullable<VideoReadMediaWireOutput["frames"]> = [];
	for (const timestamp of timestamps) {
		if (timestamp >= end) break;
		const result = await readFrames(input, info, timestamp, end, options, remaining, maxSide);
		remaining = result.remaining;
		frames.push(...result.frames);
	}
	if (!frames.length) throw new VideoDiagnostic("No complete frame falls inside this interval. Try a wider interval.");
	return frames;
}

/**
 * Build bounded, aspect-preserving preview frames for the official Codex Astra route,
 * which rejects native video_read but accepts ordinary image input.
 */
export async function prepareCodexVideo(
	reference: VideoReferenceContent,
	signal?: AbortSignal,
): Promise<VideoReferenceContent> {
	const codexPreview = await withVideo(reference, signal, async (input, info) => {
		const timestamps = codexPreviewTimestamps(info.metadata.duration_seconds, info.metadata.source_fps ?? 0);
		const frames = await sampleCodexFrames(
			input,
			info,
			timestamps,
			info.metadata.duration_seconds,
			{ fps: 1 },
			CODEX_PREVIEW_MAX_INLINE_BYTES,
			CODEX_PREVIEW_MAX_SIDE,
		);
		return {
			durationSeconds: info.metadata.duration_seconds,
			width: info.metadata.width,
			height: info.metadata.height,
			frames,
		};
	});
	return { ...reference, codexPreview };
}

/** Explicit Codex frames follow-up. Never decodes audio and never resolves model paths. */
export function readCodexVideoFrames(
	reference: VideoReferenceContent,
	request: VideoReadSegmentRequest,
	options?: VideoReadExecutionOptions,
): Promise<VideoReadMediaWireOutput | string> {
	if (options?.signal?.aborted) return Promise.resolve(CANCELLED);
	const preview = reference.codexPreview;
	if (preview === undefined) return Promise.resolve(CODEX_PREVIEW_UNAVAILABLE);
	if (typeof preview === "string") return Promise.resolve(preview);
	return withVideo(reference, options?.signal, async (input, info) => {
		const { startSeconds: start, endSeconds: requestedEnd, modalities, frames } = request;
		if (!Number.isFinite(start) || !Number.isFinite(requestedEnd))
			throw new VideoDiagnostic("Specify a finite start and end time.");
		const end = Math.min(requestedEnd, info.metadata.duration_seconds);
		if (start < 0 || start >= end) throw new VideoDiagnostic("Choose a nonempty interval inside the video.");
		const wantsFrames = modalities.includes("frames");
		const wantsAudio = modalities.includes("audio");
		if (!modalities.length || modalities.length !== Number(wantsFrames) + Number(wantsAudio))
			throw new VideoDiagnostic("Invalid modalities or frame options.");
		if (wantsAudio) throw new VideoDiagnostic(CODEX_FRAMES_ONLY);
		if (!wantsFrames || !frames) throw new VideoDiagnostic("Invalid modalities or frame options.");
		const { fps } = frames;
		if (!Number.isFinite(fps) || fps <= 0) throw new VideoDiagnostic("Choose a positive frame rate.");
		const count = Math.ceil((end - start) * fps);
		if (count > CODEX_FOLLOWUP_MAX_FRAMES) throw new VideoDiagnostic(CODEX_FRAME_LIMIT);
		const remaining = Math.min(
			options?.remainingInlineBytes ?? CODEX_FOLLOWUP_MAX_INLINE_BYTES,
			CODEX_FOLLOWUP_MAX_INLINE_BYTES,
		);
		if (!Number.isFinite(remaining) || remaining <= 0) throw new VideoDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
		const timestamps = Array.from({ length: count }, (_, i) => start + i / fps);
		return {
			frames: await sampleCodexFrames(input, info, timestamps, end, frames, remaining, CODEX_FOLLOWUP_MAX_SIDE),
		};
	});
}

async function readAudio(
	input: VideoInput,
	start: number,
	end: number,
	remaining: number,
	audioBudget = MAX_VIDEO_MEDIA_BYTES,
): Promise<string> {
	const duration = end - start;
	if (duration < 0.0125) throw new VideoDiagnostic("Request at least 12.5 milliseconds of audio.");
	const limit = Math.min(remaining, MAX_VIDEO_MEDIA_BYTES);
	const wavBytes = 44 + 2 * Math.round(duration * AUDIO_RATE);
	const m4a = wavBytes > audioBudget || 4 * Math.ceil(wavBytes / 3) + "data:audio/wav;base64,".length > limit;
	const prefix = m4a ? "data:audio/mp4;base64," : "data:audio/wav;base64,";
	const maxBytes = Math.min(audioBudget, 3 * Math.floor((limit - prefix.length) / 4));
	if (maxBytes <= 0 || (m4a && duration * 12_000 > maxBytes)) throw new VideoDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
	// Use a seekable, private output so ffmpeg can finalize WAV/M4A headers.
	using tmp = TempDir.createSync("gjc-video-audio-");
	const output = path.join(tmp.path(), m4a ? "slice.m4a" : "slice.wav");
	const seek = Math.max(0, start - 0.5);
	const codec = m4a ? ["-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart"] : ["-c:a", "pcm_s16le"];
	await decode(
		input,
		"ffmpeg",
		[
			"-nostdin",
			"-ss",
			seek.toFixed(6),
			"-i",
			input.arg,
			"-ss",
			(start - seek).toFixed(6),
			"-t",
			duration.toFixed(6),
			"-vn",
			"-ac",
			"1",
			"-ar",
			String(AUDIO_RATE),
			...codec,
			"-fs",
			String(maxBytes + 1),
			output,
		],
		() => {},
	);
	const audio = Bun.file(output);
	if (audio.size > maxBytes) throw new VideoDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
	if (audio.size < 600) throw new VideoDiagnostic("The decoder produced too little audio for this interval.");
	return prefix + (await audio.bytes()).toBase64();
}

export function executeVideoRead(
	reference: VideoReferenceContent,
	request: VideoReadSegmentRequest,
	options?: VideoReadExecutionOptions,
): Promise<VideoReadMediaWireOutput | string> {
	return withVideo(reference, options?.signal, async (input, info) => {
		const { startSeconds: start, endSeconds: requestedEnd, modalities, frames } = request;
		if (!Number.isFinite(start) || !Number.isFinite(requestedEnd))
			throw new VideoDiagnostic("Specify a finite start and end time.");
		const end = Math.min(requestedEnd, info.metadata.duration_seconds);
		if (start < 0 || start >= end) throw new VideoDiagnostic("Choose a nonempty interval inside the video.");
		const wantsFrames = modalities.includes("frames"),
			wantsAudio = modalities.includes("audio");
		if (
			!modalities.length ||
			modalities.length !== Number(wantsFrames) + Number(wantsAudio) ||
			wantsFrames !== !!frames
		)
			throw new VideoDiagnostic("Invalid modalities or frame options.");
		let remaining = Math.min(options?.remainingInlineBytes ?? MAX_VIDEO_INLINE_BYTES, MAX_VIDEO_INLINE_BYTES);
		if (!Number.isFinite(remaining) || remaining <= 0) throw new VideoDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
		const output: VideoReadMediaWireOutput = {};
		if (frames) {
			const read = await readFrames(input, info, start, end, frames, remaining);
			output.frames = read.frames;
			remaining = read.remaining;
		}
		if (wantsAudio && info.metadata.has_audio)
			output.audio = {
				start_seconds: start,
				audio_url: await readAudio(input, start, end, remaining, options?.remainingAudioBytes),
			};
		if (!output.frames && !output.audio) throw new VideoDiagnostic("This video has no audio track.");
		return output;
	});
}
