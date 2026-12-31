import { describe, expect, test } from "bun:test";
import {
	modelSupportsSampledVideoFrames,
	modelSupportsVideoAttachments,
	modelUsesSampledVideoFrames,
} from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import { resolveOpenAICompat } from "../src/openai-completions-compat";
import { convertAnthropicMessages } from "../src/providers/anthropic";
import { convertMessages as convertGoogleMessages } from "../src/providers/google-shared";
import { convertMessages as convertOpenAICompletionsMessages } from "../src/providers/openai-completions";
import { buildParams as buildOpenAIResponsesParams } from "../src/providers/openai-responses";
import type { AssistantMessage, Context, Model, Tool, ToolResultMessage, Usage, UserMessage } from "../src/types";

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const tool = {
	name: "video_read",
	description: "Inspect a clip",
	parameters: { type: "object", properties: {} },
} as Tool;
const previewFrame = "data:image/jpeg;base64,YQ==";
const detailFrame = "data:image/jpeg;base64,Yg==";
const audioUrl = "data:audio/wav;base64,AA==";
const user: UserMessage = {
	role: "user",
	timestamp: 1,
	content: "Inspect this clip",
	videoReferences: [
		{
			type: "video",
			videoId: "clip",
			mimeType: "video/mp4",
			sourcePath: "/secret/clip.mp4",
			sourceIdentity: "private_identity",
			codexPreview: {
				durationSeconds: 4,
				width: 320,
				height: 180,
				frames: [{ timestamp_seconds: 0.25, image_url: previewFrame }],
			},
		},
	],
};

function assistant(model: Model): AssistantMessage {
	return {
		role: "assistant",
		timestamp: 2,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "toolUse",
		usage,
		content: [
			{ type: "toolCall", id: "call_1", name: "video_read", arguments: { action: "read", video_id: "clip" } },
		],
	};
}

function result(): ToolResultMessage {
	return {
		role: "toolResult",
		timestamp: 3,
		toolCallId: "call_1",
		toolName: "video_read",
		isError: false,
		content: [{ type: "text", text: "1 frame at 2s" }],
		providerMetadata: {
			type: "video_read",
			codex: true,
			execution: "client",
			output: {
				frames: [{ timestamp_seconds: 2, image_url: detailFrame }],
				audio: { start_seconds: 0, audio_url: audioUrl },
			},
		},
	};
}

function context(model: Model): Context {
	return { messages: [user, assistant(model), result()], tools: [tool] };
}

describe("sampled video across provider wire formats", () => {
	test("Anthropic carries preview and follow-up frames in user and tool-result messages", () => {
		const model = getBundledModel("anthropic", "claude-3-5-sonnet-20240620") as Model<"anthropic-messages">;
		const messages = convertAnthropicMessages(context(model).messages, model, false, {
			sampledVideoFrames: true,
		});
		const raw = JSON.stringify(messages);
		expect(raw).toContain("0.250s");
		expect(raw).toContain('"data":"YQ=="');
		expect(raw).toContain("call_1");
		expect(raw).toContain('"name":"video_read"');
		expect(raw).toContain('"data":"Yg=="');
		expect(raw).toContain("sound not included for this model");
		expect(raw).toContain("Sound was not included");
		expect(raw).not.toContain(audioUrl);
		expect(raw).not.toMatch(/sourcePath|sourceIdentity|secret|codexPreview/);
	});

	test("Google carries preview and follow-up frames through existing image conversion", () => {
		const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
		const contents = convertGoogleMessages(model, context(model));
		const raw = JSON.stringify(contents);
		expect(raw).toContain("0.250s");
		expect(raw).toContain("YQ==");
		expect(raw).toContain("Yg==");
		expect(raw).toContain("video_read");
		expect(raw).toContain("sound not included for this model");
		expect(raw).toContain("Sound was not included");
		expect(raw).not.toContain(audioUrl);
		expect(raw).not.toMatch(/sourcePath|sourceIdentity|secret|codexPreview/);
	});

	test("OpenAI-compatible batches preview and follow-up images after consecutive tool results", () => {
		const model = getBundledModel("alibaba-token-plan", "kimi-k2.5") as Model<"openai-completions">;
		const messages = convertOpenAICompletionsMessages(model, context(model), resolveOpenAICompat(model));
		const raw = JSON.stringify(messages);
		expect(raw).toContain("0.250s");
		expect(raw).toContain("YQ==");
		expect(raw).toContain("Yg==");
		expect(raw).toContain("video_read");
		expect(raw).toContain("sound not included for this model");
		expect(raw).toContain("Sound was not included");
		expect(raw).toContain("Attached image(s) from tool result:");
		expect(raw).not.toContain(audioUrl);
		expect(raw).not.toMatch(/sourcePath|sourceIdentity|secret|codexPreview/);
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "tool", "user"]);
	});

	test("OpenAI Responses exposes ordinary video_read and sampled images on non-Astra image models", () => {
		const model = getBundledModel("openai", "gpt-4.1") as Model<"openai-responses">;
		const { params } = buildOpenAIResponsesParams(model, context(model), undefined, undefined, "none");
		const raw = JSON.stringify(params);
		const tools = params.tools as Array<{ type?: string; name?: string }>;
		expect(tools.some(tool => tool.type === "function" && tool.name === "video_read")).toBe(true);
		expect(tools.some(tool => tool.type === "video_read")).toBe(false);
		expect(raw).toContain("0.250s");
		expect(raw).toContain("YQ==");
		expect(raw).toContain("Yg==");
		expect(raw).toContain("Sound was not included");
		expect(raw).not.toMatch(/input_video_reference|video_read_call|data:audio/);
		expect(raw).not.toMatch(/sourcePath|sourceIdentity|secret|codexPreview/);
	});

	test("Kiro routes do not advertise sampled video because its wire serializers drop frames", () => {
		const model = getBundledModel("kiro", "claude-sonnet-4.5") as Model<"kiro-codewhisperer-stream">;
		expect(model.input).toContain("image");
		expect(modelSupportsSampledVideoFrames(model)).toBe(false);
		expect(modelUsesSampledVideoFrames(model)).toBe(false);
		expect(modelSupportsVideoAttachments(model)).toBe(false);
	});

	test("Devin ACP routes do not advertise sampled video because Devin runs its own tools", () => {
		const model = {
			...getBundledModel("anthropic", "claude-3-5-sonnet-20240620"),
			api: "devin-acp",
			provider: "devin",
			baseUrl: "acp://devin-cli",
		} as Model<"devin-acp">;
		expect(model.input).toContain("image");
		expect(modelSupportsSampledVideoFrames(model)).toBe(false);
		expect(modelUsesSampledVideoFrames(model)).toBe(false);
		expect(modelSupportsVideoAttachments(model)).toBe(false);
	});

	test("Ollama vision models require the advertised tools capability for sampled video", () => {
		const base = getBundledModel("ollama-cloud", "gemma4:31b") as Model<"ollama-chat">;
		const visionOnly = { ...base, input: ["text", "image"] as ("text" | "image")[], supportsTools: false };
		expect(modelSupportsSampledVideoFrames(visionOnly)).toBe(false);
		expect(modelUsesSampledVideoFrames(visionOnly)).toBe(false);
		expect(modelSupportsVideoAttachments(visionOnly)).toBe(false);

		const unknown = { ...base, input: ["text", "image"] as ("text" | "image")[], supportsTools: undefined };
		expect(modelSupportsSampledVideoFrames(unknown)).toBe(false);

		const withTools = { ...visionOnly, supportsTools: true };
		expect(modelSupportsSampledVideoFrames(withTools)).toBe(true);
		expect(modelSupportsVideoAttachments(withTools)).toBe(true);
	});

	test("Antigravity ACP admits sampled video only in bridge mode", () => {
		const model = {
			...getBundledModel("anthropic", "claude-3-5-sonnet-20240620"),
			api: "antigravity-acp",
			provider: "agy",
			baseUrl: "acp://agy-cli",
		} as Model<"antigravity-acp">;
		const previous = process.env.GJC_AGY_MODE;
		try {
			delete process.env.GJC_AGY_MODE;
			expect(modelSupportsSampledVideoFrames(model)).toBe(true);
			expect(modelUsesSampledVideoFrames(model, undefined, { antigravityAcpMode: "agent" })).toBe(false);

			process.env.GJC_AGY_MODE = "agent";
			expect(modelSupportsSampledVideoFrames(model)).toBe(false);
			expect(modelSupportsVideoAttachments(model)).toBe(false);
			expect(modelUsesSampledVideoFrames(model, undefined, { antigravityAcpMode: "bridge" })).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.GJC_AGY_MODE;
			else process.env.GJC_AGY_MODE = previous;
		}
	});

	test("text-only models receive no sampled frames", () => {
		const base = getBundledModel("anthropic", "claude-3-5-sonnet-20240620") as Model<"anthropic-messages">;
		const model = { ...base, input: ["text"] as const } as Model<"anthropic-messages">;
		const messages = convertAnthropicMessages(context(model).messages, model, false, {
			sampledVideoFrames: false,
		});
		const raw = JSON.stringify(messages);
		expect(raw).not.toContain("YQ==");
		expect(raw).not.toContain("Yg==");
		expect(raw).not.toContain(audioUrl);
	});
});
