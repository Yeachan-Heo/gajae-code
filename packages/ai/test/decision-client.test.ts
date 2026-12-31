import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	DecisionClient,
	type DecisionClientOptions,
	type DecisionCredentialStore,
	type DecisionErrorCode,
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
		expect((captured?.body?.questions as unknown[]).length).toBe(5);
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

	test("OpenAI batches above 400 questions, preserves order, and aggregates usage", async () => {
		const questions = Array.from({ length: 401 }, (_, index) => ({
			type: "predicate" as const,
			name: `q_${index}`,
			instructions: `Check ${index}`,
		}));
		const result = await withFakeServer(
			request => {
				const body = request.body as {
					questions: Array<{ name: string }>;
				};
				const reversed = [...body.questions].reverse();
				return jsonResponse({
					model: "gpt-6-luna",
					answers: reversed.map(question => ({
						type: "predicate",
						name: question.name,
						probability: Number(question.name.slice(2)) / 401,
					})),
					usage: {
						input_tokens: body.questions.length,
						output_tokens: 1,
						total_tokens: body.questions.length + 1,
					},
				});
			},
			async server => {
				const client = new DecisionClient({
					backend: "openai",
					apiKey: "test-key",
					baseUrl: `${server.url}/v1`,
				});
				const result = await client.decide({ evidence: "shared evidence", questions });
				return { result, requests: server.requests };
			},
		);
		expect(result.requests.length).toBe(2);
		expect((result.requests[0]?.body?.questions as unknown[]).length).toBe(400);
		expect((result.requests[1]?.body?.questions as unknown[]).length).toBe(1);
		expect((result.requests[0]?.body?.questions as Array<{ name: string }>).map(question => question.name)).toEqual(
			questions.slice(0, 400).map(question => question.name),
		);
		expect(result.requests[1]?.body?.questions).toEqual([
			{ type: "predicate", name: "q_400", instructions: "Check 400" },
		]);
		expect(result.result.ok).toBe(true);
		if (result.result.ok) {
			expect(result.result.answers.map(answer => answer.name)).toEqual(questions.map(question => question.name));
			expect(result.result.answers.map(answer => (answer.type === "predicate" ? answer.probability : NaN))).toEqual(
				questions.map((_, index) => index / 401),
			);
			expect(result.result.usage).toEqual({ inputTokens: 401, outputTokens: 2, totalTokens: 403 });
		}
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
		const client = new DecisionClient({
			backend: "typesafe",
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
		expect(booleanChoice.ok).toBe(false);
		if (!booleanChoice.ok) expect(booleanChoice.error.code).toBe("unsupported_question");
		const unknownType = await client.decide({
			evidence: "evidence",
			questions: [{ type: "box" as unknown as "predicate", name: "box", instructions: "Where?" }],
		});
		expect(unknownType.ok).toBe(false);
		if (!unknownType.ok) expect(unknownType.error.code).toBe("unsupported_question");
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
					model: "gpt-6-luna",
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
		expect(requests).toBe(0);
	});

	test("credentials reuse an AuthStorage-shaped store and reject OAuth", async () => {
		expect(listEnvApiKeyNames("typesafe")).toEqual([]);
		for (const backend of ["openai", "typesafe"] as const) {
			const lookups: Array<{ provider: string; sessionId: string | undefined; baseUrl: string | undefined }> = [];
			let expectedBaseUrl = "";
			await withFakeServer(
				request => {
					expect(request.headers.get("authorization")).toBe("Bearer stored-key");
					const answers =
						backend === "openai"
							? [{ type: "predicate", name: "is_urgent", probability: 0.5 }]
							: { is_urgent: { type: "noul", noul: 0.5 } };
					return jsonResponse(
						backend === "openai"
							? {
									model: "gpt-6-luna",
									answers,
									usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
								}
							: { model: "jev-latest", answers, usage: { input_tokens: 1, output_tokens: 1 } },
					);
				},
				async server => {
					const baseUrl = backend === "openai" ? `${server.url}/v1` : server.url;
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
					provider: backend === "openai" ? "openai" : "typesafe",
					sessionId: "session-1",
					baseUrl: expectedBaseUrl,
				},
			]);
			expect(lookups[0]?.baseUrl).toContain("127.0.0.1");
		}
		let oauthRequests = 0;
		const oauthClient = new DecisionClient({
			backend: "openai",
			baseUrl: "http://127.0.0.1:1",
			authStorage: {
				async getApiKey() {
					return "oauth-access-token";
				},
				async captureOAuthCredential(resolve) {
					return { result: await resolve(), credential: { provider: "openai" } };
				},
			},
			fetch: async () => {
				oauthRequests++;
				return jsonResponse({});
			},
		});
		const oauthResult = await oauthClient.decide({ evidence: "evidence", questions: [predicateQuestion] });
		expect(oauthResult.ok).toBe(false);
		if (!oauthResult.ok) expect(oauthResult.error.code).toBe("unsupported_credential");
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
					return await new Promise<string | undefined>(resolve => {
						options?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
					});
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
		const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-decision-client-test-"));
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
			fs.rmSync(tempHome, { recursive: true, force: true });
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
							return new Promise<void>(() => {});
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
});

async function decideWithStaticResponse(
	backend: "openai" | "typesafe",
	response: () => Response,
	request: DecisionRequest,
): Promise<DecisionResult> {
	return withFakeServer(
		() => response(),
		server =>
			new DecisionClient({
				backend,
				apiKey: "test-key",
				baseUrl: backend === "openai" ? `${server.url}/v1` : server.url,
			}).decide(request),
	);
}
