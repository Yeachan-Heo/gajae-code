import { modelUsesSampledVideoFrames } from "../model-thinking";
import type {
	Context,
	ImageContent,
	Message,
	Model,
	TextContent,
	VideoReadMediaWireOutput,
	VideoReferenceContent,
} from "../types";
import { VideoMediaBudget } from "../video-limits";
import { readVideoFileOutput } from "./openai-responses-video";

/** Whether this request offers the local video_read tool and carries sampled video media. */
export function hasSampledVideo(model: Model, context: Context): boolean {
	if (!modelUsesSampledVideoFrames(model) || context.tools?.some(tool => tool.name === "video_read") !== true)
		return false;
	return context.messages.some(message => {
		if (message.role === "user") return (message.videoReferences?.length ?? 0) > 0;
		return message.role === "toolResult" && readVideoFileOutput(message) !== undefined;
	});
}

const JPEG = "data:image/jpeg;base64,";

/** Shared newest-first replay window for preview frames in one sampled request. */
export class SampledVideoReplayWindow {
	#remainingFrames: number;
	#remainingBytes: number;

	readonly #budget = new VideoMediaBudget();

	constructor(frameLimit = 48, byteLimit = 32 * 1024 * 1024) {
		this.#remainingFrames = frameLimit;
		this.#remainingBytes = byteLimit;
	}

	// The session can check counts before dereferencing external frame blobs.
	canLoad(count: number): boolean {
		return count > 0 && count <= this.#remainingFrames && this.#remainingBytes > 0;
	}

	consume(frames: NonNullable<VideoReadMediaWireOutput["frames"]>): boolean {
		if (!Array.isArray(frames) || !this.canLoad(frames.length)) return false;
		let size = 0;
		for (const frame of frames) {
			if (
				typeof frame?.image_url !== "string" ||
				!frame.image_url.startsWith(JPEG) ||
				!Number.isFinite(frame.timestamp_seconds)
			)
				return false;
			size += frame.image_url.length;
		}
		if (size > this.#remainingBytes || !this.#budget.consumeRead({ frames })) return false;
		this.#remainingFrames -= frames.length;
		this.#remainingBytes -= size;
		return true;
	}
}

/** Prefer recent samples when a long conversation exceeds the replay window. */
export function projectSampledVideoFrames(
	messages: Message[],
	options?: {
		audio?: boolean;
		inlineVideo?: (reference: VideoReferenceContent) => boolean;
		maxFrameBytes?: number;
	},
): Message[] {
	const projected = messages.slice();
	const replay = new SampledVideoReplayWindow(48, options?.maxFrameBytes);
	const supportsAudio = options?.audio === true;
	const inlineVideo = options?.inlineVideo;
	function images(frames: VideoReadMediaWireOutput["frames"]): ImageContent[] {
		if (!frames || !replay.consume(frames)) return [];
		return frames.map(frame => ({ type: "image", mimeType: "image/jpeg", data: frame.image_url.slice(JPEG.length) }));
	}
	function previewParts(
		videoId: string,
		preview: NonNullable<VideoReferenceContent["codexPreview"]>,
	): (TextContent | ImageContent)[] {
		const followup = supportsAudio ? "audio or more frames" : "more frames";
		const label = `Video video_id=${videoId} (sampled visual preview; ${supportsAudio ? "" : "sound not included for this model; "}use video_read for ${followup})`;
		if (typeof preview === "string") return [{ type: "text", text: `${label}: ${preview}` }];
		const samples = images(preview.frames);
		const parts: (TextContent | ImageContent)[] = [
			{
				type: "text",
				text: `${label}, ${preview.durationSeconds}s, ${preview.width}x${preview.height}. ${samples.length ? "Sampled frames in time order:" : "Preview unavailable. Request a short interval with video_read."}`,
			},
		];
		for (const [index, image] of samples.entries()) {
			parts.push({ type: "text", text: `${preview.frames[index].timestamp_seconds.toFixed(3)}s` }, image);
		}
		return parts;
	}
	function referenceParts(
		videoId: string,
		preview: VideoReferenceContent["codexPreview"],
	): (TextContent | ImageContent)[] {
		if (preview !== undefined) return previewParts(videoId, preview);
		return [
			{
				type: "text",
				text: `Video video_id=${videoId} (no sampled preview available; ${supportsAudio ? "" : "sound not included for this model; "}use video_read for ${supportsAudio ? "frames or audio" : "frames"})`,
			},
		];
	}
	function inlineParts(reference: VideoReferenceContent): TextContent[] {
		const preview = reference.codexPreview;
		const detail =
			typeof preview === "object" ? `, ${preview.durationSeconds}s, ${preview.width}x${preview.height}` : "";
		return [
			{
				type: "text",
				text: `Video video_id=${reference.videoId} (${reference.mimeType}${detail}) is attached inline. Use video_read for a short interval.`,
			},
		];
	}
	for (let i = projected.length - 1; i >= 0; i--) {
		const msg = projected[i];
		if (msg.role === "user" && msg.videoReferences?.length) {
			const content: (TextContent | ImageContent)[] =
				typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [...msg.content];
			const inlineRefs: VideoReferenceContent[] = [];
			for (const reference of msg.videoReferences) {
				if (inlineVideo?.(reference)) {
					inlineRefs.push(reference);
					content.push(...inlineParts(reference));
					continue;
				}
				content.push(...referenceParts(reference.videoId, reference.codexPreview));
			}
			if (inlineVideo) {
				const { videoReferences: _private, ...rest } = msg;
				projected[i] = inlineRefs.length ? { ...rest, content, videoReferences: inlineRefs } : { ...rest, content };
			} else {
				projected[i] = { ...msg, content };
			}
		} else if (
			msg.role === "toolResult" &&
			msg.toolName === "video_read" &&
			msg.providerMetadata?.codex &&
			msg.providerMetadata.type === "video_read"
		) {
			const output = msg.providerMetadata.output;
			if (typeof output === "string" || msg.isError) continue;
			const samples = images(output.frames);
			const omittedAudio = output.audio && !supportsAudio;
			// The ordinary function result stays textual. The shared batch serializer
			// hoists the soundtrack alongside the frames after all sibling outputs.
			const content: (TextContent | ImageContent)[] = [...msg.content];
			if (!samples.length && output.frames?.length) {
				content.push({ type: "text", text: "Previous video frames unavailable. Request a shorter interval." });
			}
			content.push(...samples);
			if (omittedAudio) {
				content.push({ type: "text", text: "Sound was not included: this model does not accept audio input." });
			}
			projected[i] = {
				...msg,
				providerMetadata:
					supportsAudio && output.audio
						? { type: "audio_read", execution: "client", output: { audio_url: output.audio.audio_url } }
						: undefined,
				content,
			};
		} else if (msg.role === "toolResult") {
			const output = readVideoFileOutput(msg);
			const reference = output?.reference;
			if (!reference) continue;
			if (inlineVideo?.(reference)) continue;
			const parts: (TextContent | ImageContent)[] = [...referenceParts(reference.videoId, reference.codexPreview)];
			if (reference.codexPreview === undefined && output?.frames?.length) {
				const samples = images(output.frames);
				parts.push({
					type: "text",
					text: samples.length ? "Selected frames in time order:" : "Selected frames unavailable.",
				});
				for (const [index, image] of samples.entries()) {
					parts.push({ type: "text", text: `${output.frames[index].timestamp_seconds.toFixed(3)}s` }, image);
				}
			}
			projected[i] = {
				...msg,
				providerMetadata: undefined,
				content: [...msg.content, ...parts],
			};
		}
	}
	return projected;
}
