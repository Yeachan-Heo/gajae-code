import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	DecisionClient,
	type DecisionClientOptions,
	type DecisionCredentialStore,
	type DecisionErrorCode,
	type DecisionEvidence,
	type DecisionRequest,
	type DecisionResult,
} from "../src/decision-client";
import { listEnvApiKeyNames } from "../src/stream";

interface FakeRequest {
	readonly path: string;
	readonly headers: Headers;
	readonly bodyText: string;
	readonly body: Record<string, unknown> | undefined;
}

interface OpenAIBatchSummary {
	readonly requests: Array<{ url: string; count: number; names: string[]; types: string[] }>;
	readonly ok: boolean;
	readonly model?: string;
	readonly usage?: Record<string, number>;
	readonly names: string[];
	readonly probabilities: Array<number | null>;
}

function startFakeServer(handler: (request: FakeRequest, index: number) => Response | Promise<Response>) {
	const requests: FakeRequest[] = [];
	let count = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const bodyText = await request.text();
			let body: Record<string, unknown> | undefined;
			try {
				const parsed: unknown = JSON.parse(bodyText);
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
					body = parsed as Record<string, unknown>;
			} catch {
				/* non-JSON request bodies are still recorded */
			}
			const record: FakeRequest = { path: new URL(request.url).pathname, headers: request.headers, bodyText, body };
			requests.push(record);
			return handler(record, count++);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		requests,
		stop: () => server.stop(true),
	};
}

async function withFakeServer<T>(
	handler: (request: FakeRequest, index: number) => Response | Promise<Response>,
	run: (server: { url: string; requests: FakeRequest[]; stop: () => void }) => Promise<T>,
): Promise<T> {
	const server = startFakeServer(handler);
	try {
		return await run(server);
	} finally {
		server.stop();
	}
}

const jsonResponse = (value: unknown): Response =>
	new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

const predicateQuestion = { type: "predicate" as const, name: "is_urgent", instructions: "Is this urgent?" };

const openAIRequest: DecisionRequest = {
	evidence: "The export button crashes in Safari.",
	questions: [
		predicateQuestion,
		{
			type: "choice",
			name: "department",
			instructions: "Which department should handle this?",
			choices: [
				{ value: "billing", description: "Payments and invoices." },
				{ value: "technical", description: "Product failures." },
			],
		},
		{
			type: "choice",
			name: "is_bug",
			instructions: "Is this a bug?",
			choices: [
				{ value: true, description: "Yes." },
				{ value: false, description: "No." },
			],
		},
		{
			type: "score",
			name: "severity",
			instructions: "How severe is this?",
			levels: ["low", { label: "medium", description: "Feature degraded." }, "high"],
		},
	],
};

const typeSafeRequest: DecisionRequest = {
	evidence: "Our API integration returns 500 errors.",
	questions: [
		predicateQuestion,
		{
			type: "choice",
			name: "department",
			instructions: "Which team should handle this?",
			choices: [{ value: "billing", description: "Payments and invoices." }, { value: "technical" }],
		},
		{
			type: "score",
			name: "severity",
			instructions: "How severe is this?",
			levels: ["low", { label: "medium", description: "Feature degraded." }, "high"],
		},
	],
};

describe("decision client", () => {
	test("OpenAI Decisions sends the expected request and normalizes every answer type", async () => {
		let captured: FakeRequest | undefined;
		let capturedBodyText = "";
		const result = await withFakeServer(
			request => {
				captured = request;
				capturedBodyText = request.bodyText;
				return jsonResponse({
					model: "gpt-6-luna",
					answers: [
						{ type: "predicate", name: "is_urgent", probability: 0.9 },
						{
							type: "choice",
							name: "department",
							choice: "technical",
							confidence: 0.8,
							probabilities: [
								{ value: "billing", probability: 0.2 },
								{ value: "technical", probability: 0.8 },
							],
						},
						{
							type: "choice",
							name: "is_bug",
							choice: true,
							confidence: 0.95,
							probabilities: [
								{ value: true, probability: 0.95 },
								{ value: false, probability: 0.05 },
							],
						},
						{
							type: "score",
							name: "severity",
							score: 1.5,
							confidence: 0.7,
							probabilities: [
								{ value: 0, label: "low", probability: 0.1 },
								{ value: 1, label: "medium", probability: 0.3 },
								{ value: 2, label: "high", probability: 0.6 },
							],
						},
						{ type: "refusal", name: "refused" },
					],
					usage: {
						input_tokens: 11,
						output_tokens: 3,
						total_tokens: 14,
						input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
					},
				});
			},
			async server => {
				const client = new DecisionClient({
					backend: "openai",
					apiKey: "openai-test-key",
					baseUrl: `${server.url}/v1`,
				});
				const request: DecisionRequest = {
					...openAIRequest,
					questions: [
						...openAIRequest.questions,
						{ type: "predicate", name: "refused", instructions: "Will it refuse?" },
					],
				};
				return { result: await client.decide(request), server };
			},
		);
		expect(captured?.path).toBe("/v1/decisions");
		expect(captured?.headers.get("authorization")).toBe("Bearer openai-test-key");
		expect(captured?.body).toMatchObject({
			model: "gpt-6-luna",
			input: openAIRequest.evidence,
		});
		const sentQuestions = captured?.body?.questions as Array<Record<string, unknown>>;
		expect(sentQuestions).toHaveLength(5);
		expect(sentQuestions[1]).toEqual({
			type: "choice",
			name: "department",
			instructions: "Which department should handle this?",
			choices: [
				{ value: "billing", description: "Payments and invoices." },
				{ value: "technical", description: "Product failures." },
			],
		});
		expect(sentQuestions[3]).toEqual({
			type: "score",
			name: "severity",
			instructions: "How severe is this?",
			levels: [{ label: "low" }, { label: "medium", description: "Feature degraded." }, { label: "high" }],
		});
		expect(capturedBodyText).not.toContain("openai-test-key");
		expect(result.result).toEqual({
			ok: true,
			answers: [
				{ type: "predicate", name: "is_urgent", probability: 0.9 },
				{
					type: "choice",
					name: "department",
					choice: "technical",
					confidence: 0.8,
					probabilities: [
						{ value: "billing", probability: 0.2 },
						{ value: "technical", probability: 0.8 },
					],
				},
				{
					type: "choice",
					name: "is_bug",
					choice: true,
					confidence: 0.95,
					probabilities: [
						{ value: true, probability: 0.95 },
						{ value: false, probability: 0.05 },
					],
				},
				{
					type: "score",
					name: "severity",
					score: 1.5,
					confidence: 0.7,
					probabilities: [
						{ value: 0, label: "low", probability: 0.1 },
						{ value: 1, label: "medium", probability: 0.3 },
						{ value: 2, label: "high", probability: 0.6 },
					],
				},
				{ type: "refusal", name: "refused" },
			],
			usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14, cachedInputTokens: 4 },
			model: "gpt-6-luna",
		});
	});

	test("TypeSafe System One maps predicate to noul and normalizes choice and score", async () => {
		let captured: FakeRequest | undefined;
		const result = await withFakeServer(
			request => {
				captured = request;
				return jsonResponse({
					model: "jev-1.14.0",
					answers: {
						is_urgent: { type: "noul", noul: 0.92 },
						department: {
							type: "choice",
							choice: "technical",
							confidence: 0.75,
							probabilities: { billing: 0.25, technical: 0.75 },
						},
						severity: {
							type: "score",
							score: 1.4,
							confidence: 0.6,
							legend: { "0": "low", "1": { label: "medium", description: "Feature degraded." }, "2": "high" },
							probabilities: { "0": 0.1, "1": 0.4, "2": 0.5 },
						},
					},
					usage: { input_tokens: 20, output_tokens: 5 },
				});
			},
			async server => {
				const client = new DecisionClient({
					backend: "typesafe",
					apiKey: "typesafe-test-key",
					baseUrl: server.url,
				});
				return { result: await client.decide(typeSafeRequest), server };
			},
		);
		expect(captured?.path).toBe("/v1/systemone");
		expect(captured?.headers.get("authorization")).toBe("Bearer typesafe-test-key");
		expect(captured?.body).toMatchObject({
			model: "jev-latest",
			state: typeSafeRequest.evidence,
			questions: {
				is_urgent: { type: "noul", instructions: "Is this urgent?" },
				department: {
					type: "choice",
					instructions: "Which team should handle this?",
					criteria: { billing: "Payments and invoices.", technical: null },
				},
				severity: {
					type: "score",
					instructions: "How severe is this?",
					criteria: ["low", { label: "medium", description: "Feature degraded." }, "high"],
				},
			},
		});
		expect(result.result).toEqual({
			ok: true,
			answers: [
				{ type: "predicate", name: "is_urgent", probability: 0.92 },
				{
					type: "choice",
					name: "department",
					choice: "technical",
					confidence: 0.75,
					probabilities: [
						{ value: "billing", probability: 0.25 },
						{ value: "technical", probability: 0.75 },
					],
				},
				{
					type: "score",
					name: "severity",
					score: 1.4,
					confidence: 0.6,
					probabilities: [
						{ value: 0, label: "low", probability: 0.1 },
						{ value: 1, label: "medium", probability: 0.4 },
						{ value: 2, label: "high", probability: 0.5 },
					],
				},
			],
			usage: { inputTokens: 20, outputTokens: 5 },
			model: "jev-1.14.0",
		});
	});

	test("TypeSafe keeps more than 32 questions in one request and preserves order", async () => {
		const questions = Array.from({ length: 40 }, (_, index) => ({
			type: "predicate" as const,
			name: `q_${index}`,
			instructions: `Check ${index}`,
		}));
		const result = await withFakeServer(
			request => {
				const body = request.body as { questions: Record<string, unknown> };
				const answers: Record<string, unknown> = {};
				for (const name of Object.keys(body.questions).reverse()) {
					answers[name] = { type: "noul", noul: Number(name.slice(2)) / 100 };
				}
				return jsonResponse({ model: "jev-latest", answers, usage: { input_tokens: 1, output_tokens: 1 } });
			},
			async server => {
				const client = new DecisionClient({ backend: "typesafe", apiKey: "test-key", baseUrl: server.url });
				const result = await client.decide({ evidence: "evidence", questions });
				return { result, requests: server.requests };
			},
		);
		expect(result.requests.length).toBe(1);
		expect(Object.keys((result.requests[0]?.body?.questions as Record<string, unknown>) ?? {}).length).toBe(40);
		expect(result.result.ok).toBe(true);
		if (result.result.ok) {
			expect(result.result.answers.map(answer => answer.name)).toEqual(questions.map(question => question.name));
			expect(result.result.answers.map(answer => (answer.type === "predicate" ? answer.probability : NaN))).toEqual(
				questions.map((_, index) => index / 100),
			);
		}
	});

	test("OpenAI batches 400 questions in one request and 401 into 400 plus 1, preserving order and usage", async () => {
		const moduleUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/decision-client.ts")).href;
		const script = `
import { DecisionClient } from ${JSON.stringify(moduleUrl)};
const makeQuestions = (count) => Array.from({ length: count }, (_, index) => ({ type: "predicate", name: \`q_\${index}\`, instructions: \`Check \${index}\` }));
const requests = [];
const client = new DecisionClient({
	backend: "openai",
	apiKey: "test-key",
	fetch: async (input, init) => {
		const body = JSON.parse(String(init?.body));
		requests.push({ url: String(input), count: body.questions.length, names: body.questions.map(q => q.name), types: body.questions.map(q => q.type) });
		const reversed = [...body.questions].reverse();
		return Response.json({
			model: "gpt-6-luna",
			answers: reversed.map(q => ({ type: "predicate", name: q.name, probability: Number(q.name.slice(2)) / 401 })),
			usage: { input_tokens: body.questions.length, output_tokens: 1, total_tokens: body.questions.length + 1 },
		});
	},
});
const summarize = async (count) => {
	requests.length = 0;
	const result = await client.decide({ evidence: "shared evidence", questions: makeQuestions(count) });
	return {
		requests: requests.map(r => ({ url: r.url, count: r.count, names: r.names, types: r.types })),
		ok: result.ok,
		model: result.ok ? result.model : undefined,
		usage: result.ok ? result.usage : undefined,
		names: result.ok ? result.answers.map(a => a.name) : [],
		probabilities: result.ok ? result.answers.map(a => (a.type === "predicate" ? a.probability : null)) : [],
	};
};
console.log(JSON.stringify({ fourHundred: await summarize(400), fourHundredOne: await summarize(401) }));
`;
		const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-decision-client-test-"));
		let summary: { readonly fourHundred: OpenAIBatchSummary; readonly fourHundredOne: OpenAIBatchSummary };
		try {
			const child = Bun.spawnSync(["bun", "-e", script], {
				cwd: process.cwd(),
				env: {
					PATH: Bun.env.PATH ?? "",
					HOME: tempHome,
					GJC_CODING_AGENT_DIR: tempHome,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(child.exitCode, child.stderr.toString()).toBe(0);
			summary = JSON.parse(child.stdout.toString()) as typeof summary;
		} finally {
			await fs.rm(tempHome, { recursive: true, force: true });
		}
		const names = (count: number) => Array.from({ length: count }, (_, index) => `q_${index}`);
		expect(summary.fourHundred.requests).toHaveLength(1);
		expect(summary.fourHundred.requests[0]).toMatchObject({
			url: "https://api.openai.com/v1/decisions",
			count: 400,
			types: Array.from({ length: 400 }, () => "predicate"),
		});
		expect(summary.fourHundred.ok).toBe(true);
		expect(summary.fourHundred.names).toEqual(names(400));
		expect(summary.fourHundred.usage).toEqual({ inputTokens: 400, outputTokens: 1, totalTokens: 401 });
		expect(summary.fourHundredOne.requests.map(request => request.count)).toEqual([400, 1]);
		expect(summary.fourHundredOne.requests[0]?.url).toBe("https://api.openai.com/v1/decisions");
		expect(summary.fourHundredOne.requests[0]?.names).toEqual(names(400));
		expect(summary.fourHundredOne.requests[1]?.names).toEqual(["q_400"]);
		expect(summary.fourHundredOne.ok).toBe(true);
		expect(summary.fourHundredOne.names).toEqual(names(401));
		expect(summary.fourHundredOne.probabilities).toEqual(Array.from({ length: 401 }, (_, index) => index / 401));
		expect(summary.fourHundredOne.usage).toEqual({ inputTokens: 401, outputTokens: 2, totalTokens: 403 });
		expect(summary.fourHundredOne.model).toBe("gpt-6-luna");
	});

	test("a failing batch fails the whole call without returning partial answers", async () => {
		const questions = Array.from({ length: 401 }, (_, index) => ({
			type: "predicate" as const,
			name: `q_${index}`,
			instructions: `Check ${index}`,
		}));
		const result = await withFakeServer(
			(request, index) => {
				if (index === 0) {
					const body = request.body as { questions: Array<{ name: string }> };
					return jsonResponse({
						model: "gpt-6-luna",
						answers: body.questions.map(question => ({
							type: "predicate",
							name: question.name,
							probability: 0.5,
						})),
						usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					});
				}
				return new Response("server secret body", { status: 500 });
			},
			async server => {
				const client = new DecisionClient({
					backend: "openai",
					apiKey: "secret-key-value",
					baseUrl: `${server.url}/v1`,
				});
				return client.decide({ evidence: "evidence", questions });
			},
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toEqual({
				code: "http_error",
				message: "The decision backend returned an unsuccessful HTTP status.",
				status: 500,
			});
			expect(result.error.message).not.toContain("secret");
		}
		expect("answers" in result).toBe(false);
	});

	test("timeout aborts a stalled response body", async () => {
		const started = performance.now();
		const result = await withFakeServer(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull() {},
					}),
					{ headers: { "content-type": "application/json" } },
				),
			async server => {
				const client = new DecisionClient({
					backend: "openai",
					apiKey: "test-key",
					baseUrl: `${server.url}/v1`,
					timeoutMs: 30,
				});
				return client.decide({ evidence: "evidence", questions: [predicateQuestion] });
			},
		);
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe("timeout");
		}
	});

	test("an already aborted signal skips credentials and HTTP", async () => {
		let credentialCalls = 0;
		let httpCalls = 0;
		const client = new DecisionClient({
			backend: "typesafe",
			baseUrl: "http://127.0.0.1:1",
			authStorage: {
				async getApiKey() {
					credentialCalls++;
					return "key";
				},
				async captureOAuthCredential(resolve) {
					return { result: await resolve() };
				},
			},
			fetch: async () => {
				httpCalls++;
				return jsonResponse({});
			},
		});
		const result = await client.decide(
			{ evidence: "evidence", questions: [predicateQuestion] },
			{ signal: AbortSignal.abort() },
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("aborted");
		expect(credentialCalls).toBe(0);
		expect(httpCalls).toBe(0);
	});

	test("aborting in flight returns aborted", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const result = await withFakeServer(
			() => {
				started.resolve();
				return new Response(new ReadableStream<Uint8Array>({ pull() {} }), {
					headers: { "content-type": "application/json" },
				});
			},
			async server => {
				const client = new DecisionClient({
					backend: "openai",
					apiKey: "test-key",
					baseUrl: `${server.url}/v1`,
					timeoutMs: 5_000,
				});
				const pending = client.decide(
					{ evidence: "evidence", questions: [predicateQuestion] },
					{ signal: controller.signal },
				);
				await started.promise;
				controller.abort();
				return pending;
			},
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("aborted");
	});

	test("oversized replies are rejected by content length and streaming size", async () => {
		for (const kind of ["length", "stream"] as const) {
			const result = await withFakeServer(
				() => {
					if (kind === "length") return jsonResponse({ padding: "x".repeat(512) });
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(new Uint8Array(512).fill(65));
								controller.close();
							},
						}),
						{ headers: { "content-type": "application/json" } },
					);
				},
				async server => {
					const client = new DecisionClient({
						backend: "openai",
						apiKey: "test-key",
						baseUrl: `${server.url}/v1`,
						maxResponseBytes: 128,
					});
					return client.decide({ evidence: "evidence", questions: [predicateQuestion] });
				},
			);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.code).toBe("response_too_large");
		}
	});

	test("redirects are refused without following them", async () => {
		let targetRequests = 0;
		await withFakeServer(
			() => {
				targetRequests++;
				return jsonResponse({});
			},
			async target => {
				await withFakeServer(
					() =>
						new Response(null, {
							status: 302,
							headers: { location: `${target.url}/v1/decisions` },
						}),
					async redirect => {
						const client = new DecisionClient({
							backend: "openai",
							apiKey: "test-key",
							baseUrl: `${redirect.url}/v1`,
						});
						const result = await client.decide({ evidence: "evidence", questions: [predicateQuestion] });
						expect(result.ok).toBe(false);
						if (!result.ok) expect(result.error.code).toBe("redirect_refused");
					},
				);
			},
		);
		expect(targetRequests).toBe(0);
		const wrapped = await new DecisionClient({
			backend: "openai",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1/v1",
			fetch: async () => {
				throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
			},
		}).decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(wrapped.ok).toBe(false);
		if (!wrapped.ok) expect(wrapped.error.code).toBe("redirect_refused");
	});

	test("strict validation rejects malformed replies with typed errors", async () => {
		const openAIQuestion = openAIRequest.questions[0]!;
		const choiceQuestion = openAIRequest.questions[1]!;
		const scoreQuestion = openAIRequest.questions[3]!;
		const openAiCases: Array<{
			label: string;
			response: () => Response;
			code: DecisionErrorCode;
			questions?: DecisionRequest["questions"];
		}> = [
			{ label: "invalid JSON", response: () => new Response("not json"), code: "invalid_json" },
			{
				label: "missing model",
				response: () =>
					jsonResponse({
						answers: [{ type: "predicate", name: "is_urgent", probability: 0.5 }],
						usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					}),
				code: "invalid_response",
			},
			{
				label: "missing usage",
				response: () =>
					jsonResponse({
						model: "gpt-6-luna",
						answers: [{ type: "predicate", name: "is_urgent", probability: 0.5 }],
					}),
				code: "invalid_response",
			},
			{ label: "missing answer", response: () => jsonResponse({ answers: [] }), code: "missing_answer" },
			{
				label: "duplicate answer",
				response: () =>
					jsonResponse({
						answers: [
							{ type: "predicate", name: "is_urgent", probability: 0.5 },
							{ type: "predicate", name: "is_urgent", probability: 0.4 },
						],
					}),
				code: "duplicate_answer",
			},
			{
				label: "unknown answer",
				response: () => jsonResponse({ answers: [{ type: "predicate", name: "other", probability: 0.5 }] }),
				code: "unknown_answer",
			},
			{
				label: "probability above one",
				response: () => jsonResponse({ answers: [{ type: "predicate", name: "is_urgent", probability: 1.2 }] }),
				code: "invalid_probability",
			},
			{
				label: "probability wrong type",
				response: () => jsonResponse({ answers: [{ type: "predicate", name: "is_urgent", probability: "0.5" }] }),
				code: "invalid_response",
			},
			{
				label: "answer type mismatch",
				response: () => jsonResponse({ answers: [{ type: "choice", name: "is_urgent", choice: "yes" }] }),
				code: "invalid_response",
			},
			{
				label: "choice not in options",
				response: () =>
					jsonResponse({
						answers: [
							{
								type: "choice",
								name: "department",
								choice: "unknown",
								confidence: 0.5,
								probabilities: [
									{ value: "billing", probability: 0.5 },
									{ value: "technical", probability: 0.5 },
								],
							},
						],
					}),
				questions: [choiceQuestion],
				code: "invalid_response",
			},
			{
				label: "choice probability out of range",
				response: () =>
					jsonResponse({
						answers: [
							{
								type: "choice",
								name: "department",
								choice: "billing",
								confidence: 0.5,
								probabilities: [
									{ value: "billing", probability: 1.5 },
									{ value: "technical", probability: 0.5 },
								],
							},
						],
					}),
				questions: [choiceQuestion],
				code: "invalid_probability",
			},
			{
				label: "score wrong label",
				response: () =>
					jsonResponse({
						answers: [
							{
								type: "score",
								name: "severity",
								score: 1,
								confidence: 0.5,
								probabilities: [
									{ value: 0, label: "low", probability: 0.2 },
									{ value: 1, label: "wrong", probability: 0.3 },
									{ value: 2, label: "high", probability: 0.5 },
								],
							},
						],
					}),
				questions: [scoreQuestion],
				code: "invalid_response",
			},
			{
				label: "score outside levels",
				response: () =>
					jsonResponse({
						answers: [
							{
								type: "score",
								name: "severity",
								score: 9,
								confidence: 0.5,
								probabilities: [
									{ value: 0, label: "low", probability: 0.2 },
									{ value: 1, label: "medium", probability: 0.3 },
									{ value: 2, label: "high", probability: 0.5 },
								],
							},
						],
					}),
				questions: [scoreQuestion],
				code: "invalid_response",
			},
			{
				label: "malformed usage",
				response: () =>
					jsonResponse({
						answers: [{ type: "predicate", name: "is_urgent", probability: 0.5 }],
						usage: { input_tokens: -1, output_tokens: 1 },
					}),
				code: "invalid_response",
			},
		];
		for (const entry of openAiCases) {
			const result = await decideWithStaticResponse("openai", entry.response, {
				evidence: "evidence",
				questions: entry.questions ?? [openAIQuestion],
			});
			expect(result.ok, entry.label).toBe(false);
			if (!result.ok) expect(result.error.code, entry.label).toBe(entry.code);
		}
		const typeSafeCases: Array<{
			label: string;
			response: () => Response;
			code: DecisionErrorCode;
			questions?: DecisionRequest["questions"];
		}> = [
			{
				label: "missing TypeSafe answer",
				response: () => jsonResponse({ answers: {} }),
				code: "missing_answer",
			},
			{
				label: "unknown TypeSafe answer",
				response: () => jsonResponse({ answers: { extra: { type: "noul", noul: 0.5 } } }),
				code: "unknown_answer",
			},
			{
				label: "duplicate TypeSafe answer key",
				response: () =>
					new Response(
						'{"model":"jev-latest","answers":{"is_urgent":{"type":"noul","noul":0.5},"is_urgent":{"type":"noul","noul":0.6}}}',
						{ headers: { "content-type": "application/json" } },
					),
				code: "invalid_response",
			},
			{
				label: "refusal is not supported by TypeSafe",
				response: () => jsonResponse({ answers: { is_urgent: { type: "refusal", noul: null } } }),
				code: "invalid_response",
			},
			{
				label: "noul probability out of range",
				response: () => jsonResponse({ answers: { is_urgent: { type: "noul", noul: -0.1 } } }),
				code: "invalid_probability",
			},
			{
				label: "missing TypeSafe model and usage",
				response: () => jsonResponse({ answers: { is_urgent: { type: "noul", noul: 0.5 } } }),
				code: "invalid_response",
			},
			{
				label: "TypeSafe score legend mismatch",
				response: () =>
					jsonResponse({
						model: "jev-latest",
						usage: { input_tokens: 1, output_tokens: 1 },
						answers: {
							severity: {
								type: "score",
								score: 1,
								confidence: 0.5,
								legend: {
									"0": "wrong",
									"1": { label: "medium", description: "Feature degraded." },
									"2": "high",
								},
								probabilities: { "0": 0.2, "1": 0.3, "2": 0.5 },
							},
						},
					}),
				questions: [typeSafeRequest.questions[2]!],
				code: "invalid_response",
			},
		];
		for (const entry of typeSafeCases) {
			const result = await decideWithStaticResponse("typesafe", entry.response, {
				evidence: "evidence",
				questions: entry.questions ?? [predicateQuestion],
			});
			expect(result.ok, entry.label).toBe(false);
			if (!result.ok) expect(result.error.code, entry.label).toBe(entry.code);
		}
	});

	test("unsupported questions fail explicitly without a request", async () => {
		let requests = 0;
		for (const backend of ["typesafe", "opengateway"] as const) {
			const client = new DecisionClient({
				backend,
				apiKey: "test-key",
				baseUrl: "http://127.0.0.1:1",
				fetch: async () => {
					requests++;
					return jsonResponse({});
				},
			});
			const booleanChoice = await client.decide({
				evidence: "evidence",
				questions: [
					{
						type: "choice",
						name: "flag",
						instructions: "Flag?",
						choices: [{ value: true }, { value: false }],
					},
				],
			});
			expect(booleanChoice.ok, backend).toBe(false);
			if (!booleanChoice.ok) expect(booleanChoice.error.code, backend).toBe("unsupported_question");
			const unknownType = await client.decide({
				evidence: "evidence",
				questions: [{ type: "box" as unknown as "predicate", name: "box", instructions: "Where?" }],
			});
			expect(unknownType.ok, backend).toBe(false);
			if (!unknownType.ok) expect(unknownType.error.code, backend).toBe("unsupported_question");
		}
		expect(requests).toBe(0);
	});

	test("redaction runs on every outbound caller string before sending and maps answers back", async () => {
		let captured: FakeRequest | undefined;
		const result = await withFakeServer(
			request => {
				captured = request;
				const body = request.body as {
					questions: Array<{
						name: string;
						choices?: Array<{ value: string }>;
						levels?: Array<{ label: string }>;
					}>;
				};
				const [predicate, choice, score] = body.questions;
				return jsonResponse({
					model: "gpt-[masked]",
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					answers: [
						{ type: "predicate", name: predicate!.name, probability: 0.5 },
						{
							type: "choice",
							name: choice!.name,
							choice: choice!.choices![0]!.value,
							confidence: 0.9,
							probabilities: choice!.choices!.map((option, index) => ({
								value: option.value,
								probability: index === 0 ? 0.9 : 0.1,
							})),
						},
						{
							type: "score",
							name: score!.name,
							score: 0.5,
							confidence: 0.5,
							probabilities: score!.levels!.map((level, index) => ({
								value: index,
								label: level.label,
								probability: 0.5,
							})),
						},
					],
				});
			},
			async server => {
				const client = new DecisionClient({
					backend: "openai",
					apiKey: "test-key",
					baseUrl: `${server.url}/v1`,
					model: "gpt-SECRET",
					redact: text => text.replaceAll("SECRET", "[masked]"),
				});
				return client.decide({
					evidence: "evidence SECRET",
					questions: [
						{ type: "predicate", name: "p_SECRET", instructions: "Does SECRET apply?" },
						{
							type: "choice",
							name: "c",
							instructions: "Pick SECRET",
							choices: [{ value: "yes_SECRET", description: "SECRET option" }, { value: "no" }],
						},
						{
							type: "score",
							name: "s",
							instructions: "Rate SECRET",
							levels: ["low SECRET", { label: "high", description: "SECRET level" }],
						},
					],
				});
			},
		);
		expect(captured?.bodyText).not.toContain("SECRET");
		expect(captured?.body).toMatchObject({
			model: "gpt-[masked]",
			input: "evidence [masked]",
			questions: [
				{ name: "p_[masked]", instructions: "Does [masked] apply?" },
				{
					name: "c",
					choices: [{ value: "yes_[masked]", description: "[masked] option" }, { value: "no" }],
				},
				{
					name: "s",
					levels: [{ label: "low [masked]" }, { label: "high", description: "[masked] level" }],
				},
			],
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.model).toBe("gpt-[masked]");
			expect(result.answers.map(answer => answer.name)).toEqual(["p_SECRET", "c", "s"]);
			expect(result.answers[1]).toMatchObject({
				type: "choice",
				choice: "yes_SECRET",
				probabilities: [
					{ value: "yes_SECRET", probability: 0.9 },
					{ value: "no", probability: 0.1 },
				],
			});
			expect(result.answers[2]).toMatchObject({
				type: "score",
				probabilities: [
					{ value: 0, label: "low SECRET", probability: 0.5 },
					{ value: 1, label: "high", probability: 0.5 },
				],
			});
		}
	});

	test("System One backends redact custom model, names, choices and levels and map answers back", async () => {
		for (const backend of ["typesafe", "opengateway"] as const) {
			let captured: FakeRequest | undefined;
			const expectedCriteria =
				backend === "typesafe"
					? ["low [masked]", { label: "high_[masked]", description: "[masked] level" }]
					: ["low [masked]", "high_[masked]: [masked] level"];
			const result = await withFakeServer(
				request => {
					captured = request;
					const body = request.body as {
						questions: Record<
							string,
							{
								type: string;
								criteria?:
									| Record<string, string | null>
									| Array<string | { label: string; description?: string }>;
							}
						>;
					};
					const scoreCriteria = body.questions["s_[masked]"]?.criteria as Array<
						string | { label: string; description?: string }
					>;
					return jsonResponse({
						model: "model-[masked]",
						usage:
							backend === "typesafe"
								? { input_tokens: 1, output_tokens: 1 }
								: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
						answers: {
							"p_[masked]": { type: "noul", noul: 0.5 },
							"c_[masked]": {
								type: "choice",
								choice: "yes_[masked]",
								confidence: 0.9,
								probabilities: { "yes_[masked]": 0.9, no: 0.1 },
							},
							"s_[masked]": {
								type: "score",
								score: 0.5,
								confidence: 0.5,
								legend: { "0": scoreCriteria[0], "1": scoreCriteria[1] },
								probabilities: { "0": 0.5, "1": 0.5 },
							},
						},
					});
				},
				async server => {
					const client = new DecisionClient({
						backend,
						apiKey: "test-key",
						baseUrl: backend === "typesafe" ? server.url : `${server.url}/v1`,
						model: "model-SECRET",
						redact: text => text.replaceAll("SECRET", "[masked]"),
					});
					return client.decide({
						evidence: "evidence SECRET",
						questions: [
							{ type: "predicate", name: "p_SECRET", instructions: "Does SECRET apply?" },
							{
								type: "choice",
								name: "c_SECRET",
								instructions: "Pick SECRET",
								choices: [{ value: "yes_SECRET", description: "SECRET option" }, { value: "no" }],
							},
							{
								type: "score",
								name: "s_SECRET",
								instructions: "Rate SECRET",
								levels: ["low SECRET", { label: "high_SECRET", description: "SECRET level" }],
							},
						],
					});
				},
			);
			expect(captured?.bodyText, backend).not.toContain("SECRET");
			expect(captured?.body, backend).toMatchObject({
				model: "model-[masked]",
				state: "evidence [masked]",
				questions: {
					"p_[masked]": { type: "noul", instructions: "Does [masked] apply?" },
					"c_[masked]": {
						type: "choice",
						instructions: "Pick [masked]",
						criteria: { "yes_[masked]": "[masked] option", no: null },
					},
					"s_[masked]": {
						type: "score",
						instructions: "Rate [masked]",
						criteria: expectedCriteria,
					},
				},
			});
			expect(result.ok, backend).toBe(true);
			if (result.ok) {
				expect(result.model).toBe("model-[masked]");
				expect(result.answers.map(answer => answer.name)).toEqual(["p_SECRET", "c_SECRET", "s_SECRET"]);
				expect(result.answers[1]).toMatchObject({
					type: "choice",
					choice: "yes_SECRET",
					probabilities: [
						{ value: "yes_SECRET", probability: 0.9 },
						{ value: "no", probability: 0.1 },
					],
				});
				expect(result.answers[2]).toMatchObject({
					type: "score",
					probabilities: [
						{ value: 0, label: "low SECRET", probability: 0.5 },
						{ value: 1, label: "high_SECRET", probability: 0.5 },
					],
				});
			}
		}
	});

	test("redaction failures and collisions stop before any request", async () => {
		let requests = 0;
		const options: DecisionClientOptions = {
			backend: "openai",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => {
				requests++;
				return jsonResponse({});
			},
		};
		const throws = new DecisionClient({
			...options,
			redact: () => {
				throw new Error("secret failure");
			},
		});
		const failed = await throws.decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(failed.ok).toBe(false);
		if (!failed.ok) {
			expect(failed.error.code).toBe("redaction_failed");
			expect(failed.error.message).not.toContain("secret");
		}
		const collides = new DecisionClient({ ...options, redact: () => "same" });
		const collision = await collides.decide({
			evidence: "evidence",
			questions: [
				{
					type: "choice",
					name: "choice",
					instructions: "Pick",
					choices: [{ value: "a" }, { value: "b" }],
				},
			],
		});
		expect(collision.ok).toBe(false);
		if (!collision.ok) expect(collision.error.code).toBe("redaction_failed");
		const blanked = new DecisionClient({ ...options, redact: () => "  " });
		const blankResult = await blanked.decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(blankResult.ok).toBe(false);
		if (!blankResult.ok) expect(blankResult.error.code).toBe("redaction_failed");
		expect(requests).toBe(0);
	});

	test("credentials reuse an AuthStorage-shaped store and reject OAuth", async () => {
		expect(listEnvApiKeyNames("typesafe")).toEqual([]);
		for (const backend of ["openai", "typesafe", "opengateway"] as const) {
			const lookups: Array<{ provider: string; sessionId: string | undefined; baseUrl: string | undefined }> = [];
			let expectedBaseUrl = "";
			await withFakeServer(
				request => {
					expect(request.headers.get("authorization")).toBe("Bearer stored-key");
					const answers =
						backend === "openai"
							? [{ type: "predicate", name: "is_urgent", probability: 0.5 }]
							: { is_urgent: { type: "noul", noul: 0.5 } };
					if (backend === "openai") {
						return jsonResponse({
							model: "gpt-6-luna",
							answers,
							usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
						});
					}
					return jsonResponse(
						backend === "opengateway"
							? {
									model: "sionic-ai/decider-4b",
									answers,
									usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
								}
							: { model: "jev-latest", answers, usage: { input_tokens: 1, output_tokens: 1 } },
					);
				},
				async server => {
					const baseUrl = backend === "typesafe" ? server.url : `${server.url}/v1`;
					expectedBaseUrl = baseUrl;
					const client = new DecisionClient({
						backend,
						baseUrl,
						credentialSessionId: "session-1",
						authStorage: {
							async getApiKey(provider, sessionId, options) {
								expect(options?.signal).toBeInstanceOf(AbortSignal);
								lookups.push({ provider, sessionId, baseUrl: options?.baseUrl });
								return "stored-key";
							},
							async captureOAuthCredential(resolve) {
								return { result: await resolve() };
							},
						},
					});
					const result = await client.decide({ evidence: "evidence", questions: [predicateQuestion] });
					expect(result.ok).toBe(true);
				},
			);
			expect(lookups).toEqual([
				{
					provider: backend,
					sessionId: "session-1",
					baseUrl: expectedBaseUrl,
				},
			]);
			expect(lookups[0]?.baseUrl).toContain("127.0.0.1");
		}
		let oauthRequests = 0;
		for (const backend of ["openai", "typesafe", "opengateway"] as const) {
			const oauthClient = new DecisionClient({
				backend,
				baseUrl: "http://127.0.0.1:1",
				authStorage: {
					async getApiKey() {
						return "oauth-access-token";
					},
					async captureOAuthCredential(resolve) {
						return { result: await resolve(), credential: { provider: backend } };
					},
				},
				fetch: async () => {
					oauthRequests++;
					return jsonResponse({});
				},
			});
			const oauthResult = await oauthClient.decide({ evidence: "evidence", questions: [predicateQuestion] });
			expect(oauthResult.ok, backend).toBe(false);
			if (!oauthResult.ok) expect(oauthResult.error.code, backend).toBe("unsupported_credential");
		}
		expect(oauthRequests).toBe(0);
		let missingRequests = 0;
		const missingClient = new DecisionClient({
			backend: "openai",
			baseUrl: "http://127.0.0.1:1",
			authStorage: {
				async getApiKey() {
					return undefined;
				},
				async captureOAuthCredential(resolve) {
					return { result: await resolve() };
				},
			},
			fetch: async () => {
				missingRequests++;
				return jsonResponse({});
			},
		});
		const missingResult = await missingClient.decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(missingResult.ok).toBe(false);
		if (!missingResult.ok) expect(missingResult.error.code).toBe("credential_unavailable");
		expect(missingRequests).toBe(0);
	});

	test("invalid configuration and requests fail before any request", async () => {
		let requests = 0;
		const fetchFn = async () => {
			requests++;
			return jsonResponse({});
		};
		const badConfig = await new DecisionClient({
			backend: "openai",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1/v1",
			timeoutMs: 0,
			fetch: fetchFn,
		}).decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(badConfig.ok).toBe(false);
		if (!badConfig.ok) expect(badConfig.error.code).toBe("invalid_configuration");
		const invalidRequests: DecisionRequest[] = [
			{ evidence: "evidence", questions: [] },
			{
				evidence: "evidence",
				questions: [{ type: "predicate", name: " ", instructions: "blank name" }],
			},
			{
				evidence: "evidence",
				questions: [predicateQuestion, { type: "predicate", name: "is_urgent", instructions: "duplicate name" }],
			},
			{
				evidence: "evidence",
				questions: [
					{
						type: "choice",
						name: "choice",
						instructions: "Pick",
						choices: [{ value: "only-one" }],
					},
				],
			},
			{
				evidence: "evidence",
				questions: [
					{
						type: "score",
						name: "score",
						instructions: "Rate",
						levels: ["only-one"],
					},
				],
			},
		];
		const client = new DecisionClient({
			backend: "openai",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1/v1",
			fetch: fetchFn,
		});
		for (const request of invalidRequests) {
			const result = await client.decide(request);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.code).toBe("invalid_request");
		}
		const gatewayClient = new DecisionClient({
			backend: "opengateway",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1/v1",
			fetch: fetchFn,
		});
		for (const name of [" ", "\t\n"]) {
			const result = await gatewayClient.decide({
				evidence: "evidence",
				questions: [{ type: "predicate", name, instructions: "blank name" }],
			});
			expect(result.ok, JSON.stringify(name)).toBe(false);
			if (!result.ok) expect(result.error.code).toBe("invalid_request");
		}
		expect(requests).toBe(0);
	});

	test("timeout during credential resolution reports timeout", async () => {
		let httpCalls = 0;
		const client = new DecisionClient({
			backend: "openai",
			baseUrl: "http://127.0.0.1:1",
			timeoutMs: 30,
			authStorage: {
				async getApiKey(_provider, _sessionId, options) {
					const deferred = Promise.withResolvers<string | undefined>();
					options?.signal?.addEventListener("abort", () => deferred.resolve(undefined), { once: true });
					return await deferred.promise;
				},
				async captureOAuthCredential(resolve) {
					return { result: await resolve() };
				},
			},
			fetch: async () => {
				httpCalls++;
				return jsonResponse({});
			},
		});
		const result = await client.decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("timeout");
		expect(httpCalls).toBe(0);
	});

	test("authStorage without OAuth capture fails closed", async () => {
		let requests = 0;
		const client = new DecisionClient({
			backend: "openai",
			baseUrl: "http://127.0.0.1:1",
			authStorage: {
				async getApiKey() {
					return "key";
				},
			} as unknown as DecisionCredentialStore,
			fetch: async () => {
				requests++;
				return jsonResponse({});
			},
		});
		const result = await client.decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("invalid_configuration");
		expect(requests).toBe(0);
	});

	test("default TypeSafe endpoint uses the documented URL without network calls", async () => {
		const typeSafeUrls: string[] = [];
		const typeSafe = new DecisionClient({
			backend: "typesafe",
			apiKey: "test-key",
			fetch: async input => {
				typeSafeUrls.push(String(input));
				return jsonResponse({
					model: "jev-latest",
					answers: { is_urgent: { type: "noul", noul: 0.5 } },
					usage: { input_tokens: 1, output_tokens: 1 },
				});
			},
		});
		const typeSafeResult = await typeSafe.decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(typeSafeResult.ok).toBe(true);
		expect(typeSafeUrls).toEqual(["https://api.typesafe.ai/v1/systemone"]);
	});

	test("OpenAI reuses existing environment key and base URL resolution", async () => {
		const moduleUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/decision-client.ts")).href;
		const script = `
import { DecisionClient } from ${JSON.stringify(moduleUrl)};
const seen = [];
const client = new DecisionClient({
	backend: "openai",
	fetch: async (input, init) => {
		seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
		return Response.json({ model: "gpt-6-luna", answers: [{ type: "predicate", name: "is_urgent", probability: 0.5 }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
	},
});
const result = await client.decide({ evidence: "e", questions: [{ type: "predicate", name: "is_urgent", instructions: "?" }] });
console.log(JSON.stringify({ ok: result.ok, seen }));
`;
		const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-decision-client-test-"));
		try {
			const baseEnv = {
				PATH: Bun.env.PATH ?? "",
				HOME: tempHome,
				GJC_CODING_AGENT_DIR: tempHome,
				OPENAI_API_KEY: "openai-env-test-key",
			};
			const proxied = Bun.spawnSync(["bun", "-e", script], {
				cwd: process.cwd(),
				env: { ...baseEnv, OPENAI_BASE_URL: "https://proxy.example.test/v1" },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(proxied.exitCode, proxied.stderr.toString()).toBe(0);
			expect(JSON.parse(proxied.stdout.toString())).toEqual({
				ok: true,
				seen: [{ url: "https://proxy.example.test/v1/decisions", auth: "Bearer openai-env-test-key" }],
			});
			const defaulted = Bun.spawnSync(["bun", "-e", script], {
				cwd: process.cwd(),
				env: baseEnv,
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(defaulted.exitCode, defaulted.stderr.toString()).toBe(0);
			expect(JSON.parse(defaulted.stdout.toString())).toEqual({
				ok: true,
				seen: [{ url: "https://api.openai.com/v1/decisions", auth: "Bearer openai-env-test-key" }],
			});
		} finally {
			await fs.rm(tempHome, { recursive: true, force: true });
		}
	});

	test("TypeSafe request maps keep __proto__ names and choice values", async () => {
		let rawBody = "";
		const result = await withFakeServer(
			request => {
				rawBody = request.bodyText;
				return new Response(
					'{"model":"jev-latest","answers":{"__proto__":{"type":"noul","noul":0.5},"pick":{"type":"choice","choice":"__proto__","confidence":0.9,"probabilities":{"__proto__":0.9,"other":0.1}}},"usage":{"input_tokens":1,"output_tokens":1}}',
					{ headers: { "content-type": "application/json" } },
				);
			},
			async server => {
				const client = new DecisionClient({ backend: "typesafe", apiKey: "test-key", baseUrl: server.url });
				return client.decide({
					evidence: "evidence",
					questions: [
						{ type: "predicate", name: "__proto__", instructions: "First?" },
						{
							type: "choice",
							name: "pick",
							instructions: "Pick?",
							choices: [{ value: "__proto__" }, { value: "other" }],
						},
					],
				});
			},
		);
		expect(rawBody).toContain('"__proto__":{"type":"noul"');
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.answers.map(answer => answer.name)).toEqual(["__proto__", "pick"]);
			expect(result.answers[1]).toMatchObject({ type: "choice", choice: "__proto__" });
		}
	});

	test("a non-resolving stream cancellation cannot hang timeout", async () => {
		let cancelCalled = false;
		const client = new DecisionClient({
			backend: "openai",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1",
			timeoutMs: 30,
			fetch: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull() {},
						cancel() {
							cancelCalled = true;
							const deferred = Promise.withResolvers<void>();
							return deferred.promise;
						},
					}),
					{ headers: { "content-type": "application/json" } },
				),
		});
		const started = performance.now();
		const result = await client.decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("timeout");
		expect(cancelCalled).toBe(true);
	});

	test("HTTP auth failures expose codes without response bodies or keys", async () => {
		for (const status of [401, 403] as const) {
			const result = await decideWithStaticResponse(
				"openai",
				() => new Response("provider secret body", { status }),
				{ evidence: "evidence", questions: [predicateQuestion] },
			);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.code).toBe(`auth_${status}`);
				expect(result.error.message).not.toContain("secret");
				expect(result.error.message).not.toContain("test-key");
			}
		}
	});

	test("OpenGateway uses the System One format on /v1/decisions and normalizes answers", async () => {
		let captured: FakeRequest | undefined;
		const result = await withFakeServer(
			request => {
				captured = request;
				return jsonResponse({
					model: "sionic-ai/decider-4b",
					answers: {
						is_urgent: { type: "noul", noul: 0.81 },
						department: {
							type: "choice",
							choice: "technical",
							confidence: 0.8,
							probabilities: { billing: 0.2, technical: 0.8 },
						},
						severity: {
							type: "score",
							score: 1.4,
							confidence: 0.6,
							legend: { "0": "low", "1": "medium: Feature degraded.", "2": "high" },
							probabilities: { "0": 0.1, "1": 0.4, "2": 0.5 },
						},
					},
					usage: { input_tokens: 30, output_tokens: 0, total_tokens: 30 },
				});
			},
			async server => {
				const client = new DecisionClient({
					backend: "opengateway",
					apiKey: "test-key",
					baseUrl: `${server.url}/v1`,
				});
				return { result: await client.decide(typeSafeRequest), server };
			},
		);
		expect(captured?.path).toBe("/v1/decisions");
		expect(captured?.headers.get("authorization")).toBe("Bearer test-key");
		expect(captured?.body).toMatchObject({
			model: "sionic-ai/decider-4b",
			state: typeSafeRequest.evidence,
			questions: {
				is_urgent: { type: "noul", instructions: "Is this urgent?" },
				department: {
					type: "choice",
					instructions: "Which team should handle this?",
					criteria: { billing: "Payments and invoices.", technical: null },
				},
				severity: {
					type: "score",
					instructions: "How severe is this?",
					criteria: ["low", "medium: Feature degraded.", "high"],
				},
			},
		});
		expect(result.result).toEqual({
			ok: true,
			answers: [
				{ type: "predicate", name: "is_urgent", probability: 0.81 },
				{
					type: "choice",
					name: "department",
					choice: "technical",
					confidence: 0.8,
					probabilities: [
						{ value: "billing", probability: 0.2 },
						{ value: "technical", probability: 0.8 },
					],
				},
				{
					type: "score",
					name: "severity",
					score: 1.4,
					confidence: 0.6,
					probabilities: [
						{ value: 0, label: "low", probability: 0.1 },
						{ value: 1, label: "medium", probability: 0.4 },
						{ value: 2, label: "high", probability: 0.5 },
					],
				},
			],
			usage: { inputTokens: 30, outputTokens: 0, totalTokens: 30 },
			model: "sionic-ai/decider-4b",
		});
	});

	test("OpenGateway reuses its existing provider id, base URL and environment credential", async () => {
		expect(listEnvApiKeyNames("opengateway")).toEqual(["OPENGATEWAY_API_KEY"]);
		const moduleUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/decision-client.ts")).href;
		const utilsUrl = pathToFileURL(path.resolve(import.meta.dir, "../../utils/src/env.ts")).href;
		const script = `
import { DecisionClient } from ${JSON.stringify(moduleUrl)};
import { captureEndpointConfiguration } from ${JSON.stringify(utilsUrl)};
const captured = captureEndpointConfiguration();
Bun.env.OPENGATEWAY_BASE_URL = "https://later-live.example.test/v1";
const response = () => Response.json({ model: "sionic-ai/decider-4b", answers: { is_urgent: { type: "noul", noul: 0.5 } }, usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } });
const capture = async options => {
	const seen = [];
	const client = new DecisionClient({
		backend: "opengateway",
		endpointConfiguration: captured,
		...options,
		fetch: async (input, init) => {
			seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
			return response();
		},
	});
	const result = await client.decide({ evidence: "e", questions: [{ type: "predicate", name: "is_urgent", instructions: "?" }] });
	return { ok: result.ok, seen };
};
const auth = async () => {
	const seen = [];
	let lookup;
	const client = new DecisionClient({
		backend: "opengateway",
		endpointConfiguration: captured,
		authStorage: {
			async getApiKey(provider, sessionId, options) {
				lookup = { provider, baseUrl: options?.baseUrl };
				return "stored-key";
			},
			async captureOAuthCredential(resolve) {
				return { result: await resolve() };
			},
		},
		fetch: async (input, init) => {
			seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
			return response();
		},
	});
	const result = await client.decide({ evidence: "e", questions: [{ type: "predicate", name: "is_urgent", instructions: "?" }] });
	return { ok: result.ok, seen, lookup };
};
console.log(JSON.stringify({
	defaulted: await capture({}),
	explicit: await capture({ baseUrl: "https://explicit.example.test/v1" }),
	explicitDefaultSlash: await capture({ baseUrl: "https://apis.opengateway.ai/v1/" }),
	auth: await auth(),
}));
`;
		const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-decision-client-test-"));
		try {
			const baseEnv = {
				PATH: Bun.env.PATH ?? "",
				HOME: tempHome,
				GJC_CODING_AGENT_DIR: tempHome,
				OPENGATEWAY_API_KEY: "opengateway-env-test-key",
			};
			const proxied = Bun.spawnSync(["bun", "-e", script], {
				cwd: process.cwd(),
				env: { ...baseEnv, OPENGATEWAY_BASE_URL: "https://gateway-proxy.example.test/v1" },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(proxied.exitCode, proxied.stderr.toString()).toBe(0);
			expect(JSON.parse(proxied.stdout.toString())).toEqual({
				defaulted: {
					ok: true,
					seen: [
						{
							url: "https://gateway-proxy.example.test/v1/decisions",
							auth: "Bearer opengateway-env-test-key",
						},
					],
				},
				explicit: {
					ok: true,
					seen: [
						{
							url: "https://explicit.example.test/v1/decisions",
							auth: "Bearer opengateway-env-test-key",
						},
					],
				},
				explicitDefaultSlash: {
					ok: true,
					seen: [
						{
							url: "https://gateway-proxy.example.test/v1/decisions",
							auth: "Bearer opengateway-env-test-key",
						},
					],
				},
				auth: {
					ok: true,
					seen: [{ url: "https://gateway-proxy.example.test/v1/decisions", auth: "Bearer stored-key" }],
					lookup: { provider: "opengateway", baseUrl: "https://gateway-proxy.example.test/v1" },
				},
			});
			const defaulted = Bun.spawnSync(["bun", "-e", script], {
				cwd: process.cwd(),
				env: baseEnv,
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(defaulted.exitCode, defaulted.stderr.toString()).toBe(0);
			expect(JSON.parse(defaulted.stdout.toString())).toEqual({
				defaulted: {
					ok: true,
					seen: [
						{
							url: "https://apis.opengateway.ai/v1/decisions",
							auth: "Bearer opengateway-env-test-key",
						},
					],
				},
				explicit: {
					ok: true,
					seen: [
						{
							url: "https://explicit.example.test/v1/decisions",
							auth: "Bearer opengateway-env-test-key",
						},
					],
				},
				explicitDefaultSlash: {
					ok: true,
					seen: [
						{
							url: "https://apis.opengateway.ai/v1/decisions",
							auth: "Bearer opengateway-env-test-key",
						},
					],
				},
				auth: {
					ok: true,
					seen: [{ url: "https://apis.opengateway.ai/v1/decisions", auth: "Bearer stored-key" }],
					lookup: { provider: "opengateway", baseUrl: "https://apis.opengateway.ai/v1" },
				},
			});
		} finally {
			await fs.rm(tempHome, { recursive: true, force: true });
		}
	});

	test("OpenGateway batches at 64 questions, preserves order and sums usage for 64 and 65 questions", async () => {
		const makeQuestions = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				type: "predicate" as const,
				name: `q_${index}`,
				instructions: `Check ${index}`,
			}));
		const run = (count: number) =>
			withFakeServer(
				request => {
					const body = request.body as { questions: Record<string, unknown> };
					const names = Object.keys(body.questions).reverse();
					const answers = Object.create(null) as Record<string, unknown>;
					for (const name of names) {
						answers[name] = { type: "noul", noul: Number(name.slice(2)) / 100 };
					}
					return jsonResponse({
						model: "sionic-ai/decider-4b",
						answers,
						usage: { input_tokens: names.length, output_tokens: 0, total_tokens: names.length },
					});
				},
				async server => {
					const client = new DecisionClient({
						backend: "opengateway",
						apiKey: "test-key",
						baseUrl: `${server.url}/v1`,
					});
					const result = await client.decide({ evidence: "evidence", questions: makeQuestions(count) });
					return { result, requests: server.requests };
				},
			);
		const questions64 = makeQuestions(64);
		const result64 = await run(64);
		expect(result64.requests.length).toBe(1);
		expect(Object.keys(result64.requests[0]?.body?.questions as Record<string, unknown>).length).toBe(64);
		expect(result64.result.ok).toBe(true);
		if (result64.result.ok) {
			expect(result64.result.answers.map(answer => answer.name)).toEqual(questions64.map(q => q.name));
			expect(result64.result.usage).toEqual({ inputTokens: 64, outputTokens: 0, totalTokens: 64 });
		}
		const questions65 = makeQuestions(65);
		const result65 = await run(65);
		expect(result65.requests.length).toBe(2);
		expect(Object.keys(result65.requests[0]?.body?.questions as Record<string, unknown>).length).toBe(64);
		expect(Object.keys(result65.requests[1]?.body?.questions as Record<string, unknown>).length).toBe(1);
		expect(result65.result.ok).toBe(true);
		if (result65.result.ok) {
			expect(result65.result.answers.map(answer => answer.name)).toEqual(questions65.map(q => q.name));
			expect(
				result65.result.answers.map(answer => (answer.type === "predicate" ? answer.probability : NaN)),
			).toEqual(questions65.map((_, index) => index / 100));
			expect(result65.result.usage).toEqual({ inputTokens: 65, outputTokens: 0, totalTokens: 65 });
		}
	});

	test("unknown custom endpoints default to 64-question batches and callers can lower or explicitly set the limit", async () => {
		const seen: number[] = [];
		const fetchFn = async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { questions: Array<{ name: string }> };
			seen.push(body.questions.length);
			return jsonResponse({
				model: "gpt-6-luna",
				answers: body.questions.map(question => ({
					type: "predicate",
					name: question.name,
					probability: 0.5,
				})),
				usage: {
					input_tokens: body.questions.length,
					output_tokens: 0,
					total_tokens: body.questions.length,
				},
			});
		};
		const makeQuestions = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				type: "predicate" as const,
				name: `q_${index}`,
				instructions: `Check ${index}`,
			}));
		const run = async (count: number, extra?: { readonly maxQuestionsPerRequest?: number }) => {
			seen.length = 0;
			const client = new DecisionClient({
				backend: "openai",
				apiKey: "test-key",
				baseUrl: "http://127.0.0.1:1/v1",
				fetch: fetchFn,
				...extra,
			});
			const result = await client.decide({ evidence: "evidence", questions: makeQuestions(count) });
			return { result, seen: [...seen] };
		};
		const defaulted = await run(65);
		expect(defaulted.seen).toEqual([64, 1]);
		expect(defaulted.result.ok).toBe(true);
		const lowered = await run(5, { maxQuestionsPerRequest: 2 });
		expect(lowered.seen).toEqual([2, 2, 1]);
		expect(lowered.result.ok).toBe(true);
		const explicit = await run(65, { maxQuestionsPerRequest: 400 });
		expect(explicit.seen).toEqual([65]);
		expect(explicit.result.ok).toBe(true);
		for (const bad of [0, -1, 1.5] as const) {
			const invalid = await run(1, { maxQuestionsPerRequest: bad });
			expect(invalid.result.ok).toBe(false);
			if (!invalid.result.ok) expect(invalid.result.error.code).toBe("invalid_configuration");
			expect(invalid.seen).toEqual([]);
		}
		const officialOver = await new DecisionClient({
			backend: "openai",
			apiKey: "test-key",
			maxQuestionsPerRequest: 401,
			fetch: fetchFn,
		}).decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(officialOver.ok).toBe(false);
		if (!officialOver.ok) expect(officialOver.error.code).toBe("invalid_configuration");
		const gatewayOver = await new DecisionClient({
			backend: "opengateway",
			apiKey: "test-key",
			maxQuestionsPerRequest: 65,
			fetch: fetchFn,
		}).decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(gatewayOver.ok).toBe(false);
		if (!gatewayOver.ok) expect(gatewayOver.error.code).toBe("invalid_configuration");
	});

	test("HTTP 400 is returned as a typed error without retrying", async () => {
		let calls = 0;
		const client = new DecisionClient({
			backend: "openai",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1/v1",
			maxQuestionsPerRequest: 1,
			fetch: async () => {
				calls++;
				return new Response('{"error":{"message":"OPENAI_ERROR_SECRET","type":"invalid_request_error"}}', {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			},
		});
		const result = await client.decide({
			evidence: "evidence",
			questions: [predicateQuestion, { type: "predicate", name: "second", instructions: "Second?" }],
		});
		expect(calls).toBe(1);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe("http_error");
			expect(result.error.status).toBe(400);
			expect(result.error.message).not.toContain("SECRET");
		}
		expect("answers" in result).toBe(false);
	});

	test("different model names across batches fail the whole call explicitly", async () => {
		let calls = 0;
		const client = new DecisionClient({
			backend: "opengateway",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1/v1",
			fetch: async (_input, init) => {
				const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
				const answers = Object.fromEntries(
					Object.keys(body.questions).map(name => [name, { type: "noul", noul: 0.5 }]),
				);
				const model = calls++ === 0 ? "sionic-ai/decider-4b" : "sionic-ai/jev-omni";
				return jsonResponse({
					model,
					answers,
					usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
				});
			},
		});
		const questions = Array.from({ length: 65 }, (_, index) => ({
			type: "predicate" as const,
			name: `q_${index}`,
			instructions: `Check ${index}`,
		}));
		const result = await client.decide({ evidence: "evidence", questions });
		expect(calls).toBe(2);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("model_mismatch");
		expect("answers" in result).toBe(false);
	});

	test("JSON evidence is redacted recursively, including object keys, before every backend sends it", async () => {
		const original = {
			SECRET_KEY: "SECRET VALUE",
			nested: { SECRET_INNER: ["SECRET_ITEM", 2, false, null], normal: "ok" },
			list: [{ SECRET_LIST_KEY: "value" }],
		};
		const expectedRedacted = {
			"[masked]_KEY": "[masked] VALUE",
			nested: { "[masked]_INNER": ["[masked]_ITEM", 2, false, null], normal: "ok" },
			list: [{ "[masked]_LIST_KEY": "value" }],
		};
		for (const backend of ["openai", "typesafe", "opengateway"] as const) {
			let captured: FakeRequest | undefined;
			const result = await withFakeServer(
				request => {
					captured = request;
					const body = request.body as { questions?: unknown };
					if (backend === "openai") {
						const questions = body.questions as Array<{ name: string }>;
						return jsonResponse({
							model: "gpt-6-luna",
							answers: questions.map(question => ({
								type: "predicate",
								name: question.name,
								probability: 0.5,
							})),
							usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
						});
					}
					const names = Object.keys((body.questions as Record<string, unknown>) ?? {});
					return jsonResponse({
						model: backend === "typesafe" ? "jev-latest" : "sionic-ai/decider-4b",
						answers: Object.fromEntries(names.map(name => [name, { type: "noul", noul: 0.5 }])),
						usage:
							backend === "typesafe"
								? { input_tokens: 1, output_tokens: 1 }
								: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
					});
				},
				async server => {
					const client = new DecisionClient({
						backend,
						apiKey: "test-key",
						baseUrl: backend === "typesafe" ? server.url : `${server.url}/v1`,
						redact: text => text.replaceAll("SECRET", "[masked]"),
					});
					return {
						result: await client.decide({
							evidence: original as DecisionEvidence,
							questions: [predicateQuestion],
						}),
						captured,
					};
				},
			);
			expect(captured?.bodyText, backend).not.toContain("SECRET");
			expect(original.SECRET_KEY).toBe("SECRET VALUE");
			if (backend === "openai") {
				expect(captured?.body?.input).toEqual([
					{ role: "user", content: [{ type: "input_json", data: expectedRedacted }] },
				]);
			} else {
				expect(captured?.body?.state).toEqual(expectedRedacted);
			}
			expect(result.result.ok).toBe(true);
		}
	});

	test("JSON evidence accepts arrays and rejects invalid evidence and redaction collisions before sending", async () => {
		let requests = 0;
		let seenState: unknown;
		const client = new DecisionClient({
			backend: "typesafe",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1",
			redact: text => text.replaceAll("SECRET", "[masked]"),
			fetch: async (_input, init) => {
				requests++;
				seenState = (JSON.parse(String(init?.body)) as { state: unknown }).state;
				return jsonResponse({
					model: "jev-latest",
					answers: { is_urgent: { type: "noul", noul: 0.5 } },
					usage: { input_tokens: 1, output_tokens: 1 },
				});
			},
		});
		const arrayResult = await client.decide({
			evidence: [{ SECRET: "SECRET" }] as unknown as DecisionEvidence,
			questions: [predicateQuestion],
		});
		expect(arrayResult.ok).toBe(true);
		expect(seenState).toEqual([{ "[masked]": "[masked]" }]);
		expect(requests).toBe(1);
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const throwingEvidence = Object.defineProperty({}, "boom", {
			enumerable: true,
			get() {
				throw new Error("getter failure");
			},
		});
		const invalidEvidence: unknown[] = [
			null,
			42,
			true,
			{ value: undefined },
			{ value: NaN },
			new Date(),
			circular,
			throwingEvidence,
		];
		for (const evidence of invalidEvidence) {
			const result = await client.decide({ evidence: evidence as DecisionEvidence, questions: [predicateQuestion] });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.code).toBe("invalid_request");
		}
		expect(requests).toBe(1);
		let openAiArrayRequests = 0;
		const openAiArray = await new DecisionClient({
			backend: "openai",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1/v1",
			fetch: async () => {
				openAiArrayRequests++;
				return jsonResponse({});
			},
		}).decide({ evidence: [1, 2] as DecisionEvidence, questions: [predicateQuestion] });
		expect(openAiArray.ok).toBe(false);
		if (!openAiArray.ok) expect(openAiArray.error.code).toBe("invalid_request");
		expect(openAiArrayRequests).toBe(0);
		let openAiObjectArrayRequests = 0;
		let seenOpenAIInput: unknown;
		const openAiObjectArray = await new DecisionClient({
			backend: "openai",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1/v1",
			redact: text => text.replaceAll("SECRET", "[masked]"),
			fetch: async (_input, init) => {
				openAiObjectArrayRequests++;
				seenOpenAIInput = (JSON.parse(String(init?.body)) as { input: unknown }).input;
				return jsonResponse({
					model: "gpt-6-luna",
					answers: [{ type: "predicate", name: "is_urgent", probability: 0.5 }],
					usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
				});
			},
		}).decide({ evidence: [{ SECRET: "SECRET" }] as DecisionEvidence, questions: [predicateQuestion] });
		expect(openAiObjectArray.ok).toBe(true);
		expect(seenOpenAIInput).toEqual([
			{ role: "user", content: [{ type: "input_json", data: [{ "[masked]": "[masked]" }] }] },
		]);
		expect(openAiObjectArrayRequests).toBe(1);
		const colliding = new DecisionClient({
			backend: "typesafe",
			apiKey: "test-key",
			baseUrl: "http://127.0.0.1:1",
			redact: () => "same",
			fetch: async () => {
				requests++;
				return jsonResponse({});
			},
		});
		const collision = await colliding.decide({
			evidence: { a: 1, b: 2 },
			questions: [predicateQuestion],
		});
		expect(collision.ok).toBe(false);
		if (!collision.ok) expect(collision.error.code).toBe("redaction_failed");
		expect(requests).toBe(1);
	});

	test("unknown extra response fields do not break valid answers for any service", async () => {
		for (const backend of ["openai", "typesafe", "opengateway"] as const) {
			const result = await withFakeServer(
				request => {
					if (backend === "openai") {
						return jsonResponse({
							model: "gpt-6-luna",
							system_fingerprint: "fp_extra",
							request_id: "req_extra",
							debug: { routing: [{ provider: "p", region: "r", status: "ok" }] },
							answers: [
								{ type: "predicate", name: "is_urgent", probability: 0.7, extra_answer_field: "ignored" },
							],
							usage: {
								input_tokens: 1,
								output_tokens: 0,
								total_tokens: 1,
								input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
								output_tokens_details: { reasoning_tokens: 0 },
								extra_usage_field: "ignored",
							},
						});
					}
					const body = request.body as { questions: Record<string, unknown> };
					const answers = Object.fromEntries(
						Object.keys(body.questions ?? {}).map(name => [
							name,
							{ type: "noul", noul: 0.7, confidence: 0.9, extra_answer_field: "ignored" },
						]),
					);
					return jsonResponse({
						model: backend === "typesafe" ? "jev-latest" : "sionic-ai/decider-4b",
						debug: { routing: [{ provider: "p", region: "r", status: "ok" }] },
						request_id: "req_extra",
						answers,
						usage:
							backend === "typesafe"
								? { input_tokens: 1, output_tokens: 1, extra_usage_field: "ignored" }
								: { input_tokens: 1, output_tokens: 0, total_tokens: 1, extra_usage_field: "ignored" },
					});
				},
				async server => {
					const client = new DecisionClient({
						backend,
						apiKey: "test-key",
						baseUrl: backend === "typesafe" ? server.url : `${server.url}/v1`,
					});
					return client.decide({ evidence: "evidence", questions: [predicateQuestion] });
				},
			);
			expect(result.ok, backend).toBe(true);
			if (result.ok) {
				expect(result.answers).toEqual([{ type: "predicate", name: "is_urgent", probability: 0.7 }]);
				if (backend === "openai") {
					expect(result.usage).toEqual({
						inputTokens: 1,
						outputTokens: 0,
						totalTokens: 1,
						cachedInputTokens: 0,
					});
				} else if (backend === "typesafe") {
					expect(result.usage).toEqual({ inputTokens: 1, outputTokens: 1 });
				} else {
					expect(result.usage).toEqual({ inputTokens: 1, outputTokens: 0, totalTokens: 1 });
				}
			}
		}
	});

	test("service-specific usage fields are normalized or rejected as documented", async () => {
		const gatewayMissingTotal = await decideWithStaticResponse(
			"opengateway",
			() =>
				jsonResponse({
					model: "sionic-ai/decider-4b",
					answers: { is_urgent: { type: "noul", noul: 0.5 } },
					usage: { input_tokens: 1, output_tokens: 0 },
				}),
			{ evidence: "evidence", questions: [predicateQuestion] },
		);
		expect(gatewayMissingTotal.ok).toBe(false);
		if (!gatewayMissingTotal.ok) expect(gatewayMissingTotal.error.code).toBe("invalid_response");
		const typeSafeExtraUsage = await decideWithStaticResponse(
			"typesafe",
			() =>
				jsonResponse({
					model: "jev-latest",
					answers: { is_urgent: { type: "noul", noul: 0.5 } },
					usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
				}),
			{ evidence: "evidence", questions: [predicateQuestion] },
		);
		expect(typeSafeExtraUsage.ok).toBe(true);
		if (typeSafeExtraUsage.ok) expect(typeSafeExtraUsage.usage).toEqual({ inputTokens: 2, outputTokens: 3 });
	});

	test("service-specific error envelopes never leak bodies and are not retried", async () => {
		const cases = [
			{
				backend: "openai" as const,
				status: 400,
				body: {
					error: {
						message: "OPENAI_SECRET_BODY",
						type: "invalid_request_error",
						param: "questions",
						code: "bad_request",
					},
				},
			},
			{
				backend: "openai" as const,
				status: 401,
				body: { error: { message: "OPENAI_SECRET_BODY", type: "authentication_error", code: "invalid_api_key" } },
			},
			{
				backend: "opengateway" as const,
				status: 400,
				body: {
					error: {
						message: "GATEWAY_SECRET_BODY",
						type: "invalid_request_error",
						param: "questions[q].hasAtLeastTwoOptions",
					},
				},
			},
			{
				backend: "opengateway" as const,
				status: 401,
				body: {
					error: { message: "GATEWAY_SECRET_BODY", type: "invalid_request_error", code: "invalid_api_key" },
				},
			},
			{ backend: "typesafe" as const, status: 400, body: { detail: "TYPESAFE_SECRET_BODY" } },
			{
				backend: "typesafe" as const,
				status: 422,
				body: {
					detail: [{ loc: ["body", "state"], msg: "TYPESAFE_SECRET_BODY", type: "missing" }],
				},
			},
		] as const;
		for (const entry of cases) {
			let calls = 0;
			const result = await new DecisionClient({
				backend: entry.backend,
				apiKey: "secret-key-value",
				baseUrl: entry.backend === "typesafe" ? "http://127.0.0.1:1" : "http://127.0.0.1:1/v1",
				maxQuestionsPerRequest: 1,
				fetch: async () => {
					calls++;
					return new Response(JSON.stringify(entry.body), {
						status: entry.status,
						headers: { "content-type": "application/json" },
					});
				},
			}).decide({
				evidence: "evidence",
				questions: [predicateQuestion, { type: "predicate", name: "second", instructions: "Second?" }],
			});
			expect(calls, `${entry.backend} ${entry.status}`).toBe(1);
			expect(result.ok, `${entry.backend} ${entry.status}`).toBe(false);
			if (!result.ok) {
				const expectedCode = entry.status === 401 ? "auth_401" : "http_error";
				expect(result.error.code, `${entry.backend} ${entry.status}`).toBe(expectedCode);
				expect(result.error.status, `${entry.backend} ${entry.status}`).toBe(entry.status);
				expect(result.error.message).not.toContain("SECRET");
				expect(result.error.message).not.toContain("secret-key-value");
			}
		}
	});

	test("confidence is required and validated for choice and score answers on each service", async () => {
		const choiceQuestion = {
			type: "choice" as const,
			name: "department",
			instructions: "Pick",
			choices: [{ value: "a" }, { value: "b" }],
		};
		const scoreQuestion = {
			type: "score" as const,
			name: "severity",
			instructions: "Rate",
			levels: ["low", "high"],
		};
		for (const backend of ["openai", "typesafe", "opengateway"] as const) {
			const model =
				backend === "openai" ? "gpt-6-luna" : backend === "typesafe" ? "jev-latest" : "sionic-ai/decider-4b";
			const usage =
				backend === "typesafe"
					? { input_tokens: 1, output_tokens: 1 }
					: { input_tokens: 1, output_tokens: 0, total_tokens: 1 };
			const choiceResponse = (confidence: number | undefined) =>
				jsonResponse(
					backend === "openai"
						? {
								model,
								usage,
								answers: [
									{
										type: "choice",
										name: "department",
										choice: "a",
										...(confidence === undefined ? {} : { confidence }),
										probabilities: [
											{ value: "a", probability: 0.5 },
											{ value: "b", probability: 0.5 },
										],
									},
								],
							}
						: {
								model,
								usage,
								answers: {
									department: {
										type: "choice",
										choice: "a",
										...(confidence === undefined ? {} : { confidence }),
										probabilities: { a: 0.5, b: 0.5 },
									},
								},
							},
				);
			const scoreResponse = (confidence: number | undefined) =>
				jsonResponse(
					backend === "openai"
						? {
								model,
								usage,
								answers: [
									{
										type: "score",
										name: "severity",
										score: 0.5,
										...(confidence === undefined ? {} : { confidence }),
										probabilities: [
											{ value: 0, label: "low", probability: 0.5 },
											{ value: 1, label: "high", probability: 0.5 },
										],
									},
								],
							}
						: {
								model,
								usage,
								answers: {
									severity: {
										type: "score",
										score: 0.5,
										...(confidence === undefined ? {} : { confidence }),
										legend: { "0": "low", "1": "high" },
										probabilities: { "0": 0.5, "1": 0.5 },
									},
								},
							},
				);
			for (const [label, response, question] of [
				["choice", choiceResponse, choiceQuestion],
				["score", scoreResponse, scoreQuestion],
			] as const) {
				const missing = await decideWithStaticResponse(backend, () => response(undefined), {
					evidence: "evidence",
					questions: [question],
				});
				expect(missing.ok, `${backend} ${label} missing`).toBe(false);
				if (!missing.ok) expect(missing.error.code, `${backend} ${label} missing`).toBe("invalid_response");
				const bad = await decideWithStaticResponse(backend, () => response(1.2), {
					evidence: "evidence",
					questions: [question],
				});
				expect(bad.ok, `${backend} ${label} bad`).toBe(false);
				if (!bad.ok) expect(bad.error.code, `${backend} ${label} bad`).toBe("invalid_probability");
			}
		}
	});

	test("refusal answers are accepted for OpenAI and rejected for System One services", async () => {
		const openaiRefusal = await decideWithStaticResponse(
			"openai",
			() =>
				jsonResponse({
					model: "gpt-6-luna",
					answers: [{ type: "refusal", name: "is_urgent" }],
					usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
				}),
			{ evidence: "evidence", questions: [predicateQuestion] },
		);
		expect(openaiRefusal.ok).toBe(true);
		if (openaiRefusal.ok) expect(openaiRefusal.answers).toEqual([{ type: "refusal", name: "is_urgent" }]);
		for (const backend of ["typesafe", "opengateway"] as const) {
			const result = await decideWithStaticResponse(
				backend,
				() =>
					jsonResponse({
						model: backend === "typesafe" ? "jev-latest" : "sionic-ai/decider-4b",
						answers: { is_urgent: { type: "refusal" } },
						usage:
							backend === "typesafe"
								? { input_tokens: 1, output_tokens: 1 }
								: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
					}),
				{ evidence: "evidence", questions: [predicateQuestion] },
			);
			expect(result.ok, backend).toBe(false);
			if (!result.ok) expect(result.error.code, backend).toBe("invalid_response");
		}
	});

	test("OpenGateway validates map-based answer shapes and score legends strictly", async () => {
		const cases: Array<{
			label: string;
			response: () => Response;
			code: DecisionErrorCode;
			questions?: DecisionRequest["questions"];
		}> = [
			{
				label: "array choice probabilities are rejected on System One",
				response: () =>
					jsonResponse({
						model: "sionic-ai/decider-4b",
						usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
						answers: {
							department: {
								type: "choice",
								choice: "a",
								confidence: 0.5,
								probabilities: [{ value: "a", probability: 0.5 }],
							},
						},
					}),
				questions: [
					{
						type: "choice",
						name: "department",
						instructions: "Pick",
						choices: [{ value: "a" }, { value: "b" }],
					},
				],
				code: "invalid_response",
			},
			{
				label: "structured score legend is rejected on OpenGateway",
				response: () =>
					jsonResponse({
						model: "sionic-ai/decider-4b",
						usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
						answers: {
							severity: {
								type: "score",
								score: 1,
								confidence: 0.5,
								legend: { "0": "low", "1": { label: "high" } },
								probabilities: { "0": 0.5, "1": 0.5 },
							},
						},
					}),
				questions: [
					{
						type: "score",
						name: "severity",
						instructions: "Rate",
						levels: ["low", "high"],
					},
				],
				code: "invalid_response",
			},
			{
				label: "OpenGateway score legend mismatch is rejected",
				response: () =>
					jsonResponse({
						model: "sionic-ai/decider-4b",
						usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
						answers: {
							severity: {
								type: "score",
								score: 1,
								confidence: 0.5,
								legend: { "0": "wrong", "1": "high" },
								probabilities: { "0": 0.5, "1": 0.5 },
							},
						},
					}),
				questions: [
					{
						type: "score",
						name: "severity",
						instructions: "Rate",
						levels: ["low", "high"],
					},
				],
				code: "invalid_response",
			},
		];
		for (const entry of cases) {
			const result = await decideWithStaticResponse("opengateway", entry.response, {
				evidence: "evidence",
				questions: entry.questions ?? [predicateQuestion],
			});
			expect(result.ok, entry.label).toBe(false);
			if (!result.ok) expect(result.error.code, entry.label).toBe(entry.code);
		}
	});
});

async function decideWithStaticResponse(
	backend: "openai" | "typesafe" | "opengateway",
	response: () => Response,
	request: DecisionRequest,
): Promise<DecisionResult> {
	return withFakeServer(
		() => response(),
		server =>
			new DecisionClient({
				backend,
				apiKey: "test-key",
				baseUrl: backend === "typesafe" ? server.url : `${server.url}/v1`,
			}).decide(request),
	);
}
