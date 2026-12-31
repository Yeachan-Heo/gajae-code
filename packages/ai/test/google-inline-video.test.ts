import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { modelSupportsInlineVideo, modelSupportsVideoRead, modelUsesSampledVideoFrames } from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import { streamGoogle } from "../src/providers/google";
import { streamGoogleInteractions } from "../src/providers/google-interactions";
import type {
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	Tool,
	ToolResultMessage,
	Usage,
	UserMessage,
	VideoReferenceContent,
} from "../src/types";
import { readVerifiedInlineVideo, videoFileIdentity } from "../src/utils/inline-video";
import { GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES } from "../src/video-limits";

const previewFrame = "data:image/jpeg;base64,YQ==";
const videoReadTool = {
	name: "video_read",
	description: "Inspect a clip",
	parameters: { type: "object", properties: {} },
} as Tool;
async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-google-inline-video-"));
	try {
		return await run(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function createReference(
	dir: string,
	name: string,
	bytes: Uint8Array<ArrayBuffer> | string,
	options?: { mimeType?: string; frames?: boolean },
): Promise<{ reference: VideoReferenceContent; file: string }> {
	const file = path.join(dir, name);
	await fs.writeFile(file, bytes);
	const canonical = await fs.realpath(file);
	const stat = await fs.lstat(canonical, { bigint: true });
	return {
		file: canonical,
		reference: {
			type: "video",
			videoId: crypto.randomUUID(),
			mimeType: options?.mimeType ?? "video/mp4",
			sourcePath: canonical,
			sourceIdentity: videoFileIdentity(stat),
			codexPreview: {
				durationSeconds: 2,
				width: 64,
				height: 48,
				frames: options?.frames === false ? [] : [{ timestamp_seconds: 0.5, image_url: previewFrame }],
			},
		},
	};
}

function contextWithReferences(...references: VideoReferenceContent[]): Context {
	const message: UserMessage = {
		role: "user",
		timestamp: 1,
		content: "Inspect this clip",
		videoReferences: references,
	};
	return { messages: [message], tools: [videoReadTool] };
}

async function captureGoogleBody(model: Model<"google-generative-ai">, context: Context): Promise<string> {
	let body = "";
	await streamGoogle(model, context, {
		apiKey: "test-key",
		fetch: (async (_url: unknown, init?: RequestInit) => {
			body = String(init?.body ?? "");
			return new Response("data: [DONE]\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		}) as FetchImpl,
	}).result();
	return body;
}

async function captureInteractionsBody(model: Model<"google-interactions">, context: Context): Promise<string> {
	let body = "";
	const completed = `event: interaction.completed\ndata: ${JSON.stringify({
		event_type: "interaction.completed",
		interaction: { status: "completed" },
	})}\n\n`;
	await streamGoogleInteractions(model, context, {
		apiKey: "test-key",
		fetch: (async (_url: unknown, init?: RequestInit) => {
			body = String(init?.body ?? "");
			return new Response(completed, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		}) as FetchImpl,
	}).result();
	return body;
}

describe("Google inline video transmission", () => {
	test("sends the verified video inline on the official GenerateContent route without private fields", async () => {
		await withTempDir(async dir => {
			const bytes = "verified-video-bytes";
			const { reference } = await createReference(dir, "clip.mp4", bytes);
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			const body = await captureGoogleBody(model, contextWithReferences(reference));
			const parsed = JSON.parse(body) as { contents: Array<{ parts: Array<Record<string, unknown>> }> };
			const parts = parsed.contents[0]?.parts ?? [];
			expect(parts[0]).toEqual({
				inlineData: { mimeType: "video/mp4", data: Buffer.from(bytes).toString("base64") },
			});
			expect(JSON.stringify(parts)).toContain(`video_id=${reference.videoId}`);
			expect(body).not.toContain(reference.sourcePath);
			expect(body).not.toMatch(/sourcePath|sourceIdentity|codexPreview/);
		});
	});

	test("sends the verified video inline on the official Interactions route", async () => {
		await withTempDir(async dir => {
			const bytes = "interactions-video-bytes";
			const { reference } = await createReference(dir, "clip.mp4", bytes);
			const model = getBundledModel("google-ai-ultra", "gemini-4-hydrogen") as Model<"google-interactions">;
			const body = await captureInteractionsBody(model, contextWithReferences(reference));
			const parsed = JSON.parse(body) as { input: Array<{ content?: Array<Record<string, unknown>> }> };
			expect(parsed.input[0]?.content).toContainEqual({
				type: "video",
				mime_type: "video/mp4",
				data: Buffer.from(bytes).toString("base64"),
			});
			expect(body).toContain(`video_id=${reference.videoId}`);
			expect(body).not.toContain(reference.sourcePath);
			expect(body).not.toMatch(/sourcePath|sourceIdentity|codexPreview/);
		});
	});

	test("sends no video or frames when video_read is off", async () => {
		await withTempDir(async dir => {
			const bytes = "blocked-video-bytes";
			const { reference } = await createReference(dir, "clip.mp4", bytes);
			const context = { ...contextWithReferences(reference), tools: [] };
			const google = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			const proxy = { ...google, baseUrl: "https://proxy.example.test/v1beta" } as Model<"google-generative-ai">;
			const interactions = getBundledModel("google-ai-ultra", "gemini-4-hydrogen") as Model<"google-interactions">;
			for (const body of [
				await captureGoogleBody(google, context),
				await captureGoogleBody(proxy, context),
				await captureInteractionsBody(interactions, context),
			]) {
				expect(body).toContain("Inspect this clip");
				expect(body).not.toContain(Buffer.from(bytes).toString("base64"));
				expect(body).not.toContain("YQ==");
			}
		});
	});

	test("sends QuickTime, AVI and WMV files under the names Gemini documents", async () => {
		await withTempDir(async dir => {
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			for (const [name, mimeType, expected] of [
				["clip.mov", "video/quicktime", "video/mov"],
				["clip.avi", "video/x-msvideo", "video/avi"],
				["clip.wmv", "video/x-ms-wmv", "video/wmv"],
			] as const) {
				const { reference } = await createReference(dir, name, name, { mimeType });
				const body = await captureGoogleBody(model, contextWithReferences(reference));
				expect(body).toContain(`"mimeType":"${expected}","data":"${Buffer.from(name).toString("base64")}"`);
			}
		});
	});

	test("falls back to sampled frames for unsupported MIME types", async () => {
		await withTempDir(async dir => {
			const bytes = "unsupported-container-bytes";
			const { reference } = await createReference(dir, "clip.mkv", bytes, { mimeType: "video/x-matroska" });
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			const body = await captureGoogleBody(model, contextWithReferences(reference));
			expect(body).not.toContain(`"mimeType":"video/`);
			expect(body).not.toContain(Buffer.from(bytes).toString("base64"));
			expect(body).toContain(`"mimeType":"image/jpeg","data":"YQ=="`);
			expect(body).toContain("sampled visual preview");
		});
	});

	test("falls back when the encoded request would exceed the documented 20 MB request budget", async () => {
		await withTempDir(async dir => {
			const bytes = new Uint8Array(15_000_000);
			const { reference } = await createReference(dir, "large.mp4", bytes);
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			const body = await captureGoogleBody(model, contextWithReferences(reference));
			expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES);
			expect(body).not.toContain(`"mimeType":"video/`);
			expect(body).not.toContain(Buffer.from(bytes).toString("base64").slice(0, 32));
			expect(body).toContain(`"mimeType":"image/jpeg","data":"YQ=="`);
		});
	});

	test("keeps the newest video inline and degrades older videos to frames when the request budget is exhausted", async () => {
		await withTempDir(async dir => {
			const older = "A".repeat(11 * 1024 * 1024);
			const newer = "B".repeat(11 * 1024 * 1024);
			const oldRef = await createReference(dir, "old.mp4", older);
			const newRef = await createReference(dir, "new.mp4", newer);
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			const body = await captureGoogleBody(model, contextWithReferences(oldRef.reference, newRef.reference));
			expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES);
			expect(body).toContain(Buffer.from(newer).toString("base64"));
			expect(body).toContain("YQ==");
			expect(body).not.toContain(Buffer.from(older).toString("base64"));
			expect(body).toContain(`video_id=${oldRef.reference.videoId}`);
			expect(body).toContain(`video_id=${newRef.reference.videoId}`);
		});
	});

	test("keeps custom base URLs and Vertex on sampled frames", async () => {
		await withTempDir(async dir => {
			const bytes = "proxy-video-bytes";
			const { reference } = await createReference(dir, "clip.mp4", bytes);
			const base = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			const proxy = { ...base, baseUrl: "https://proxy.example.test/v1beta" } as Model<"google-generative-ai">;
			const body = await captureGoogleBody(proxy, contextWithReferences(reference));
			expect(body).not.toContain(`"mimeType":"video/`);
			expect(body).not.toContain(Buffer.from(bytes).toString("base64"));
			expect(body).toContain(`"mimeType":"image/jpeg","data":"YQ=="`);
			expect(modelSupportsInlineVideo(base, "https://proxy.example.test/v1beta")).toBe(false);
			const vertex = getBundledModel("google-vertex", "gemini-3-pro-preview") as Model<"google-vertex">;
			expect(modelSupportsInlineVideo(vertex)).toBe(false);
			expect(modelUsesSampledVideoFrames(vertex)).toBe(true);
		});
	});

	test("re-checks source identity and falls back when the source changed or was deleted", async () => {
		await withTempDir(async dir => {
			const original = "original-video-bytes";
			const changed = "modified-video-bytes-with-new-size";
			const { reference, file } = await createReference(dir, "clip.mp4", original);
			await fs.writeFile(file, changed);
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			const changedBody = await captureGoogleBody(model, contextWithReferences(reference));
			expect(changedBody).not.toContain(`"mimeType":"video/`);
			expect(changedBody).not.toContain(Buffer.from(original).toString("base64"));
			expect(changedBody).not.toContain(Buffer.from(changed).toString("base64"));
			expect(changedBody).toContain(`"mimeType":"image/jpeg","data":"YQ=="`);

			await fs.rm(file);
			const deletedBody = await captureGoogleBody(model, contextWithReferences(reference));
			expect(deletedBody).not.toContain(`"mimeType":"video/`);
			expect(deletedBody).not.toContain(Buffer.from(original).toString("base64"));
			expect(deletedBody).toContain(`"mimeType":"image/jpeg","data":"YQ=="`);
		});
	});

	test("sends inline video from a video_file tool result after grouped function responses", async () => {
		await withTempDir(async dir => {
			const bytes = "tool-result-video-bytes";
			const { reference } = await createReference(dir, "found.mp4", bytes);
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			const usage: Usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const assistant: AssistantMessage = {
				role: "assistant",
				timestamp: 2,
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "toolUse",
				usage,
				content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "found.mp4" } }],
			};
			const toolResult: ToolResultMessage = {
				role: "toolResult",
				timestamp: 3,
				toolCallId: "call_read",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "Video metadata for found.mp4" }],
				providerMetadata: {
					type: "video_file",
					execution: "client",
					output: { reference },
				},
			};
			const context: Context = {
				messages: [{ role: "user", timestamp: 1, content: "Find the clip and describe it" }, assistant, toolResult],
				tools: [videoReadTool],
			};
			const body = await captureGoogleBody(model, context);
			const parsed = JSON.parse(body) as {
				contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
			};
			const functionTurn = parsed.contents.find(content =>
				content.parts.some(part => part.functionResponse !== undefined),
			);
			expect(functionTurn?.role).toBe("user");
			const inlineTurn = parsed.contents.at(-1);
			expect(inlineTurn?.role).toBe("user");
			expect(inlineTurn?.parts[0]).toEqual({
				inlineData: { mimeType: "video/mp4", data: Buffer.from(bytes).toString("base64") },
			});
			expect(JSON.stringify(inlineTurn?.parts)).toContain(`video_id=${reference.videoId}`);
			expect(body).not.toMatch(/sourcePath|sourceIdentity|codexPreview/);

			const interactionsModel = getBundledModel(
				"google-ai-ultra",
				"gemini-4-hydrogen",
			) as Model<"google-interactions">;
			const interactionsBody = await captureInteractionsBody(interactionsModel, context);
			const interactionsParsed = JSON.parse(interactionsBody) as {
				input: Array<{ type: string; result?: unknown }>;
			};
			const functionResult = interactionsParsed.input.find(step => step.type === "function_result");
			expect(JSON.stringify(functionResult?.result)).toContain('"type":"video"');
			expect(JSON.stringify(functionResult?.result)).toContain(Buffer.from(bytes).toString("base64"));
			expect(JSON.stringify(functionResult?.result)).not.toMatch(/sourcePath|sourceIdentity|codexPreview/);
		});
	});

	test("keeps GPT-6.3 Astra routes unchanged", () => {
		const openaiAstra = getBundledModel("openai", "gpt-6.3-astra") as Model<"openai-responses">;
		const codexAstra = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
		expect(openaiAstra.input).toEqual(["text", "image", "audio"]);
		expect(codexAstra.input).toEqual(["text", "image", "audio"]);
		expect(modelSupportsVideoRead(openaiAstra)).toBe(true);
		expect(modelSupportsInlineVideo(openaiAstra)).toBe(false);
		expect(modelUsesSampledVideoFrames(openaiAstra)).toBe(false);
		expect(modelSupportsVideoRead(codexAstra)).toBe(false);
		expect(modelUsesSampledVideoFrames(codexAstra)).toBe(true);
	});
});

describe("Google inline video request bounds", () => {
	test("bounds the inline video read and rejects a file that grows after stat", async () => {
		await withTempDir(async dir => {
			const original = "verified-video";
			const { reference, file } = await createReference(dir, "clip.mp4", original);
			const realOpen = fs.open.bind(fs);
			let totalRead = 0;
			let grew = false;
			let closed = false;
			const append = "X".repeat(64 * 1024);
			const openSpy = spyOn(fs, "open").mockImplementation((async (...args: unknown[]) => {
				const realHandle = await (realOpen as (...input: unknown[]) => Promise<fs.FileHandle>)(...args);
				const wrapped = {
					stat: async (options?: { bigint?: boolean }) => {
						const result = options?.bigint ? await realHandle.stat({ bigint: true }) : await realHandle.stat();
						if (!grew) {
							grew = true;
							await fs.appendFile(file, append);
						}
						return result;
					},
					read: async (buffer: Buffer, offset: number, length: number, position: number) => {
						const result = await realHandle.read(buffer, offset, length, position);
						totalRead += result.bytesRead;
						return result;
					},
					readFile: async () => {
						const result = await realHandle.readFile();
						totalRead += result.length;
						return result;
					},
					close: async () => {
						closed = true;
						return realHandle.close();
					},
				} as unknown as fs.FileHandle;
				return wrapped;
			}) as unknown as typeof fs.open);
			try {
				expect(await readVerifiedInlineVideo(reference)).toBeUndefined();
				expect(grew).toBe(true);
				expect(totalRead).toBeLessThanOrEqual(Buffer.byteLength(original) + 1);
				expect(closed).toBe(true);
			} finally {
				openSpy.mockRestore();
			}
		});
	});

	test("handles short reads without exceeding the validated size bound", async () => {
		await withTempDir(async dir => {
			const original = "short-read-video-bytes";
			const { reference } = await createReference(dir, "clip.mp4", original);
			const realOpen = fs.open.bind(fs);
			let closed = false;
			const openSpy = spyOn(fs, "open").mockImplementation((async (...args: unknown[]) => {
				const realHandle = await (realOpen as (...input: unknown[]) => Promise<fs.FileHandle>)(...args);
				const wrapped = {
					stat: async (options?: { bigint?: boolean }) =>
						options?.bigint ? realHandle.stat({ bigint: true }) : realHandle.stat(),
					read: async (buffer: Buffer, offset: number, length: number, position: number) =>
						realHandle.read(buffer, offset, Math.min(length, 3), position),
					readFile: async () => realHandle.readFile(),
					close: async () => {
						closed = true;
						return realHandle.close();
					},
				} as unknown as fs.FileHandle;
				return wrapped;
			}) as unknown as typeof fs.open);
			try {
				const payload = await readVerifiedInlineVideo(reference);
				expect(payload).toEqual({ mimeType: "video/mp4", data: Buffer.from(original).toString("base64") });
				expect(closed).toBe(true);
			} finally {
				openSpy.mockRestore();
			}
		});
	});

	test("rejects a post-hook GenerateContent body that exceeds the inline video limit", async () => {
		await withTempDir(async dir => {
			const { reference } = await createReference(dir, "clip.mp4", "small-video");
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			let fetched = false;
			const result = await streamGoogle(model, contextWithReferences(reference), {
				apiKey: "test-key",
				onPayload: payload => {
					const request = payload as { contents: unknown[] };
					return {
						...request,
						contents: [
							...request.contents,
							{ role: "user", parts: [{ text: "X".repeat(GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES) }] },
						],
					};
				},
				fetch: (async () => {
					fetched = true;
					return new Response("data: [DONE]\n\n", {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					});
				}) as FetchImpl,
			}).result();
			expect(fetched).toBe(false);
			expect(result.stopReason).toBe("error");
			expect(result.errorKind).toBe("local_dispatch_refusal");
			expect(result.errorMessage).toContain("Google inline video request");
			expect(result.errorMessage).toContain(String(GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES));
		});
	});

	test("rejects a post-hook Interactions body that exceeds the inline video limit", async () => {
		await withTempDir(async dir => {
			const { reference } = await createReference(dir, "clip.mp4", "small-video");
			const model = getBundledModel("google-ai-ultra", "gemini-4-hydrogen") as Model<"google-interactions">;
			let fetched = false;
			const result = await streamGoogleInteractions(model, contextWithReferences(reference), {
				apiKey: "test-key",
				onPayload: payload => {
					const request = payload as { input: unknown[] };
					return {
						...request,
						input: [
							...request.input,
							{
								type: "user_input",
								content: [{ type: "text", text: "X".repeat(GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES) }],
							},
						],
					};
				},
				fetch: (async () => {
					fetched = true;
					return new Response("data: [DONE]\n\n", {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					});
				}) as FetchImpl,
			}).result();
			expect(fetched).toBe(false);
			expect(result.stopReason).toBe("error");
			expect(result.errorKind).toBe("local_dispatch_refusal");
			expect(result.errorMessage).toContain("Google inline video request");
		});
	});

	test("does not apply the inline video limit when the post-hook body carries no inline video", async () => {
		await withTempDir(async dir => {
			const { reference } = await createReference(dir, "clip.mp4", "small-video");
			const model = getBundledModel("google", "gemini-3-pro-preview") as Model<"google-generative-ai">;
			let fetchedBody = "";
			await streamGoogle(model, contextWithReferences(reference), {
				apiKey: "test-key",
				onPayload: payload => {
					const request = payload as { contents?: unknown };
					return {
						...request,
						contents: [{ role: "user", parts: [{ text: "X".repeat(GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES) }] }],
					};
				},
				fetch: (async (_url: unknown, init?: RequestInit) => {
					fetchedBody = String(init?.body ?? "");
					return new Response("data: [DONE]\n\n", {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					});
				}) as FetchImpl,
			}).result();
			expect(Buffer.byteLength(fetchedBody, "utf8")).toBeGreaterThan(GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES);
			expect(fetchedBody).not.toContain('"inlineData"');
		});
	});
});
