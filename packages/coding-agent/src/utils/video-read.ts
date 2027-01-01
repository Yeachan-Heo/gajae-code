/** Client video decoding adapted from oh-my-pi (MIT), 180c1f056c8d.
 * https://developers.openai.com/api/docs/guides/tools-video-understanding
 */
import * as path from "node:path";
import type {
	VideoMetadataWireOutput,
	VideoReadFrameOptions,
	VideoReadMediaWireOutput,
	VideoReferenceContent,
} from "@gajae-code/ai/core";
import {
	MAX_AUDIO_DURATION_SECONDS,
	MAX_VIDEO_FRAMES,
	MAX_VIDEO_INLINE_BYTES,
	MAX_VIDEO_MEDIA_BYTES,
	VIDEO_LIMIT_DIAGNOSTIC,
} from "@gajae-code/ai/video-limits";
import { TempDir } from "@gajae-code/utils/temp";
import {
	decodeMedia,
	type MediaDecoderConfig,
	MediaDiagnostic,
	type MediaDiagnosticMessages,
	type MediaInput,
	STRIP_METADATA_ARGS,
	withVerifiedMediaFile,
} from "./media-input";

const AUDIO_RATE = 24_000;
const CANCELLED = "The video read was cancelled.";
const REATTACH = "The attached video changed or is unavailable. Attach the file again.";
const PROBE_FAILED = "The decoder could not inspect this video.";
const READ_FAILED = "The decoder could not read this interval.";
const JPEG_PREFIX = "data:image/jpeg;base64,";
const VIDEO_PREVIEW_MAX_FRAMES = 8;
const VIDEO_PREVIEW_MAX_SIDE = 640;
const VIDEO_PREVIEW_MAX_INLINE_BYTES = 4 * 1024 * 1024;
const VIDEO_FOLLOWUP_MAX_FRAMES = 12;
const VIDEO_FOLLOWUP_MAX_SIDE = 1280;
const VIDEO_FOLLOWUP_MAX_INLINE_BYTES = 8 * 1024 * 1024;
const VIDEO_FRAME_LIMIT = "The video reader supports at most 12 frames. Use a shorter interval or lower frame rate.";
const AUDIO_LIMIT = "The video reader supports at most 20 minutes of audio. Use a shorter interval.";
const SELECTION_MAX_FRAMES = 8;
// Never let a file masquerade as a playlist, concat script or network stream.
const VIDEO_FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf";

const VIDEO_MESSAGES: MediaDiagnosticMessages = {
	cancelled: CANCELLED,
	reattach: REATTACH,
	probeFailed: PROBE_FAILED,
	readFailed: READ_FAILED,
	timeout: "The video decoder timed out. Try a shorter interval.",
};
const VIDEO_DECODER: MediaDecoderConfig = {
	label: "Video",
	formats: { ffprobe: VIDEO_FORMATS, ffmpeg: VIDEO_FORMATS },
	messages: VIDEO_MESSAGES,
};

type VideoInput = MediaInput;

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
	startTime: number;
	scalePixels: boolean;
}

export interface VideoReadSegmentRequest {
	readonly startSeconds: number;
	readonly endSeconds: number;
	readonly modalities: readonly ("frames" | "audio")[];
	readonly frames?: VideoReadFrameOptions | null;
}

export type VideoSelection = { frame: number } | { seconds: number } | { startSeconds: number; endSeconds: number };

export interface VideoReadExecutionOptions {
	readonly signal?: AbortSignal;
	readonly remainingInlineBytes?: number;
	readonly remainingAudioBytes?: number;
}

function withVideo<T>(
	reference: VideoReferenceContent,
	signal: AbortSignal | undefined,
	run: (input: VideoInput, info: VideoInfo) => Promise<T>,
): Promise<T | string> {
	return withVideoFile(reference, signal, async input => run(input, await probe(input)));
}

async function withVideoFile<T>(
	reference: VideoReferenceContent,
	signal: AbortSignal | undefined,
	run: (input: VideoInput) => Promise<T>,
): Promise<T | string> {
	if (signal?.aborted) return CANCELLED;
	try {
		return await withVerifiedMediaFile(reference, signal, VIDEO_MESSAGES, run, { allowEmpty: false });
	} catch (error) {
		if (signal?.aborted) return CANCELLED;
		return error instanceof MediaDiagnostic ? error.message : PROBE_FAILED;
	}
}

async function decode(
	input: VideoInput,
	name: "ffprobe" | "ffmpeg",
	args: string[],
	consume: (chunk: Uint8Array) => void,
): Promise<void> {
	return decodeMedia(input, name, args, consume, VIDEO_DECODER);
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

async function probeVideoStreams(input: VideoInput): Promise<{
	streams: ProbeStream[];
	format: { duration?: string; start_time?: string };
}> {
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	await decode(input, "ffprobe", ["-print_format", "json", "-show_format", "-show_streams", input.arg], chunk => {
		bytes += chunk.length;
		if (bytes > 8 * 1024 * 1024) throw new MediaDiagnostic(PROBE_FAILED);
		chunks.push(chunk);
	});
	return JSON.parse(Buffer.concat(chunks).toString());
}

async function probe(input: VideoInput): Promise<VideoInfo> {
	const { streams, format } = await probeVideoStreams(input);
	const videos = streams.filter(s => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
	const video = videos.find(s => s.disposition?.default === 1) ?? videos[0];
	if (!video) throw new MediaDiagnostic("The file has no video stream.");
	const duration = Number(format.duration) || Number(video.duration);
	const fps = ratio(video.avg_frame_rate) || ratio(video.r_frame_rate);
	if (!Number.isFinite(duration) || duration <= 0 || !fps)
		throw new MediaDiagnostic("The file needs a positive duration and measurable frame rate.");
	const rotation = Number(
		video.side_data_list?.find(s => s.rotation !== undefined)?.rotation ?? video.tags?.rotate ?? 0,
	);
	if (!Number.isFinite(rotation) || rotation % 90 !== 0)
		throw new MediaDiagnostic("Only right-angle display rotations are supported.");
	const aspect = ratio(video.sample_aspect_ratio) || 1;
	let width = Math.round(video.width * aspect),
		height = video.height;
	if (rotation % 180 !== 0) [width, height] = [height, width];
	if (!validSize(video.width, video.height) || !validSize(width, height))
		throw new MediaDiagnostic("The file has invalid video dimensions.");
	return {
		metadata: {
			duration_seconds: duration,
			width,
			height,
			source_fps: fps,
			has_audio: streams.some(s => s.codec_type === "audio"),
		},
		stream: video.index,
		startTime: Number(format.start_time) || 0,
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
	// Sampled previews seek individual samples instead of decoding a whole long recording.
	singleFrameMaxSide?: number,
	// Exact decoded positions need ffmpeg's frame-index selector, never average-fps arithmetic.
	exactFrameIndex?: number,
): Promise<{ frames: NonNullable<VideoReadMediaWireOutput["frames"]>; remaining: number }> {
	const { fps, crop, size } = options;
	if (!Number.isFinite(fps) || fps <= 0) throw new MediaDiagnostic("Choose a positive frame rate.");
	const exactFrame = exactFrameIndex !== undefined;
	const count = exactFrame || singleFrameMaxSide ? 1 : Math.ceil((end - start) * fps);
	if (count > MAX_VIDEO_FRAMES || remaining <= 0) throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
	const { width, height } = info.metadata;
	const filters = exactFrame
		? [`select=eq(n\\,${exactFrameIndex})`]
		: singleFrameMaxSide
			? []
			: [`fps=${fps}:start_time=0:round=near`];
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
			throw new MediaDiagnostic("Choose a crop inside the display dimensions.");
		filters.push(`crop=${w}:${h}:${x}:${y}:exact=1`);
	}
	if (size) {
		if (
			!Number.isSafeInteger(size.width) ||
			!Number.isSafeInteger(size.height) ||
			size.width <= 0 ||
			size.height <= 0
		)
			throw new MediaDiagnostic("Choose positive frame dimensions.");
		if (!validSize(size.width, size.height)) throw new MediaDiagnostic("Choose smaller frame dimensions.");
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
			...(exactFrame ? [] : ["-t", (end - start).toFixed(6)]),
			"-map",
			`0:${info.stream}`,
			...(filters.length ? ["-vf", filters.join(",")] : []),
			"-frames:v",
			String(count),
			"-c:v",
			"mjpeg",
			"-q:v",
			"5",
			...STRIP_METADATA_ARGS,
			"-f",
			"mpjpeg",
			"pipe:1",
		],
		chunk => {
			let cursor = 0;
			while (cursor < chunk.length) {
				if (!jpeg) {
					header += String.fromCharCode(chunk[cursor++]!);
					if (header.length > 512) throw new MediaDiagnostic(READ_FAILED);
					if (!header.endsWith("\r\n\r\n")) continue;
					const length = Number(/Content-length: (\d+)\r\n/i.exec(header)?.[1]);
					if (!Number.isSafeInteger(length) || length <= 0) throw new MediaDiagnostic(READ_FAILED);
					remaining -= JPEG_PREFIX.length + 4 * Math.ceil(length / 3);
					if (length > MAX_VIDEO_MEDIA_BYTES || remaining < 0 || frames.length >= count)
						throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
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
	if (jpeg || (!frames.length && !singleFrameMaxSide && !exactFrame))
		throw new MediaDiagnostic("No complete frame falls inside this interval. Try a wider interval.");
	return { frames, remaining };
}

/** Read one decoded frame's real presentation time. ffprobe streams frame lines, so stop as
 * soon as the requested decoded index appears; callers fall back to an approximation on failure. */
async function probeFrameTimestamp(
	input: VideoInput,
	info: VideoInfo,
	frameIndex: number,
): Promise<number | undefined> {
	let found: number | undefined;
	let buffered = "";
	// Unlike CSV line offsets, explicit frame indexes survive missing PTS and SEI side data.
	const prefix = `frames.frame.${frameIndex}.best_effort_timestamp_time=`;
	const stop = new MediaDiagnostic("Frame timestamp located.");
	try {
		await decode(
			input,
			"ffprobe",
			[
				"-select_streams",
				String(info.stream),
				"-show_frames",
				"-show_entries",
				"frame=best_effort_timestamp_time",
				"-of",
				"flat",
				input.arg,
			],
			chunk => {
				buffered += Buffer.from(chunk).toString();
				let newline = buffered.indexOf("\n");
				while (newline >= 0) {
					const line = buffered.slice(0, newline).trim();
					buffered = buffered.slice(newline + 1);
					if (line.startsWith(prefix)) {
						// ffmpeg input -ss is relative to the container start, not the raw stream PTS.
						const seconds = Number(line.slice(prefix.length).replaceAll('"', "")) - info.startTime;
						if (Number.isFinite(seconds)) found = Math.max(0, seconds);
						throw stop;
					}
					newline = buffered.indexOf("\n");
				}
			},
		);
	} catch (error) {
		if (input.signal?.aborted) throw new MediaDiagnostic(CANCELLED);
		if (error !== stop) return undefined;
	}
	return found;
}

function videoPreviewTimestamps(duration: number, sourceFps: number): number[] {
	const shortCount = Math.max(1, Math.ceil(duration));
	if (shortCount <= VIDEO_PREVIEW_MAX_FRAMES) {
		return Array.from({ length: shortCount }, (_, index) => index);
	}
	const count = VIDEO_PREVIEW_MAX_FRAMES;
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

async function samplePreviewFrames(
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
	if (!frames.length) throw new MediaDiagnostic("No complete frame falls inside this interval. Try a wider interval.");
	return frames;
}

/**
 * Build bounded, aspect-preserving preview frames for models that accept image
 * input and call tools instead of the native video tool.
 */
export async function prepareVideoPreview(
	reference: VideoReferenceContent,
	signal?: AbortSignal,
): Promise<VideoReferenceContent> {
	const result = await readVideoSelection(reference, undefined, { signal });
	if (typeof result === "string") return { ...reference, codexPreview: result };
	return withVideoPreview(reference, result.metadata, result.frames);
}

export function withVideoPreview(
	reference: VideoReferenceContent,
	metadata: VideoMetadataWireOutput,
	frames: NonNullable<VideoReadMediaWireOutput["frames"]>,
): VideoReferenceContent {
	return {
		...reference,
		codexPreview: {
			durationSeconds: metadata.duration_seconds,
			width: metadata.width,
			height: metadata.height,
			frames,
		},
	};
}

/** Follow-up sampled frames and/or audio for any sampled-video route. Never resolves model paths. */
export function readSampledVideoFrames(
	reference: VideoReferenceContent,
	request: VideoReadSegmentRequest,
	options?: VideoReadExecutionOptions,
): Promise<VideoReadMediaWireOutput | string> {
	if (options?.signal?.aborted) return Promise.resolve(CANCELLED);
	return withVideo(reference, options?.signal, async (input, info) => {
		const { startSeconds: start, endSeconds: requestedEnd, modalities, frames } = request;
		if (!Number.isFinite(start) || !Number.isFinite(requestedEnd))
			throw new MediaDiagnostic("Specify a finite start and end time.");
		const end = Math.min(requestedEnd, info.metadata.duration_seconds);
		if (start < 0 || start >= end) throw new MediaDiagnostic("Choose a nonempty interval inside the video.");
		const wantsFrames = modalities.includes("frames");
		const wantsAudio = modalities.includes("audio");
		if (!modalities.length || modalities.length !== Number(wantsFrames) + Number(wantsAudio))
			throw new MediaDiagnostic("Invalid modalities or frame options.");
		if (wantsFrames !== !!frames) throw new MediaDiagnostic("Invalid modalities or frame options.");
		if (wantsAudio && info.metadata.has_audio && end - start > MAX_AUDIO_DURATION_SECONDS)
			throw new MediaDiagnostic(AUDIO_LIMIT);
		let remainingInline = Math.min(options?.remainingInlineBytes ?? MAX_VIDEO_INLINE_BYTES, MAX_VIDEO_INLINE_BYTES);
		if (!Number.isFinite(remainingInline) || remainingInline <= 0) throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
		const output: VideoReadMediaWireOutput = {};
		if (wantsFrames && frames) {
			const { fps } = frames;
			if (!Number.isFinite(fps) || fps <= 0) throw new MediaDiagnostic("Choose a positive frame rate.");
			const count = Math.ceil((end - start) * fps);
			if (count > VIDEO_FOLLOWUP_MAX_FRAMES) throw new MediaDiagnostic(VIDEO_FRAME_LIMIT);
			const frameBudget = Math.min(remainingInline, VIDEO_FOLLOWUP_MAX_INLINE_BYTES);
			if (frameBudget <= 0) throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
			const timestamps = Array.from({ length: count }, (_, i) => start + i / fps);
			const sampled = await samplePreviewFrames(
				input,
				info,
				timestamps,
				end,
				frames,
				frameBudget,
				VIDEO_FOLLOWUP_MAX_SIDE,
			);
			output.frames = sampled;
			remainingInline -= sampled.reduce((sum, frame) => sum + frame.image_url.length, 0);
		}
		if (wantsAudio) {
			if (info.metadata.has_audio) {
				const audioBudget = Math.min(options?.remainingAudioBytes ?? MAX_VIDEO_MEDIA_BYTES, MAX_VIDEO_MEDIA_BYTES);
				if (!Number.isFinite(audioBudget) || audioBudget <= 0) throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
				output.audio = {
					start_seconds: start,
					audio_url: await readAudio(input, start, end, remainingInline, audioBudget),
				};
			} else if (!wantsFrames) {
				throw new MediaDiagnostic("This video has no audio track.");
			}
		}
		return output;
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
	if (duration < 0.0125) throw new MediaDiagnostic("Request at least 12.5 milliseconds of audio.");
	const limit = Math.min(remaining, MAX_VIDEO_MEDIA_BYTES);
	const wavBytes = 44 + 2 * Math.round(duration * AUDIO_RATE);
	const m4a = wavBytes > audioBudget || 4 * Math.ceil(wavBytes / 3) + "data:audio/wav;base64,".length > limit;
	const prefix = m4a ? "data:audio/mp4;base64," : "data:audio/wav;base64,";
	const maxBytes = Math.min(audioBudget, 3 * Math.floor((limit - prefix.length) / 4));
	if (maxBytes <= 0 || (m4a && duration * 12_000 > maxBytes)) throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
	// Use a seekable, private output so ffmpeg can finalize WAV/M4A headers.
	using tmp = TempDir.createSync("gjc-video-audio-");
	const output = path.join(tmp.path(), m4a ? "slice.m4a" : "slice.wav");
	const codec = m4a ? ["-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart"] : ["-c:a", "pcm_s16le"];
	await writeVideoAudio(input, start, end, output, AUDIO_RATE, codec, maxBytes);
	return prefix + (await Bun.file(output).bytes()).toBase64();
}

/** Extract the requested speech source to a caller-owned private WAV file and return its duration in seconds. */
export function extractVideoTranscriptAudio(
	reference: VideoReferenceContent,
	output: string,
	range: { startSeconds: number; endSeconds: number } | undefined,
	signal?: AbortSignal,
): Promise<number | string> {
	return withVideoFile(reference, signal, async input => {
		const { streams, format } = await probeVideoStreams(input);
		const video = streams.find(stream => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
		const audio = streams.find(stream => stream.codec_type === "audio");
		if (!video) throw new MediaDiagnostic("The file has no video stream.");
		if (!audio) throw new MediaDiagnostic("This video has no audio track.");
		const duration = Number(format.duration) || Number(audio.duration) || Number(video.duration);
		const start = range?.startSeconds ?? 0;
		const end =
			range && !Number.isFinite(duration) ? range.endSeconds : Math.min(range?.endSeconds ?? duration, duration);
		if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end - start < 0.02) {
			throw new MediaDiagnostic("Choose a nonempty audio interval inside the video.");
		}
		if (end - start > MAX_AUDIO_DURATION_SECONDS) throw new MediaDiagnostic(AUDIO_LIMIT);
		const rate = 16_000;
		const maxBytes = Math.ceil((end - start) * rate) * 2 + 1024;
		await writeVideoAudio(input, start, end, output, rate, ["-map", "0:a:0", "-c:a", "pcm_s16le"], maxBytes);
		return end - start;
	});
}

async function writeVideoAudio(
	input: VideoInput,
	start: number,
	end: number,
	output: string,
	rate: number,
	codec: string[],
	maxBytes: number,
): Promise<void> {
	const seek = Math.max(0, start - 0.5);
	// Seeking to zero can make FFmpeg skip real samples at the start of MP4/AAC audio.
	const inputSeek = seek > 0 ? ["-ss", seek.toFixed(6)] : [];
	await decode(
		input,
		"ffmpeg",
		[
			"-nostdin",
			"-abort_on",
			"empty_output",
			...inputSeek,
			"-i",
			input.arg,
			"-ss",
			(start - seek).toFixed(6),
			"-t",
			(end - start).toFixed(6),
			"-vn",
			"-ac",
			"1",
			"-ar",
			String(rate),
			...codec,
			...STRIP_METADATA_ARGS,
			"-fs",
			String(maxBytes + 1),
			output,
		],
		() => {},
	);
	const audio = Bun.file(output);
	if (audio.size > maxBytes) throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
	if (audio.size < 600) throw new MediaDiagnostic("The decoder produced too little audio for this interval.");
}

/** Approximate CFR placement only when ffprobe cannot report the decoded frame's real time. */
function approximateFrameTimestamp(frameIndex: number, metadata: VideoMetadataWireOutput): number {
	const fps = metadata.source_fps ?? 0;
	const seconds = fps > 0 ? frameIndex / fps : 0;
	return Math.min(metadata.duration_seconds, Math.max(0, seconds));
}

function selectionRangeTimestamps(start: number, end: number, sourceFps?: number | null): number[] {
	const fps = sourceFps && Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : 1;
	const count = Math.min(SELECTION_MAX_FRAMES, Math.max(1, Math.ceil((end - start) * fps)));
	const step = (end - start) / count;
	return Array.from({ length: count }, (_, index) => start + index * step);
}

/** Resolve explicit frame, timestamp, or bounded interval selections into wire frames. */
export function readVideoSelection(
	reference: VideoReferenceContent,
	selection: VideoSelection | undefined,
	options?: VideoReadExecutionOptions,
): Promise<{ metadata: VideoMetadataWireOutput; frames: NonNullable<VideoReadMediaWireOutput["frames"]> } | string> {
	return withVideo(reference, options?.signal, async (input, info) => {
		const limit = selection ? VIDEO_FOLLOWUP_MAX_INLINE_BYTES : VIDEO_PREVIEW_MAX_INLINE_BYTES;
		const remaining = Math.min(options?.remainingInlineBytes ?? limit, limit);
		if (!Number.isFinite(remaining) || remaining <= 0) throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
		if (!selection) {
			const { metadata } = info;
			const timestamps = videoPreviewTimestamps(metadata.duration_seconds, metadata.source_fps ?? 0);
			const frames = await samplePreviewFrames(
				input,
				info,
				timestamps,
				metadata.duration_seconds,
				{ fps: 1 },
				remaining,
				VIDEO_PREVIEW_MAX_SIDE,
			);
			return { metadata, frames };
		}
		if ("frame" in selection) {
			const frameIndex = selection.frame;
			if (!Number.isSafeInteger(frameIndex) || frameIndex < 0)
				throw new MediaDiagnostic("Choose a non-negative whole frame number.");
			const { metadata } = info;
			let read: { frames: NonNullable<VideoReadMediaWireOutput["frames"]>; remaining: number };
			try {
				read = await readFrames(
					input,
					info,
					0,
					metadata.duration_seconds,
					{ fps: 1 },
					remaining,
					VIDEO_FOLLOWUP_MAX_SIDE,
					frameIndex,
				);
			} catch (error) {
				if (error instanceof MediaDiagnostic && error.message === READ_FAILED)
					throw new MediaDiagnostic("Choose a frame number inside the video.");
				throw error;
			}
			const frame = read.frames[0];
			if (!frame) throw new MediaDiagnostic("Choose a frame number inside the video.");
			const observed = await probeFrameTimestamp(input, info, frameIndex);
			return {
				metadata,
				frames: [{ ...frame, timestamp_seconds: observed ?? approximateFrameTimestamp(frameIndex, metadata) }],
			};
		}
		if ("seconds" in selection) {
			const timestamp = selection.seconds;
			const { metadata } = info;
			if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp >= metadata.duration_seconds)
				throw new MediaDiagnostic("Choose a timestamp inside the video.");
			const frames = await samplePreviewFrames(
				input,
				info,
				[timestamp],
				metadata.duration_seconds,
				{ fps: 1 },
				remaining,
				VIDEO_FOLLOWUP_MAX_SIDE,
			);
			return { metadata, frames };
		}
		if ("startSeconds" in selection && "endSeconds" in selection) {
			const start = selection.startSeconds;
			const requestedEnd = selection.endSeconds;
			if (!Number.isFinite(start) || !Number.isFinite(requestedEnd))
				throw new MediaDiagnostic("Specify a finite start and end time.");
			const { metadata } = info;
			const end = Math.min(requestedEnd, metadata.duration_seconds);
			if (start < 0 || start >= end) throw new MediaDiagnostic("Choose a nonempty interval inside the video.");
			const frames = await samplePreviewFrames(
				input,
				info,
				selectionRangeTimestamps(start, end, metadata.source_fps),
				end,
				{ fps: 1 },
				remaining,
				VIDEO_FOLLOWUP_MAX_SIDE,
			);
			return { metadata, frames };
		}
		throw new MediaDiagnostic("Choose a frame, timestamp, or interval.");
	});
}

export function executeVideoRead(
	reference: VideoReferenceContent,
	request: VideoReadSegmentRequest,
	options?: VideoReadExecutionOptions,
): Promise<VideoReadMediaWireOutput | string> {
	return withVideo(reference, options?.signal, async (input, info) => {
		const { startSeconds: start, endSeconds: requestedEnd, modalities, frames } = request;
		if (!Number.isFinite(start) || !Number.isFinite(requestedEnd))
			throw new MediaDiagnostic("Specify a finite start and end time.");
		const end = Math.min(requestedEnd, info.metadata.duration_seconds);
		if (start < 0 || start >= end) throw new MediaDiagnostic("Choose a nonempty interval inside the video.");
		const wantsFrames = modalities.includes("frames"),
			wantsAudio = modalities.includes("audio");
		if (
			!modalities.length ||
			modalities.length !== Number(wantsFrames) + Number(wantsAudio) ||
			wantsFrames !== !!frames
		)
			throw new MediaDiagnostic("Invalid modalities or frame options.");
		if (wantsAudio && info.metadata.has_audio && end - start > MAX_AUDIO_DURATION_SECONDS)
			throw new MediaDiagnostic(AUDIO_LIMIT);
		let remaining = Math.min(options?.remainingInlineBytes ?? MAX_VIDEO_INLINE_BYTES, MAX_VIDEO_INLINE_BYTES);
		if (!Number.isFinite(remaining) || remaining <= 0) throw new MediaDiagnostic(VIDEO_LIMIT_DIAGNOSTIC);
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
		if (!output.frames && !output.audio) throw new MediaDiagnostic("This video has no audio track.");
		return output;
	});
}
