import { describe, expect, test } from "bun:test";
import { getBundledModel, modelSupportsAudioInput } from "../src/core";
import { buildTransformedCodexRequestBody, streamOpenAICodexResponses } from "../src/providers/openai-codex-responses";
import { buildParams } from "../src/providers/openai-responses";
import { transformMessages } from "../src/providers/transform-messages";
import type { AudioAttachment, Context, Model, ToolResultMessage, UserMessage } from "../src/types";
import { sanitizeOpenAIResponsesHistoryItemsForReplay } from "../src/utils";
import { filterResponsesAudio } from "../src/utils/openai-responses-audio";
import { finalizeVideoInput } from "../src/utils/openai-responses-video";
import { clearToolChoiceIncapabilityRegistryForTests } from "../src/utils/tool-choice-capability";
import { getVideoMediaBudget, MAX_AUDIO_BYTES } from "../src/video-limits";

const codex = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
const native = getBundledModel("openai", codex.id) as Model<"openai-responses">;
const wav = "data:audio/wav;base64,YWJj";
const pcm: AudioAttachment = {
	audio_url: "data:audio/pcm;base64,YWI=",
	format: { type: "audio/pcm", sample_rate: 16000 },
};
const user: UserMessage = {
	role: "user",
	content: "Listen",
	audioAttachments: [{ audio_url: wav, codec: "private_codec", waveform: [0.5] }, pcm],
	timestamp: 1,
};
const context: Context = { messages: [user] };
function read(id: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		timestamp: 2,
		isError: false,
		content: [{ type: "text", text: "Audio attached" }],
		providerMetadata: { type: "audio_read", execution: "client", output: { audio_url: wav, durationSeconds: 2 } },
	};
}

describe("Astra inline audio", () => {
	test("projects WAV and raw PCM identically on official Codex and OpenAI with no video tool or private fields", async () => {
		const body = await buildTransformedCodexRequestBody(codex, context, undefined);
		const params = buildParams(native, context, undefined, undefined, "none").params;
		for (const request of [body, params]) {
			expect(request.input as unknown[]).toContainEqual({
				role: "user",
				content: [
					{ type: "input_text", text: "Listen" },
					{ type: "input_audio", audio_url: wav },
					{ type: "input_audio", ...pcm },
				],
			});
			expect(JSON.stringify(request)).not.toMatch(/private_codec|waveform|audioAttachments|video_read/);
		}
		expect(getVideoMediaBudget([user, read("a")]).remainingAudioBytes).toBe(MAX_AUDIO_BYTES - 8);
	});
	test("audio admission reserves native reads and images but not replaceable input_audio", () => {
		const image_url = "data:image/jpeg;base64,YWJj";
		const output = { frames: [{ timestamp_seconds: 0, image_url }], audio: { start_seconds: 0, audio_url: wav } };
		const history = [
			user,
			read("sound"),
			{ role: "fileMention", files: [{ audio: pcm }] },
			{
				role: "user",
				providerPayload: {
					type: "openaiResponsesHistory",
					items: [{ role: "user", content: [{ type: "input_audio", audio_url: wav }] }],
				},
			},
		];
		const nativeRead: ToolResultMessage = {
			...read("video"),
			toolName: "video_read",
			providerMetadata: { type: "video_read", execution: "client", output },
		};
		const codexRead: ToolResultMessage = {
			...nativeRead,
			providerMetadata: { type: "video_read", execution: "client", codex: true, output },
		};
		const reserved = getVideoMediaBudget([...history, nativeRead], "audio-admission");
		const sampled = getVideoMediaBudget([...history, codexRead], "audio-admission");
		expect(reserved.remainingAudioBytes).toBe(MAX_AUDIO_BYTES - 3);
		expect(sampled.remainingAudioBytes).toBe(MAX_AUDIO_BYTES);
		expect(sampled.remainingInlineBytes).toBe(getVideoMediaBudget([]).remainingInlineBytes - image_url.length);
		expect(reserved.remainingInlineBytes).toBe(sampled.remainingInlineBytes - wav.length);
		expect(getVideoMediaBudget([...history, codexRead]).remainingAudioBytes).toBe(MAX_AUDIO_BYTES - 16);
	});
	test("does not pass audio or its metadata to other models or endpoints", async () => {
		for (const override of [
			{ id: "gpt-6.2-astra" },
			{ provider: "proxy" },
			{ baseUrl: "https://chatgpt.com:8443/backend-api" },
			{ wireModelId: "other" },
		]) {
			const model = { ...codex, ...override };
			expect(modelSupportsAudioInput(model)).toBe(false);
			expect(JSON.stringify(transformMessages([user, read("a")], model))).not.toMatch(
				/base64|audioAttachments|private_codec/,
			);
			expect(JSON.stringify(await buildTransformedCodexRequestBody(model, context, undefined))).not.toMatch(
				/input_audio|base64/,
			);
		}
		const body = buildParams(native, context, undefined, undefined, "none", "https://api.openai.com:8443/v1").params;
		expect(JSON.stringify(body)).not.toMatch(/input_audio|base64/);
		expect(JSON.stringify(body)).toContain("Listen");
	});
	test("hoists multiple tool recordings after the entire batch and never sends error media", async () => {
		const batch: Context = {
			messages: [
				{
					role: "assistant",
					api: codex.api,
					provider: codex.provider,
					model: codex.id,
					timestamp: 1,
					stopReason: "toolUse",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					content: ["c1", "c2", "c3"].map(id => ({
						type: "toolCall" as const,
						name: "read",
						id,
						arguments: { path: "test.wav" },
					})),
				},
				read("c1"),
				read("c2"),
				{ ...read("c3"), isError: true },
			],
		};
		for (const body of [
			await buildTransformedCodexRequestBody(codex, batch, undefined),
			buildParams(native, batch, undefined, undefined, "none").params,
		]) {
			const raw = JSON.stringify(body.input);
			expect(raw.match(/data:audio/g)).toHaveLength(2);
			expect(raw.match(/function_call_output/g)).toHaveLength(3);
			expect(raw.lastIndexOf("function_call_output")).toBeLessThan(raw.indexOf("input_audio"));
			expect(raw).not.toContain("audio_read_call_output");
		}
	});
	test("removes unknown URLs, missing blobs, malformed payloads and overlong recordings", async () => {
		const items = [
			"https://example.com/audio.wav",
			"blob:sha256:unknown",
			"data:text/plain;base64,YQ==",
			"data:audio/wav;base64,----",
		].map(audio_url => ({ audio_url }));
		const body = await buildTransformedCodexRequestBody(
			codex,
			{ messages: [{ ...user, audioAttachments: [...items, { audio_url: wav, durationSeconds: 1201 }] }] },
			undefined,
		);
		expect(JSON.stringify(body.input)).not.toMatch(/base64|input_audio|sha256|example.com/);
		expect(JSON.stringify(body.input)).toContain("Audio omitted");
	});
	test("evicts an older recording first without changing the original session", () => {
		const audio_url = `data:audio/mpeg;base64,${"A".repeat(44 * 1024 * 1024)}`;
		const item = { role: "user", content: [{ type: "input_audio", audio_url }] };
		const result = filterResponsesAudio([item, item], true);
		expect(result[0].content[0].type).toBe("input_text");
		expect(result[1].content[0].audio_url === audio_url).toBe(true);
		expect(item.content[0].type).toBe("input_audio");
	});
	test("reserves a native video soundtrack before selecting the newest standalone recordings", () => {
		const clip = (fill: string, mib: number) => ({
			type: "input_audio",
			audio_url: `data:audio/wav;base64,${fill.repeat(4 * Math.floor((mib * 1024 * 1024) / 3))}`,
		});
		const older = clip("A", 30),
			current = clip("B", 30),
			mention = clip("C", 2);
		const audio = { start_seconds: 0, audio_url: clip("D", 6).audio_url };
		const items = [
			{ role: "user", content: [older] },
			{
				type: "video_read_call",
				execution: "client",
				video_id: "v",
				status: "completed",
				call_id: "c",
				start_seconds: 0,
				end_seconds: 60,
			},
			{ type: "video_read_call_output", execution: "client", call_id: "c", output: { audio } },
			{ role: "user", content: [current, mention] },
		];
		const messages = [
			{
				...user,
				audioAttachments: [older, current, mention].map(p => ({ audio_url: p.audio_url, durationSeconds: 180 })),
			},
		];
		const result = finalizeVideoInput(items, true, { audio: true, messages });
		expect(result[0]?.content?.[0]?.type).toBe("input_text");
		expect(result[2]?.output?.audio.audio_url === audio.audio_url).toBe(true);
		expect(result[3]?.content?.map(p => p.type)).toEqual(["input_audio", "input_audio"]);
		expect(items[0]?.content?.[0]?.type).toBe("input_audio");
	});
	test("charges probed seconds for tiny compressed files on both routes without modifying history", async () => {
		const clips = ["first", "middle", "last"].map(name => ({
			audio_url: `data:audio/mpeg;base64,${Buffer.from(name).toBase64()}`,
			durationSeconds: 600,
		}));
		const source = { messages: [{ ...user, audioAttachments: clips }] };
		for (const request of [
			await buildTransformedCodexRequestBody(codex, source, undefined),
			buildParams(native, source, undefined, undefined, "none").params,
		]) {
			const text = JSON.stringify(request.input);
			expect(text).not.toContain(clips[0]!.audio_url);
			expect(text).toContain(clips[1]!.audio_url);
			expect(text).toContain(clips[2]!.audio_url);
			expect(text).toContain("decoded audio limit");
			expect(text).not.toContain("durationSeconds");
		}
		expect(source.messages[0]?.audioAttachments.map(clip => clip.durationSeconds)).toEqual([600, 600, 600]);
	});
	test("preserves the latest recording at the exact 60 MiB boundary and removes only older video sound", () => {
		const audio_url = "data:audio/mpeg;base64,YWJj";
		const frames = [{ timestamp_seconds: 0, image_url: "data:image/jpeg;base64,YWJj" }];
		const build = (seconds: number) =>
			finalizeVideoInput(
				[
					{
						type: "video_read_call",
						execution: "client",
						video_id: "v",
						status: "completed",
						call_id: "c",
						start_seconds: 0,
						end_seconds: seconds,
					},
					{
						type: "video_read_call_output",
						execution: "client",
						call_id: "c",
						output: { frames, audio: { start_seconds: 0, audio_url: wav } },
					},
					{ role: "user", content: [{ type: "input_audio", audio_url }] },
				],
				true,
				{ audio: true, messages: [{ ...user, audioAttachments: [{ audio_url, durationSeconds: 1200 }] }] },
			);
		expect(build(110.72)[1]?.output?.audio?.audio_url).toBe(wav);
		const over = build(110.721);
		expect(over[1]?.output?.frames).toEqual(frames);
		expect(over[1]?.output).not.toHaveProperty("audio");
		expect(over[2]?.content?.[0]?.audio_url).toBe(audio_url);
	});
	test("rechecks cloned and unprobed compressed audio introduced by a payload hook", async () => {
		let sent = "";
		const files = ["YQ==", "Yg=="].map(data => `data:audio/mpeg;base64,${data}`);
		await streamOpenAICodexResponses(
			codex,
			{ messages: [{ ...user, audioAttachments: files.map(audio_url => ({ audio_url, durationSeconds: 1 })) }] },
			{
				apiKey: "test-key",
				preferWebsockets: false,
				requestMaxRetries: 0,
				onPayload: body => ({
					...structuredClone(body as object),
					input: [
						{
							role: "user",
							content: [...files, "data:audio/mpeg;base64,Yw==", "data:audio/mpeg;base64,ZA=="].map(
								audio_url => ({ type: "input_audio", audio_url }),
							),
						},
					],
				}),
				fetch: (async (_url: unknown, init?: RequestInit) => {
					sent = String(init?.body);
					return new Response("stop", { status: 400 });
				}) as typeof fetch,
			},
		).result();
		expect(sent.match(/data:audio/g)).toHaveLength(1);
		expect(sent).toContain("data:audio/mpeg;base64,ZA==");
	});
	test("sanitizes structured tool-output audio before replay stringification and preserves nonaudio data", () => {
		const args = JSON.stringify({ audio_url: "keep-argument" });
		const items = sanitizeOpenAIResponsesHistoryItemsForReplay([
			{ type: "function_call", call_id: "call_output", name: "read", arguments: args },
			{
				type: "function_call_output",
				call_id: "call_output",
				output: [
					{ type: "input_text", text: "keep output part" },
					{ type: "input_audio", audio_url: wav, format: pcm.format },
				],
			},
			{
				type: "custom_tool_call_output",
				call_id: "call_custom",
				output: [
					{ type: "input_audio", audio_url: wav },
					{ type: "input_image", image_url: "https://example.com/frame.jpg", detail: "high" },
				],
			},
			{ type: "function_call_output", call_id: "call_plain", output: "plain output" },
		]) as unknown as Array<Record<string, unknown>>;
		const serialized = JSON.stringify(items);
		expect(serialized).not.toContain(wav);
		expect(serialized).not.toContain("base64");
		expect(serialized).not.toContain("input_audio");
		expect(serialized).toContain("[Audio omitted");
		expect(items.find(item => item.type === "function_call")?.arguments).toBe(args);
		expect(serialized).toContain("keep output part");
		expect(serialized).toContain("https://example.com/frame.jpg");
		expect(items.find(item => item.call_id === "call_plain")?.output).toBe("plain output");
	});
	test("strips raw openaiResponsesHistory tool-output audio for unsupported Codex", async () => {
		const historyContext: Context = {
			messages: [
				{
					role: "user",
					content: "raw history",
					timestamp: 2,
					providerPayload: {
						type: "openaiResponsesHistory",
						provider: "openai-codex",
						items: [
							{
								type: "function_call",
								call_id: "call_raw",
								name: "read",
								arguments: JSON.stringify({ audio_url: "keep-arg" }),
							},
							{
								type: "function_call_output",
								call_id: "call_raw",
								output: [
									{ type: "input_text", text: "keep raw output" },
									{ type: "input_audio", audio_url: wav },
								],
							},
						],
					},
				},
			],
		};
		const body = await buildTransformedCodexRequestBody({ ...codex, id: "gpt-6.2-astra" }, historyContext, undefined);
		const serialized = JSON.stringify(body.input);
		expect(serialized).not.toContain(wav);
		expect(serialized).not.toContain("base64");
		expect(serialized).not.toContain("input_audio");
		expect(serialized).toContain("raw history");
		expect(serialized).toContain("keep raw output");
		expect(serialized).toContain("keep-arg");
	});
	test("keeps audio out of saved 400 dumps through forced tool-choice and provider retries", async () => {
		clearToolChoiceIncapabilityRegistryForTests();
		try {
			const bodies: Array<Record<string, unknown>> = [];
			const audioContext: Context = {
				...context,
				tools: [{ name: "audio_tool", description: "Audio tool", parameters: { type: "object", properties: {} } }],
			};
			const responses = [
				Response.json(
					{ error: { message: "Tool choice 'audio_tool' not found in 'tools' parameter." } },
					{ status: 400 },
				),
				new Response(
					`data: ${JSON.stringify({ type: "error", code: "server_error", message: "temporary failure" })}\n\n`,
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				),
				Response.json({ error: { message: "final bad request" } }, { status: 400 }),
			];
			const result = await streamOpenAICodexResponses(codex, audioContext, {
				apiKey: "test-key",
				preferWebsockets: false,
				toolChoice: { type: "function", function: { name: "audio_tool" } },
				streamMaxRetries: 1,
				fetch: (async (_url: unknown, init?: RequestInit) => {
					bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
					const next = responses[bodies.length - 1];
					if (!next) throw new Error("unexpected request");
					return next;
				}) as typeof fetch,
			}).result();
			expect(result.stopReason).toBe("error");
			expect(bodies).toHaveLength(3);
			expect(bodies[0]?.tool_choice).toEqual({ type: "function", name: "audio_tool" });
			expect(bodies[1]?.tool_choice).toBeUndefined();
			expect(bodies[2]?.tool_choice).toBeUndefined();
			expect(JSON.stringify(bodies[2])).toContain(wav);
			const rawPath = /raw-http-request=(.+)$/m.exec(result.errorMessage ?? "")?.[1];
			if (!rawPath) throw new Error("Expected a saved HTTP 400 request");
			const saved = await Bun.file(rawPath).text();
			expect(saved).not.toContain(wav);
			expect(saved).not.toContain("base64");
			expect(saved).not.toContain("input_audio");
			expect(saved).toContain("[Audio input omitted]");
		} finally {
			clearToolChoiceIncapabilityRegistryForTests();
		}
	});
	test("checks the actual Codex model after a hook and protects the outgoing body from observers", async () => {
		for (const redirected of [false, true]) {
			let sent = "";
			await streamOpenAICodexResponses(codex, context, {
				apiKey: "test-key",
				preferWebsockets: false,
				requestMaxRetries: 0,
				onPayload: p => (redirected ? { ...(p as object), model: "other" } : p),
				onPayloadObserved: p => {
					Object.assign(p as object, { model: "mutated" });
				},
				fetch: (async (_url: unknown, init?: RequestInit) => {
					sent = String(init?.body);
					return new Response("stop", { status: 400 });
				}) as typeof fetch,
			}).result();
			expect(JSON.parse(sent).model).toBe(redirected ? "other" : codex.id);
			expect(sent.includes(wav)).toBe(!redirected);
		}
	});
});
