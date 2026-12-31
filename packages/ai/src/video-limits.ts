import type { AudioAttachment, ImageContent, Message, VideoReadMediaWireOutput } from "./types";

/**
 * Official Gemini inline video request ceiling. The video-understanding guide says
 * inline input is limited to under 20 MB total request size, including the file,
 * prompt, system instructions, tools, and history: always use the Files API for
 * larger requests. GJC counts the complete serialized JSON body (including base64)
 * and falls back to sampled frames or short text for older or oversized videos.
 * https://ai.google.dev/gemini-api/docs/video-understanding (#inline-video)
 */
export const GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES = 20_000_000;

/**
 * Supported video MIME types copied from the same official Gemini guide
 * ("Supported video formats"). Other MIME types stay on sampled frames.
 * https://ai.google.dev/gemini-api/docs/video-understanding (#supported-formats)
 */
export const GOOGLE_INLINE_VIDEO_MIME_TYPES = [
	"video/mp4",
	"video/mpeg",
	"video/mov",
	"video/avi",
	"video/x-flv",
	"video/mpg",
	"video/webm",
	"video/wmv",
	"video/3gpp",
] as const;

const GOOGLE_INLINE_VIDEO_MIME_TYPE_SET = new Set<string>(GOOGLE_INLINE_VIDEO_MIME_TYPES);

/**
 * Fallback sampled previews inside an inline-capable Google request leave room for
 * the inline video and the rest of the serialized body under the 20 MB ceiling.
 */
export const GOOGLE_INLINE_VIDEO_FALLBACK_MAX_BYTES = 5 * 1024 * 1024;

/** GJC labels these containers with their registered names; Gemini documents shorter ones. */
const GOOGLE_VIDEO_MIME_ALIASES: Readonly<Record<string, string>> = {
	"video/quicktime": "video/mov",
	"video/x-msvideo": "video/avi",
	"video/x-ms-wmv": "video/wmv",
};

/** The documented Gemini name for a video MIME type, or undefined when Gemini does not list it. */
export function googleInlineVideoMimeType(mimeType: string): string | undefined {
	const lower = mimeType.toLowerCase();
	const name = GOOGLE_VIDEO_MIME_ALIASES[lower] ?? lower;
	return GOOGLE_INLINE_VIDEO_MIME_TYPE_SET.has(name) ? name : undefined;
}

/** Local error when a post-hook serialized body carries inline video above the Google request ceiling. */
export function googleInlineVideoRequestBodyError(serializedBody: string, hasInlineVideo: boolean): Error | undefined {
	if (!hasInlineVideo) return undefined;
	const bytes = Buffer.byteLength(serializedBody, "utf8");
	if (bytes <= GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES) return undefined;
	return new Error(
		`Google inline video request is ${bytes} bytes, exceeding the ${GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES}-byte limit. Remove or shorten the inline video and retry.`,
	);
}

export const MAX_AUDIO_DURATION_SECONDS = 20 * 60;
export const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
export const MAX_VIDEO_INLINE_BYTES = 512 * 1024 * 1024 - 1;
export const MAX_VIDEO_FRAMES = 16_384;
export const MAX_VIDEO_MEDIA_BYTES = 50 * 1024 * 1024;
export const VIDEO_LIMIT_DIAGNOSTIC = "Inline media limit exceeded. Try a shorter interval or smaller frames.";

// The aggregate limit includes URL prefixes and base64 padding, unlike the decoded image limit.
export class VideoMediaBudget {
	#remaining = MAX_VIDEO_INLINE_BYTES;
	#remainingAudio = MAX_AUDIO_BYTES;

	get remainingInlineBytes(): number {
		return this.#remaining;
	}

	get remainingAudioBytes(): number {
		return this.#remainingAudio;
	}

	consume(url: string, audio = false): boolean {
		if (typeof url !== "string" || !url.startsWith(audio ? "data:audio/" : "data:image/")) return false;
		const prefix = url.indexOf(",");
		if (prefix < 0 || !url.slice(0, prefix).endsWith(";base64")) return false;
		const length = url.length - prefix - 1;
		const decoded = Math.floor((length * 3) / 4) - (url.endsWith("==") ? 2 : url.endsWith("=") ? 1 : 0);
		if (decoded <= 0 || decoded > MAX_VIDEO_MEDIA_BYTES || url.length > this.#remaining) return false;
		if (audio) {
			// OpenAI additionally caps each encoded audio URL and the request's decoded soundtrack.
			if (url.length > MAX_VIDEO_MEDIA_BYTES || decoded > this.#remainingAudio) return false;
			this.#remainingAudio -= decoded;
		}
		this.#remaining -= url.length;
		return true;
	}

	/** A read is atomic: its frames and soundtrack must fit together or become one diagnostic. */
	consumeRead(output: VideoReadMediaWireOutput): boolean {
		const frames = output.frames ?? [];
		if (!Array.isArray(frames) || frames.length > MAX_VIDEO_FRAMES || (!frames.length && !output.audio)) return false;
		const before = this.#remaining;
		if (
			frames.some(frame => !this.consume(frame?.image_url)) ||
			(output.audio && !this.consume(output.audio.audio_url, true))
		) {
			this.#remaining = before;
			return false;
		}
		return true;
	}
}

/** New recordings displace older input_audio at serialization. Reserve only non-evictable
 * media for their admission. Do not charge reads private to another transport. */
export function getVideoMediaBudget(
	messages: readonly (
		| Message
		| { role: string; files?: { image?: ImageContent; audio?: AudioAttachment }[]; providerPayload?: unknown }
	)[],
	purpose: "video-read" | "audio-admission" = "video-read",
	route?: "native" | "sampled",
): VideoMediaBudget {
	const includeRecordings = purpose === "video-read";
	let budget = new VideoMediaBudget();
	for (const message of messages) {
		const history =
			"providerPayload" in message
				? (message.providerPayload as
						| { type?: string; dt?: boolean; items?: Record<string, unknown>[] }
						| undefined)
				: undefined;
		if (history?.type === "openaiResponsesHistory" && Array.isArray(history.items)) {
			if (message.role === "assistant" && !history.dt) budget = new VideoMediaBudget();
			for (const item of history.items) {
				if (item.type === "video_read_call_output" && item.output && typeof item.output === "object")
					budget.consumeRead(item.output as VideoReadMediaWireOutput);
				for (const parts of [item.content, item.output]) {
					if (!Array.isArray(parts)) continue;
					for (const part of parts) {
						if (typeof part?.image_url === "string") budget.consume(part.image_url);
						if (includeRecordings && typeof part?.audio_url === "string") budget.consume(part.audio_url, true);
					}
				}
			}
			continue;
		}
		if (includeRecordings && "audioAttachments" in message) {
			for (const audio of message.audioAttachments ?? []) budget.consume(audio.audio_url, true);
		}
		if (includeRecordings && "providerMetadata" in message && message.providerMetadata?.type === "audio_read") {
			budget.consume(message.providerMetadata.output.audio_url, true);
		}
		if (
			"providerMetadata" in message &&
			message.providerMetadata?.type === "video_file" &&
			message.providerMetadata.output?.reference?.type === "video"
		) {
			const { reference, frames } = message.providerMetadata.output;
			const preview = reference.codexPreview;
			const transport = preview === undefined ? "native" : "sampled";
			if (!message.isError && message.toolName === "read" && (!route || route === transport)) {
				const samples = typeof preview === "object" ? preview?.frames : frames;
				if (samples?.length) budget.consumeRead({ frames: samples });
			}
		}
		if ("providerMetadata" in message && message.providerMetadata?.type === "video_read") {
			const { output, codex } = message.providerMetadata;
			const transport = codex ? "sampled" : "native";
			if (typeof output !== "string" && (!route || route === transport)) {
				// Sampled routes project the soundtrack to input_audio, unlike a native atomic read.
				budget.consumeRead(codex && !includeRecordings ? { frames: output.frames } : output);
			}
		}
		if ("content" in message && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (part.type === "image") budget.consume(`data:${part.mimeType};base64,${part.data}`);
			}
		}
		if (message.role === "fileMention" && "files" in message) {
			for (const file of message.files ?? []) {
				if (includeRecordings && file.audio) budget.consume(file.audio.audio_url, true);
				if (file.image) budget.consume(`data:${file.image.mimeType};base64,${file.image.data}`);
			}
		}
	}
	return budget;
}
