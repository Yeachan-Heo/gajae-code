import { describe, expect, it } from "bun:test";
import { modelSupportsVideoRead } from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import {
	buildParams,
	mapOpenAIResponsesToolChoiceForTools,
	streamOpenAIResponses,
} from "../src/providers/openai-responses";
import { transformMessages } from "../src/providers/transform-messages";
import type { AssistantMessage, Message, Model, Tool, ToolResultMessage, UserMessage } from "../src/types";
import { createOpenAIResponsesHistoryPayload } from "../src/utils";
import { finalizeVideoInput, videoCallItem, videoResultItem } from "../src/utils/openai-responses-video";
import {
	getVideoMediaBudget,
	MAX_VIDEO_FRAMES,
	MAX_VIDEO_INLINE_BYTES,
	MAX_VIDEO_MEDIA_BYTES,
	VIDEO_LIMIT_DIAGNOSTIC,
	VideoMediaBudget,
} from "../src/video-limits";

const model = getBundledModel("openai", "gpt-6.3-astra") as Model<"openai-responses">;
const user: UserMessage = {
	role: "user",
	content: "Describe this",
	timestamp: 1,
	videoReferences: [{ type: "video", videoId: "clip", sourcePath: "/local/private.mp4", mimeType: "video/mp4" }],
};
const meta = {
	type: "video_read",
	execution: "client",
	providerItemId: "vrc_1",
	videoId: "clip",
	startSeconds: 0,
	endSeconds: 1,
	modalities: ["frames" as const],
	frames: { fps: 1 },
	compression: 0.05,
} as const;
const assistant: AssistantMessage = {
	role: "assistant",
	provider: "openai",
	model: model.id,
	api: model.api,
	content: [
		{
			type: "toolCall",
			id: "call_1|vrc_1",
			name: "video_read",
			arguments: { action: "read", video_id: "clip" },
			providerMetadata: { ...meta, modalities: ["frames"] },
		},
	],
	stopReason: "toolUse",
	timestamp: 2,
	usage: {
		input: 1,
		output: 2,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 3,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};
const image_url = "data:image/jpeg;base64,YQ==";
const result = {
	role: "toolResult",
	toolCallId: "call_1|vrc_1",
	toolName: "video_read",
	content: [{ type: "text", text: "one frame" }],
	isError: false,
	timestamp: 3,
	providerMetadata: {
		type: "video_read",
		execution: "client",
		output: { frames: [{ image_url, timestamp_seconds: 0 }] },
	},
} satisfies ToolResultMessage;
const call = videoCallItem({ ...meta, modalities: ["frames"] }, "call_1");
const output = videoResultItem(result.providerMetadata, "call_1");
function params(messages: Message[], target = model, endpoint?: string) {
	return buildParams(target, { messages }, undefined, undefined, "none", endpoint).params;
}

describe("Astra video_read", () => {
	it("requires explicit compat, official model identity, transport and both endpoint checks", () => {
		expect(modelSupportsVideoRead(model)).toBe(true);
		for (const override of [
			{ id: "gpt-6.2-astra" },
			{ wireModelId: "foreign" },
			{ provider: "openai-codex" },
			{ provider: "azure" },
			{ api: "openai-completions" },
			{ compat: {} },
			{ compat: { supportsVideoRead: false } },
			{ baseUrl: "https://api.openai.com.proxy.test" },
			{ baseUrl: "https://api.openai.com:8443/v1" },
			{ baseUrl: "https://api.openai.com@proxy.test" },
			{ baseUrl: "malformed" },
		]) {
			expect(modelSupportsVideoRead({ ...model, ...override } as Model)).toBe(false);
		}
		expect(modelSupportsVideoRead(model, "https://api.openai.com/v1")).toBe(true);
		expect(modelSupportsVideoRead(model, "https://api.openai.com:443/v1")).toBe(true);
		expect(modelSupportsVideoRead(model, "https://api.openai.com:8443/v1")).toBe(false);
		expect(params([{ role: "user", content: "hello", timestamp: 1 }]).tools).toBeUndefined();
	});
	it("sends only the opaque reference; replays both raw and reconstructed call pairs", () => {
		for (const turn of [
			assistant,
			{ ...assistant, providerPayload: createOpenAIResponsesHistoryPayload("openai", [call]) },
		]) {
			const request = params([user, turn, result]);
			expect(request.tools as unknown).toEqual([{ type: "video_read", execution: "client" }]);
			expect(request.input).toMatchObject([
				{
					role: "user",
					content: [
						{ type: "input_text" },
						{ type: "input_video_reference", video_id: "clip", execution: "client" },
					],
				},
				call,
				output,
			]);
			expect(JSON.stringify(request)).not.toContain("private.mp4");
		}
	});
	it("downgrades at the resolved endpoint and on model switch without mutating history", () => {
		const messages = [
			user,
			{ ...assistant, providerPayload: createOpenAIResponsesHistoryPayload("openai", [call]) },
			result,
		];
		for (const request of [
			params(messages, model, "https://gateway.test"),
			params(messages, model, "https://api.openai.com:8443/v1"),
			params(messages, { ...model, id: "other" }),
		]) {
			expect(request.tools).toBeUndefined();
			expect(JSON.stringify(request.input)).not.toMatch(
				/video_read_call|function_call|input_video_reference|base64|sourcePath/,
			);
			expect(JSON.stringify(request.input)).toContain("Previous video_read result");
		}
		const transformed = transformMessages([user, assistant, result], { ...model, provider: "other" });
		expect(transformed).toHaveLength(2);
		expect(JSON.stringify(transformed)).toContain("one frame");
		expect(JSON.stringify(params(messages))).toContain(image_url);
	});
	it("blocks disabled tools and mixed server IDs without splitting an ordinary tool pair", () => {
		const disabled = buildParams(
			model,
			{ messages: [user, assistant, result], tools: [] },
			undefined,
			undefined,
			"none",
		).params;
		expect(JSON.stringify(disabled)).not.toMatch(/input_video_reference|video_read_call|base64|"type":"video_read"/);
		const fn = { type: "function_call", name: "read", call_id: "call_2", arguments: "{}" };
		const done = { type: "function_call_output", call_id: "call_2", output: "text" };
		const mixed = finalizeVideoInput([fn, { ...call, file_id: "foreign" }, done, output], true);
		expect(mixed.slice(0, 2)).toEqual([fn, done]);
		expect(JSON.stringify(mixed)).not.toMatch(/foreign|base64/);
	});
	it("repairs interrupted reads and never returns orphan or synthetic native output on downgrade", () => {
		expect(params([user, assistant]).input as unknown[]).toContainEqual({ ...output, output: "No result provided" });
		expect(finalizeVideoInput([output], true)).toMatchObject([{ role: "assistant" }]);
		expect(
			finalizeVideoInput([call, { type: "function_call_output", call_id: "call_1", output: "aborted" }], false),
		).toMatchObject([{ role: "assistant" }, { role: "assistant" }]);
	});
	it("strips hook-injected video when OPENAI_BASE_URL changes the HTTPS port", async () => {
		const previous = Bun.env.OPENAI_BASE_URL;
		const endpoint = "https://api.openai.com:8443/v1";
		let sent = "";
		let destination = "";
		try {
			Bun.env.OPENAI_BASE_URL = endpoint;
			await streamOpenAIResponses(
				model,
				{ messages: [user, assistant, result] },
				{
					apiKey: "test-key",
					authCredentialType: "api_key",
					requestMaxRetries: 0,
					onPayload: payload => ({
						...(payload as object),
						input: [call, output],
						tools: [{ type: "video_read", execution: "client" }],
					}),
					fetch: (async (url: string | Request | URL, init?: RequestInit) => {
						destination = url instanceof Request ? url.url : String(url);
						sent = String(init?.body);
						return Response.json({ error: { message: "stop" } }, { status: 400 });
					}) as typeof fetch,
				},
			).result();
		} finally {
			if (previous === undefined) delete Bun.env.OPENAI_BASE_URL;
			else Bun.env.OPENAI_BASE_URL = previous;
		}
		expect(destination).toBe(`${endpoint}/responses`);
		expect(sent).toContain("Previous video_read result");
		expect(sent).not.toMatch(/base64|video_read_call|"type":"video_read"/);
	});
	it("rechecks hook replacements at dispatch and omits video bytes from HTTP error diagnostics", async () => {
		for (const changeModel of [false, true]) {
			let sent = "";
			const stream = streamOpenAIResponses(
				model,
				{ messages: [user, assistant, result] },
				{
					apiKey: "test-key",
					requestMaxRetries: 0,
					onPayload: payload => ({
						...(payload as object),
						...(changeModel ? { model: "other" } : {}),
						input: [
							call,
							output,
							{ ...call, call_id: "next" },
							{
								...output,
								call_id: "next",
								output: { frames: Array(MAX_VIDEO_FRAMES + 1).fill({ image_url, timestamp_seconds: 0 }) },
							},
						],
					}),
					fetch: (async (_url: unknown, init?: RequestInit) => {
						sent = String(init?.body);
						return Response.json({ error: { message: "invalid input" } }, { status: 400 });
					}) as typeof fetch,
				},
			);
			const reply = await stream.result();
			expect(reply.stopReason).toBe("error");
			expect(reply.errorMessage).not.toContain(image_url);
			expect(sent).toContain(changeModel ? "Previous video_read result" : VIDEO_LIMIT_DIAGNOSTIC);
			if (changeModel) expect(sent).not.toMatch(/base64|video_read_call|"type":"video_read"/);
		}
	});
	it("rejects a forced video_read tool choice before HTTP and leaves auto tool choice unaffected", async () => {
		const videoTool = {
			name: "video_read",
			description: "Inspect videos",
			parameters: { type: "object", properties: {} },
		} as Tool;
		let fetchCalls = 0;
		for (const viaHook of [false, true]) {
			const reply = await streamOpenAIResponses(
				{ ...model, compat: { ...model.compat, toolChoiceSupport: "auto" } },
				{ messages: [user], tools: [videoTool] },
				{
					apiKey: "test-key",
					requestMaxRetries: 0,
					toolChoice: viaHook ? "auto" : { type: "tool", name: "video_read" },
					onPayload: viaHook
						? payload => ({ ...(payload as object), tool_choice: { type: "function", name: "video_read" } })
						: undefined,
					fetch: (async (_url: unknown, _init?: RequestInit) => {
						fetchCalls++;
						return Response.json({ error: { message: "unexpected request" } }, { status: 500 });
					}) as typeof fetch,
				},
			).result();
			expect(reply.stopReason).toBe("error");
			expect(reply.errorMessage).toContain("video_read");
			expect(fetchCalls).toBe(0);
		}

		expect(() =>
			buildParams(
				model,
				{ messages: [user] },
				{ toolChoice: { type: "tool", name: "video_read" } },
				undefined,
				"none",
			),
		).toThrow(/video_read/);
		expect(() =>
			mapOpenAIResponsesToolChoiceForTools({ type: "function", function: { name: "video_read" } }, [], model),
		).toThrow(/video_read/);

		const { params: auto } = buildParams(
			model,
			{ messages: [user], tools: [videoTool] },
			{ toolChoice: "auto" },
			undefined,
			"none",
		);
		expect(auto.tool_choice).toBe("auto");
		expect(auto.tools as unknown).toEqual([{ type: "video_read", execution: "client" }]);
	});
	it("allows forcing the local video_read function on sampled non-Astra Responses models", async () => {
		const base = getBundledModel("openai", "gpt-4.1") as Model<"openai-responses">;
		const sampled = { ...base, compat: { ...base.compat, toolChoiceSupport: "named" as const } };
		const videoTool = {
			name: "video_read",
			description: "Inspect videos",
			parameters: { type: "object", properties: {} },
		} as Tool;
		const choice = { type: "tool", name: "video_read" } as const;
		const { params: built } = buildParams(
			sampled,
			{ messages: [user], tools: [videoTool] },
			{ toolChoice: choice },
			undefined,
			"none",
		);
		expect(built.tool_choice).toEqual({ type: "function", name: "video_read" });
		expect(
			(built.tools as Array<{ type?: string; name?: string }>).some(
				t => t.type === "function" && t.name === "video_read",
			),
		).toBe(true);
		expect(
			mapOpenAIResponsesToolChoiceForTools(
				{ type: "function", function: { name: "video_read" } },
				[videoTool],
				sampled,
			),
		).toEqual({ type: "function", name: "video_read" });

		let sent = "";
		let fetchCalls = 0;
		const reply = await streamOpenAIResponses(
			sampled,
			{ messages: [user], tools: [videoTool] },
			{
				apiKey: "test-key",
				requestMaxRetries: 0,
				toolChoice: choice,
				fetch: (async (_url: unknown, init?: RequestInit) => {
					fetchCalls++;
					sent = String(init?.body);
					return Response.json({ error: { message: "stop" } }, { status: 400 });
				}) as typeof fetch,
			},
		).result();
		expect(fetchCalls).toBe(1);
		expect(reply.stopReason).toBe("error");
		expect(sent).toContain('"tool_choice":{"type":"function","name":"video_read"}');
	});
	it("charges encoded audio URLs and decoded audio across full replacement histories", () => {
		const prefix = "data:audio/wav;base64,";
		const audio_url = prefix + "A".repeat(Math.floor((MAX_VIDEO_MEDIA_BYTES - prefix.length) / 4) * 4);
		const first = { ...output, output: { audio: { start_seconds: 0, audio_url } } };
		const history = [call, first, { ...call, call_id: "other" }, { ...first, call_id: "other" }];
		const replay = finalizeVideoInput(history, true);
		expect(replay[1].output === first.output).toBe(true);
		expect(replay[3].output).toBe(VIDEO_LIMIT_DIAGNOSTIC);
		const budget = getVideoMediaBudget([
			{ ...user, providerPayload: createOpenAIResponsesHistoryPayload("openai", [call, first]) },
		]);
		expect(budget.remainingAudioBytes).toBe(64 * 1024 * 1024 - (3 * (audio_url.length - prefix.length)) / 4);
		expect(new VideoMediaBudget().consume(`${audio_url}AAAA`, true)).toBe(false);
	});
	it("applies aggregate and per-frame limits atomically to replay, including images", () => {
		const tooMany = {
			...output,
			output: { frames: Array(MAX_VIDEO_FRAMES + 1).fill({ image_url, timestamp_seconds: 0 }) },
		};
		expect(finalizeVideoInput([call, tooMany], true)[1].output).toBe(VIDEO_LIMIT_DIAGNOSTIC);
		const budget = new VideoMediaBudget();
		const full = `data:image/jpeg;base64,${"A".repeat(Math.ceil(MAX_VIDEO_MEDIA_BYTES / 3) * 4 - 1)}=`;
		expect(budget.consume(full)).toBe(true);
		expect(budget.consume(`${full.slice(0, -1)}A`)).toBe(false);
		const part = { type: "input_image", image_url: full };
		const input = [{ role: "user", content: Array(8).fill(part) }];
		const bounded = finalizeVideoInput(input, true);
		expect(bounded[0].content[6]).toBe(part);
		expect(bounded[0].content[7].type).toBe("input_text");
		expect(getVideoMediaBudget([result]).remainingInlineBytes).toBe(MAX_VIDEO_INLINE_BYTES - image_url.length);
	});
});
