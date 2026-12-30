import { describe, expect, test } from "bun:test";
import {
	getBundledModel,
	modelSupportsAudioInput,
	modelSupportsCodexVideoFrames,
	modelSupportsVideoAttachments,
	modelSupportsVideoFrames,
	modelSupportsVideoRead,
} from "../src/core";
import { convertAnthropicMessages } from "../src/providers/anthropic";
import { buildParams } from "../src/providers/openai-responses";
import { transformMessages } from "../src/providers/transform-messages";
import type {
	AssistantMessage,
	Context,
	Model,
	Tool,
	ToolResultMessage,
	UserMessage,
	VideoReferenceContent,
} from "../src/types";

const preview = "data:image/jpeg;base64,YQ==";
const detail = "data:image/jpeg;base64,Yg==";
const audio = "data:audio/wav;base64,YWJj";
const videoReadTool = {
	name: "video_read",
	description: "Inspect a clip",
	parameters: { type: "object", properties: {} },
} as Tool;
const reference: VideoReferenceContent = {
	type: "video",
	videoId: "clip",
	mimeType: "video/mp4",
	sourcePath: "/secret/clip.mp4",
	sourceIdentity: "private_identity",
	codexPreview: {
		durationSeconds: 4,
		width: 320,
		height: 180,
		frames: [{ timestamp_seconds: 0.25, image_url: preview }],
	},
};
const user: UserMessage = {
	role: "user",
	timestamp: 1,
	content: "Inspect the video",
	videoReferences: [reference],
};
const assistant = (model: Model): AssistantMessage => ({
	role: "assistant",
	timestamp: 2,
	api: model.api,
	provider: model.provider,
	model: model.id,
	stopReason: "toolUse",
	usage: {
		input: 0,
		output: 0,
		totalTokens: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	content: [
		{ type: "toolCall", name: "video_read", id: "call_1|fc_1", arguments: { action: "read", video_id: "clip" } },
	],
});
const sampledResult: ToolResultMessage = {
	role: "toolResult",
	timestamp: 3,
	toolCallId: "call_1|fc_1",
	toolName: "video_read",
	isError: false,
	content: [{ type: "text", text: "1 sampled frame at 2.000s" }],
	providerMetadata: {
		type: "video_read",
		execution: "client",
		codex: true,
		output: {
			frames: [{ timestamp_seconds: 2, image_url: detail }],
			audio: { start_seconds: 0, audio_url: audio },
		},
	},
};

describe("sampled video frames for image-capable models", () => {
	test("gates on image input while keeping Astra's native contract and audio restricted", () => {
		const nativeAstra = getBundledModel("openai", "gpt-6.3-astra") as Model<"openai-responses">;
		const codexAstra = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
		const sol = getBundledModel("openai", "gpt-6.2-sol") as Model<"openai-responses">;
		const claude = getBundledModel("anthropic", "claude-fable-5") as Model<"anthropic-messages">;
		const textOnly = getBundledModel("openai", "gpt-4") as Model<"openai-responses">;

		expect(modelSupportsVideoRead(nativeAstra)).toBe(true);
		expect(modelSupportsVideoFrames(nativeAstra)).toBe(false);
		expect(modelSupportsCodexVideoFrames(nativeAstra)).toBe(false);
		expect(modelSupportsVideoAttachments(nativeAstra)).toBe(true);

		expect(modelSupportsVideoRead(codexAstra)).toBe(false);
		expect(modelSupportsVideoFrames(codexAstra)).toBe(true);
		expect(modelSupportsCodexVideoFrames(codexAstra)).toBe(true);
		expect(modelSupportsAudioInput(codexAstra)).toBe(true);

		expect(modelSupportsVideoFrames(sol)).toBe(true);
		expect(modelSupportsVideoFrames(claude)).toBe(true);
		expect(modelSupportsVideoAttachments(sol)).toBe(true);
		expect(modelSupportsAudioInput(sol)).toBe(false);
		expect(modelSupportsAudioInput(claude)).toBe(false);

		expect(modelSupportsVideoFrames(textOnly)).toBe(false);
		expect(modelSupportsVideoAttachments(textOnly)).toBe(false);
		expect(modelSupportsVideoFrames(undefined)).toBe(false);
	});

	test("projects previews and sampled reads through OpenAI Responses as ordinary images", () => {
		const model = getBundledModel("openai", "gpt-6.2-sol") as Model<"openai-responses">;
		const context: Context = {
			messages: [user, assistant(model), sampledResult],
			tools: [videoReadTool],
		};
		const { params } = buildParams(model, context, undefined, undefined, "none");
		const raw = JSON.stringify(params);
		expect(raw).toContain(preview);
		expect(raw).toContain(detail);
		expect(raw).toContain("the sound was not included");
		expect(raw).toContain("The sound was not included");
		expect(raw).not.toContain(audio);
		expect(raw).not.toMatch(/input_video_reference|video_read_call|sourcePath|secret|private_identity/);
		expect(params.tools).toMatchObject([{ type: "function", name: "video_read" }]);
		expect(user.content).toBe("Inspect the video");
	});

	test("projects sampled frames through Anthropic Messages", () => {
		const claude = getBundledModel("anthropic", "claude-fable-5") as Model<"anthropic-messages">;
		const context: Context = {
			messages: [user, assistant(claude), sampledResult],
			tools: [videoReadTool],
		};
		const messages = convertAnthropicMessages(context.messages, claude, false);
		const raw = JSON.stringify(messages);
		expect(raw).toContain("YQ==");
		expect(raw).toContain("Yg==");
		expect(raw).toContain("the sound was not included");
		expect(raw).not.toContain(audio);
		expect(raw).not.toMatch(/sourcePath|secret|private_identity|codexPreview/);
	});

	test("projects a native video_read result when switching to a sampled-frames model", () => {
		const sol = getBundledModel("openai", "gpt-6.2-sol") as Model<"openai-responses">;
		const nativeResult: ToolResultMessage = {
			...sampledResult,
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: {
					frames: [{ timestamp_seconds: 2, image_url: detail }],
					audio: { start_seconds: 0, audio_url: audio },
				},
			},
		};
		const transformed = transformMessages([assistant(sol), nativeResult], sol);
		const result = transformed[1];
		if (result?.role !== "toolResult") throw new Error("expected transformed tool result");
		expect(result.providerMetadata).toBeUndefined();
		expect(JSON.stringify(result.content)).toContain("Yg==");
		expect(JSON.stringify(result.content)).toContain("The sound was not included");
		expect(JSON.stringify(result.content)).not.toContain(audio);
	});
});
