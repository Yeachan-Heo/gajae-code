import { describe, expect, test } from "bun:test";
import { buildOpenAiNativeHistory, trimOpenAiCompactInput } from "@gajae-code/agent-core/compaction/openai";
import { getBundledModel } from "@gajae-code/ai/models";
import type {
	AssistantMessage,
	Message,
	Model,
	ToolResultMessage,
	UserMessage,
	VideoReferenceContent,
} from "@gajae-code/ai/types";
import { createOpenAIResponsesHistoryPayload } from "@gajae-code/ai/utils";
import { MAX_VIDEO_FRAMES, VIDEO_LIMIT_DIAGNOSTIC } from "@gajae-code/ai/video-limits";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function astraModel(overrides: Partial<Model<"openai-responses">> = {}): Model<"openai-responses"> {
	return {
		id: "gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		compat: { supportsVideoRead: true },
		...overrides,
	};
}

function setEnvForTest(key: string, value: string | undefined): () => void {
	const previous = Bun.env[key];
	if (value === undefined) delete Bun.env[key];
	else Bun.env[key] = value;
	return () => {
		if (previous === undefined) delete Bun.env[key];
		else Bun.env[key] = previous;
	};
}

const userMessage: UserMessage = {
	role: "user",
	content: "Describe this",
	timestamp: 1,
	videoReferences: [{ type: "video", videoId: "clip", sourcePath: "/local/private.mp4", mimeType: "video/mp4" }],
};

const videoCallMeta = {
	type: "video_read" as const,
	execution: "client" as const,
	providerItemId: "vrc_1",
	videoId: "clip",
	startSeconds: 0,
	endSeconds: 1,
	modalities: ["frames" as const],
	frames: { fps: 1 },
	compression: 0.05,
};

const assistant: AssistantMessage = {
	role: "assistant",
	provider: "openai",
	model: "gpt-6.3-astra",
	api: "openai-responses",
	content: [
		{
			type: "toolCall",
			id: "call_1|vrc_1",
			name: "video_read",
			arguments: { action: "read", video_id: "clip" },
			providerMetadata: videoCallMeta,
		},
	],
	stopReason: "toolUse",
	timestamp: 2,
	usage: ZERO_USAGE,
};

const image_url = "data:image/jpeg;base64,YQ==";
const videoResult: ToolResultMessage = {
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
};

describe("buildOpenAiNativeHistory video", () => {
	test("never adds sampled frames, which only a request with video_read may carry", () => {
		const frame = "data:image/jpeg;base64,RlJBTUU=";
		const preview = {
			durationSeconds: 2,
			width: 64,
			height: 48,
			frames: [{ timestamp_seconds: 0, image_url: frame }],
		};
		const reference: VideoReferenceContent = {
			type: "video",
			videoId: "clip-sampled",
			mimeType: "video/mp4",
			sourcePath: "/private/clip.mp4",
			codexPreview: preview,
		};
		const messages: Message[] = [
			{ role: "user", content: "Look at this", timestamp: 1, videoReferences: [reference] },
			{
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				content: [{ type: "text", text: "Read clip.mp4" }],
				isError: false,
				timestamp: 2,
				providerMetadata: { type: "video_file", execution: "client", output: { reference } },
			},
		];
		for (const model of [
			getBundledModel("openai", "gpt-4.1"),
			getBundledModel("openai-codex", "gpt-6.3-astra"),
			getBundledModel("openai", "gpt-6.3-astra"),
		] as Model[]) {
			const sent = JSON.stringify(buildOpenAiNativeHistory(messages, model));
			expect(sent).toContain("Look at this");
			expect(sent).not.toMatch(/RlJBTUU|input_image|private/);
		}
	});

	test("preserves native video references, calls and paired outputs without source paths", () => {
		const items = buildOpenAiNativeHistory([userMessage, assistant, videoResult], astraModel());
		expect(items[0]).toMatchObject({
			type: "message",
			role: "user",
			content: [
				{ type: "input_text", text: "Describe this" },
				{ type: "input_video_reference", execution: "client", video_id: "clip" },
			],
		});
		expect(items).toContainEqual({
			type: "video_read_call",
			id: "vrc_1",
			call_id: "call_1",
			execution: "client",
			video_id: "clip",
			status: "completed",
			start_seconds: 0,
			end_seconds: 1,
			modalities: ["frames"],
			frames: { fps: 1 },
			compression: 0.05,
		});
		expect(items).toContainEqual({
			type: "video_read_call_output",
			call_id: "call_1",
			execution: "client",
			status: "completed",
			output: { frames: [{ image_url, timestamp_seconds: 0 }] },
		});
		expect(items.some(item => item.type === "function_call")).toBe(false);
		expect(items.some(item => item.type === "function_call_output")).toBe(false);
		expect(JSON.stringify(items)).not.toContain("private.mp4");
	});

	test("unsupported models retain text only, including raw providerPayload history", () => {
		const model = astraModel({ id: "gpt-5", compat: {} });
		const raw = createOpenAIResponsesHistoryPayload("openai", [
			{
				type: "video_read_call",
				id: "vrc_1",
				call_id: "call_1",
				execution: "client",
				video_id: "clip",
				status: "completed",
				start_seconds: 0,
				end_seconds: 1,
				modalities: ["frames"],
			},
			{
				type: "video_read_call_output",
				call_id: "call_1",
				execution: "client",
				status: "completed",
				output: { frames: [{ image_url, timestamp_seconds: 0 }] },
			},
		]);
		const rawAssistant: AssistantMessage = {
			...assistant,
			content: [{ type: "text", text: "summary" }],
			providerPayload: { ...raw, dt: true } as AssistantMessage["providerPayload"],
		};
		const items = buildOpenAiNativeHistory([userMessage, rawAssistant], model);
		expect(JSON.stringify(items)).not.toMatch(
			/input_video_reference|video_read_call|video_read_call_output|base64|private\.mp4/,
		);
		expect(JSON.stringify(items)).toContain("Previous video_read call");
	});

	test("downgrades when OPENAI_BASE_URL overrides the resolved endpoint", () => {
		const restore = setEnvForTest("OPENAI_BASE_URL", "https://gateway.test/v1");
		try {
			const items = buildOpenAiNativeHistory([userMessage, assistant, videoResult], astraModel());
			expect(JSON.stringify(items)).not.toMatch(
				/input_video_reference|video_read_call|video_read_call_output|base64|private\.mp4/,
			);
			expect(JSON.stringify(items)).toContain("Previous video_read");
		} finally {
			restore();
		}
	});

	test("repairs interrupted video reads with a matched fallback output", () => {
		const items = buildOpenAiNativeHistory([userMessage, assistant], astraModel());
		expect(items.find(item => item.type === "video_read_call")?.call_id).toBe("call_1");
		expect(items.find(item => item.type === "video_read_call_output")).toMatchObject({
			type: "video_read_call_output",
			call_id: "call_1",
			execution: "client",
			status: "completed",
			output: "No result provided",
		});
		expect(items.some(item => item.type === "function_call_output")).toBe(false);
	});

	test("isolated video outputs degrade to summaries instead of becoming orphans", () => {
		const items = buildOpenAiNativeHistory(
			[
				{
					role: "assistant",
					provider: "openai",
					model: "gpt-6.3-astra",
					api: "openai-responses",
					content: [],
					stopReason: "stop",
					timestamp: 2,
					usage: ZERO_USAGE,
					providerPayload: createOpenAIResponsesHistoryPayload("openai", [
						{
							type: "video_read_call_output",
							call_id: "orphan",
							execution: "client",
							status: "completed",
							output: { frames: [{ image_url, timestamp_seconds: 0 }] },
						},
					]),
				} as AssistantMessage,
			],
			astraModel(),
		);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ type: "message", role: "assistant" });
		expect(JSON.stringify(items)).not.toContain("base64");
	});

	test("applies inline media limits to replayed video outputs", () => {
		const tooMany: ToolResultMessage = {
			...videoResult,
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: {
					frames: Array.from({ length: MAX_VIDEO_FRAMES + 1 }, () => ({
						image_url,
						timestamp_seconds: 0,
					})),
				},
			},
		};
		const items = buildOpenAiNativeHistory([userMessage, assistant, tooMany], astraModel());
		expect(items.find(item => item.type === "video_read_call_output")?.output).toBe(VIDEO_LIMIT_DIAGNOSTIC);
	});
});

describe("trimOpenAiCompactInput video pairing", () => {
	test("trims a video call together with its output instead of leaving an orphan", () => {
		const items: Array<Record<string, unknown>> = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "keep" }] },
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
				output: { frames: [{ image_url, timestamp_seconds: 0 }] },
			},
		];
		const trimmed = trimOpenAiCompactInput(items, 15, "");
		expect(trimmed.some(item => item.type === "video_read_call")).toBe(false);
		expect(trimmed.some(item => item.type === "video_read_call_output")).toBe(false);
		expect(trimmed.some(item => item.type === "message")).toBe(true);
	});
});
