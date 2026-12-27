/**
 * Local audio attachment validation and preparation for native audio models.
 *
 * Small, verified native containers (WAV, MP3, M4A, OGG/Opus, audio-only WebM) ship
 * verbatim; other containers, ranges and oversized files transcode to mono MP3.
 * Every ffmpeg/ffprobe invocation consumes a verified inherited file descriptor with
 * protocol and format whitelists, identity checks before/after, abort and timeouts.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AudioAttachment } from "@gajae-code/ai/core";
import { MAX_AUDIO_DURATION_SECONDS, MAX_VIDEO_MEDIA_BYTES } from "@gajae-code/ai/video-limits";
import { TempDir } from "@gajae-code/utils/temp";
import { $which } from "@gajae-code/utils/which";
import {
	decodeMedia,
	type MediaDecoderConfig,
	MediaDiagnostic,
	type MediaDiagnosticMessages,
	type MediaInput,
	STRIP_METADATA_ARGS,
	withVerifiedMediaFile,
} from "./media-input";
import { videoFileIdentity } from "./video";

const MP3_PREFIX = "data:audio/mpeg;base64,";
const MP3_SAMPLE_RATE = 24_000;
const MAX_WAVEFORM_BYTES = 8 * 1024 * 1024;
const WAV_HEADER_BYTES = 64 * 1024;
const AUDIO_WAVEFORM_BINS = 32;
// Never let a file masquerade as a playlist, concat script or network stream.
const AUDIO_FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,asf,ogg,mp3,wav,flac,aac,aiff";

export const AUDIO_WAVEFORM_BUCKETS = AUDIO_WAVEFORM_BINS;
export const AUDIO_LIMIT_DIAGNOSTIC = "Audio exceeds the inline media limit. Choose a shorter interval.";
export const AUDIO_DURATION_DIAGNOSTIC = "The audio exceeds the 20 minute limit. Choose a shorter interval.";
export const AUDIO_UNVERIFIED_DURATION_DIAGNOSTIC =
	"The audio duration could not be verified within the 20 minute limit.";

const CANCELLED = "The audio read was cancelled.";
const REATTACH = "The attached audio changed or is unavailable. Attach the file again.";
const PROBE_FAILED = "The decoder could not inspect this audio.";
const READ_FAILED = "The decoder could not read this audio.";
const TIMEOUT = "The audio decoder timed out. Try a shorter interval.";
const EMPTY = "The audio file is empty.";
const NO_AUDIO_TRACK = "This audio file has no audio track.";
const FFMPEG_REQUIRED = "Audio preparation requires ffmpeg on PATH.";

const AUDIO_MESSAGES: MediaDiagnosticMessages = {
	cancelled: CANCELLED,
	reattach: REATTACH,
	probeFailed: PROBE_FAILED,
	readFailed: READ_FAILED,
	timeout: TIMEOUT,
};
const AUDIO_DECODER: MediaDecoderConfig = {
	label: "Audio",
	formats: { ffprobe: AUDIO_FORMATS, ffmpeg: AUDIO_FORMATS },
	messages: AUDIO_MESSAGES,
};

/** Audio container extensions recognized by standalone audio attachment helpers. */
const AUDIO_MIME_BY_EXT: Record<string, string> = {
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".opus": "audio/ogg",
	".flac": "audio/flac",
	".aac": "audio/aac",
	".aiff": "audio/aiff",
	".aif": "audio/aiff",
	".wma": "audio/x-ms-wma",
};

/** Media types accepted natively as inline `input_audio` data URLs. */
const NATIVE_AUDIO_MIMES: Record<string, true> = {
	"audio/wav": true,
	"audio/mpeg": true,
	"audio/mp4": true,
	"audio/webm": true,
	"audio/ogg": true,
	"audio/pcm": true,
};

const FORMAT_FAMILY_BY_MIME: Record<string, readonly string[]> = {
	"audio/wav": ["wav"],
	"audio/mpeg": ["mp3"],
	"audio/mp4": ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
	"audio/ogg": ["ogg"],
	"audio/webm": ["webm", "matroska"],
};

export interface AudioFileReference {
	sourcePath: string;
	sourceIdentity: string;
	mimeType: string;
}

export interface PrepareAudioOptions {
	signal?: AbortSignal;
	startSeconds?: number;
	endSeconds?: number;
	remainingAudioBytes?: number;
	remainingInlineBytes?: number;
}

interface ProbeStream {
	index?: number;
	codec_type?: string;
	codec_name?: string;
	sample_rate?: string;
	channels?: number;
	duration?: string;
	disposition?: { attached_pic?: number };
}

interface AudioInfo {
	duration?: number;
	codec?: string;
	sampleRate?: number;
	channels?: number;
	formatName?: string;
	hasAudio: boolean;
	hasVideo: boolean;
}

interface WavInfo {
	duration?: number;
	codec?: string;
	sampleRate?: number;
	channels?: number;
	audioFormat?: number;
	bitsPerSample?: number;
	dataOffset?: number;
	dataSize?: number;
}

/** Pure extension lookup for standalone audio files; `.webm` is handled explicitly. */
export function audioMimeType(filePath: string): string | undefined {
	const extension = path.extname(filePath).toLowerCase();
	return Object.hasOwn(AUDIO_MIME_BY_EXT, extension) ? AUDIO_MIME_BY_EXT[extension] : undefined;
}

function isNativeAudioMime(mimeType: string): boolean {
	return Object.hasOwn(NATIVE_AUDIO_MIMES, mimeType.toLowerCase());
}

function isFinitePositive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Build an audio reference for an existing regular file. Symlinks are resolved so
 * `sourcePath` names the canonical file; unsupported or missing paths return undefined.
 */
export async function createAudioReference(
	filePath: string,
	options?: { mimeType?: string },
): Promise<AudioFileReference | undefined> {
	let sourcePath: string;
	try {
		sourcePath = await fs.realpath(filePath);
	} catch {
		return undefined;
	}
	const extensionMime = audioMimeType(sourcePath);
	const requestedMime = options?.mimeType?.toLowerCase();
	const audioWebm =
		extensionMime === undefined &&
		path.extname(sourcePath).toLowerCase() === ".webm" &&
		requestedMime === "audio/webm";
	const mimeType =
		requestedMime === undefined || requestedMime === extensionMime
			? extensionMime
			: audioWebm
				? "audio/webm"
				: undefined;
	if (!mimeType) return undefined;
	const stat = await fs.lstat(sourcePath, { bigint: true }).catch(() => undefined);
	if (!stat?.isFile()) return undefined;
	return {
		sourcePath,
		sourceIdentity: videoFileIdentity(stat),
		mimeType,
	};
}

async function decode(
	input: MediaInput,
	name: "ffprobe" | "ffmpeg",
	args: string[],
	consume: (chunk: Uint8Array) => void,
): Promise<void> {
	return decodeMedia(input, name, args, consume, AUDIO_DECODER);
}

async function probe(input: MediaInput): Promise<AudioInfo> {
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	await decode(input, "ffprobe", ["-print_format", "json", "-show_format", "-show_streams", input.arg], chunk => {
		bytes += chunk.length;
		if (bytes > 8 * 1024 * 1024) throw new MediaDiagnostic(PROBE_FAILED);
		chunks.push(chunk);
	});
	let parsed: { streams?: ProbeStream[]; format?: { duration?: string; format_name?: string } };
	try {
		parsed = JSON.parse(Buffer.concat(chunks).toString());
	} catch {
		throw new MediaDiagnostic(PROBE_FAILED);
	}
	const streams = parsed.streams ?? [];
	const audio = streams.find(stream => stream.codec_type === "audio");
	const hasVideo = streams.some(stream => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
	const rawDuration = parsed.format?.duration ?? audio?.duration;
	const duration = rawDuration === undefined ? undefined : Number.parseFloat(rawDuration);
	const sampleRate = audio?.sample_rate === undefined ? undefined : Number.parseInt(audio.sample_rate, 10);
	return {
		duration: isFinitePositive(duration) ? duration : undefined,
		codec: audio?.codec_name,
		sampleRate: isFinitePositive(sampleRate) ? sampleRate : undefined,
		channels: isFinitePositive(audio?.channels) ? audio?.channels : undefined,
		formatName: parsed.format?.format_name,
		hasAudio: audio !== undefined,
		hasVideo,
	};
}

function formatMatchesMime(mimeType: string, formatName: string | undefined): boolean {
	if (mimeType === "audio/pcm") return true;
	if (!formatName) return false;
	const allowed = FORMAT_FAMILY_BY_MIME[mimeType];
	if (!allowed) return false;
	return formatName
		.toLowerCase()
		.split(",")
		.some(name => allowed.includes(name.trim()));
}

async function readHandleBytes(handle: fs.FileHandle, size: number, position = 0): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(size);
	let offset = 0;
	while (offset < size) {
		const { bytesRead } = await handle.read(buffer, offset, size - offset, position + offset);
		if (bytesRead <= 0) break;
		offset += bytesRead;
	}
	return buffer.subarray(0, offset);
}

function parseWav(bytes: Uint8Array, fileSize = bytes.byteLength): WavInfo | undefined {
	if (bytes.byteLength < 12) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) return undefined;
	if (view.getUint32(4, true) + 8 !== fileSize) return undefined;
	const info: WavInfo = {};
	let offset = 12;
	let blockAlign = 0;
	let byteRate = 0;
	let sawFormat = false;
	while (offset + 8 <= bytes.byteLength) {
		const chunkId = view.getUint32(offset, false);
		const chunkSize = view.getUint32(offset + 4, true);
		const payload = offset + 8;
		const next = payload + chunkSize + (chunkSize & 1);
		if (next > fileSize) return undefined;
		if (chunkId === 0x666d7420) {
			if (sawFormat || chunkSize < 16 || payload + 16 > bytes.byteLength) return undefined;
			const audioFormat = view.getUint16(payload, true);
			const channels = view.getUint16(payload + 2, true);
			const sampleRate = view.getUint32(payload + 4, true);
			const declaredByteRate = view.getUint32(payload + 8, true);
			const declaredBlockAlign = view.getUint16(payload + 12, true);
			const bitsPerSample = view.getUint16(payload + 14, true);
			if (
				(audioFormat !== 1 && audioFormat !== 3) ||
				channels === 0 ||
				sampleRate === 0 ||
				bitsPerSample === 0 ||
				bitsPerSample % 8 !== 0 ||
				bitsPerSample > 32 ||
				(audioFormat === 3 && bitsPerSample !== 32)
			) {
				return undefined;
			}
			const frameBytes = channels * (bitsPerSample / 8);
			const expectedByteRate = sampleRate * frameBytes;
			if (declaredBlockAlign !== frameBytes || declaredByteRate !== expectedByteRate) return undefined;
			sawFormat = true;
			blockAlign = frameBytes;
			byteRate = expectedByteRate;
			info.audioFormat = audioFormat;
			info.channels = channels;
			info.sampleRate = sampleRate;
			info.bitsPerSample = bitsPerSample;
			info.codec = audioFormat === 1 ? (bitsPerSample === 8 ? "pcm_u8" : `pcm_s${bitsPerSample}le`) : "pcm_f32le";
		} else if (chunkId === 0x64617461) {
			if (!sawFormat || info.dataOffset !== undefined || chunkSize === 0 || chunkSize % blockAlign !== 0)
				return undefined;
			info.dataOffset = payload;
			info.dataSize = chunkSize;
			info.duration = chunkSize / byteRate;
		}
		offset = next;
	}
	// A prefix can estimate duration, but only the full scan can authorize native bytes.
	if (bytes.byteLength === fileSize && offset !== fileSize) return undefined;
	return info.dataOffset !== undefined ? info : undefined;
}

function computeWaveformPeaks(
	samples: (index: number) => number,
	frames: number,
	stride: number,
	bins: number,
): number[] | undefined {
	if (frames === 0 || bins <= 0) return undefined;
	const raw = new Float64Array(bins);
	let globalMax = 0;
	for (let b = 0; b < bins; b++) {
		const start = Math.floor((b * frames) / bins);
		const end = Math.max(start + 1, Math.floor(((b + 1) * frames) / bins));
		let sumSq = 0;
		let peak = 0;
		let count = 0;
		for (let f = start; f < end && f < frames; f++) {
			let mono = 0;
			const base = f * stride;
			for (let ch = 0; ch < stride; ch++) mono += samples(base + ch) / 32768;
			const abs = Math.abs(mono / stride);
			sumSq += abs * abs;
			if (abs > peak) peak = abs;
			count++;
		}
		if (count === 0) continue;
		const rms = Math.sqrt(sumSq / count);
		const level = 0.65 * rms + 0.35 * peak;
		raw[b] = level;
		if (level > globalMax) globalMax = level;
	}
	if (globalMax <= 1e-6) return Array.from({ length: bins }, () => 0);
	return Array.from({ length: bins }, (_, b) => {
		const norm = raw[b]! / globalMax;
		return norm > 0 ? Math.round(Math.min(1, norm ** 0.72) * 100) / 100 : 0;
	});
}

function wavPcm16Waveform(bytes: Uint8Array, info: WavInfo, bins = AUDIO_WAVEFORM_BINS): number[] | undefined {
	if (info.audioFormat !== 1 || info.bitsPerSample !== 16 || !info.channels || info.dataOffset === undefined) {
		return undefined;
	}
	const available = Math.min(info.dataSize ?? 0, bytes.byteLength - info.dataOffset);
	if (available < 2) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const sampleCount = Math.floor(available / 2);
	const frames = Math.floor(sampleCount / info.channels);
	return computeWaveformPeaks(index => view.getInt16(info.dataOffset! + index * 2, true), frames, info.channels, bins);
}

function pcm16Waveform(bytes: Uint8Array, bins = AUDIO_WAVEFORM_BINS): number[] | undefined {
	if (bytes.byteLength < 2) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const sampleCount = Math.floor(bytes.byteLength / 2);
	return computeWaveformPeaks(index => view.getInt16(index * 2, true), sampleCount, 1, bins);
}

interface ClipRange {
	requested: boolean;
	start: number;
	end?: number;
	duration?: number;
	seek: number;
	offset: number;
}

function resolveClipRange(options: PrepareAudioOptions | undefined, mediaDuration: number | undefined): ClipRange {
	const rawStart = options?.startSeconds;
	const rawEnd = options?.endSeconds;
	const start = rawStart ?? 0;
	if (!Number.isFinite(start) || start < 0) throw new MediaDiagnostic("Choose a valid start time in seconds.");
	if (rawEnd !== undefined && !Number.isFinite(rawEnd)) {
		throw new MediaDiagnostic("Choose a valid end time in seconds.");
	}
	if (rawEnd !== undefined && rawEnd <= start) {
		throw new MediaDiagnostic("Choose a nonempty interval inside the audio.");
	}
	const end = mediaDuration === undefined ? rawEnd : Math.min(rawEnd ?? mediaDuration, mediaDuration);
	if (mediaDuration !== undefined && start >= mediaDuration) {
		throw new MediaDiagnostic("Choose a nonempty interval inside the audio.");
	}
	if (end !== undefined && end <= start) throw new MediaDiagnostic("Choose a nonempty interval inside the audio.");
	const duration = end !== undefined ? end - start : mediaDuration !== undefined ? mediaDuration - start : undefined;
	if (duration !== undefined && duration > MAX_AUDIO_DURATION_SECONDS) {
		throw new MediaDiagnostic(AUDIO_DURATION_DIAGNOSTIC);
	}
	const seek = Math.max(0, start - 0.5);
	return {
		requested: (rawStart !== undefined && start > 0) || rawEnd !== undefined,
		start,
		end,
		duration,
		seek,
		offset: start - seek,
	};
}

function seekArgs(range: ClipRange, inputArg: string): string[] {
	const args: string[] = [];
	if (range.seek > 0) args.push("-ss", range.seek.toFixed(6));
	args.push("-i", inputArg);
	if (range.offset > 0) args.push("-ss", range.offset.toFixed(6));
	if (range.duration !== undefined) {
		args.push("-t", Math.min(range.duration, MAX_AUDIO_DURATION_SECONDS).toFixed(6));
	}
	return args;
}

async function extractWaveform(
	input: MediaInput,
	range: ClipRange,
	signal: AbortSignal | undefined,
): Promise<number[] | undefined> {
	if (signal?.aborted || !$which("ffmpeg")) return undefined;
	const chunks: Uint8Array[] = [];
	let total = 0;
	const args = ["-nostdin", ...seekArgs(range, input.arg)];
	args.push("-vn", "-ac", "1", "-ar", "1000", "-f", "s16le", "pipe:1");
	try {
		await decode(input, "ffmpeg", args, chunk => {
			total += chunk.length;
			if (total > MAX_WAVEFORM_BYTES) throw new MediaDiagnostic(READ_FAILED);
			chunks.push(chunk);
		});
		return pcm16Waveform(Buffer.concat(chunks));
	} catch {
		return undefined;
	}
}

/**
 * Confirm that a `.webm` path is an audio-only WebM/Matroska file. Returns false for
 * non-WebM paths, missing binaries, failed probes, aborts, or any real video stream.
 */
export async function isAudioOnlyWebm(filePath: string, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return false;
	if (path.extname(filePath).toLowerCase() !== ".webm") return false;
	if (!$which("ffprobe")) return false;
	let canonical: string;
	try {
		canonical = await fs.realpath(filePath);
	} catch {
		return false;
	}
	const stat = await fs.lstat(canonical, { bigint: true }).catch(() => undefined);
	if (!stat?.isFile() || stat.size === 0n) return false;
	const reference: AudioFileReference = {
		sourcePath: canonical,
		sourceIdentity: videoFileIdentity(stat),
		mimeType: "audio/webm",
	};
	try {
		return await withVerifiedMediaFile(
			reference,
			signal,
			AUDIO_MESSAGES,
			async input => {
				const info = await probe(input);
				if (!info.hasAudio || info.hasVideo) return false;
				return formatMatchesMime("audio/webm", info.formatName);
			},
			{ allowEmpty: false },
		);
	} catch {
		return false;
	}
}

/**
 * Prepare a local audio file as an inline `AudioAttachment`. Preserves small native
 * containers verbatim and transcodes ranges, oversized or unsupported containers to
 * mono MP3, enforcing the 20 minute duration cap, 50 MiB inline limit and passed budgets.
 */
export async function prepareAudio(
	source: AudioFileReference,
	options?: PrepareAudioOptions,
): Promise<AudioAttachment | string> {
	const signal = options?.signal;
	if (signal?.aborted) return CANCELLED;
	try {
		return await withVerifiedMediaFile(
			source,
			signal,
			AUDIO_MESSAGES,
			async (input, handle) => {
				if (input.size === 0) throw new MediaDiagnostic(EMPTY);
				const mimeType = source.mimeType.toLowerCase();
				const info = $which("ffprobe") ? await probe(input) : undefined;
				if (info && !info.hasAudio) throw new MediaDiagnostic(NO_AUDIO_TRACK);
				const wavHeader =
					!info && mimeType === "audio/wav"
						? parseWav(await readHandleBytes(handle, Math.min(input.size, WAV_HEADER_BYTES)), input.size)
						: undefined;
				const range = resolveClipRange(options, info?.duration ?? wavHeader?.duration);
				const inlineLimit = Math.min(options?.remainingInlineBytes ?? MAX_VIDEO_MEDIA_BYTES, MAX_VIDEO_MEDIA_BYTES);
				const audioLimit = Math.min(options?.remainingAudioBytes ?? MAX_VIDEO_MEDIA_BYTES, MAX_VIDEO_MEDIA_BYTES);
				if (!isFinitePositive(inlineLimit) || !isFinitePositive(audioLimit)) {
					throw new MediaDiagnostic(AUDIO_LIMIT_DIAGNOSTIC);
				}

				const nativeMime = isNativeAudioMime(mimeType);
				// Without ffprobe only WAV can be verified locally; never ship raw unverified containers.
				const probeConfirmed =
					info !== undefined
						? info.hasAudio && !info.hasVideo && formatMatchesMime(mimeType, info.formatName)
						: mimeType === "audio/wav" && wavHeader !== undefined;
				const prefix = `data:${mimeType};base64,`;
				const nativeRawLimit = Math.min(audioLimit, 3 * Math.floor((inlineLimit - prefix.length) / 4));
				const nativeCandidate =
					!range.requested && nativeMime && probeConfirmed && nativeRawLimit > 0 && input.size <= nativeRawLimit;

				if (nativeCandidate) {
					const bytes = await readHandleBytes(handle, input.size);
					if (bytes.byteLength !== input.size) throw new MediaDiagnostic(REATTACH);
					const wav = mimeType === "audio/wav" ? parseWav(bytes) : undefined;
					if (!info && !wav) throw new MediaDiagnostic(AUDIO_UNVERIFIED_DURATION_DIAGNOSTIC);
					const durationSeconds = range.duration ?? wav?.duration ?? info?.duration;
					if (!isFinitePositive(durationSeconds)) {
						throw new MediaDiagnostic(AUDIO_UNVERIFIED_DURATION_DIAGNOSTIC);
					}
					if (durationSeconds > MAX_AUDIO_DURATION_SECONDS) {
						throw new MediaDiagnostic(AUDIO_DURATION_DIAGNOSTIC);
					}
					const codec = info?.codec ?? wav?.codec;
					const sampleRate = info?.sampleRate ?? wav?.sampleRate;
					const channels = info?.channels ?? wav?.channels;
					const inlineWaveform = wav ? wavPcm16Waveform(bytes, wav) : undefined;
					const waveform = inlineWaveform ?? (await extractWaveform(input, range, signal));
					if (signal?.aborted) throw new MediaDiagnostic(CANCELLED);
					const attachment: AudioAttachment = {
						audio_url: prefix + bytes.toBase64(),
						durationSeconds,
						...(codec ? { codec } : {}),
						...(sampleRate !== undefined ? { sampleRate } : {}),
						...(channels !== undefined ? { channels } : {}),
						...(waveform ? { waveform } : {}),
					};
					if (mimeType === "audio/pcm") {
						attachment.format = { type: "audio/pcm", sample_rate: sampleRate ?? MP3_SAMPLE_RATE };
					}
					return attachment;
				}

				if (range.duration === undefined) {
					throw new MediaDiagnostic(AUDIO_UNVERIFIED_DURATION_DIAGNOSTIC);
				}
				if (range.duration > MAX_AUDIO_DURATION_SECONDS) {
					throw new MediaDiagnostic(AUDIO_DURATION_DIAGNOSTIC);
				}
				if (!$which("ffmpeg")) throw new MediaDiagnostic(FFMPEG_REQUIRED);
				const maxBytes = Math.min(audioLimit, 3 * Math.floor((inlineLimit - MP3_PREFIX.length) / 4));
				if (maxBytes <= 0) throw new MediaDiagnostic(AUDIO_LIMIT_DIAGNOSTIC);
				if (range.duration * 12_000 > maxBytes) throw new MediaDiagnostic(AUDIO_LIMIT_DIAGNOSTIC);
				using tmp = TempDir.createSync("gjc-audio-transcode-");
				const output = path.join(tmp.path(), "audio.mp3");
				const args = ["-nostdin", "-abort_on", "empty_output", ...seekArgs(range, input.arg)];
				args.push(
					"-vn",
					"-ac",
					"1",
					"-ar",
					String(MP3_SAMPLE_RATE),
					"-c:a",
					"libmp3lame",
					"-b:a",
					"96k",
					...STRIP_METADATA_ARGS,
					"-fs",
					String(maxBytes + 1),
					output,
				);
				await decode(input, "ffmpeg", args, () => {});
				const transcoded = Bun.file(output);
				if (transcoded.size > maxBytes) throw new MediaDiagnostic(AUDIO_LIMIT_DIAGNOSTIC);
				if (transcoded.size === 0) throw new MediaDiagnostic(READ_FAILED);
				const bytes = Buffer.from(await transcoded.arrayBuffer());
				const waveform = await extractWaveform(input, range, signal);
				if (signal?.aborted) throw new MediaDiagnostic(CANCELLED);
				return {
					audio_url: MP3_PREFIX + bytes.toBase64(),
					durationSeconds: range.duration,
					codec: "mp3",
					sampleRate: MP3_SAMPLE_RATE,
					channels: 1,
					...(waveform ? { waveform } : {}),
				} satisfies AudioAttachment;
			},
			{ allowEmpty: true },
		);
	} catch (error) {
		if (signal?.aborted) return CANCELLED;
		return error instanceof MediaDiagnostic ? error.message : PROBE_FAILED;
	}
}
