import { describe, expect, test } from "bun:test";
import { buildOpenAiNativeHistory, requestOpenAiRemoteCompaction } from "@gajae-code/agent-core/compaction/openai";
import { getBundledModel } from "@gajae-code/ai/models";
import type {
	AssistantMessage,
	AudioAttachment,
	Context,
	Model,
	ToolResultMessage,
	UserMessage,
} from "@gajae-code/ai/types";
import { hookFetch } from "@gajae-code/utils";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function audioDataUrl(label: string): string {
	return `data:audio/wav;base64,${Buffer.from(`${label}:`.repeat(64)).toString("base64")}`;
}

function audioAttachment(label: string): AudioAttachment {
	return {
		audio_url: audioDataUrl(label),
		durationSeconds: 1.5,
		format: { type: "audio/pcm", sample_rate: 16000 },
		codec: "pcm_s16le",
		sampleRate: 16000,
		channels: 1,
		waveform: [0, 0.5, 1],
	};
}

function astraModel(overrides: Partial<Model<"openai-responses">> = {}): Model<"openai-responses"> {
	return {
		id: "gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image", "audio"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		compat: { supportsVideoRead: true },
		...overrides,
	};
}

function codexAstraModel(): Model<"openai-codex-responses"> {
	const base = getBundledModel("openai-codex", "gpt-6.3-astra");
	if (!base) throw new Error("Expected openai-codex/gpt-6.3-astra model");
	return {
		...base,
		baseUrl: "https://chatgpt.com/backend-api",
		preferWebsockets: false,
	} as Model<"openai-codex-responses">;
}

function assistantToolCall(callId: string, name: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "openai",
		model: "gpt-6.3-astra",
		api: "openai-responses",
		content: [{ type: "toolCall", id: callId, name, arguments: {} }],
		stopReason: "toolUse",
		timestamp: 2,
		usage: ZERO_USAGE,
	};
}

const frameUrl = "data:image/jpeg;base64,FRAME=";
const videoAudioUrl = audioDataUrl("video-audio");

const videoCallMeta = {
	type: "video_read" as const,
	execution: "client" as const,
	providerItemId: "vrc_1",
	videoId: "clip",
	startSeconds: 0,
	endSeconds: 1,
	modalities: ["frames", "audio"] as ("frames" | "audio")[],
	frames: { fps: 1 },
	compression: 0.05,
};

const videoAssistant: AssistantMessage = {
	...assistantToolCall("call_1|vrc_1", "video_read"),
	content: [
		{
			type: "toolCall",
			id: "call_1|vrc_1",
			name: "video_read",
			arguments: { action: "read", video_id: "clip" },
			providerMetadata: videoCallMeta,
		},
	],
};

const videoResult: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "call_1|vrc_1",
	toolName: "video_read",
	content: [{ type: "text", text: "one frame with audio" }],
	isError: false,
	timestamp: 3,
	providerMetadata: {
		type: "video_read",
		execution: "client",
		output: {
			frames: [{ image_url: frameUrl, timestamp_seconds: 0 }],
			audio: { start_seconds: 0, audio_url: videoAudioUrl },
		},
	},
};

function codexCompactionEvents() {
	return [
		{ type: "response.created", response: { id: "resp_1" } },
		{ type: "response.output_item.done", item: { type: "compaction", id: "cmp_1", encrypted_content: "opaque" } },
		{ type: "response.completed", response: { id: "resp_1" } },
	];
}

function codexCompactionStream(events: Array<Record<string, unknown>> = codexCompactionEvents()): Response {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function expectNoPrivateAudio(text: string, urls: readonly string[], options?: { allowDataAudio?: boolean }): void {
	for (const url of urls) {
		expect(text).not.toContain(url);
		const base64 = url.slice(url.indexOf(",") + 1);
		expect(text).not.toContain(base64);
	}
	if (!options?.allowDataAudio) expect(text).not.toContain("data:audio/");
	expect(text).not.toContain("input_audio");
}

describe("audio remote compaction", () => {
	test("buildOpenAiNativeHistory keeps audio_read as a plain function result and drops standalone user audio", () => {
		const audio = audioAttachment("user-audio");
		const userWithAudio: UserMessage = {
			role: "user",
			content: "listen to this",
			audioAttachments: [audio],
			timestamp: 1,
		};
		const rawHistory: UserMessage = {
			role: "user",
			content: "raw history",
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai",
				items: [
					{
						type: "message",
						role: "user",
						content: [
							{ type: "input_text", text: "raw history text" },
							{ type: "input_audio", audio_url: audio.audio_url, format: audio.format },
						],
					},
				],
			},
			timestamp: 2,
		};
		const assistant = assistantToolCall("call_audio", "audio_read");
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_audio",
			toolName: "audio_read",
			content: [{ type: "text", text: "audio result text" }],
			isError: false,
			timestamp: 3,
			providerMetadata: { type: "audio_read", execution: "client", output: audio },
		};

		const items = buildOpenAiNativeHistory([userWithAudio, rawHistory, assistant, result], astraModel());
		const serialized = JSON.stringify(items);
		expect(serialized).toContain("listen to this");
		expect(serialized).toContain("raw history text");
		expect(serialized).toContain("audio result text");
		expect(serialized).toContain("[Audio omitted");
		expectNoPrivateAudio(serialized, [audio.audio_url]);
		expect(serialized).not.toContain("audioAttachments");
		expect(serialized).not.toContain("audio_read_call");
		expect(serialized).not.toContain("audio_url");

		const audioCall = items.find(item => item.type === "function_call" && item.name === "audio_read");
		expect(audioCall).toMatchObject({ type: "function_call", call_id: "call_audio", name: "audio_read" });
		const audioOutput = items.find(item => item.type === "function_call_output" && item.call_id === "call_audio");
		expect(audioOutput).toEqual({
			type: "function_call_output",
			call_id: "call_audio",
			output: "audio result text",
		});
		expect(items.some(item => item.type === "audio_read_call_output")).toBe(false);
	});

	test("buildOpenAiNativeHistory preserves native OpenAI video audio and strips Codex video audio", () => {
		const nativeItems = buildOpenAiNativeHistory([videoAssistant, videoResult], astraModel());
		const nativeOutput = nativeItems.find(item => item.type === "video_read_call_output");
		expect(nativeOutput).toMatchObject({
			type: "video_read_call_output",
			call_id: "call_1",
			output: {
				frames: [{ image_url: frameUrl, timestamp_seconds: 0 }],
				audio: { start_seconds: 0, audio_url: videoAudioUrl },
			},
		});

		const codexItems = buildOpenAiNativeHistory([videoAssistant, videoResult], codexAstraModel());
		const codexSerialized = JSON.stringify(codexItems);
		expect(codexSerialized).toContain("Previous video_read");
		expectNoPrivateAudio(codexSerialized, [videoAudioUrl]);
		expect(codexSerialized).not.toContain("image_url");
	});

	test("OpenAI remote compaction removes raw input_audio but keeps native video audio and tool arguments", async () => {
		let body: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return Response.json({ output: [{ type: "compaction", encrypted_content: "opaque" }] });
		});
		const audio = audioAttachment("standalone-audio");
		const compactInput: Array<Record<string, unknown>> = [
			{
				type: "message",
				role: "user",
				content: [
					{ type: "input_text", text: "keep text" },
					{ type: "input_audio", audio_url: audio.audio_url },
				],
			},
			{
				type: "function_call",
				call_id: "call_keep",
				name: "schema_tool",
				arguments: JSON.stringify({ audio_url: "keep-argument" }),
			},
			{
				type: "function_call_output",
				call_id: "call_keep",
				output: JSON.stringify({ schema: { properties: { audio_url: { type: "string" } } } }),
			},
			{
				type: "video_read_call",
				id: "vrc_1",
				call_id: "call_1",
				execution: "client",
				video_id: "clip",
				status: "completed",
			},
			{
				type: "video_read_call_output",
				call_id: "call_1",
				execution: "client",
				status: "completed",
				output: {
					frames: [{ image_url: frameUrl, timestamp_seconds: 0 }],
					audio: { start_seconds: 0, audio_url: videoAudioUrl },
				},
			},
		];
		const result = await requestOpenAiRemoteCompaction(astraModel(), "test-key", compactInput, "instructions");
		if (!body) throw new Error("compaction request was not sent");
		const serialized = JSON.stringify(body.input);
		expect(serialized).toContain("keep text");
		expect(serialized).toContain("keep-argument");
		expect(serialized).toContain("schema");
		expect(serialized).toContain("audio_url");
		expect(serialized).toContain("[Audio omitted");
		expect(serialized).toContain(videoAudioUrl);
		expectNoPrivateAudio(serialized, [audio.audio_url], { allowDataAudio: true });
		expect(result.replacementHistory).toContainEqual({ type: "compaction", encrypted_content: "opaque" });
	});

	test("Codex providerContext compaction strips attachments, audio_read metadata, retention and raw history audio", async () => {
		const model = codexAstraModel();
		const userAudio = audioAttachment("context-user-audio");
		const rawInputAudio = audioDataUrl("raw-input-audio");
		const retainedAudio = audioAttachment("retained-audio");
		const previousAudio = audioDataUrl("previous-audio");
		const toolAudio = audioAttachment("tool-audio");
		const forbidden = [
			userAudio.audio_url,
			rawInputAudio,
			retainedAudio.audio_url,
			previousAudio,
			toolAudio.audio_url,
			videoAudioUrl,
		];

		const context: Context = {
			systemPrompt: ["Live system prompt"],
			messages: [
				{
					role: "user",
					content: "Inspect the recording",
					audioAttachments: [userAudio],
					timestamp: 1,
				},
				{
					role: "user",
					content: "raw history",
					providerPayload: {
						type: "openaiResponsesHistory",
						provider: "openai-codex",
						items: [
							{
								type: "message",
								role: "user",
								content: [
									{ type: "input_text", text: "raw history text" },
									{ type: "input_audio", audio_url: rawInputAudio, format: userAudio.format },
								],
							},
							{
								type: "video_read_call_output",
								call_id: "call-video",
								execution: "client",
								status: "completed",
								output: {
									frames: [{ image_url: frameUrl, timestamp_seconds: 0 }],
									audio: { start_seconds: 0, audio_url: videoAudioUrl },
								},
							},
							{
								type: "function_call",
								call_id: "call-raw-output",
								name: "read",
								arguments: JSON.stringify({ audio_url: "keep-raw-arg" }),
							},
							{
								type: "function_call_output",
								call_id: "call-raw-output",
								output: [
									{ type: "input_text", text: "keep raw output text" },
									{ type: "input_audio", audio_url: rawInputAudio },
								],
							},
						],
					},
					timestamp: 2,
				},
				{
					...assistantToolCall("call_audio_read", "audio_read"),
					provider: "openai-codex",
				},
				{
					role: "toolResult",
					toolCallId: "call_audio_read",
					toolName: "audio_read",
					content: [{ type: "text", text: "audio result text" }],
					providerMetadata: { type: "audio_read", execution: "client", output: toolAudio },
					isError: false,
					timestamp: 3,
				},
			],
			tools: [
				{ name: "live_tool", description: "Live tool", parameters: { type: "object", properties: {} } },
				{ name: "video_read", description: "Inspect video", parameters: { type: "object", properties: {} } },
			],
		};
		const retainedUserMessages: UserMessage[] = [
			{ role: "user", content: "retained ask", audioAttachments: [retainedAudio], timestamp: 4 },
			{ role: "user", content: "retained plain", timestamp: 5 },
		];
		const previousReplacementHistory = [
			{
				type: "message",
				role: "user",
				content: [
					{ type: "input_text", text: "previous keep" },
					{ type: "input_audio", audio_url: previousAudio, format: userAudio.format },
				],
			},
		];

		let requestBody: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return codexCompactionStream();
		});
		const result = await requestOpenAiRemoteCompaction(model, "test-key", [], "ignored", undefined, {
			providerContext: context,
			retainedUserMessages,
			retainedUserTurnIds: ["turn-retained-1", "turn-retained-2"],
			previousReplacementHistory,
			previousReplacementHistoryEntryIds: ["turn-previous"],
			previousReplacementHistoryTruncatedEntryIds: ["turn-previous"],
			sessionId: "audio-session",
		});
		if (!requestBody) throw new Error("Codex compaction request was not sent");

		const requestSerialized = JSON.stringify(requestBody);
		expect(requestSerialized).toContain("Inspect the recording");
		expect(requestSerialized).toContain("raw history text");
		expect(requestSerialized).toContain("keep raw output text");
		expect(requestSerialized).toContain("keep-raw-arg");
		expect(requestSerialized).toContain("audio result text");
		expect(requestSerialized).toContain("[Audio omitted");
		expect(requestSerialized).not.toContain("audioAttachments");
		expect(requestSerialized).not.toContain("audio_read_call");
		expect(requestSerialized).not.toContain("waveform");
		expectNoPrivateAudio(requestSerialized, forbidden);
		const requestInput = requestBody.input as Array<Record<string, unknown>>;
		expect(requestInput.some(item => item.type === "function_call" && item.name === "audio_read")).toBe(true);
		expect(
			requestInput.find(item => item.type === "function_call_output" && item.call_id === "call_audio_read"),
		).toMatchObject({ type: "function_call_output", output: "audio result text" });
		expect(requestBody.tools).toEqual([expect.objectContaining({ name: "live_tool" })]);

		const replacementSerialized = JSON.stringify(result.replacementHistory);
		expect(replacementSerialized).toContain("retained ask");
		expect(replacementSerialized).toContain("retained plain");
		expect(replacementSerialized).toContain("previous keep");
		expect(replacementSerialized).toContain("[Audio omitted");
		expect(replacementSerialized).not.toContain("audioAttachments");
		expect(replacementSerialized).not.toContain("audio_read_call");
		expectNoPrivateAudio(replacementSerialized, forbidden);
		expect(result.retainedUserEntryIds).toEqual(["turn-previous", "turn-retained-1", "turn-retained-2", null]);
		expect(result.truncatedRetainedUserEntryIds).toEqual(["turn-previous"]);
	});

	test("Codex compaction validates and strips audio introduced by a payload hook", async () => {
		let requestBody: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return codexCompactionStream();
		});
		const hookAudio = audioDataUrl("hook-audio");
		const result = await requestOpenAiRemoteCompaction(codexAstraModel(), "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [{ role: "user", content: "hook keep", timestamp: 1 }],
			},
			onPayload: payload => {
				const body = payload as { input: Array<Record<string, unknown>> };
				return {
					...body,
					input: body.input.map(item =>
						item.type === "message"
							? {
									...item,
									content: [
										...((item.content as Array<Record<string, unknown>>) ?? []),
										{ type: "input_audio", audio_url: hookAudio },
									],
								}
							: item,
					),
				};
			},
		});
		if (!requestBody) throw new Error("Codex compaction request was not sent");
		expect(JSON.stringify(requestBody)).toContain("hook keep");
		expectNoPrivateAudio(JSON.stringify(requestBody), [hookAudio]);
		expectNoPrivateAudio(JSON.stringify(result.replacementHistory), [hookAudio]);
	});
});
