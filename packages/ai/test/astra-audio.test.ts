import { describe, expect, test } from "bun:test";
import { getBundledModel, modelSupportsAudioInput } from "../src/core";
import { buildTransformedCodexRequestBody, streamOpenAICodexResponses } from "../src/providers/openai-codex-responses";
import { buildParams } from "../src/providers/openai-responses";
import { transformMessages } from "../src/providers/transform-messages";
import type { AudioAttachment, Context, Model, ToolResultMessage, UserMessage } from "../src/types";
import { filterResponsesAudio } from "../src/utils/openai-responses-audio";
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
		providerMetadata: { type: "audio_read", execution: "client", output: { audio_url: wav } },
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
