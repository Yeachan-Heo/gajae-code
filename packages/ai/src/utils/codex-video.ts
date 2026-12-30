import { modelSupportsCodexVideoFrames } from "../model-thinking";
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

/** Video images only exist in the final Codex request, never as portable image history. */
export function hasCodexVideo(model: Model, context: Context): boolean {
	if (!modelSupportsCodexVideoFrames(model) || context.tools?.some(tool => tool.name === "video_read") !== true)
		return false;
	return context.messages.some(message => {
		if (message.role === "user") {
			return message.videoReferences?.some(ref => ref.codexPreview !== undefined) === true;
		}
		return readVideoFileOutput(message)?.reference.codexPreview !== undefined;
	});
}

const JPEG = "data:image/jpeg;base64,";

/** Shared newest-first replay window for preview frames in one Codex request. */
export class CodexVideoReplayWindow {
	#remainingFrames = 48;
	#remainingBytes = 32 * 1024 * 1024;

	readonly #budget = new VideoMediaBudget();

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
export function projectCodexVideoFrames(messages: Message[]): Message[] {
	const projected = messages.slice();
	const replay = new CodexVideoReplayWindow();
	function images(frames: VideoReadMediaWireOutput["frames"]): ImageContent[] {
		if (!frames || !replay.consume(frames)) return [];
		return frames.map(frame => ({ type: "image", mimeType: "image/jpeg", data: frame.image_url.slice(JPEG.length) }));
	}
	function previewParts(
		videoId: string,
		preview: NonNullable<VideoReferenceContent["codexPreview"]>,
	): (TextContent | ImageContent)[] {
		const label = `Video video_id=${videoId} (sampled visual preview; use video_read for audio or more frames)`;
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
	for (let i = projected.length - 1; i >= 0; i--) {
		const msg = projected[i];
		if (msg.role === "user" && msg.videoReferences?.length) {
			const content: (TextContent | ImageContent)[] =
				typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [...msg.content];
			for (const { videoId, codexPreview: preview } of msg.videoReferences) {
				if (preview === undefined) continue;
				content.push(...previewParts(videoId, preview));
			}
			projected[i] = { ...msg, content };
		} else if (
			msg.role === "toolResult" &&
			msg.toolName === "video_read" &&
			msg.providerMetadata?.codex &&
			msg.providerMetadata.type === "video_read"
		) {
			const output = msg.providerMetadata.output;
			if (typeof output === "string" || msg.isError) continue;
			const samples = images(output.frames);
			// The ordinary function result stays textual. The shared batch serializer
			// hoists the soundtrack alongside the frames after all sibling outputs.
			projected[i] = {
				...msg,
				providerMetadata: output.audio
					? { type: "audio_read", execution: "client", output: { audio_url: output.audio.audio_url } }
					: undefined,
				content:
					!samples.length && output.frames?.length
						? [
								...msg.content,
								{ type: "text", text: "Previous video frames unavailable. Request a shorter interval." },
							]
						: [...msg.content, ...samples],
			};
		} else if (msg.role === "toolResult") {
			const reference = readVideoFileOutput(msg)?.reference;
			if (reference?.codexPreview === undefined) continue;
			projected[i] = {
				...msg,
				providerMetadata: undefined,
				content: [...msg.content, ...previewParts(reference.videoId, reference.codexPreview)],
			};
		}
	}
	return projected;
}
