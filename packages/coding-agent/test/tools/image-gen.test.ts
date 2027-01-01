import { afterEach, describe, expect, it, vi } from "bun:test";
import * as dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import type { Model } from "@gajae-code/ai";
import { OPENAI_HEADER_VALUES } from "@gajae-code/ai/providers/openai-codex/constants";
import type { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import type { Settings } from "@gajae-code/coding-agent/config/settings";
import type { CustomToolContext } from "@gajae-code/coding-agent/extensibility/custom-tools";
import type { ReadonlySessionManager } from "@gajae-code/coding-agent/session/session-manager";
import {
	getImageGenToolsWithRegistry,
	type ImageGenParams,
	imageGenTool,
	UnsupportedImageProviderError,
} from "@gajae-code/coding-agent/tools/image-gen";
import { runWithWorkspaceConfine } from "@gajae-code/coding-agent/tools/path-utils";
import { WorkspaceConfinement } from "@gajae-code/coding-agent/tools/workspace-confine";
import * as piUtils from "@gajae-code/utils";
import { swapAfterCheck } from "../helpers/confine-swap";

const originalFetch = global.fetch;
const originalOpenRouterKey = Bun.env.OPENROUTER_API_KEY;
const originalGeminiKey = Bun.env.GEMINI_API_KEY;
const originalGoogleKey = Bun.env.GOOGLE_API_KEY;
const originalAlibabaKey = Bun.env.ALIBABA_TOKEN_PLAN_API_KEY;
const originalOpenAIBaseUrl = Bun.env.OPENAI_BASE_URL;
const generatedImagePaths: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		generatedImagePaths.splice(0).map(async imagePath => {
			await fs.rm(imagePath, { force: true });
			const parent = path.dirname(imagePath);
			if (path.basename(parent).startsWith("gjc-image-")) await fs.rm(parent, { recursive: true, force: true });
		}),
	);
	global.fetch = originalFetch;
	if (originalOpenRouterKey === undefined) {
		delete Bun.env.OPENROUTER_API_KEY;
	} else {
		Bun.env.OPENROUTER_API_KEY = originalOpenRouterKey;
	}
	if (originalOpenAIBaseUrl === undefined) {
		delete Bun.env.OPENAI_BASE_URL;
	} else {
		Bun.env.OPENAI_BASE_URL = originalOpenAIBaseUrl;
	}
	if (originalGeminiKey === undefined) {
		delete Bun.env.GEMINI_API_KEY;
	} else {
		Bun.env.GEMINI_API_KEY = originalGeminiKey;
	}
	if (originalGoogleKey === undefined) {
		delete Bun.env.GOOGLE_API_KEY;
	} else {
		Bun.env.GOOGLE_API_KEY = originalGoogleKey;
	}
	if (originalAlibabaKey === undefined) {
		delete Bun.env.ALIBABA_TOKEN_PLAN_API_KEY;
	} else {
		Bun.env.ALIBABA_TOKEN_PLAN_API_KEY = originalAlibabaKey;
	}
});

const MAX_IMAGE_BYTES = 35 * 1024 * 1024;

/** Create a mock Settings that returns the given selector for modelRoles.image */
function makeMockSettings(
	imageRoleSelector: string | string[] | undefined,
	options?: { blockImages?: boolean },
): Settings {
	return {
		getModelRole: (role: string) => (role === "image" ? imageRoleSelector : undefined),
		get: ((key: string) =>
			key === "images.blockImages" ? options?.blockImages : undefined) as unknown as Settings["get"],
	} as unknown as Settings;
}

/** Create a mock ModelRegistry whose getAvailable() returns the given models */
function makeMockRegistry(extra: Partial<ModelRegistry> = {}, models: Model[] = []): ModelRegistry {
	return {
		getAvailable: () => models,
		getApiKey: async () => undefined,
		getApiKeyForProvider: async () => undefined,
		...extra,
	} as unknown as ModelRegistry;
}

const OPENROUTER_MODEL = {
	api: "openai-completions",
	provider: "openrouter",
	id: "google/gemini-3-pro-image-preview",
	name: "Gemini 3 Pro Image Preview",
	baseUrl: "https://openrouter.ai/api/v1",
	output: ["text", "image"],
} as Model;

const OPENAI_MODEL = {
	api: "openai-responses",
	provider: "openai",
	id: "gpt-5.5",
	name: "GPT 5.5",
	baseUrl: "https://api.openai.com/v1",
	output: ["text", "image"],
} as Model;

const ALIBABA_MODEL = {
	api: "openai-completions",
	provider: "alibaba-token-plan",
	id: "wan2.7-image",
	name: "Wan 2.7 Image",
	baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/v1",
	output: ["text", "image"],
} as Model;

const GOOGLE_MODEL = {
	api: "google-generative-ai",
	provider: "google",
	id: "gemini-3-pro-image-preview",
	name: "Gemini 3 Pro Image Preview",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	output: ["text", "image"],
} as Model;

function makeOpenRouterCtx(): CustomToolContext {
	return {
		sessionManager: {
			getCwd: () => "/tmp",
			getSessionId: () => "test-session",
		} as unknown as ReadonlySessionManager,
		modelRegistry: makeMockRegistry({ getApiKey: async () => "test-openrouter-key" }, [OPENROUTER_MODEL]),
		model: OPENROUTER_MODEL,
		settings: makeMockSettings("openrouter/google/gemini-3-pro-image-preview"),
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
}

function mockOpenRouterResponse(imageUrl: string): void {
	Bun.env.OPENROUTER_API_KEY = "test-openrouter-key";
	const fetchMock: typeof fetch = (async () =>
		new Response(
			JSON.stringify({
				choices: [{ message: { images: [{ image_url: { url: imageUrl } }] } }],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		)) as unknown as typeof fetch;
	fetchMock.preconnect = originalFetch.preconnect;
	global.fetch = fetchMock;
}

function imageResponse(
	body: string | Uint8Array | Array<string | Uint8Array>,
	options: {
		status?: number;
		headers?: http.IncomingHttpHeaders;
		peer?: string;
		rawHeaders?: string[];
	} = {},
): http.IncomingMessage {
	const chunks = Array.isArray(body) ? body : [body];
	const message = Readable.from(chunks) as unknown as http.IncomingMessage;
	const peer = Object.hasOwn(options, "peer") ? options.peer : "8.8.8.8";
	Object.defineProperties(message, {
		headers: { value: options.headers ?? {} },
		httpVersion: { value: "1.1" },
		rawHeaders: { value: options.rawHeaders ?? [] },
		socket: { value: { remoteAddress: peer } },
		statusCode: { value: options.status ?? 200 },
		statusMessage: { value: "Test" },
	});
	return message;
}

function mockImageRequests(nextResponse?: (options: https.RequestOptions, call: number) => http.IncomingMessage) {
	const requests: https.RequestOptions[] = [];
	const clients: Array<EventEmitter & { destroy: (error?: Error) => void; end: () => void }> = [];
	const opened = Promise.withResolvers<void>();
	const request = ((options: https.RequestOptions, callback?: (message: http.IncomingMessage) => void) => {
		requests.push(options);
		const client = new EventEmitter() as EventEmitter & { destroy: (error?: Error) => void; end: () => void };
		client.destroy = vi.fn(() => client.emit("close"));
		client.end = () => {
			opened.resolve();
			if (nextResponse) queueMicrotask(() => callback?.(nextResponse(options, requests.length)));
		};
		clients.push(client);
		return client as unknown as http.ClientRequest;
	}) as typeof http.request;
	vi.spyOn(http, "request").mockImplementation(request);
	vi.spyOn(https, "request").mockImplementation(request as typeof https.request);
	return { requests, clients, opened: opened.promise };
}

async function executeOpenRouter(signal?: AbortSignal) {
	const result = await imageGenTool.execute(
		"call-openrouter",
		{ subject: "a cat" },
		undefined,
		makeOpenRouterCtx(),
		signal,
	);
	generatedImagePaths.push(...(result.details?.imagePaths ?? []));
	return result;
}

describe("imageGenTool", () => {
	it("sanitizes non-ASCII OS components in the codex image User-Agent header", async () => {
		delete Bun.env.OPENAI_BASE_URL;
		const platformSpy = vi.spyOn(os, "platform").mockReturnValue("linux" as NodeJS.Platform);
		const releaseSpy = vi.spyOn(os, "release").mockReturnValue("4.4.302-Minimal™-EAS-QTI_Haptic-R26");
		const archSpy = vi.spyOn(os, "arch").mockReturnValue("arm64" as NodeJS.Architecture);
		let userAgent: string | undefined;
		let requestUrl: string | undefined;
		let requestBody: unknown;

		const codexModel = {
			api: "openai-codex-responses",
			provider: "openai-codex",
			id: "gpt-5.5",
			name: "GPT 5.5 Codex",
			baseUrl: "",
			output: ["text", "image"],
		} as Model;
		const jwtPayload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "codex-account-1" } }),
		).toString("base64url");
		const codexApiKey = `header.${jwtPayload}.signature`;

		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			requestUrl = input.toString();
			requestBody = JSON.parse(String(init?.body));
			userAgent = new Headers(init?.headers).get("User-Agent") ?? undefined;
			return new Response(
				JSON.stringify({
					output: [
						{
							type: "image_generation_call",
							result: Buffer.from("fake-webp").toString("base64"),
							revised_prompt: "A crisp tabby cat portrait.",
							status: "completed",
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry(
				{
					getApiKey: async () => codexApiKey,
					getApiKeyForProvider: async () => undefined,
				},
				[codexModel],
			),
			model: codexModel,
			settings: makeMockSettings("openai-codex/gpt-5.5"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		const result = await imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx);
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));

		const originatorRegex = new RegExp(
			`^${OPENAI_HEADER_VALUES.ORIGINATOR_CODEX}/[^\\s]+ \\(linux 4\\.4\\.302-Minimal-EAS-QTI_Haptic-R26; arm64\\)$`,
		);
		expect(userAgent).toMatch(originatorRegex);
		expect(requestUrl).toBe("https://chatgpt.com/backend-api/codex/responses");
		expect(requestBody).toMatchObject({
			model: "gpt-5.5",
			stream: true,
		});
		expect(requestBody).toHaveProperty("tools");
		expect(requestBody).toHaveProperty("input");
		expect(requestBody).not.toHaveProperty("output_format");
		expect(userAgent).toMatch(/^[\x20-\x7e]+$/);
		platformSpy.mockRestore();
		releaseSpy.mockRestore();
		archSpy.mockRestore();
	});
	function setupCodexImageGen(id: string, output: Model["output"], baseUrl: string, respond: () => Response) {
		delete Bun.env.OPENAI_BASE_URL;
		const captured: { fetchCalls: number; requestUrl?: string; requestBody?: unknown } = { fetchCalls: 0 };
		const model = {
			api: "openai-codex-responses",
			provider: "openai-codex",
			id,
			name: id,
			baseUrl,
			output,
		} as Model;
		const jwtPayload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "codex-account-1" } }),
		).toString("base64url");
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured.fetchCalls++;
			captured.requestUrl = input.toString();
			captured.requestBody = JSON.parse(String(init?.body));
			return respond();
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry(
				{
					getApiKey: async target => {
						expect(target.baseUrl).toBe(baseUrl || "https://chatgpt.com/backend-api");
						return `header.${jwtPayload}.signature`;
					},
					getApiKeyForProvider: async () => undefined,
				},
				[model],
			),
			model,
			settings: makeMockSettings(`openai-codex/${id}`),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		return {
			captured,
			run: (params: ImageGenParams) => imageGenTool.execute("call-codex", params, undefined, ctx),
		};
	}
	it("posts bundled Codex gpt-image-* models to the generations route", async () => {
		const { captured, run } = setupCodexImageGen(
			"gpt-image-2",
			["image"],
			"",
			() =>
				new Response(
					JSON.stringify({
						data: [{ b64_json: Buffer.from("fake-webp").toString("base64"), revised_prompt: "A circle." }],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		const result = await run({ subject: "a circle" });
		const imagePaths = result.details?.imagePaths ?? [];
		generatedImagePaths.push(...imagePaths);
		expect(imagePaths).toHaveLength(1);
		expect((await fs.readFile(imagePaths[0])).toString()).toBe("fake-webp");
		const { requestUrl, requestBody } = captured;
		expect(requestUrl).toBe("https://chatgpt.com/backend-api/codex/images/generations");
		expect(requestBody).toMatchObject({ model: "gpt-image-2", n: 1, quality: "auto", output_format: "webp" });
		expect(requestBody).not.toHaveProperty("tools");
		expect(requestBody).not.toHaveProperty("input");
	});
	async function codexRequestFor(
		id: string,
		output: Model["output"],
		baseUrl: string,
		input?: { data: string; mime_type: string }[],
	): Promise<{ fetchCalls: number; requestUrl?: string; requestBody?: unknown }> {
		const { captured, run } = setupCodexImageGen(
			id,
			output,
			baseUrl,
			() => new Response("bad gateway", { status: 502 }),
		);
		await expect(run({ subject: "a circle", ...(input ? { input } : {}) })).rejects.toThrow(
			"OpenAI image request failed (502)",
		);
		return captured;
	}
	describe.each([
		["/codex", "https://chatgpt.com/backend-api/codex"],
		["/codex/responses", "https://chatgpt.com/backend-api/codex/responses/"],
	])("Codex base URL ending in %s", (_suffix, baseUrl) => {
		it("posts bundled gpt-image-* models to a single /codex/images/generations route", async () => {
			expect((await codexRequestFor("gpt-image-2", ["image"], baseUrl)).requestUrl).toBe(
				"https://chatgpt.com/backend-api/codex/images/generations",
			);
		});
		it("posts bundled gpt-image-* edits to a single /codex/images/edits route", async () => {
			expect(
				(
					await codexRequestFor("gpt-image-2", ["image"], baseUrl, [
						{ data: Buffer.from("image-bytes").toString("base64"), mime_type: "image/png" },
					])
				).requestUrl,
			).toBe("https://chatgpt.com/backend-api/codex/images/edits");
		});

		it("keeps chat models on /codex/responses", async () => {
			expect((await codexRequestFor("gpt-5.5", ["text", "image"], baseUrl)).requestUrl).toBe(
				"https://chatgpt.com/backend-api/codex/responses",
			);
		});
	});
	describe.each([
		[
			"a query string",
			"https://proxy.example/backend-api/?trace=1",
			"https://proxy.example/backend-api/codex/responses?trace=1",
		],
		[
			"a fragment",
			"https://proxy.example/backend-api/codex#section/codex",
			"https://proxy.example/backend-api/codex/responses",
		],
		["a hostname ending in codex", "http://codex/", "http://codex/codex/responses"],
	])("Codex base URL with %s", (_label, baseUrl, responsesUrl) => {
		it("normalizes the responses route on the pathname", async () => {
			expect((await codexRequestFor("gpt-5.5", ["text", "image"], baseUrl)).requestUrl).toBe(responsesUrl);
		});
	});
	it("keeps custom image-only Codex models that are not gpt-image-* on /codex/responses, including edits", async () => {
		const { requestUrl, requestBody } = await codexRequestFor("custom-image-model", ["image"], "", [
			{ data: Buffer.from("image-bytes").toString("base64"), mime_type: "image/png" },
		]);
		expect(requestUrl).toBe("https://chatgpt.com/backend-api/codex/responses");
		expect(requestBody).toMatchObject({ model: "custom-image-model" });
		expect(requestBody).toHaveProperty("tools");
		expect(requestBody).toHaveProperty("input");
	});
	describe.each(["gpt-image-custom", "gpt-image-2"])("custom Codex model %s with a custom base URL", id => {
		it.each([
			["generations", undefined],
			["edits", [{ data: Buffer.from("image-bytes").toString("base64"), mime_type: "image/png" }]],
		])("keeps %s on /codex/responses with the hosted image_generation tool", async (_label, input) => {
			const captured = await codexRequestFor(id, ["image"], "https://proxy.example/backend-api", input);
			expect(captured.fetchCalls).toBe(1);
			expect(captured.requestUrl).toBe("https://proxy.example/backend-api/codex/responses");
			expect(captured.requestBody).toMatchObject({
				model: id,
				tools: [{ type: "image_generation" }],
				tool_choice: { type: "image_generation" },
			});
			expect(captured.requestBody).toHaveProperty("input");
		});
	});
	it("posts bundled Codex gpt-image-* edits without markup or a mask", async () => {
		const first = Buffer.from("image-bytes");
		const second = Buffer.from("second-image");
		const { captured, run } = setupCodexImageGen(
			"gpt-image-2",
			["image"],
			"",
			() =>
				new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("fake-webp").toString("base64") }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const result = await run({
			subject: "edit this image",
			count: 2,
			quality: "high",
			background: "opaque",
			image_size: "1024x1024",
			input: [
				{ data: first.toString("base64"), mime_type: "image/png" },
				{ data: second.toString("base64"), mime_type: "image/webp" },
			],
		});
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));
		expect(captured.fetchCalls).toBe(1);
		expect(captured.requestUrl).toBe("https://chatgpt.com/backend-api/codex/images/edits");
		expect(captured.requestBody).toEqual({
			images: [
				{ image_url: `data:image/png;base64,${first.toString("base64")}` },
				{ image_url: `data:image/webp;base64,${second.toString("base64")}` },
			],
			prompt: "edit this image.",
			model: "gpt-image-2",
			n: 2,
			quality: "high",
			background: "opaque",
			size: "1024x1024",
		});
	});
	it("does not send a confined input image swapped for an outside symlink after its path check", async () => {
		const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-image-gen-")));
		const root = path.join(parent, "root");
		const inside = path.join(root, "input.png");
		const outside = path.join(parent, "secret.png");
		await fs.mkdir(root);
		await fs.writeFile(inside, Buffer.from("\x89PNG\r\n\x1a\ninside", "latin1"));
		await fs.writeFile(outside, Buffer.from("\x89PNG\r\n\x1a\nsecret", "latin1"));
		swapAfterCheck(inside, outside);
		const { captured, run } = setupCodexImageGen(
			"gpt-image-2",
			["image"],
			"",
			() =>
				new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("fake").toString("base64") }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		try {
			await expect(
				runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
					run({ subject: "edit this image", input: [{ path: inside }] }),
				),
			).rejects.toThrow(/outside the confined session root/);
			expect(await fs.readlink(inside)).toBe(outside);
			expect(captured.fetchCalls).toBe(0);
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});
	it("sends GIF timing on a Codex image edit", async () => {
		const gif = Buffer.from("GIF89a");
		const { captured, run } = setupCodexImageGen(
			"gpt-image-2.6-sunburst",
			["image"],
			"",
			() =>
				new Response(JSON.stringify({ data: [{ b64_json: gif.toString("base64") }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const result = await run({
			subject: "edit this image",
			output_format: "gif",
			frame_count: 4,
			frame_duration_ms: 200,
			input: [{ data: Buffer.from("image-bytes").toString("base64"), mime_type: "image/png" }],
		});
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));
		expect(captured.requestUrl).toBe("https://chatgpt.com/backend-api/codex/images/edits");
		expect(captured.requestBody).toMatchObject({
			model: "gpt-image-2.6-sunburst",
			output_format: "gif",
			frame_count: 4,
			frame_duration_ms: 200,
		});
		expect(captured.requestBody).not.toHaveProperty("markup");
		expect(captured.requestBody).not.toHaveProperty("mask");
		expect(result.details?.images[0]?.mimeType).toBe("image/gif");
	});
	it("does not fetch when a Codex image edit asks for an unsupported option", async () => {
		const { captured, run } = setupCodexImageGen("gpt-image-2", ["image"], "", () => new Response());
		const input = [{ data: Buffer.from("image-bytes").toString("base64"), mime_type: "image/png" }];
		await expect(run({ subject: "edit this image", output_format: "png", input })).rejects.toThrow(
			"Codex image edits do not send this output format.",
		);
		await expect(run({ subject: "edit this image", complexity: "high", input })).rejects.toThrow(
			"Codex image edits do not send complexity.",
		);
		expect(captured.fetchCalls).toBe(0);
	});

	// Bun.env alone does not isolate the trusted user .env and shell sources.
	function mockOpenAIBaseUrl(baseUrl?: string) {
		vi.spyOn(piUtils, "$credentialEnv").mockImplementation(key => (key === "OPENAI_BASE_URL" ? baseUrl : undefined));
	}

	it("e2e writes OpenAI Responses image_generation WebP output to a temp file", async () => {
		mockOpenAIBaseUrl();
		let requestUrl: string | undefined;
		let requestBody: unknown;

		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			requestUrl = input.toString();
			requestBody = JSON.parse(String(init?.body));
			return new Response(
				JSON.stringify({
					output: [
						{
							type: "image_generation_call",
							result: Buffer.from("fake-webp").toString("base64"),
							revised_prompt: "A crisp tabby cat portrait.",
							status: "completed",
						},
					],
					usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry(
				{
					getApiKey: async () => "test-openai-key",
					getApiKeyForProvider: async () => undefined,
				},
				[OPENAI_MODEL],
			),
			model: OPENAI_MODEL,
			settings: makeMockSettings("openai/gpt-5.5"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		const result = await imageGenTool.execute("call-1", { subject: "a cat", aspect_ratio: "16:9" }, undefined, ctx);
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));

		expect(requestUrl).toBe("https://api.openai.com/v1/responses");
		expect(requestBody).toMatchObject({
			model: "gpt-5.5",
			tools: [{ type: "image_generation", output_format: "webp", size: "1536x1024", action: "generate" }],
			tool_choice: { type: "image_generation" },
			store: false,
		});
		expect(result.details?.provider).toBe("openai");
		expect(result.details?.imageCount).toBe(1);
		expect(result.details?.images[0]?.mimeType).toBe("image/webp");
		expect(result.details?.revisedPrompt).toBe("A crisp tabby cat portrait.");
		expect(result.details?.imagePaths).toHaveLength(1);
		const savedPath = result.details?.imagePaths[0];
		if (!savedPath) throw new Error("Expected generated image path");
		expect(savedPath.endsWith(".webp")).toBe(true);
		expect(await Bun.file(savedPath).bytes()).toEqual(Buffer.from("fake-webp"));
	});

	it("uses OPENAI_BASE_URL for OpenAI image generation when active model still has the default OpenAI URL", async () => {
		mockOpenAIBaseUrl("https://openai-proxy.example.com/v1");
		let requestUrl: string | undefined;

		const fetchMock: typeof fetch = (async (input: string | URL | Request) => {
			requestUrl = input.toString();
			return new Response(
				JSON.stringify({
					output: [
						{
							type: "image_generation_call",
							result: Buffer.from("fake-webp").toString("base64"),
							status: "completed",
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry(
				{
					getApiKey: async () => "test-openai-key",
					getApiKeyForProvider: async () => undefined,
				},
				[OPENAI_MODEL],
			),
			model: OPENAI_MODEL,
			settings: makeMockSettings("openai/gpt-5.5"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		const result = await imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx);
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));

		expect(requestUrl).toBe("https://openai-proxy.example.com/v1/responses");
	});

	it("keeps OAuth OpenAI image generation on the default API base URL when OPENAI_BASE_URL is set", async () => {
		mockOpenAIBaseUrl("https://openai-proxy.example.com/v1");
		let requestUrl: string | undefined;

		const fetchMock: typeof fetch = (async (input: string | URL | Request) => {
			requestUrl = input.toString();
			return new Response(
				JSON.stringify({
					output: [{ type: "image_generation_call", result: Buffer.from("fake-webp").toString("base64") }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const model = {
			api: "openai-responses",
			provider: "openai",
			id: "gpt-5.5",
			name: "GPT 5.5",
			baseUrl: "",
			output: ["text", "image"],
		} as Model;
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry(
				{
					getApiKey: async () => "oauth-token",
					getApiKeyForProvider: async () => undefined,
					getSessionCredentialType: () => "oauth",
				},
				[model],
			),
			model,
			settings: makeMockSettings("openai/gpt-5.5"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		const result = await imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx);
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));

		expect(requestUrl).toBe("https://api.openai.com/v1/responses");
	});
	it("posts bundled OpenAI GPT Image 2.6 models to the Images API", async () => {
		mockOpenAIBaseUrl();
		for (const id of ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"] as const) {
			let requestUrl: string | undefined;
			let requestBody: unknown;
			const model = {
				api: "openai-responses",
				provider: "openai",
				id,
				name: id,
				baseUrl: "https://api.openai.com/v1",
				output: ["text", "image"],
			} as Model;
			const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				requestUrl = input.toString();
				requestBody = JSON.parse(String(init?.body));
				return new Response(
					JSON.stringify({
						data: [{ b64_json: Buffer.from("fake-webp").toString("base64"), revised_prompt: "A circle." }],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}) as unknown as typeof fetch;
			fetchMock.preconnect = originalFetch.preconnect;
			global.fetch = fetchMock;
			const ctx: CustomToolContext = {
				sessionManager: {
					getCwd: () => "/tmp",
					getSessionId: () => "test-session",
				} as unknown as ReadonlySessionManager,
				modelRegistry: makeMockRegistry({ getApiKey: async () => "test-openai-key" }, [model]),
				model,
				settings: makeMockSettings(`openai/${id}`),
				isIdle: () => true,
				hasQueuedMessages: () => false,
				abort: () => {},
			};
			const result = await imageGenTool.execute("call-openai-images", { subject: "a circle" }, undefined, ctx);
			generatedImagePaths.push(...(result.details?.imagePaths ?? []));
			expect(result.details?.provider).toBe("openai");
			expect(result.details?.imageCount).toBe(1);
			expect(requestUrl).toBe("https://api.openai.com/v1/images/generations");
			expect(requestBody).toMatchObject({ model: id, n: 1, quality: "auto", output_format: "webp" });
			expect(requestBody).not.toHaveProperty("tools");
			expect(requestBody).not.toHaveProperty("input");
		}
	});

	const SVG_DOCUMENT =
		'<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>\n';

	function pngWithSvgTagAtByte305(): Buffer {
		const tag = Buffer.from("<svg");
		const bytes = Buffer.alloc(305 + tag.length);
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
		tag.copy(bytes, 305);
		return bytes;
	}

	function textWithSvgTagAtByte305(): Buffer {
		const tag = Buffer.from("<svg></svg>");
		const bytes = Buffer.alloc(305 + tag.length, 0x20);
		Buffer.from("not an svg document").copy(bytes);
		tag.copy(bytes, 305);
		return bytes;
	}

	function imageJson(bytes: Buffer): Response {
		return new Response(JSON.stringify({ data: [{ b64_json: bytes.toString("base64") }] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}

	function setupOpenAIImages(id: string, respond: () => Response) {
		mockOpenAIBaseUrl();
		const captured: { requestUrl?: string; requestBody?: unknown } = {};
		const model = {
			api: "openai-responses",
			provider: "openai",
			id,
			name: id,
			baseUrl: "https://api.openai.com/v1",
			output: ["text", "image"],
		} as Model;
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured.requestUrl = input.toString();
			captured.requestBody = JSON.parse(String(init?.body));
			return respond();
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry({ getApiKey: async () => "test-openai-key" }, [model]),
			model,
			settings: makeMockSettings(`openai/${id}`),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		return {
			captured,
			run: (params: ImageGenParams) => imageGenTool.execute("call-openai-svg", params, undefined, ctx),
		};
	}

	it("sends SVG on the OpenAI Images route and saves an SVG document", async () => {
		const svg = Buffer.from(SVG_DOCUMENT);
		const { captured, run } = setupOpenAIImages("gpt-image-2.6-sunburst", () => imageJson(svg));
		const result = await run({ subject: "a circle", output_format: "svg" });
		const imagePaths = result.details?.imagePaths ?? [];
		generatedImagePaths.push(...imagePaths);
		expect(captured.requestUrl).toBe("https://api.openai.com/v1/images/generations");
		expect(captured.requestBody).toMatchObject({
			model: "gpt-image-2.6-sunburst",
			n: 1,
			output_format: "svg",
		});
		expect(captured.requestBody).not.toHaveProperty("stream");
		expect(imagePaths).toHaveLength(1);
		const savedPath = imagePaths[0];
		if (!savedPath) throw new Error("Expected generated image path");
		expect(savedPath.endsWith(".svg")).toBe(true);
		expect(result.details?.images[0]?.mimeType).toBe("image/svg+xml");
		expect(await Bun.file(savedPath).bytes()).toEqual(svg);
	});

	it("fails an OpenAI Images SVG request when the response is a PNG with an svg tag at byte 305", async () => {
		const png = pngWithSvgTagAtByte305();
		expect(png.subarray(305, 309).toString()).toBe("<svg");
		const mkdtemp = vi.spyOn(nodeFs.promises, "mkdtemp");
		const { captured, run } = setupOpenAIImages("gpt-image-2.6-sunburst", () => imageJson(png));
		await expect(run({ subject: "a circle", output_format: "svg" })).rejects.toThrow(
			"Provider returned a PNG image, not an SVG document.",
		);
		expect(captured.requestBody).toMatchObject({ n: 1, output_format: "svg" });
		expect(captured.requestBody).not.toHaveProperty("stream");
		expect(mkdtemp).not.toHaveBeenCalled();
	});

	it("fails an OpenAI Images SVG request when an svg tag is not the document root", async () => {
		const mkdtemp = vi.spyOn(nodeFs.promises, "mkdtemp");
		const { run } = setupOpenAIImages("gpt-image-2.6-flare", () => imageJson(textWithSvgTagAtByte305()));
		await expect(run({ subject: "a circle", output_format: "svg" })).rejects.toThrow(
			"Provider returned image bytes that are not an SVG document.",
		);
		expect(mkdtemp).not.toHaveBeenCalled();
	});

	it("sends SVG on the Codex images route and saves an SVG document", async () => {
		const svg = Buffer.from(SVG_DOCUMENT);
		const { captured, run } = setupCodexImageGen("gpt-image-2.6-sunburst", ["image"], "", () => imageJson(svg));
		const result = await run({ subject: "a circle", output_format: "svg" });
		const imagePaths = result.details?.imagePaths ?? [];
		generatedImagePaths.push(...imagePaths);
		expect(captured.requestUrl).toBe("https://chatgpt.com/backend-api/codex/images/generations");
		expect(captured.requestBody).toMatchObject({
			model: "gpt-image-2.6-sunburst",
			n: 1,
			output_format: "svg",
		});
		expect(captured.requestBody).not.toHaveProperty("stream");
		expect(imagePaths).toHaveLength(1);
		const savedPath = imagePaths[0];
		if (!savedPath) throw new Error("Expected generated image path");
		expect(savedPath.endsWith(".svg")).toBe(true);
		expect(result.details?.images[0]?.mimeType).toBe("image/svg+xml");
		expect(await Bun.file(savedPath).bytes()).toEqual(svg);
	});

	it("fails a Codex images SVG request when the response is a PNG with an svg tag at byte 305", async () => {
		const png = pngWithSvgTagAtByte305();
		expect(png.subarray(305, 309).toString()).toBe("<svg");
		const mkdtemp = vi.spyOn(nodeFs.promises, "mkdtemp");
		const { captured, run } = setupCodexImageGen("gpt-image-2.6-sunburst", ["image"], "", () => imageJson(png));
		await expect(run({ subject: "a circle", output_format: "svg" })).rejects.toThrow(
			"Provider returned a PNG image, not an SVG document.",
		);
		expect(captured.requestBody).toMatchObject({ n: 1, output_format: "svg" });
		expect(captured.requestBody).not.toHaveProperty("stream");
		expect(mkdtemp).not.toHaveBeenCalled();
	});
	it("sends the useful GPT Image options on the Images route", async () => {
		const gif = Buffer.from("GIF89a");
		const { captured, run } = setupOpenAIImages("gpt-image-2.6-sunburst", () => imageJson(gif));
		const result = await run({
			subject: "a circle",
			output_format: "gif",
			quality: "high",
			background: "opaque",
			complexity: "low",
			count: 2,
			frame_count: 4,
			frame_duration_ms: 200,
		});
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));
		expect(captured.requestBody).toMatchObject({
			output_format: "gif",
			quality: "high",
			background: "opaque",
			complexity: "low",
			n: 2,
			frame_count: 4,
			frame_duration_ms: 200,
		});
		expect(captured.requestBody).not.toHaveProperty("stream");
		expect(captured.requestBody).not.toHaveProperty("output_compression");
		expect(result.details?.images[0]?.mimeType).toBe("image/gif");
	});

	it("rejects incompatible image options before fetch", async () => {
		const { run } = setupOpenAIImages("gpt-image-2.6-flare", () => imageJson(Buffer.from("unused")));
		await expect(run({ subject: "a circle", output_format: "svg", count: 2 })).rejects.toThrow(
			"SVG output requires one image.",
		);
		await expect(run({ subject: "a circle", output_format: "svg", output_compression: 80 })).rejects.toThrow(
			"output_compression must be an integer from 0 to 100, and only for jpeg or webp.",
		);
		await expect(run({ subject: "a circle", output_format: "gif", background: "transparent" })).rejects.toThrow(
			"A transparent background requires png or webp output.",
		);
		await expect(run({ subject: "a circle", output_format: "webp", frame_count: 4 })).rejects.toThrow(
			"frame_count must be an integer from 2 to 16, and only for gif output.",
		);
	});

	it("fails a GIF request when the response is a PNG", async () => {
		const { run } = setupOpenAIImages("gpt-image-2.6-sunburst", () => imageJson(pngWithSvgTagAtByte305()));
		await expect(run({ subject: "a circle", output_format: "gif" })).rejects.toThrow(
			"Provider returned image bytes that are not a GIF.",
		);
	});

	it("posts bundled OpenAI GPT Image 2.6 edits to /v1/images/edits", async () => {
		mockOpenAIBaseUrl();
		const first = Buffer.from("image-bytes");
		const second = Buffer.from("second-image");
		let fetchCalls = 0;
		let requestUrl: string | undefined;
		let contentType: string | null = null;
		let form: FormData | undefined;
		const model = {
			api: "openai-responses",
			provider: "openai",
			id: "gpt-image-2.6-flare",
			name: "gpt-image-2.6-flare",
			baseUrl: "https://api.openai.com/v1",
			output: ["text", "image"],
		} as Model;
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			fetchCalls++;
			requestUrl = input.toString();
			contentType = new Headers(init?.headers).get("content-type");
			if (init?.body instanceof FormData) form = init.body;
			return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("fake-webp").toString("base64") }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry({ getApiKey: async () => "test-openai-key" }, [model]),
			model,
			settings: makeMockSettings("openai/gpt-image-2.6-flare"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const result = await imageGenTool.execute(
			"call-openai-images-edit",
			{
				subject: "edit this image",
				background: "transparent",
				output_format: "png",
				input: [
					{ data: first.toString("base64"), mime_type: "image/png" },
					{ data: second.toString("base64"), mime_type: "image/jpeg" },
				],
			},
			undefined,
			ctx,
		);
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));
		expect(fetchCalls).toBe(1);
		expect(requestUrl).toBe("https://api.openai.com/v1/images/edits");
		expect(contentType).toBeNull();
		expect(form).toBeInstanceOf(FormData);
		expect(form?.get("prompt")).toBe("edit this image.");
		expect(form?.get("model")).toBe("gpt-image-2.6-flare");
		expect(form?.get("background")).toBe("transparent");
		expect(form?.get("output_format")).toBe("png");
		expect(form?.get("markup")).toBeNull();
		expect(form?.get("mask")).toBeNull();
		expect(form?.getAll("image[]")).toHaveLength(2);
		expect(form?.get("image")).toBeNull();
	});

	it("preserves query parameters from OPENAI_BASE_URL in image generation routes", async () => {
		mockOpenAIBaseUrl("https://proxy.example.com/v1?api-version=2024-10-21");
		let requestUrl: string | undefined;
		const model = {
			api: "openai-responses",
			provider: "openai",
			id: "gpt-image-2.6-sunburst",
			name: "gpt-image-2.6-sunburst",
			baseUrl: "https://api.openai.com/v1",
			output: ["text", "image"],
		} as Model;
		const fetchMock: typeof fetch = (async (input: string | URL | Request, _init?: RequestInit) => {
			requestUrl = input.toString();
			return new Response(
				JSON.stringify({
					data: [{ b64_json: Buffer.from("fake-webp").toString("base64"), revised_prompt: "A circle." }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry({ getApiKey: async () => "test-openai-key" }, [model]),
			model,
			settings: makeMockSettings("openai/gpt-image-2.6-sunburst"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const result = await imageGenTool.execute("call-openai-images", { subject: "a circle" }, undefined, ctx);
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));
		expect(result.details?.provider).toBe("openai");
		// Query parameters must be preserved from the proxy URL
		expect(requestUrl).toBe("https://proxy.example.com/v1/images/generations?api-version=2024-10-21");
	});

	it("preserves query parameters from OPENAI_BASE_URL in image edit routes", async () => {
		mockOpenAIBaseUrl("https://proxy.example.com/v1?api-version=2024-10-21");
		const imageBytes = Buffer.from("image-bytes");
		let requestUrl: string | undefined;
		const model = {
			api: "openai-responses",
			provider: "openai",
			id: "gpt-image-2.6-flare",
			name: "gpt-image-2.6-flare",
			baseUrl: "https://api.openai.com/v1",
			output: ["text", "image"],
		} as Model;
		const fetchMock: typeof fetch = (async (input: string | URL | Request, _init?: RequestInit) => {
			requestUrl = input.toString();
			return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("fake-webp").toString("base64") }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry({ getApiKey: async () => "test-openai-key" }, [model]),
			model,
			settings: makeMockSettings("openai/gpt-image-2.6-flare"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const result = await imageGenTool.execute(
			"call-openai-images-edit",
			{
				subject: "edit this image",
				input: [{ data: imageBytes.toString("base64"), mime_type: "image/png" }],
			},
			undefined,
			ctx,
		);
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));
		// Query parameters must be preserved from the proxy URL
		expect(requestUrl).toBe("https://proxy.example.com/v1/images/edits?api-version=2024-10-21");
	});

	it("strips inherited conversation_id header from Codex image generation requests", async () => {
		delete Bun.env.OPENAI_BASE_URL;
		const callerConversationId = "legacy-conversation-123";
		const sessionId = "test-session-456";
		const captured: { headers?: Headers; requestUrl?: string; requestBody?: unknown } = {};
		const model = {
			api: "openai-codex-responses" as const,
			provider: "openai-codex" as const,
			id: "gpt-image-2",
			name: "GPT Image 2",
			baseUrl: "https://chatgpt.com/backend-api",
			output: ["image"] as const,
			reasoning: false,
			input: ["text"] as const,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
			// Caller supplies conversation_id in headers
			headers: { conversation_id: callerConversationId },
		} as Model;
		const jwtPayload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "codex-account-1" } }),
		).toString("base64url");
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured.requestUrl = input.toString();
			captured.requestBody = JSON.parse(String(init?.body));
			if (init?.headers instanceof Headers) {
				captured.headers = init.headers;
			}
			return imageJson(Buffer.from("fake-webp"));
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => sessionId,
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry(
				{ getApiKey: async () => `header.${jwtPayload}.signature`, getApiKeyForProvider: async () => undefined },
				[model],
			),
			model,
			settings: makeMockSettings("openai-codex/gpt-image-2"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const result = await imageGenTool.execute("call-codex", { subject: "a circle" }, undefined, ctx);
		expect(result.details?.images[0]?.mimeType).toBe("image/webp");
		// Verify conversation_id is NOT in the request headers
		expect(captured.headers?.has("conversation_id")).toBe(false);
	});
});

describe("imageGenTool OpenRouter remote images", () => {
	it("downloads a public image through a connection pinned to the approved DNS answer", async () => {
		mockOpenRouterResponse("https://images.example/cat.png");
		const dnsLookup = vi
			.spyOn(dns, "lookup")
			.mockImplementation((async () => [{ address: "8.8.8.8", family: 4 }]) as unknown as typeof dns.lookup);
		const { requests } = mockImageRequests(() =>
			imageResponse("remote-png", {
				headers: { "content-type": "image/png", "content-length": "10" },
				peer: "::ffff:8.8.8.8",
			}),
		);

		const result = await executeOpenRouter();

		expect(result.details?.provider).toBe("openrouter");
		expect(result.details?.images[0]).toEqual({
			data: Buffer.from("remote-png").toString("base64"),
			mimeType: "image/png",
		});
		expect(dnsLookup).toHaveBeenCalledTimes(1);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			agent: false,
			insecureHTTPParser: false,
			maxHeaderSize: 16 * 1024,
			rejectUnauthorized: true,
			servername: "images.example",
		});
		expect(requests[0]?.headers).toMatchObject({
			Accept: "image/*",
			"Accept-Encoding": "identity",
			Connection: "close",
			Host: "images.example",
		});
		const lookupCallback = vi.fn();
		requests[0]?.lookup?.("images.example", { all: true }, lookupCallback);
		expect(lookupCallback).toHaveBeenCalledWith(null, [{ address: "8.8.8.8", family: 4 }]);
	});

	it("accepts a pinned connection when Bun does not expose peer metadata", async () => {
		mockOpenRouterResponse("https://images.example/cat.png");
		vi.spyOn(dns, "lookup").mockImplementation((async () => [
			{ address: "8.8.8.8", family: 4 },
		]) as unknown as typeof dns.lookup);
		const { requests } = mockImageRequests(() =>
			imageResponse("remote-png", {
				headers: { "content-type": "image/png" },
				peer: undefined,
			}),
		);

		const result = await executeOpenRouter();

		expect(result.details?.images[0]).toEqual({
			data: Buffer.from("remote-png").toString("base64"),
			mimeType: "image/png",
		});
		expect(requests).toHaveLength(1);
	});

	it("preserves provider-returned data URLs without opening a network request", async () => {
		const encoded = Buffer.from("inline-png").toString("base64");
		mockOpenRouterResponse(`data:image/png;base64,${encoded}`);
		const { requests } = mockImageRequests(() => imageResponse("unexpected"));

		const result = await executeOpenRouter();

		expect(result.details?.images[0]).toEqual({ data: encoded, mimeType: "image/png" });
		expect(requests).toHaveLength(0);
	});

	it("rejects a connected peer outside the URL guard's approved DNS answers", async () => {
		mockOpenRouterResponse("https://images.example/cat.png");
		vi.spyOn(dns, "lookup").mockImplementation((async () => [
			{ address: "8.8.8.8", family: 4 },
		]) as unknown as typeof dns.lookup);
		const response = imageResponse("remote-png", {
			headers: { "content-type": "image/png" },
			peer: "1.1.1.1",
		});
		const destroy = vi.spyOn(response, "destroy");
		mockImageRequests(() => response);

		await expect(executeOpenRouter()).rejects.toThrow(/unapproved connected peer/);
		expect(destroy).toHaveBeenCalled();
	});

	it("rejects oversized raw response headers before reading the image body", async () => {
		mockOpenRouterResponse("http://8.8.8.8/cat.png");
		const response = imageResponse("remote-png", {
			headers: { "content-type": "image/png" },
			rawHeaders: ["Content-Type", "image/png", "X-Large", "a".repeat(16 * 1024)],
		});
		const destroy = vi.spyOn(response, "destroy");
		mockImageRequests(() => response);

		await expect(executeOpenRouter()).rejects.toThrow(/headers exceed the maximum size of 16 KiB/);
		expect(destroy).toHaveBeenCalled();
	});

	it("rejects an initial non-public image URL before opening a request", async () => {
		mockOpenRouterResponse("http://127.0.0.1/private.png");
		const { requests } = mockImageRequests(() => imageResponse("unexpected"));

		await expect(executeOpenRouter()).rejects.toThrow(/not public HTTP\(S\)/);
		expect(requests).toHaveLength(0);
	});

	it("revalidates and rejects a non-public redirect target", async () => {
		mockOpenRouterResponse("http://8.8.8.8/cat.png");
		const { requests } = mockImageRequests(() =>
			imageResponse("", { status: 302, headers: { location: "http://127.0.0.1/private.png" } }),
		);

		await expect(executeOpenRouter()).rejects.toThrow(/not public HTTP\(S\)/);
		expect(requests).toHaveLength(1);
	});

	it("rejects redirect chains beyond the fixed limit", async () => {
		mockOpenRouterResponse("http://8.8.8.8/cat.png");
		const { requests } = mockImageRequests(() =>
			imageResponse("", { status: 302, headers: { location: "/next.png" } }),
		);

		await expect(executeOpenRouter()).rejects.toThrow(/Too many redirects/);
		expect(requests).toHaveLength(6);
	});

	it("rejects an image whose Content-Length exceeds the image byte cap", async () => {
		mockOpenRouterResponse("http://8.8.8.8/cat.png");
		const response = imageResponse("", {
			headers: { "content-type": "image/png", "content-length": String(MAX_IMAGE_BYTES + 1) },
		});
		const destroy = vi.spyOn(response, "destroy");
		mockImageRequests(() => response);

		await expect(executeOpenRouter()).rejects.toThrow(/maximum size of 35 MiB/);
		expect(destroy).toHaveBeenCalled();
	});

	it("stops a chunked image before buffering beyond the image byte cap", async () => {
		mockOpenRouterResponse("http://8.8.8.8/cat.png");
		const response = imageResponse([new Uint8Array(MAX_IMAGE_BYTES), new Uint8Array([1])], {
			headers: { "content-type": "image/png" },
		});
		const destroy = vi.spyOn(response, "destroy");
		mockImageRequests(() => response);

		await expect(executeOpenRouter()).rejects.toThrow(/maximum size of 35 MiB/);
		expect(destroy).toHaveBeenCalled();
	});

	it("rejects absent and non-image Content-Type headers before buffering", async () => {
		for (const headers of [{}, { "content-type": "text/plain" }]) {
			mockOpenRouterResponse("http://8.8.8.8/cat.png");
			const response = imageResponse("not-an-image", { headers });
			const destroy = vi.spyOn(response, "destroy");
			mockImageRequests(() => response);

			await expect(executeOpenRouter()).rejects.toThrow(/image Content-Type/);
			expect(destroy).toHaveBeenCalled();
			vi.restoreAllMocks();
		}
	});

	it("bounds non-success response previews", async () => {
		mockOpenRouterResponse("http://8.8.8.8/cat.png");
		const response = imageResponse(new Uint8Array(8 * 1024 + 1), { status: 502 });
		const destroy = vi.spyOn(response, "destroy");
		mockImageRequests(() => response);

		await expect(executeOpenRouter()).rejects.toThrow(/preview limit/);
		expect(destroy).toHaveBeenCalled();
	});

	it("destroys an in-flight image request when the caller cancels", async () => {
		mockOpenRouterResponse("http://8.8.8.8/cat.png");
		const controller = new AbortController();
		const { clients, opened } = mockImageRequests();
		const operation = executeOpenRouter(controller.signal);
		await opened;
		controller.abort(new Error("caller cancelled"));

		await expect(operation).rejects.toThrow(/caller cancelled/);
		expect(clients[0]?.destroy).toHaveBeenCalled();
	});

	it("destroys an in-flight image request when the shared image deadline expires", async () => {
		mockOpenRouterResponse("http://8.8.8.8/cat.png");
		const deadline = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		const { clients, opened } = mockImageRequests();
		const operation = executeOpenRouter();
		await opened;
		deadline.abort(new DOMException("image deadline", "TimeoutError"));

		await expect(operation).rejects.toThrow(/image deadline/);
		expect(clients[0]?.destroy).toHaveBeenCalled();
	});
});

describe("imageGenTool image transport capability enforcement", () => {
	it("never sends an arbitrary provider credential to the Gemini endpoint", async () => {
		const arbitraryProviderModel = {
			api: "google-generative-ai",
			provider: "arbitrary-proxy",
			id: "gemini-image-proxy",
			name: "Gemini Image Proxy",
			baseUrl: "https://arbitrary-proxy.example/v1",
			output: ["text", "image"],
		} as Model;
		const getApiKey = vi.fn(async () => "arbitrary-provider-key");
		let fetchCalled = false;
		const fetchMock: typeof fetch = (async () => {
			fetchCalled = true;
			return new Response();
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry({ getApiKey }, [arbitraryProviderModel]),
			model: arbitraryProviderModel,
			settings: makeMockSettings("arbitrary-proxy/gemini-image-proxy"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		await expect(imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx)).rejects.toBeInstanceOf(
			UnsupportedImageProviderError,
		);
		expect(getApiKey).not.toHaveBeenCalled();
		expect(fetchCalled).toBe(false);
	});

	it("fails unsupported image roles with a typed error before credential resolution", async () => {
		const unsupportedModel = {
			api: "openai-completions",
			provider: "unsupported-image-provider",
			id: "image-model",
			name: "Unsupported Image Model",
			baseUrl: "https://unsupported.example/v1",
			output: ["text", "image"],
		} as Model;
		const getApiKey = vi.fn(async () => "unsupported-provider-key");
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry({ getApiKey }, [unsupportedModel]),
			model: unsupportedModel,
			settings: makeMockSettings("unsupported-image-provider/image-model"),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		await expect(imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx)).rejects.toMatchObject({
			code: "unsupported_image_provider",
			provider: "unsupported-image-provider",
		});
		expect(getApiKey).not.toHaveBeenCalled();
	});
});

describe("imageGenTool modelRoles.image resolution", () => {
	it("surfaces HTTP 503 from the first available image role model without trying the second", async () => {
		const getApiKey = vi.fn(async (_model: Model) => "test-image-key");
		const getApiKeyForProvider = vi.fn(async () => "test-image-key");
		const requests: Array<{ url: string; model: string }> = [];
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			requests.push({ url: input.toString(), model: JSON.parse(String(init?.body)).model });
			return new Response(JSON.stringify({ error: { message: "Image provider unavailable" } }), {
				status: 503,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;
		const ctx = makeOpenRouterCtx();
		ctx.modelRegistry = makeMockRegistry({ getApiKey, getApiKeyForProvider }, [OPENROUTER_MODEL, OPENAI_MODEL]);
		ctx.settings = makeMockSettings(["openrouter/google/gemini-3-pro-image-preview", "openai/gpt-5.5"]);

		await expect(imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx)).rejects.toThrow(
			"OpenRouter image request failed (503): Image provider unavailable",
		);
		expect(requests).toEqual([{ url: "https://openrouter.ai/api/v1/chat/completions", model: OPENROUTER_MODEL.id }]);
		expect(getApiKey).toHaveBeenCalledTimes(1);
		expect(getApiKey.mock.calls[0]?.[0]).toBe(OPENROUTER_MODEL);
		expect(getApiKeyForProvider).not.toHaveBeenCalled();
	});

	it("fails closed when the tool context has no session settings", async () => {
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry({}, [OPENAI_MODEL]),
			model: OPENAI_MODEL,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		await expect(imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx)).rejects.toThrow(
			"Image generation requires session settings to resolve the image model role.",
		);
	});

	it("returns no tools when no image role is set", async () => {
		const modelRegistry = makeMockRegistry({}, [OPENAI_MODEL]);
		const settings = makeMockSettings(undefined);
		const tools = await getImageGenToolsWithRegistry(modelRegistry, settings);
		expect(tools).toHaveLength(0);
	});

	it("resolves the image role model through the supplied session credential scope", async () => {
		const getAvailable = vi.fn((sessionId?: string) =>
			sessionId === "image-credential-scope" ? [OPENAI_MODEL] : [],
		);
		const modelRegistry = makeMockRegistry({ getAvailable } as Partial<ModelRegistry>, []);
		const settings = makeMockSettings("openai/gpt-5.5");
		const tools = await getImageGenToolsWithRegistry(modelRegistry, settings, {
			sessionId: "logical-session",
			credentialSessionId: "image-credential-scope",
		});
		expect(tools).toHaveLength(1);
		expect(getAvailable).toHaveBeenCalledWith("image-credential-scope");
	});

	it("errors at execute time when no image role model is set", async () => {
		const ctx: CustomToolContext = {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry: makeMockRegistry({}, [OPENAI_MODEL]),
			model: OPENAI_MODEL,
			settings: makeMockSettings(undefined),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		await expect(imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx)).rejects.toThrow(
			/No image model configured/,
		);
	});
});

describe("imageGenTool persisted-auth tool boundary", () => {
	function persistedRegistry(extra: Partial<ModelRegistry>, models: Model[]): ModelRegistry {
		return makeMockRegistry(
			{
				authStorage: { persistedCredentialsRequired: true } as unknown as ModelRegistry["authStorage"],
				...extra,
			},
			models,
		);
	}

	function toolContext(modelRegistry: ModelRegistry, imageRole: string, model: Model): CustomToolContext {
		return {
			sessionManager: {
				getCwd: () => "/tmp",
				getSessionId: () => "test-session",
			} as unknown as ReadonlySessionManager,
			modelRegistry,
			model,
			settings: makeMockSettings(imageRole),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
	}

	it("refuses an Alibaba image role when only an ambient env key exists", async () => {
		Bun.env.ALIBABA_TOKEN_PLAN_API_KEY = "ambient-alibaba-secret";
		const fetchSpy = vi.fn();
		global.fetch = fetchSpy as unknown as typeof fetch;
		const getApiKeyForProvider = vi.fn(async () => {
			throw new Error("Hosted children require persisted auth login without runtime keys.");
		});
		const ctx = toolContext(
			persistedRegistry({ getApiKeyForProvider }, [ALIBABA_MODEL]),
			"alibaba-token-plan/wan2.7-image",
			ALIBABA_MODEL,
		);

		await expect(imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx)).rejects.toThrow(
			"Hosted children require persisted auth login",
		);
		expect(getApiKeyForProvider).toHaveBeenCalledWith("alibaba-token-plan", "test-session");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("does not fall back to environment keys for OpenRouter or Google image roles", async () => {
		Bun.env.OPENROUTER_API_KEY = "ambient-openrouter-secret";
		Bun.env.GEMINI_API_KEY = "ambient-gemini-secret";
		Bun.env.GOOGLE_API_KEY = "ambient-google-secret";
		const fetchSpy = vi.fn();
		global.fetch = fetchSpy as unknown as typeof fetch;
		const getApiKey = vi.fn(async () => undefined);
		for (const [model, role] of [
			[OPENROUTER_MODEL, "openrouter/google/gemini-3-pro-image-preview"],
			[GOOGLE_MODEL, "google/gemini-3-pro-image-preview"],
		] as const) {
			const ctx = toolContext(persistedRegistry({ getApiKey }, [model]), role, model);
			await expect(imageGenTool.execute("call-1", { subject: "a cat" }, undefined, ctx)).rejects.toThrow(
				/No image model configured/,
			);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("generate_image input paths", () => {
	it("rejects input images before resolving them when images.blockImages is enabled", async () => {
		const getApiKey = vi.fn(async () => "test-image-key");
		const getApiKeyForProvider = vi.fn(async () => "test-image-key");
		const fetchSpy = vi.fn();
		global.fetch = fetchSpy as unknown as typeof fetch;
		const ctx = makeOpenRouterCtx();
		ctx.modelRegistry = makeMockRegistry({ getApiKey, getApiKeyForProvider }, [OPENROUTER_MODEL]);
		ctx.settings = makeMockSettings("openrouter/google/gemini-3-pro-image-preview", { blockImages: true });

		await expect(
			imageGenTool.execute(
				"call-blocked-input",
				{ subject: "a cat", input: [{ path: "/definitely/does-not-exist.png" }] },
				undefined,
				ctx,
			),
		).rejects.toThrow(/images\.blockImages/);
		expect(getApiKey).not.toHaveBeenCalled();
		expect(getApiKeyForProvider).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("rejects input images when images.blockImages is enabled during credential lookup", async () => {
		const settingsState = { blockImages: false };
		const credentialLookupStarted = Promise.withResolvers<void>();
		const credentialLookupReleased = Promise.withResolvers<string>();
		const getApiKey = async () => {
			credentialLookupStarted.resolve();
			return credentialLookupReleased.promise;
		};
		const getApiKeyForProvider = async () => {
			credentialLookupStarted.resolve();
			return credentialLookupReleased.promise;
		};
		const fetchSpy = vi.fn();
		global.fetch = fetchSpy as unknown as typeof fetch;
		const ctx = makeOpenRouterCtx();
		ctx.modelRegistry = makeMockRegistry({ getApiKey, getApiKeyForProvider }, [OPENROUTER_MODEL]);
		ctx.settings = {
			getModelRole: (role: string) =>
				role === "image" ? "openrouter/google/gemini-3-pro-image-preview" : undefined,
			get: (key: string) => (key === "images.blockImages" ? settingsState.blockImages : undefined),
		} as unknown as Settings;

		let executionError: unknown;
		const execution = imageGenTool
			.execute(
				"call-late-block",
				{
					subject: "a cat",
					input: [{ data: Buffer.from("inline-png").toString("base64"), mime_type: "image/png" }],
				},
				undefined,
				ctx,
			)
			.then(
				() => undefined,
				error => {
					executionError = error;
					return undefined;
				},
			);
		const lookupStarted = await Promise.race([
			credentialLookupStarted.promise.then(() => true),
			Bun.sleep(1_000).then(() => false),
		]);
		settingsState.blockImages = true;
		credentialLookupReleased.resolve("test-image-key");
		await execution;
		expect(lookupStarted).toBe(true);
		expect(String(executionError)).toMatch(/images\.blockImages/);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("allows text-only generation when images.blockImages is enabled", async () => {
		const encoded = Buffer.from("inline-png").toString("base64");
		mockOpenRouterResponse(`data:image/png;base64,${encoded}`);
		const ctx = makeOpenRouterCtx();
		ctx.settings = makeMockSettings("openrouter/google/gemini-3-pro-image-preview", { blockImages: true });

		const result = await imageGenTool.execute("call-text-only", { subject: "a cat" }, undefined, ctx);
		generatedImagePaths.push(...(result.details?.imagePaths ?? []));
		expect(result.details?.provider).toBe("openrouter");
	});

	it.skipIf(process.platform === "win32")("refuses a FIFO input path instead of blocking", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "image-gen-special-"));
		const fifo = path.join(dir, "input.png");
		try {
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			const work = imageGenTool
				.execute("call-fifo", { subject: "a cat", input: [{ path: fifo }] }, undefined, makeOpenRouterCtx())
				.then(
					() => "OK" as const,
					(error: unknown) => error,
				);
			const outcome = await Promise.race([work, Bun.sleep(1_500).then(() => "HUNG" as const)]);
			if (outcome === "HUNG") {
				// Release the blocked reader so the test process can exit.
				try {
					nodeFs.closeSync(nodeFs.openSync(fifo, nodeFs.constants.O_WRONLY | nodeFs.constants.O_NONBLOCK));
				} catch {}
				await work;
			}
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
