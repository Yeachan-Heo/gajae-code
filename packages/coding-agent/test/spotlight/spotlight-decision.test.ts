import { afterEach, describe, expect, test } from "bun:test";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import type { DecisionCredentialStore } from "@gajae-code/ai/decision-client";
import { Settings } from "../../src/config/settings";
import { createReadonlySessionManager, SessionManager } from "../../src/session/session-manager";
import { Bm25SpotlightScorer } from "../../src/spotlight/bm25";
import { createSpotlightScorer, resolveSpotlightDecisionConfig } from "../../src/spotlight/config";
import {
	Bm25DecisionFallbackScorer,
	DecisionBlockSpotlightScorer,
	SPOTLIGHT_DECISION_MAX_BLOCKS,
	SPOTLIGHT_DECISION_TIMEOUT_DEFAULT_MS,
} from "../../src/spotlight/decision-scorer";
import { shapeSpotlightResultDetailed } from "../../src/spotlight/shape";
import type { SpotlightCallContext } from "../../src/spotlight/types";
import { wrapToolWithMetaNotice } from "../../src/tools/output-meta";

interface FakeRequest {
	readonly path: string;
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
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
					body = parsed as Record<string, unknown>;
				}
			} catch {
				// malformed requests are still recorded
			}
			const record: FakeRequest = { path: new URL(request.url).pathname, bodyText, body };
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

function jsonResponse(value: unknown): Response {
	return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

function choiceAnswers(
	questions: readonly { name: string; instructions: string }[],
	pick: (question: { name: string; instructions: string }) => "relevant" | "irrelevant",
): Response {
	return jsonResponse({
		model: "gpt-6-luna",
		answers: questions.map(question => {
			const value = pick(question);
			return {
				type: "choice",
				name: question.name,
				choice: value,
				confidence: 0.9,
				probabilities: [
					{ value: "relevant", probability: value === "relevant" ? 0.9 : 0.1 },
					{ value: "irrelevant", probability: value === "relevant" ? 0.1 : 0.9 },
				],
			};
		}),
		usage: { input_tokens: 123, output_tokens: 17, total_tokens: 140 },
	});
}

function fakeAuthStorage(key: string | undefined): DecisionCredentialStore {
	return {
		async getApiKey(): Promise<string | undefined> {
			return key;
		},
		async captureOAuthCredential<T>(resolve: () => Promise<T>): Promise<{ result: T; credential?: unknown }> {
			return { result: await resolve() };
		},
	};
}

function makeContext(overrides: Partial<SpotlightCallContext> = {}): SpotlightCallContext {
	return {
		task: "Find a cause",
		recentTask: "Find a cause",
		said: "",
		intent: "",
		searchTerms: "",
		commands: [],
		source: "",
		...overrides,
	};
}

function sampleLines(count: number, overrides: Record<number, string> = {}): string[] {
	return Array.from({ length: count }, (_, index) => {
		const lineNumber = index + 1;
		return (
			overrides[lineNumber] ?? `${String(lineNumber).padStart(4, "0")}|noise row padding padding padding padding`
		);
	});
}

function decisionSettings(serverUrl: string, overrides: Record<string, unknown> = {}) {
	return Settings.isolated({
		"spotlight.enabled": true,
		"spotlight.decision.enabled": true,
		"spotlight.decision.backend": "openai",
		"spotlight.decision.baseUrl": `${serverUrl}/v1`,
		"spotlight.decision.timeoutMs": 2_000,
		"spotlight.minBytes": 1,
		...overrides,
	});
}

describe("Spotlight skip reasons and list-all protection", () => {
	const source = (lines: readonly string[]) => `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;

	test("records every local skip reason category and shaped outcome", async () => {
		const context = makeContext({ searchTerms: "needle authentication" });
		const lines = sampleLines(180, { 40: "*41|needle authentication failure payload" });
		const text = source(lines);
		const tooSmall = await shapeSpotlightResultDetailed({
			text: "<untrusted-content>\nsmall\n</untrusted-content>",
			baselineText: "<untrusted-content>\nsmall\n</untrusted-content>",
			toolKind: "search",
			context,
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => "art" },
		});
		expect(tooSmall.shaped).toBeNull();
		expect(tooSmall.decision.reason).toBe("too-small");

		const noMatch = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context: makeContext({ searchTerms: "no-such-token-xyz" }),
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => "art" },
		});
		expect(noMatch.shaped).toBeNull();
		expect(noMatch.decision.reason).toBe("no-match");

		const protectedText = source(
			Array.from({ length: 220 }, (_, i) => `row ${i} status=500 padding padding padding`),
		);
		const allProtected = await shapeSpotlightResultDetailed({
			text: protectedText,
			baselineText: protectedText,
			toolKind: "bash",
			context,
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => "art" },
		});
		expect(allProtected.shaped).toBeNull();
		expect(allProtected.decision.reason).toBe("all-protected");

		const noSaving = await shapeSpotlightResultDetailed({
			text,
			baselineText: "tiny",
			toolKind: "search",
			context,
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => "art" },
		});
		expect(noSaving.shaped).toBeNull();
		expect(noSaving.decision.reason).toBe("no-saving");

		const artifactFailure = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context,
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => undefined },
		});
		expect(artifactFailure.shaped).toBeNull();
		expect(artifactFailure.decision.reason).toBe("artifact-failure");

		const shaped = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context,
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => "art-shaped" },
		});
		expect(shaped.shaped).not.toBeNull();
		expect(shaped.decision.outcome).toBe("shaped");
		expect(shaped.decision.candidateLines).toBeGreaterThan(0);
		expect(shaped.decision.decisionFallback).toEqual({ enabled: false, attempted: false });
	});

	test("does not shape enumerative requests across held-out phrasings", async () => {
		const lines = sampleLines(180, {
			40: "*41|EVENT_APPLY applied",
			90: "*91|EVENT_APPLY applied",
		});
		const text = source(lines);
		for (const request of [
			"Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.",
			"How many EVENT_APPLY lines are in data/events.log?",
			"List all matching EVENT_APPLY lines in data/events.log.",
			"이벤트 로그에서 EVENT_APPLY가 포함된 모든 줄을 나열하고 개수를 알려줘.",
			"EVENT_APPLY を含む行をすべて列挙して件数を教えてください。",
		]) {
			const outcome = await shapeSpotlightResultDetailed({
				text,
				baselineText: text,
				toolKind: "search",
				context: makeContext({ task: request, recentTask: request, searchTerms: "EVENT_APPLY count list" }),
				scorer: new Bm25SpotlightScorer(),
				minBytes: 1,
				artifact: { save: async () => "art" },
			});
			expect(outcome.shaped).toBeNull();
			expect(outcome.decision.reason).toBe("enumerative-request");
		}
	});

	test("wrapped search and Bash tool results persist local Spotlight decision metadata", async () => {
		const settings = Settings.isolated({ "spotlight.enabled": true, "spotlight.minBytes": 1 });
		const manager = SessionManager.inMemory();
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const search = {
			name: "search",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({
				content: [{ type: "text", text: "<untrusted-content>\nsmall\n</untrusted-content>" }],
			}),
		} as unknown as AgentTool;
		const result = await wrapToolWithMetaNotice(search).execute("call-search", {}, undefined, undefined, context);
		const meta = (result as AgentToolResult<{ meta?: { spotlight?: { reason?: string } } }>).details?.meta;
		expect(meta?.spotlight?.reason).toBe("too-small");
	});
});

describe("opt-in decision-model fallback", () => {
	const servers: Array<{ stop: () => void }> = [];
	afterEach(() => {
		for (const server of servers.splice(0)) server.stop();
	});

	function serverWith(handler: (request: FakeRequest, index: number) => Response | Promise<Response>) {
		const server = startFakeServer(handler);
		servers.push(server);
		return server;
	}

	test("is disabled by default and never wraps BM25 unless explicitly enabled", async () => {
		expect(resolveSpotlightDecisionConfig(Settings.isolated())).toBeUndefined();
		const disabledScorer = await createSpotlightScorer(Settings.isolated({ "spotlight.enabled": true }), {
			timeoutMs: 2_000,
			minBytes: 2_600,
			previewEnabled: true,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		});
		expect(disabledScorer).toBeInstanceOf(Bm25SpotlightScorer);
		const gatewayConfig = resolveSpotlightDecisionConfig(
			Settings.isolated({
				"spotlight.decision.enabled": true,
				"spotlight.decision.backend": "opengateway",
			}),
		);
		expect(gatewayConfig).toEqual({ enabled: true, backend: "opengateway", timeoutMs: 10_000 });
		const config = resolveSpotlightDecisionConfig(
			Settings.isolated({
				"spotlight.decision.enabled": true,
				"spotlight.decision.backend": "typesafe",
				"spotlight.decision.timeoutMs": 50_000,
				"spotlight.decision.baseUrl": "http://127.0.0.1:9/v1/",
			}),
		);
		expect(config).toEqual({
			enabled: true,
			backend: "typesafe",
			baseUrl: "http://127.0.0.1:9/v1/",
			timeoutMs: 30_000,
		});
		expect(SPOTLIGHT_DECISION_TIMEOUT_DEFAULT_MS).toBe(10_000);
		expect(SPOTLIGHT_DECISION_MAX_BLOCKS).toBeLessThanOrEqual(64);
	});

	test("BM25 signal never triggers the fallback and records attempted=false", async () => {
		const server = serverWith(() => jsonResponse({}));
		const wrapper = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		const scores = await wrapper.score(
			["noise row", "needle target login failure", "noise row"],
			makeContext({ searchTerms: "needle login" }),
		);
		expect(scores).not.toBeNull();
		expect(server.requests).toHaveLength(0);
		expect(wrapper.decisionFallbackMeta()).toMatchObject({ enabled: true, attempted: false });
	});

	test("judges bounded blocks, records tokens/time, and shapes the selected block", async () => {
		const lines = sampleLines(90, {
			50: "0050|lease renewal rejected: clock skew beyond permitted window",
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const server = serverWith(request => {
			const questions = (request.body?.questions ?? []) as Array<{ name: string; instructions: string }>;
			expect(request.path).toBe("/v1/decisions");
			expect(questions.length).toBeLessThan(lines.length);
			expect(questions.some(question => question.instructions.split("\n").length > 2)).toBe(true);
			return choiceAnswers(questions, question =>
				question.instructions.includes("clock skew") ? "relevant" : "irrelevant",
			);
		});
		const wrapper = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context: makeContext({
				task: "Users are being signed out after an idle period.",
				recentTask: "Users are being signed out after an idle period.",
				intent: "idle signout cause",
				searchTerms: "idle signout",
			}),
			scorer: wrapper,
			minBytes: 1,
			artifact: { save: async () => "art-fallback" },
		});
		expect(outcome.shaped).not.toBeNull();
		expect(outcome.shaped!.text).toContain("clock skew");
		expect(server.requests).toHaveLength(1);
		expect(outcome.decision.decisionFallback).toMatchObject({
			enabled: true,
			attempted: true,
			backend: "openai",
			requests: 1,
			inputTokens: 123,
			outputTokens: 17,
			totalTokens: 140,
			outcome: "selected",
		});
		expect(outcome.decision.decisionFallback?.elapsedMs).toBeGreaterThanOrEqual(0);
	});

	test("sends compact redacted blocks, ranks neighbours below selected lines, and keeps original output lines", async () => {
		const lines = Array.from({ length: 90 }, (_, index) => {
			const n = index + 1;
			if (n >= 41 && n <= 48) return `row ${n} disk failure marker padding padding padding`;
			return `row ${n} noise event payload ${n} padding padding padding`;
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		let capturedQuestions: Array<{ name: string; instructions: string }> = [];
		const server = serverWith(request => {
			capturedQuestions = (request.body?.questions ?? []) as Array<{ name: string; instructions: string }>;
			return choiceAnswers(capturedQuestions, question =>
				question.instructions.includes("disk failure marker") ? "relevant" : "irrelevant",
			);
		});
		const scorer = new DecisionBlockSpotlightScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
			blockLines: 8,
			maxBlockChars: 1_000,
			redact: value => value,
		});
		const scores = await scorer.score(
			lines,
			makeContext({
				task: "Why is the disk failing?",
				intent: "disk failure",
				searchTerms: "zzzzqqqqunmatchable",
			}),
		);
		expect(scores).not.toBeNull();
		if (!scores) return;
		expect(capturedQuestions.length).toBeLessThanOrEqual(SPOTLIGHT_DECISION_MAX_BLOCKS);
		expect(capturedQuestions.some(question => question.instructions.includes("digit-normalized patterns"))).toBe(
			true,
		);
		expect(capturedQuestions.every(question => question.instructions.length <= 1_000)).toBe(true);
		expect(scores.slice(40, 48).every(score => score >= 2 && score < 3)).toBe(true);
		expect(scores[39]).toBe(1);
		expect(scores[48]).toBe(1);
		expect(scores.every(score => score === 0 || score === 1 || (score >= 2 && score < 3))).toBe(true);

		const wrapper = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context: makeContext({ searchTerms: "zzzzqqqqunmatchable" }),
			scorer: wrapper,
			minBytes: 1,
			artifact: { save: async () => "art-neighbor" },
		});
		expect(outcome.decision.decisionFallback).toMatchObject({ outcome: "selected" });
		expect(server.requests).toHaveLength(2);
		expect(outcome.shaped).not.toBeNull();
		if (!outcome.shaped) return;
		expect(outcome.shaped.text).toContain("row 41 disk failure marker");
		expect(outcome.shaped.text).toContain("row 40 noise event payload 40");
		expect(outcome.shaped.text).toContain("row 49 noise event payload 49");
		expect(outcome.shaped.text).not.toContain("{{n}}");
	});

	test("uses the redaction callback for every outbound string", async () => {
		const secret = "decision-secret-value-987654";
		const server = serverWith(request => {
			expect(request.bodyText).not.toContain(secret);
			expect(request.bodyText).toContain("[REDACTED]");
			const questions = (request.body?.questions ?? []) as Array<{ name: string; instructions: string }>;
			return choiceAnswers(questions, () => "relevant");
		});
		const scorer = new DecisionBlockSpotlightScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
			redact: text => text.replaceAll(secret, "[REDACTED]"),
		});
		await scorer.score(
			[`row with ${secret}`, "other row", `another ${secret}`],
			makeContext({ task: `find ${secret}` }),
		);
		expect(server.requests).toHaveLength(1);
	});

	test("no credential, timeout, abort, refusal and malformed replies fail closed without shaping", async () => {
		const noKeyServer = serverWith(() => jsonResponse({}));
		const noKey = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${noKeyServer.url}/v1`,
			authStorage: fakeAuthStorage(undefined),
			timeoutMs: 2_000,
		});
		expect(await noKey.score(["noise row", "other row"], makeContext({ searchTerms: "missing token" }))).toBeNull();
		expect(noKeyServer.requests).toHaveLength(0);
		expect(noKey.decisionFallbackMeta()).toMatchObject({
			enabled: true,
			attempted: true,
			outcome: "failed",
			errorCode: "credential_unavailable",
			requests: 0,
		});

		const timeoutServer = serverWith(async () => {
			await Bun.sleep(100);
			return jsonResponse({});
		});
		const timeoutScorer = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${timeoutServer.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 20,
		});
		expect(
			await timeoutScorer.score(["noise row", "other row"], makeContext({ searchTerms: "missing token" })),
		).toBeNull();
		expect(timeoutScorer.decisionFallbackMeta()).toMatchObject({ outcome: "failed", errorCode: "timeout" });

		const abortServer = serverWith(() => jsonResponse({}));
		const abortScorer = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${abortServer.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		const controller = new AbortController();
		controller.abort();
		expect(
			await abortScorer.score(
				["noise row", "other row"],
				makeContext({ searchTerms: "missing token" }),
				controller.signal,
			),
		).toBeNull();
		expect(abortServer.requests).toHaveLength(0);
		expect(abortScorer.decisionFallbackMeta()).toMatchObject({ outcome: "aborted", attempted: false });

		const refusalServer = serverWith(request => {
			const questions = (request.body?.questions ?? []) as Array<{ name: string }>;
			return jsonResponse({
				model: "gpt-6-luna",
				answers: questions.map(question => ({ type: "refusal", name: question.name })),
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			});
		});
		const refusalScorer = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${refusalServer.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		expect(
			await refusalScorer.score(["noise row", "other row"], makeContext({ searchTerms: "missing token" })),
		).toBeNull();
		expect(refusalScorer.decisionFallbackMeta()).toMatchObject({ outcome: "failed", errorCode: "invalid_response" });

		const malformedServer = serverWith(
			() => new Response("not-json", { headers: { "content-type": "application/json" } }),
		);
		const malformedScorer = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${malformedServer.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		expect(
			await malformedScorer.score(["noise row", "other row"], makeContext({ searchTerms: "missing token" })),
		).toBeNull();
		expect(malformedScorer.decisionFallbackMeta()).toMatchObject({ outcome: "failed", errorCode: "invalid_json" });
	});

	test("caps block count and total block characters before any request", async () => {
		const server = serverWith(() => jsonResponse({}));
		const cappedBlocks = new DecisionBlockSpotlightScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
			maxBlocks: 2,
		});
		expect(
			await cappedBlocks.score(
				Array.from({ length: 40 }, (_, i) => `line ${i} padding padding`),
				makeContext({ searchTerms: "missing token" }),
			),
		).toBeNull();
		expect(server.requests).toHaveLength(0);
		expect(cappedBlocks.decisionFallbackMeta()).toMatchObject({ outcome: "capped", errorCode: "block_cap" });

		const cappedChars = new DecisionBlockSpotlightScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
			maxTotalChars: 10,
		});
		expect(
			await cappedChars.score(
				["line one padded", "line two padded", "line three padded"],
				makeContext({ searchTerms: "missing token" }),
			),
		).toBeNull();
		expect(server.requests).toHaveLength(0);
		expect(cappedChars.decisionFallbackMeta()).toMatchObject({ outcome: "capped", errorCode: "block_cap" });

		const cappedTokens = new DecisionBlockSpotlightScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
			maxInputTokens: 1,
		});
		expect(
			await cappedTokens.score(
				["line one padded with enough words to exceed one token", "line two padded"],
				makeContext({ searchTerms: "missing token" }),
			),
		).toBeNull();
		expect(server.requests).toHaveLength(0);
		expect(cappedTokens.decisionFallbackMeta()).toMatchObject({ outcome: "capped", errorCode: "block_cap" });
	});
	test("wrapped search persists fallback tokens/time and fails closed to today's output", async () => {
		const quietServer = serverWith(request => {
			const questions = (request.body?.questions ?? []) as Array<{ name: string; instructions: string }>;
			return choiceAnswers(questions, () => "irrelevant");
		});
		const quietSettings = decisionSettings(quietServer.url, {
			"tools.artifactSpillThreshold": 100_000,
			"tools.maxInlineResultBytes": 100_000,
		});
		const quietManager = SessionManager.inMemory();
		const quietContext = {
			settings: quietSettings,
			sessionManager: createReadonlySessionManager(quietManager),
			modelRegistry: { authStorage: fakeAuthStorage("test-key") },
		} as unknown as AgentToolContext;
		const quietLines = sampleLines(180, { 90: "0090|clock skew beyond permitted window" });
		const quietText = `<untrusted-content>\n${quietLines.join("\n")}\n</untrusted-content>`;
		const quietTool = {
			name: "search",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: quietText }] }),
		} as unknown as AgentTool;
		try {
			const quietResult = await wrapToolWithMetaNotice(quietTool).execute(
				"call-quiet",
				{ intent: "idle signout cause", searchTerms: "idle signout" },
				undefined,
				undefined,
				quietContext,
			);
			const quietMeta = (quietResult as AgentToolResult<{ meta?: { shaping?: unknown; spotlight?: any } }>).details
				?.meta;
			expect(quietMeta?.shaping).toBeUndefined();
			const quietContent = quietResult.content.find(block => block.type === "text");
			expect(quietContent?.type === "text" ? quietContent.text : "").toBe(quietText);
			expect(quietMeta?.spotlight?.reason).toBe("decision-no-match");
			expect(quietMeta?.spotlight?.scorer).toBe("bm25");
			expect(quietMeta?.spotlight?.urlConfigured).toBe(false);
			expect(quietMeta?.spotlight?.decisionFallback).toMatchObject({
				enabled: true,
				attempted: true,
				backend: "openai",
				requests: 1,
				inputTokens: 123,
				outputTokens: 17,
				outcome: "no-match",
			});
		} finally {
			await quietSettings.close();
		}

		const selectServer = serverWith(request => {
			const questions = (request.body?.questions ?? []) as Array<{ name: string; instructions: string }>;
			return choiceAnswers(questions, question =>
				question.instructions.includes("clock skew") ? "relevant" : "irrelevant",
			);
		});
		const selectSettings = decisionSettings(selectServer.url, {
			"tools.artifactSpillThreshold": 100_000,
			"tools.maxInlineResultBytes": 100_000,
		});
		const selectManager = SessionManager.inMemory();
		const selectContext = {
			settings: selectSettings,
			sessionManager: createReadonlySessionManager(selectManager),
			modelRegistry: { authStorage: fakeAuthStorage("test-key") },
		} as unknown as AgentToolContext;
		const selectTool = {
			name: "search",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: quietText }] }),
		} as unknown as AgentTool;
		try {
			const selected = await wrapToolWithMetaNotice(selectTool).execute(
				"call-select",
				{ intent: "idle signout cause", searchTerms: "idle signout" },
				undefined,
				undefined,
				selectContext,
			);
			const selectedText = selected.content.find(block => block.type === "text");
			const selectedBody = selectedText?.type === "text" ? selectedText.text : "";
			expect(selectedBody).toContain("clock skew");
			expect(selectedBody).toContain("omitted");
			const selectedMeta = (selected as AgentToolResult<{ meta?: { spotlight?: any } }>).details?.meta;
			expect(selectedMeta?.spotlight?.outcome).toBe("shaped");
			expect(selectedMeta?.spotlight?.scorer).toBe("bm25");
			expect(selectedMeta?.spotlight?.urlConfigured).toBe(false);
			expect(selectedMeta?.spotlight?.decisionFallback).toMatchObject({
				enabled: true,
				attempted: true,
				backend: "openai",
				requests: 1,
				inputTokens: 123,
				outputTokens: 17,
				totalTokens: 140,
				outcome: "selected",
			});
			expect(selectedMeta?.spotlight?.decisionFallback?.elapsedMs).toBeGreaterThanOrEqual(0);
		} finally {
			await selectSettings.close();
		}
	});

	test("opengateway backend uses existing credentials and sends at most 64 questions per call", async () => {
		const lines = sampleLines(130, {
			90: "0090|lease renewal rejected: clock skew beyond permitted window",
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const lookedUp: Array<{ provider: string; sessionId: string | undefined }> = [];
		const authStorage: DecisionCredentialStore = {
			async getApiKey(provider, sessionId) {
				lookedUp.push({ provider, sessionId });
				return "gateway-key";
			},
			async captureOAuthCredential<T>(resolve: () => Promise<T>): Promise<{ result: T }> {
				return { result: await resolve() };
			},
		};
		const server = serverWith(request => {
			expect(request.path).toBe("/v1/decisions");
			expect(request.body?.model).toBe("sionic-ai/decider-4b");
			expect(typeof request.body?.state).toBe("string");
			const questions = (request.body?.questions ?? {}) as Record<
				string,
				{ type: string; instructions: string; criteria: Record<string, string | null> }
			>;
			const names = Object.keys(questions);
			expect(names.length).toBeLessThanOrEqual(64);
			return jsonResponse({
				model: "sionic-ai/decider-4b",
				answers: Object.fromEntries(
					names.map(name => {
						const relevant = questions[name]!.instructions.includes("clock skew");
						return [
							name,
							{
								type: "choice",
								choice: relevant ? "relevant" : "irrelevant",
								confidence: 0.9,
								probabilities: { relevant: relevant ? 0.9 : 0.1, irrelevant: relevant ? 0.1 : 0.9 },
							},
						];
					}),
				),
				usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
			});
		});
		const wrapper = new Bm25DecisionFallbackScorer({
			backend: "opengateway",
			baseUrl: `${server.url}/v1`,
			authStorage,
			credentialSessionId: "session-1",
			timeoutMs: 2_000,
		});
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context: makeContext({ searchTerms: "unmatched-term" }),
			scorer: wrapper,
			minBytes: 1,
			artifact: { save: async () => "art-gateway" },
		});
		expect(outcome.shaped).not.toBeNull();
		expect(outcome.shaped!.text).toContain("clock skew");
		expect(lookedUp).toEqual([{ provider: "opengateway", sessionId: "session-1" }]);
		expect(server.requests).toHaveLength(1);
		expect(outcome.decision.decisionFallback).toMatchObject({
			backend: "opengateway",
			requests: 1,
			inputTokens: 12,
			outputTokens: 4,
			totalTokens: 16,
			outcome: "selected",
		});
	});

	test("tight-budget shaping preserves the query-matching line last in a decision-selected block", async () => {
		const lines = Array.from({ length: 200 }, (_, index) => {
			const n = index + 1;
			return n === 51
				? "row 0051 lease renewal rejected clock skew payload padding padding"
				: `row ${String(n).padStart(4, "0")} payload padding padding padding padding padding`;
		});
		const text = `${lines.join("\n")}\n`;
		const server = serverWith(request => {
			const questions = (request.body?.questions ?? []) as Array<{ name: string; instructions: string }>;
			return choiceAnswers(questions, question =>
				question.instructions.includes("clock skew") ? "relevant" : "irrelevant",
			);
		});
		const scorer = new DecisionBlockSpotlightScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text.slice(0, 620),
			baselineTruncated: true,
			toolKind: "bash",
			context: makeContext({
				task: "Find the lease renewal rejection reason",
				recentTask: "Find the lease renewal rejection reason",
				searchTerms: "clock skew",
			}),
			scorer,
			minBytes: 1,
			artifact: { save: async () => "art-tight" },
		});
		expect(outcome.shaped).not.toBeNull();
		expect(outcome.shaped!.text).toContain("row 0051 lease renewal rejected clock skew payload");
	});

	test("empty request context fails closed without sending a decision request", async () => {
		const server = serverWith(() => jsonResponse({}));
		const scorer = new DecisionBlockSpotlightScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		expect(
			await scorer.score(
				["noise row", "more noise"],
				makeContext({ task: "", recentTask: "", intent: "", searchTerms: "" }),
			),
		).toBeNull();
		expect(server.requests).toHaveLength(0);
		expect(scorer.lastSkipReason()).toBe("decision-no-match");
		expect(scorer.decisionFallbackMeta()).toMatchObject({
			enabled: true,
			attempted: false,
			requests: 0,
			outcome: "no-match",
		});
	});

	test("candidate-bound falls back to today's output without calling the decision model", async () => {
		const server = serverWith(() => jsonResponse({}));
		const scorer = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		const lines = Array.from({ length: 10_050 }, (_, index) => `needle login row ${index}`);
		expect(await scorer.score(lines, makeContext({ searchTerms: "needle login" }))).toBeNull();
		expect(server.requests).toHaveLength(0);
		expect(scorer.lastSkipReason()).toBe("candidate-bound");
		expect(scorer.decisionFallbackMeta()).toMatchObject({
			enabled: true,
			attempted: false,
			outcome: "capped",
			errorCode: "candidate_bound",
		});
	});

	test("5,000-line log fails closed at the decision block cap with zero model requests", async () => {
		const server = serverWith(() => jsonResponse({}));
		const scorer = new Bm25DecisionFallbackScorer({
			backend: "openai",
			baseUrl: `${server.url}/v1`,
			authStorage: fakeAuthStorage("test-key"),
			timeoutMs: 2_000,
		});
		const lines = Array.from({ length: 5_000 }, (_, index) => `2026-07-01T00:00:00Z row=${index} heartbeat ok`);
		expect(await scorer.score(lines, makeContext({ searchTerms: "unmatched-term" }))).toBeNull();
		expect(server.requests).toHaveLength(0);
		expect(scorer.lastSkipReason()).toBe("decision-cap");
		expect(scorer.decisionFallbackMeta()).toMatchObject({
			enabled: true,
			backend: "openai",
			attempted: true,
			blocks: 0,
			requests: 0,
			outcome: "capped",
			errorCode: "block_cap",
		});
	});

	test("records candidate-bound skip metadata when local BM25 exceeds its line bound", async () => {
		const lines = Array.from({ length: 10_050 }, (_, index) =>
			index === 5_000 ? "needle login target row" : `noise row ${index} padding padding padding padding`,
		);
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context: makeContext({ searchTerms: "needle login" }),
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => "bound" },
		});
		expect(outcome.shaped).toBeNull();
		expect(outcome.decision.reason).toBe("candidate-bound");
		expect(outcome.decision.decisionFallback).toEqual({ enabled: false, attempted: false });
	});
});
