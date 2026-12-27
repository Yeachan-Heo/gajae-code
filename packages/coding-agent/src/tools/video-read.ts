import type { AgentMessage, AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import type { ToolResultProviderMetadata, UserMessage, VideoReferenceContent } from "@gajae-code/ai/core";
import { getVideoMediaBudget } from "@gajae-code/ai/video-limits";
import type { Component } from "@gajae-code/tui";
import { Text } from "@gajae-code/tui";
import { prompt } from "@gajae-code/utils";
import * as z from "zod/v4";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme } from "../modes/theme/theme";
import videoReadDescription from "../prompts/tools/video-read.md" with { type: "text" };
import type { FileMentionMessage } from "../session/messages";
import { renderStatusLine } from "../tui";
import { executeVideoRead, probeVideoReadMetadata, readCodexVideoFrames } from "../utils/video-read";
import type { ToolSession } from ".";

const videoReadCropSchema = z
	.object({
		x: z.number(),
		y: z.number(),
		width: z.number(),
		height: z.number(),
	})
	.strict();

const videoReadSizeSchema = z
	.object({
		width: z.number(),
		height: z.number(),
	})
	.strict();

const videoReadFramesSchema = z
	.object({
		fps: z.number(),
		crop: videoReadCropSchema.nullable().optional(),
		size: videoReadSizeSchema.nullable().optional(),
	})
	.strict();

export const videoReadSchema = z
	.object({
		action: z.enum(["metadata", "read"]),
		video_id: z.string().optional(),
		start_seconds: z.number().optional(),
		end_seconds: z.number().optional(),
		modalities: z.array(z.enum(["frames", "audio"])).optional(),
		frames: videoReadFramesSchema.nullable().optional(),
		compression: z.number().nullable().optional(),
	})
	.strict();

export type VideoReadToolInput = z.infer<typeof videoReadSchema>;

export interface VideoReadToolDetails {
	readonly action: "metadata" | "read";
	readonly videoId?: string;
	readonly startSeconds?: number;
	readonly endSeconds?: number;
	readonly frameCount?: number;
	readonly hasAudio?: boolean;
	readonly diagnostic?: string;
}

type VideoReadToolResult = AgentToolResult<VideoReadToolDetails> & {
	providerMetadata: ToolResultProviderMetadata;
};

const UNKNOWN_VIDEO_DIAGNOSTIC = "Unknown video_id. Only videos attached to this conversation can be read.";
const CODEX_MISSING_PREVIEW_DIAGNOSTIC = "This video has no Codex preview available. Attach the video again and retry.";
const CODEX_AUDIO_DIAGNOSTIC = "Audio is not available on the Codex video preview path. Request frames only.";
const NATIVE_CODEX_PREVIEW_DIAGNOSTIC =
	"This video attachment is a Codex preview and cannot be used by native video_read. Re-attach the video for native reading.";

function isValidVideoReference(reference: VideoReferenceContent): boolean {
	return (
		reference.type === "video" &&
		typeof reference.videoId === "string" &&
		typeof reference.mimeType === "string" &&
		typeof reference.sourcePath === "string" &&
		reference.sourcePath.length > 0
	);
}

function isUserVideoMessage(message: AgentMessage): message is AgentMessage & UserMessage {
	return message.role === "user" && "videoReferences" in message && Array.isArray(message.videoReferences);
}

function isFileMentionVideoMessage(message: AgentMessage): message is AgentMessage & FileMentionMessage {
	return message.role === "fileMention" && "files" in message && Array.isArray(message.files);
}

/**
 * Resolve an opaque `video_id` only from videos carried by this session's
 * messages. Model-supplied filesystem paths are never accepted.
 */
function resolveVideoReference(messages: readonly AgentMessage[], videoId: string): VideoReferenceContent | undefined {
	for (const message of messages) {
		if (isUserVideoMessage(message)) {
			for (const reference of message.videoReferences ?? []) {
				if (isValidVideoReference(reference) && reference.videoId === videoId) return reference;
			}
		}
		if (isFileMentionVideoMessage(message)) {
			for (const file of message.files) {
				const reference = file.video;
				if (reference && isValidVideoReference(reference) && reference.videoId === videoId) return reference;
			}
		}
	}
	return undefined;
}

function formatSecondsPrecise(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "0s";
	return `${Number(seconds.toFixed(2))}s`;
}

function formatDurationLong(totalSeconds: number): string {
	const floored = Math.max(0, Math.floor(totalSeconds));
	const hours = Math.floor(floored / 3600);
	const minutes = Math.floor((floored % 3600) / 60);
	const seconds = floored % 60;
	const parts: string[] = [];
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
	parts.push(`${seconds}s`);
	return parts.join(" ");
}

/** Keep renderer text single-line and bounded; never include media or paths. */
function diagnosticResult(action: "metadata" | "read", diagnostic: string, codex: boolean): VideoReadToolResult {
	const providerMetadata: ToolResultProviderMetadata = {
		type: action === "metadata" ? "video_metadata" : "video_read",
		execution: "client",
		output: diagnostic,
		...(codex ? { codex: true as const } : {}),
	};
	return {
		content: [{ type: "text", text: diagnostic }],
		details: { action, diagnostic },
		providerMetadata,
	};
}

function sanitizeDisplayText(value: unknown, maxLength = 160): string {
	if (typeof value !== "string") return "";
	const cleaned = value
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

/**
 * Client-side executor for native Responses reads and Codex preview reads.
 *
 * Declared as a native Responses tool (`{ type: "video_read", execution: "client" }`) on
 * models whose catalog compat sets `supportsVideoRead: true`. Never opens model-supplied
 * filesystem paths: every `video_id` resolves strictly against videos attached or read in
 * this session.
 */
export class VideoReadTool implements AgentTool<typeof videoReadSchema, VideoReadToolDetails, Theme> {
	readonly name = "video_read";
	// Each decode must see earlier results in session history before spending the remaining media budget.
	readonly concurrency = "exclusive";
	readonly approval = "read" as const;
	readonly label = "Video Read";
	readonly description = prompt.render(videoReadDescription);
	readonly parameters = videoReadSchema;
	readonly loadMode = "essential";
	readonly strict = false;
	readonly intent = "omit" as const;

	constructor(private readonly session: ToolSession) {}

	renderCall(args: VideoReadToolInput, _options: RenderResultOptions, uiTheme: Theme): Component {
		const action = args?.action === "metadata" ? "metadata" : "read";
		const meta: string[] = [];
		if (typeof args?.start_seconds === "number" && Number.isFinite(args.start_seconds)) {
			meta.push(`${args.start_seconds}s`);
		}
		if (typeof args?.end_seconds === "number" && Number.isFinite(args.end_seconds)) {
			meta.push(`to ${args.end_seconds}s`);
		}
		if (Array.isArray(args?.modalities))
			meta.push(["frames", "audio"].filter(mode => args.modalities?.some(value => value === mode)).join("+"));
		return new Text(
			renderStatusLine({ icon: "pending", title: "Video Read", description: action, meta }, uiTheme),
			0,
			0,
		);
	}

	renderResult(
		result: AgentToolResult<VideoReadToolDetails>,
		_options: RenderResultOptions,
		uiTheme: Theme,
	): Component {
		const details = result.details;
		let summary = "video read";
		if (details?.diagnostic) {
			summary = sanitizeDisplayText(details.diagnostic, 140);
		} else if (details?.action === "metadata") {
			summary = details.hasAudio ? "metadata · audio" : "metadata · silent";
		} else if (details?.action === "read") {
			const parts: string[] = [];
			if (details.frameCount) {
				parts.push(`${details.frameCount} frame${details.frameCount === 1 ? "" : "s"}`);
			}
			if (details.hasAudio) parts.push("audio slice");
			summary = parts.join(" + ") || "read complete";
		}
		const isError = result.isError === true || Boolean(details?.diagnostic);
		const header = renderStatusLine(
			{ icon: isError ? "warning" : "success", title: "Video Read", description: summary },
			uiTheme,
		);
		return new Text(header, 0, 0);
	}

	async execute(
		_toolCallId: string,
		params: VideoReadToolInput,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		_ctx?: AgentToolContext,
	): Promise<VideoReadToolResult> {
		const videoId = params.video_id;
		const codex = this.session.useCodexVideoFrames?.() === true;
		const messages = this.session.getVideoMessages?.() ?? [];
		const reference = videoId ? resolveVideoReference(messages, videoId) : undefined;
		if (!videoId || !reference) {
			return diagnosticResult(params.action, UNKNOWN_VIDEO_DIAGNOSTIC, codex);
		}

		if (codex && reference.codexPreview === undefined)
			return diagnosticResult(params.action, CODEX_MISSING_PREVIEW_DIAGNOSTIC, true);
		if (codex && params.action === "read") {
			return this.#executeCodex(params, reference, videoId, messages, signal);
		}
		if (!codex && reference.codexPreview !== undefined) {
			return diagnosticResult(params.action, NATIVE_CODEX_PREVIEW_DIAGNOSTIC, false);
		}

		if (params.action === "metadata") {
			const output = await probeVideoReadMetadata(reference, signal);
			const summary =
				typeof output === "string"
					? output
					: `${codex ? formatSecondsPrecise(output.duration_seconds) : formatDurationLong(output.duration_seconds)} · ${output.width}×${output.height}${output.source_fps ? ` · ${Number(output.source_fps.toFixed(2))} fps` : ""} · ${output.has_audio ? "audio" : "silent"}`;
			return {
				content: [{ type: "text", text: summary }],
				details: {
					action: "metadata",
					videoId,
					...(typeof output === "string" ? { diagnostic: output } : { hasAudio: output.has_audio }),
				},
				providerMetadata: {
					type: "video_metadata",
					...(codex ? { codex: true } : {}),
					execution: "client",
					output,
				},
			};
		}

		const { remainingInlineBytes, remainingAudioBytes } = getVideoMediaBudget(messages);
		const output = await executeVideoRead(
			reference,
			{
				startSeconds: params.start_seconds ?? Number.NaN,
				endSeconds: params.end_seconds ?? Number.NaN,
				modalities: params.modalities ?? [],
				frames: params.frames,
			},
			{ signal, remainingInlineBytes, remainingAudioBytes },
		);
		const summary =
			typeof output === "string"
				? output
				: [
						output.frames?.length
							? `${output.frames.length} frame${output.frames.length === 1 ? "" : "s"}`
							: undefined,
						output.audio ? "audio slice" : undefined,
					]
						.filter((part): part is string => Boolean(part))
						.join(" + ") || "read complete";
		return {
			content: [{ type: "text", text: summary }],
			details: {
				action: "read",
				videoId,
				startSeconds: params.start_seconds,
				endSeconds: params.end_seconds,
				...(typeof output === "string"
					? { diagnostic: output }
					: { frameCount: output.frames?.length ?? 0, hasAudio: Boolean(output.audio) }),
			},
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output,
			},
		};
	}

	async #executeCodex(
		params: VideoReadToolInput,
		reference: VideoReferenceContent,
		videoId: string,
		messages: readonly AgentMessage[],
		signal?: AbortSignal,
	): Promise<VideoReadToolResult> {
		const modalities: readonly ("frames" | "audio")[] = params.modalities?.length ? params.modalities : ["frames"];
		const wantsFrames = modalities.includes("frames");
		const wantsAudio = modalities.includes("audio");
		if (wantsAudio && this.session.canReadAudio?.() !== true) {
			return diagnosticResult("read", CODEX_AUDIO_DIAGNOSTIC, true);
		}
		const { remainingInlineBytes, remainingAudioBytes } = getVideoMediaBudget(messages);
		const output = await readCodexVideoFrames(
			reference,
			{
				startSeconds: params.start_seconds ?? Number.NaN,
				endSeconds: params.end_seconds ?? Number.NaN,
				modalities,
				...(wantsFrames ? { frames: params.frames ?? { fps: 1 } } : {}),
			},
			{ signal, remainingInlineBytes, remainingAudioBytes },
		);
		if (typeof output === "string") {
			return diagnosticResult("read", output, true);
		}
		const frames = output.frames ?? [];
		const timestamps = frames.map(frame => formatSecondsPrecise(frame.timestamp_seconds));
		const parts: string[] = [];
		if (frames.length) {
			parts.push(`${frames.length} sampled frame${frames.length === 1 ? "" : "s"} at ${timestamps.join(", ")}`);
		}
		if (output.audio) parts.push("audio slice");
		const summary = `${videoId}: ${parts.join(" + ") || "read complete"}`;
		return {
			content: [{ type: "text", text: summary }],
			details: {
				action: "read",
				videoId,
				startSeconds: params.start_seconds,
				endSeconds: params.end_seconds,
				frameCount: frames.length,
				hasAudio: Boolean(output.audio),
			},
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output,
				codex: true,
			},
		};
	}
}
