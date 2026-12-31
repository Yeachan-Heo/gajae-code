import { describe, expect, test } from "bun:test";
import { getBundledModel } from "../src/core";
import { buildTransformedCodexRequestBody, streamOpenAICodexResponses } from "../src/providers/openai-codex-responses";
import { buildParams, streamOpenAIResponses } from "../src/providers/openai-responses";
import { transformMessages } from "../src/providers/transform-messages";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	Tool,
	ToolResultMessage,
	VideoReadMediaWireOutput,
	VideoReferenceContent,
} from "../src/types";
import { getVideoMediaBudget, MAX_VIDEO_INLINE_BYTES } from "../src/video-limits";

const codex = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
const native = getBundledModel("openai", "gpt-6.3-astra") as Model<"openai-responses">;
const readTool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: {} },
} as Tool;
const videoReadTool = {
	name: "video_read",
	description: "Inspect a clip",
	parameters: { type: "object", properties: {} },
} as Tool;
const tools = [readTool, videoReadTool];
const previewFrame = "data:image/jpeg;base64,YQ==";
const selectedFrame = "data:image/jpeg;base64,Yg==";

function makeReference(options?: { codexPreview?: VideoReferenceContent["codexPreview"] }): VideoReferenceContent {
	return {
		type: "video",
		videoId: "clip",
		mimeType: "video/mp4",
		sourcePath: "/secret/clip.mp4",
		sourceIdentity: "private_identity",
		...(options?.codexPreview !== undefined ? { codexPreview: options.codexPreview } : {}),
	};
}

function makeAssistant(model: Model, callIds: string[]): AssistantMessage {
	return {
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
		content: callIds.map(id => ({ type: "toolCall" as const, name: "read", id, arguments: {} })),
	};
}

function makeReadResult(
	callId: string,
	reference: VideoReferenceContent,
	frames?: NonNullable<VideoReadMediaWireOutput["frames"]>,
): ToolResultMessage {
	return {
		role: "toolResult",
		timestamp: 3,
		toolCallId: callId,
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "Read video file" }],
		providerMetadata: {
			type: "video_file",
			execution: "client",
			output: { reference, ...(frames !== undefined ? { frames } : {}) },
		},
	};
}

function makeContext(messages: Message[], contextTools: Tool[] | undefined = tools): Context {
	return { messages, tools: contextTools };
}

function inputItems(input: unknown): Array<Record<string, unknown>> {
	return (input ?? []) as Array<Record<string, unknown>>;
}

function itemKind(item: Record<string, unknown>): string {
	return typeof item.type === "string" ? item.type : typeof item.role === "string" ? item.role : "";
}

describe("read video_file projection", () => {
	test("ignores damaged video records without dropping the next frame reservation", () => {
		const valid = makeReadResult("valid", makeReference(), [{ timestamp_seconds: 1, image_url: selectedFrame }]);
		for (const missing of ["output", "reference"]) {
			const damaged: ToolResultMessage = JSON.parse(
				JSON.stringify(valid, (key, value) => (key === missing ? undefined : value)),
			);
			for (const purpose of ["video-read", "audio-admission"] as const) {
				expect(getVideoMediaBudget([damaged, valid], purpose, "native").remainingInlineBytes).toBe(
					MAX_VIDEO_INLINE_BYTES - selectedFrame.length,
				);
			}
		}
	});

	test("reserves only the active transport's read frames after switching models", () => {
		const frames = [{ timestamp_seconds: 0, image_url: previewFrame }];
		const preview = makeReference({ codexPreview: { durationSeconds: 1, width: 10, height: 10, frames } });
		const messages = [makeReadResult("a", preview), makeReadResult("b", makeReference(), [...frames, ...frames])];
		for (const purpose of ["video-read", "audio-admission"] as const) {
			expect(getVideoMediaBudget(messages, purpose, "native").remainingInlineBytes).toBe(
				MAX_VIDEO_INLINE_BYTES - 2 * previewFrame.length,
			);
			expect(getVideoMediaBudget(messages, purpose, "sampled").remainingInlineBytes).toBe(
				MAX_VIDEO_INLINE_BYTES - previewFrame.length,
			);
		}
	});

	test("projects a Codex read preview into batched tool result images without mutating history", async () => {
		const reference = makeReference({
			codexPreview: {
				durationSeconds: 4,
				width: 320,
				height: 180,
				frames: [{ timestamp_seconds: 0.25, image_url: previewFrame }],
			},
		});
		const result = makeReadResult("call_1|fc_1", reference);
		const context = makeContext([makeAssistant(codex, ["call_1|fc_1"]), result]);
		const body = await buildTransformedCodexRequestBody(codex, context, undefined);
		const raw = JSON.stringify(body);
		expect(raw).toContain(previewFrame);
		expect(raw).toContain("Read video file");
		expect(raw).toContain("video_id=clip");
		expect(raw).toContain("0.250s");
		expect(raw).not.toMatch(
			/sourcePath|secret|private_identity|codexPreview|video_file|input_video_reference|video_read_call/,
		);
		expect(body.input?.map(item => item.type ?? item.role)).toEqual([
			"function_call",
			"function_call_output",
			"user",
		]);
		const items = inputItems(body.input);
		const media = items.at(-1);
		expect(media?.role).toBe("user");
		expect(media?.content).toContainEqual({ type: "input_text", text: "call_id=call_1" });
		expect(
			(media?.content as Array<Record<string, unknown>>).some(
				part => part.type === "input_image" && part.image_url === previewFrame,
			),
		).toBe(true);
		expect(result.content).toHaveLength(1);
		expect(result.providerMetadata?.type).toBe("video_file");
	});

	test("projects textual Codex previews without emitting images", async () => {
		const reference = makeReference({ codexPreview: "short preview text" });
		const result = makeReadResult("call_1|fc_1", reference);
		const context = makeContext([makeAssistant(codex, ["call_1|fc_1"]), result]);
		const body = await buildTransformedCodexRequestBody(codex, context, undefined);
		const raw = JSON.stringify(body);
		expect(raw).toContain("short preview text");
		expect(raw).toContain("video_id=clip");
		expect(raw).not.toMatch(/base64|input_image|sourcePath|secret|private_identity|video_file/);
		expect(body.input?.map(item => item.type ?? item.role)).toEqual(["function_call", "function_call_output"]);
	});

	test("preserves Codex batch order and call-id mapping for parallel read results", async () => {
		const first = makeReadResult(
			"call_1|fc_1",
			makeReference({
				codexPreview: {
					durationSeconds: 4,
					width: 320,
					height: 180,
					frames: [{ timestamp_seconds: 0.5, image_url: previewFrame }],
				},
			}),
		);
		const second = makeReadResult(
			"call_2|fc_2",
			makeReference({
				codexPreview: {
					durationSeconds: 4,
					width: 320,
					height: 180,
					frames: [{ timestamp_seconds: 1.5, image_url: selectedFrame }],
				},
			}),
		);
		const context = makeContext([makeAssistant(codex, ["call_1|fc_1", "call_2|fc_2"]), first, second]);
		const body = await buildTransformedCodexRequestBody(codex, context, undefined);
		expect(body.input?.map(item => item.type ?? item.role)).toEqual([
			"function_call",
			"function_call",
			"function_call_output",
			"function_call_output",
			"user",
		]);
		const items = inputItems(body.input);
		const media = items.at(-1);
		const content = media?.content as Array<Record<string, unknown>>;
		expect(content).toContainEqual({ type: "input_text", text: "call_id=call_1" });
		expect(content).toContainEqual({ type: "input_text", text: "call_id=call_2" });
		expect(content.filter(part => part.type === "input_image").map(part => part.image_url)).toEqual([
			previewFrame,
			selectedFrame,
		]);
		const raw = JSON.stringify(body.input);
		expect(raw.lastIndexOf("function_call_output")).toBeLessThan(raw.indexOf("input_image"));
	});

	test("samples Codex read previews for other image models and proxies, while disabled tools, text-only models and errors omit them", async () => {
		const reference = makeReference({
			codexPreview: {
				durationSeconds: 4,
				width: 320,
				height: 180,
				frames: [{ timestamp_seconds: 0.25, image_url: previewFrame }],
			},
		});
		const result = makeReadResult("call_1|fc_1", reference);
		const context = makeContext([makeAssistant(codex, ["call_1|fc_1"]), result]);
		for (const overrides of [
			{ id: "gpt-6.2-sol" },
			{ provider: "gateway" },
			{ wireModelId: "other" },
			{ baseUrl: "https://chatgpt.com:8443/backend-api" },
			{ baseUrl: "https://chatgpt.com.proxy.test/backend-api" },
		]) {
			const model = { ...codex, ...overrides } as typeof codex;
			const body = await buildTransformedCodexRequestBody(model, context, undefined);
			const raw = JSON.stringify(body);
			expect(raw).toContain(previewFrame);
			expect(raw).toContain("video_id=clip");
			expect(raw).not.toMatch(/input_video_reference|video_file|sourcePath|secret|private_identity|codexPreview/);
		}
		const disabled = await buildTransformedCodexRequestBody(codex, makeContext(context.messages, []), undefined);
		expect(JSON.stringify(disabled)).not.toMatch(/base64|input_image|video_file/);
		expect(JSON.stringify(disabled)).toContain("Read video file");
		const errored = await buildTransformedCodexRequestBody(
			codex,
			makeContext([makeAssistant(codex, ["call_1|fc_1"]), { ...result, isError: true }]),
			undefined,
		);
		expect(JSON.stringify(errored)).not.toMatch(/base64|input_image|video_file/);
		expect(JSON.stringify(errored)).toContain("Read video file");
		const textOnly = await buildTransformedCodexRequestBody({ ...codex, input: ["text"] }, context, undefined);
		expect(JSON.stringify(textOnly)).not.toMatch(/base64|input_image|video_file/);
		expect(JSON.stringify(textOnly)).toContain("Read video file");
	});

	test("projects native read references and selected JPEGs after the tool batch", () => {
		const result = makeReadResult("call_1|fc_1", makeReference(), [
			{ timestamp_seconds: 2, image_url: selectedFrame },
		]);
		const request = buildParams(
			native,
			makeContext([makeAssistant(native, ["call_1|fc_1"]), result]),
			undefined,
			undefined,
			"none",
		).params;
		const raw = JSON.stringify(request);
		expect(raw).toContain("Read video file");
		expect(raw).toContain("input_video_reference");
		expect(raw).toContain('"video_id":"clip"');
		expect(raw).toContain(selectedFrame);
		expect(raw).not.toMatch(/sourcePath|secret|private_identity|video_file|codexPreview|video_read_call/);
		expect(raw).not.toContain("video_file_call_output");
		expect(request.tools as unknown).toContainEqual({ type: "video_read", execution: "client" });
		expect(request.input as unknown[]).toHaveLength(3);
		const items = inputItems(request.input);
		expect(items.map(itemKind)).toEqual(["function_call", "function_call_output", "user"]);
		const media = items.at(-1);
		const content = media?.content as Array<Record<string, unknown>>;
		expect(content).toContainEqual({ type: "input_text", text: "Video from call_id=call_1" });
		expect(content).toContainEqual({
			type: "input_video_reference",
			execution: "client",
			video_id: "clip",
		});
		expect(content).toContainEqual({
			type: "input_image",
			detail: "auto",
			image_url: selectedFrame,
		});
		expect(content.some(part => part.type === "input_text" && String(part.text).includes("call_id=call_1"))).toBe(
			true,
		);
		expect(raw.lastIndexOf("function_call_output")).toBeLessThan(raw.indexOf("input_video_reference"));
		expect(raw.indexOf("input_video_reference")).toBeLessThan(raw.indexOf(selectedFrame));
	});

	test("sends native references and selected frames even when the read was previewed on another route", () => {
		const referenceOnly = makeReadResult("call_1|fc_1", makeReference());
		const noFrames = buildParams(
			native,
			makeContext([makeAssistant(native, ["call_1|fc_1"]), referenceOnly]),
			undefined,
			undefined,
			"none",
		).params;
		const noFramesRaw = JSON.stringify(noFrames.input);
		expect(noFramesRaw).toContain("input_video_reference");
		expect(noFramesRaw).not.toMatch(/input_image|base64/);

		const previewed = makeReadResult(
			"call_1|fc_1",
			makeReference({
				codexPreview: {
					durationSeconds: 4,
					width: 320,
					height: 180,
					frames: [{ timestamp_seconds: 0.25, image_url: previewFrame }],
				},
			}),
			[{ timestamp_seconds: 2, image_url: selectedFrame }],
		);
		const previewRequest = buildParams(
			native,
			makeContext([makeAssistant(native, ["call_1|fc_1"]), previewed]),
			undefined,
			undefined,
			"none",
		).params;
		const previewRaw = JSON.stringify(previewRequest);
		expect(previewRaw).toContain("Read video file");
		expect(previewRaw).toContain("input_video_reference");
		expect(previewRaw).toContain(selectedFrame);
		expect(previewRaw).not.toMatch(/codexPreview|sourcePath|secret|private_identity|video_file/);
		expect(previewRaw).not.toContain(previewFrame);
	});

	test("samples native read media on downgraded routes while disabled tools and invalid results omit it", () => {
		const reference = makeReference();
		const frames = [{ timestamp_seconds: 2, image_url: selectedFrame }];
		const result = makeReadResult("call_1|fc_1", reference, frames);
		const sampledCases = [
			buildParams(
				native,
				makeContext([makeAssistant(native, ["call_1|fc_1"]), result]),
				undefined,
				undefined,
				"none",
				"https://gateway.test",
			).params,
			buildParams(
				native,
				makeContext([makeAssistant(native, ["call_1|fc_1"]), result]),
				undefined,
				undefined,
				"none",
				"https://api.openai.com:8443/v1",
			).params,
			buildParams(
				{ ...native, id: "gpt-6.2-astra" } as Model<"openai-responses">,
				makeContext([makeAssistant(native, ["call_1|fc_1"]), result]),
				undefined,
				undefined,
				"none",
			).params,
			buildParams(
				{ ...native, provider: "gateway" } as Model<"openai-responses">,
				makeContext([makeAssistant(native, ["call_1|fc_1"]), result]),
				undefined,
				undefined,
				"none",
			).params,
		];
		for (const request of sampledCases) {
			const raw = JSON.stringify(request);
			expect(raw).toContain("Read video file");
			expect(raw).toContain("Selected frames in time order");
			expect(raw).toContain(selectedFrame);
			expect(raw).not.toMatch(/input_video_reference|codexPreview|sourcePath|secret|private_identity|video_file/);
		}
		const omittedCases = [
			buildParams(
				native,
				makeContext([makeAssistant(native, ["call_1|fc_1"]), result], []),
				undefined,
				undefined,
				"none",
			).params,
			buildParams(
				native,
				makeContext([makeAssistant(native, ["call_1|fc_1"]), { ...result, isError: true }]),
				undefined,
				undefined,
				"none",
			).params,
			buildParams(
				native,
				makeContext([makeAssistant(native, ["call_1|fc_1"]), { ...result, toolName: "bash" }]),
				undefined,
				undefined,
				"none",
			).params,
		];
		for (const request of omittedCases) {
			const raw = JSON.stringify(request);
			expect(raw).toContain("Read video file");
			expect(raw).not.toMatch(/input_video_reference|input_image|base64|codexPreview|sourcePath|secret/);
		}
	});

	test("keeps a sanitized native video_file handle and strips unused metadata from transformed history", () => {
		const reference = makeReference();
		const result = makeReadResult("call_1|fc_1", reference, [{ timestamp_seconds: 2, image_url: selectedFrame }]);
		const otherProvider = transformMessages([makeAssistant(native, ["call_1|fc_1"]), result], {
			...native,
			provider: "other",
		} as Model);
		expect(otherProvider).toHaveLength(2);
		expect(JSON.stringify(otherProvider)).not.toMatch(/base64|video_file|sourceIdentity|sourcePath|secret/);
		const codexTransform = transformMessages([makeAssistant(codex, ["call_1|fc_1"]), result], codex as Model);
		expect(JSON.stringify(codexTransform)).not.toMatch(/base64|video_file|sourceIdentity|sourcePath|secret/);
		const previewed = makeReadResult(
			"call_1|fc_1",
			makeReference({
				codexPreview: {
					durationSeconds: 4,
					width: 320,
					height: 180,
					frames: [{ timestamp_seconds: 0.25, image_url: previewFrame }],
				},
			}),
		);
		const nativeTransform = transformMessages([makeAssistant(native, ["call_1|fc_1"]), previewed], native as Model);
		const nativeRaw = JSON.stringify(nativeTransform);
		expect(nativeRaw).toContain('"type":"video_file"');
		expect(nativeRaw).toContain('"videoId":"clip"');
		expect(nativeRaw).not.toMatch(/base64|codexPreview|sourceIdentity|sourcePath|secret/);
		const errored = transformMessages(
			[makeAssistant(native, ["call_1|fc_1"]), { ...result, isError: true }],
			native as Model,
		);
		expect(JSON.stringify(errored)).not.toMatch(/base64|video_file|sourceIdentity|sourcePath|secret/);
	});

	test("requires Codex hooks to keep the model and local video tool for read previews", async () => {
		const reference = makeReference({
			codexPreview: {
				durationSeconds: 4,
				width: 320,
				height: 180,
				frames: [{ timestamp_seconds: 0.25, image_url: previewFrame }],
			},
		});
		const result = makeReadResult("call_1|fc_1", reference);
		const context = makeContext([makeAssistant(codex, ["call_1|fc_1"]), result]);
		for (const hook of [
			(payload: unknown) => ({ ...(payload as object), model: "other" }),
			(payload: unknown) => ({
				...(payload as object),
				tools:
					(payload as { tools?: Array<Record<string, unknown>> }).tools?.filter(
						tool => tool.name !== "video_read",
					) ?? [],
			}),
		]) {
			let calls = 0;
			const reply = await streamOpenAICodexResponses(codex, context, {
				apiKey: "test-key",
				preferWebsockets: false,
				requestMaxRetries: 0,
				onPayload: hook,
				fetch: (async (_url: unknown, _init?: RequestInit) => {
					calls++;
					return new Response("unexpected", { status: 400 });
				}) as typeof fetch,
			}).result();
			expect(reply.stopReason).toBe("error");
			expect(reply.errorMessage).toContain("Video frames were not sent");
			expect(calls).toBe(0);
		}
	});

	test("dispatches a stale read as text when compaction removed its call", async () => {
		const orphan = makeReadResult("call_1|fc_1", makeReference(), [
			{ timestamp_seconds: 2, image_url: selectedFrame },
		]);
		let sent = "";
		await streamOpenAIResponses(native, makeContext([orphan]), {
			apiKey: "test-key",
			requestMaxRetries: 0,
			fetch: (async (_url: unknown, init?: RequestInit) => {
				sent = String(init?.body);
				return Response.json({ error: { message: "stop" } }, { status: 400 });
			}) as typeof fetch,
		}).result();
		expect(sent).toContain("stale-tool-result");
		expect(sent).not.toMatch(/input_video_reference|input_image|base64/);
	});

	test("keeps the native reference but omits selected JPEGs when vision is disabled", () => {
		const result = makeReadResult("call_1|fc_1", makeReference(), [
			{ timestamp_seconds: 2, image_url: selectedFrame },
		]);
		const context = makeContext([makeAssistant(native, ["call_1|fc_1"]), result]);
		const { params } = buildParams({ ...native, input: ["text"] }, context, undefined, undefined, "none");
		const sent = JSON.stringify(params.input);
		expect(sent).toContain("input_video_reference");
		expect(sent).toContain("image omitted");
		expect(sent).not.toMatch(/input_image|base64/);
	});

	test("fails closed before dispatch when a native hook changes the model or tools for selected frames", async () => {
		const result = makeReadResult("call_1|fc_1", makeReference(), [
			{ timestamp_seconds: 2, image_url: selectedFrame },
		]);
		const context = makeContext([makeAssistant(native, ["call_1|fc_1"]), result]);
		for (const hook of [
			(payload: unknown) => ({ ...(payload as object), model: "other" }),
			(payload: unknown) => ({ ...(payload as object), tools: [] }),
			(payload: unknown) => ({
				...(payload as object),
				tools:
					(payload as { tools?: Array<Record<string, unknown>> }).tools?.filter(
						tool => tool.type !== "video_read",
					) ?? [],
			}),
		]) {
			let calls = 0;
			const reply = await streamOpenAIResponses(native, context, {
				apiKey: "test-key",
				requestMaxRetries: 0,
				onPayload: hook,
				fetch: (async (_url: unknown, _init?: RequestInit) => {
					calls++;
					return Response.json({ error: { message: "unexpected" } }, { status: 400 });
				}) as typeof fetch,
			}).result();
			expect(reply.stopReason).toBe("error");
			expect(reply.errorMessage).toContain("Video frames were not sent");
			expect(calls).toBe(0);
		}
		let sent = "";
		await streamOpenAIResponses(native, context, {
			apiKey: "test-key",
			requestMaxRetries: 0,
			onPayload: payload => payload,
			fetch: (async (_url: unknown, init?: RequestInit) => {
				sent = String(init?.body);
				return Response.json({ error: { message: "stop" } }, { status: 400 });
			}) as typeof fetch,
		}).result();
		expect(sent).toContain("input_video_reference");
		expect(sent).toContain(selectedFrame);
	});
});
