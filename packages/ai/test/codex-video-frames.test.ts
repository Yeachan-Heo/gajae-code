import { describe, expect, test } from "bun:test";
import { getBundledModel, modelSupportsCodexVideoFrames, modelSupportsVideoRead } from "../src/core";
import { buildTransformedCodexRequestBody, streamOpenAICodexResponses } from "../src/providers/openai-codex-responses";
import { buildParams } from "../src/providers/openai-responses";
import type { AssistantMessage, Context, Model, Tool, ToolResultMessage, UserMessage } from "../src/types";

const codex = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
const tool = {
	name: "video_read",
	description: "Inspect a clip",
	parameters: { type: "object", properties: {} },
} as Tool;
const preview = "data:image/jpeg;base64,YQ==";
const detail = "data:image/jpeg;base64,Yg==";
const user: UserMessage = {
	role: "user",
	timestamp: 1,
	content: "inspect",
	videoReferences: [
		{
			type: "video",
			videoId: "clip",
			sourcePath: "/secret/clip.mp4",
			sourceIdentity: "private_identity",
			mimeType: "video/mp4",
			codexPreview: {
				durationSeconds: 4,
				width: 320,
				height: 180,
				frames: [{ timestamp_seconds: 0.25, image_url: preview }],
			},
		},
	],
};
const assistant: AssistantMessage = {
	role: "assistant",
	timestamp: 2,
	api: codex.api,
	provider: codex.provider,
	model: codex.id,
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
};
const result: ToolResultMessage = {
	role: "toolResult",
	timestamp: 3,
	toolCallId: "call_1|fc_1",
	toolName: "video_read",
	isError: false,
	content: [{ type: "text", text: "1 frame at 2s" }],
	providerMetadata: {
		type: "video_read",
		codex: true,
		execution: "client",
		output: { frames: [{ timestamp_seconds: 2, image_url: detail }] },
	},
};
const context: Context = { messages: [user, assistant, result], tools: [tool] };

describe("sampled video frames", () => {
	test("only advertises an ordinary function alongside actual video attachments", async () => {
		expect(modelSupportsVideoRead(codex)).toBe(false);
		const body = await buildTransformedCodexRequestBody(codex, context, undefined);
		expect(body.tools).toMatchObject([{ type: "function", name: "video_read" }]);
		const raw = JSON.stringify(body);
		expect(raw).toContain("video_id=clip");
		expect(raw).toContain("0.250s");
		expect(raw).toContain(preview);
		expect(raw).toContain(detail);
		expect(raw).not.toMatch(/input_video_reference|video_read_call|sourcePath|secret|private_identity|codexPreview/);
		expect(body.input?.map(item => item.type ?? item.role)).toEqual([
			"user",
			"function_call",
			"function_call_output",
			"user",
		]);
		const plain = await buildTransformedCodexRequestBody(
			codex,
			{ ...context, messages: [{ ...user, videoReferences: undefined }] },
			undefined,
		);
		expect(JSON.stringify(plain)).not.toContain("video_read");
		expect(user.content).toBe("inspect");
		expect(result.content).toHaveLength(1);
	});
	test("projects sampled frames for any image-capable model or endpoint, but not text-only models", async () => {
		for (const overrides of [
			{ id: "gpt-6.2-sol" },
			{ provider: "gateway" },
			{ wireModelId: "other" },
			{ baseUrl: "https://chatgpt.com:8443/backend-api" },
			{ baseUrl: "https://chatgpt.com.proxy.test/backend-api" },
			{ baseUrl: "https://chatgpt.com/backend-api/other" },
		]) {
			const model = { ...codex, ...overrides };
			expect(modelSupportsCodexVideoFrames(model)).toBe(true);
			const body = await buildTransformedCodexRequestBody(model, context, undefined);
			const raw = JSON.stringify(body);
			expect(raw).toContain(preview);
			expect(raw).toContain(detail);
			expect(raw).toContain("the sound was not included");
			expect(raw).not.toMatch(/input_video_reference|video_read_call|sourcePath|private_identity|secret/);
			expect(body.tools).toMatchObject([{ type: "function", name: "video_read" }]);
		}
		const textOnly = { ...codex, input: ["text"] } as typeof codex;
		expect(modelSupportsCodexVideoFrames(textOnly)).toBe(false);
		const textBody = await buildTransformedCodexRequestBody(textOnly, context, undefined);
		expect(JSON.stringify(textBody)).not.toMatch(/base64|input_video_reference|video_read_call|sourcePath|secret/);
		expect(textBody.tools).toEqual([]);
		const disabled = await buildTransformedCodexRequestBody(codex, { ...context, tools: [] }, undefined);
		expect(JSON.stringify(disabled)).not.toContain("base64");
		const native = getBundledModel("openai", "gpt-6.3-astra") as Model<"openai-responses">;
		const body = buildParams(native, context, undefined, undefined, "none").params;
		expect(JSON.stringify(body)).not.toMatch(/base64|input_video_reference|video_read_call/);
		expect(JSON.stringify(body)).toContain("1 frame at 2s");
	});
	test("omits audio from sampled frames for models that do not accept audio", async () => {
		const audio = "data:audio/wav;base64,YWJj";
		const withAudio: Context = {
			...context,
			messages: [
				user,
				assistant,
				{
					...result,
					providerMetadata: {
						type: "video_read",
						codex: true,
						execution: "client",
						output: {
							frames: [{ timestamp_seconds: 2, image_url: detail }],
							audio: { start_seconds: 0, audio_url: audio },
						},
					},
				},
			],
		};
		const model = { ...codex, id: "gpt-6.2-sol", input: ["text", "image"] } as typeof codex;
		const raw = JSON.stringify(await buildTransformedCodexRequestBody(model, withAudio, undefined));
		expect(raw).toContain(detail);
		expect(raw).toContain("The sound was not included");
		expect(raw).not.toContain(audio);
	});
	test("never turns a missing preview blob into an external image URL", async () => {
		const ref = user.videoReferences![0];
		const codexPreview = {
			durationSeconds: 1,
			width: 22,
			height: 22,
			frames: [{ timestamp_seconds: 0, image_url: "blob:sha256:unavailable" }],
		};
		const body = await buildTransformedCodexRequestBody(
			codex,
			{ messages: [{ ...user, videoReferences: [{ ...ref, codexPreview }] }], tools: [tool] },
			undefined,
		);
		expect(JSON.stringify(body)).toContain("Preview unavailable");
		expect(JSON.stringify(body)).not.toMatch(/blob:|input_image/);
	});
	test("a payload observer cannot retarget an authorized preview", async () => {
		let sent = "";
		await streamOpenAICodexResponses(codex, context, {
			apiKey: "test-key",
			preferWebsockets: false,
			requestMaxRetries: 0,
			onPayloadObserved: payload => {
				Object.assign(payload as object, { model: "other", input: [] });
			},
			fetch: (async (_url: unknown, init?: RequestInit) => {
				sent = String(init?.body);
				return new Response("stop", { status: 400 });
			}) as typeof fetch,
		}).result();
		expect(JSON.parse(sent).model).toBe(codex.id);
		expect(sent).toContain(preview);
	});
	test("refuses a post-hook model change before sending the preview", async () => {
		let calls = 0;
		const reply = await streamOpenAICodexResponses(codex, context, {
			apiKey: "test-key",
			preferWebsockets: false,
			requestMaxRetries: 0,
			onPayload: payload => ({ ...(payload as object), model: "other" }),
			fetch: (async (_url: unknown, _init?: RequestInit) => {
				calls++;
				return new Response("unexpected", { status: 400 });
			}) as typeof fetch,
		}).result();
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toContain("Video frames were not sent");
		expect(calls).toBe(0);
	});
});
