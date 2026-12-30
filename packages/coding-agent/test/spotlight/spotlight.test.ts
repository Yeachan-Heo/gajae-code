import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { z } from "@gajae-code/ai";
import type { AssistantMessage, UserMessage } from "@gajae-code/ai/core";
import { Settings } from "../../src/config/settings";
import { executeBash, setShellFactoryForTests } from "../../src/exec/bash-executor";
import { getSettingsForTab } from "../../src/modes/components/settings-defs";
import { createReadonlySessionManager, SessionManager } from "../../src/session/session-manager";
import { HttpSpotlightScorer, MAX_SPOTLIGHT_RESPONSE_BYTES } from "../../src/spotlight/client";
import {
	resolveSpotlightConfig,
	SPOTLIGHT_MIN_BYTES_DEFAULT,
	SPOTLIGHT_SEARCH_TOOLS,
	spotlightTriggerBytes,
} from "../../src/spotlight/config";
import { buildSpotlightCallContext } from "../../src/spotlight/context";
import {
	SPOTLIGHT_BASH_WINDOW_BUDGET,
	SPOTLIGHT_MIN_SAVED_TOKENS,
	shapeSpotlightResult,
} from "../../src/spotlight/shape";
import type { SpotlightCallContext, SpotlightScorer, SpotlightShapingMeta } from "../../src/spotlight/types";
import { wrapToolWithMetaNotice } from "../../src/tools/output-meta";

interface WireBody {
	model: string;
	state: { task: string; commands: string[]; said: string; intent: string };
	source: string;
	items: string[];
	questions: { line: { probe: string } };
	thinking: string;
}

const servers: Array<{ stop: (force?: boolean) => Promise<void> | void }> = [];

function startScoringServer(handler: (body: WireBody) => Response | Promise<Response>): {
	url: string;
	requests: WireBody[];
} {
	const requests: WireBody[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let body: WireBody;
			try {
				body = (await request.json()) as WireBody;
			} catch {
				return new Response("bad json", { status: 400 });
			}
			requests.push(body);
			return await handler(body);
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, requests };
}

afterEach(() => {
	setShellFactoryForTests(undefined);
	while (servers.length > 0) {
		const server = servers.pop();
		try {
			server?.stop(true);
		} catch {
			// already stopped
		}
	}
});

const baseContext: SpotlightCallContext = {
	task: "Find the failing test",
	said: "I'll inspect the output",
	intent: "Locate the error",
	commands: ["npm test"],
	source: "npm test",
};

function scoringServer(): { url: string; requests: WireBody[] } {
	return startScoringServer(body => {
		const scores = body.items.map(item => (item.includes("needle") ? 1 : 0));
		return Response.json({ answers: { line: { scores } }, usage: { input_tokens: 12 } });
	});
}

function textOf(result: AgentToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function makeSearchTool(name: string, content: AgentToolResult["content"]): AgentTool {
	const result: AgentToolResult = { content };
	return {
		name,
		description: "",
		parameters: z.object({}),
		execute: async () => result,
	} as unknown as AgentTool;
}

describe("Spotlight HTTP client", () => {
	test("POSTs the omp wire format and returns scores", async () => {
		const server = startScoringServer(body => {
			expect(body.model).toBe("gjc-spotlight");
			expect(body.state).toEqual({
				task: baseContext.task,
				commands: ["npm test"],
				said: baseContext.said,
				intent: baseContext.intent,
			});
			expect(body.source).toBe("npm test");
			expect(body.items).toEqual(["one", "two", "three"]);
			expect(body.questions.line.probe.length).toBeGreaterThan(10);
			expect(body.thinking).toBe("low");
			return Response.json({ answers: { line: { scores: [0.25, 0.75, 0] } }, usage: { input_tokens: 9 } });
		});
		const scorer = new HttpSpotlightScorer({ url: server.url, timeoutMs: 1_000 });
		const scores = await scorer.score(["one", "two", "three"], baseContext);
		expect(scores).toEqual([0.25, 0.75, 0]);
		expect(server.requests).toHaveLength(1);
	});

	test("reuses outbound redaction on every string sent to the scorer", async () => {
		const server = startScoringServer(body => {
			expect(JSON.stringify(body)).not.toContain("supersecret");
			expect(body.state.task).toContain("masked");
			return Response.json({ answers: { line: { scores: [1] } } });
		});
		const scorer = new HttpSpotlightScorer({
			url: server.url,
			timeoutMs: 1_000,
			redact: text => text.replaceAll("supersecret", "masked"),
		});
		const scores = await scorer.score(["supersecret"], {
			...baseContext,
			task: "read supersecret",
		});
		expect(scores).toEqual([1]);
	});

	test("returns null on timeout", async () => {
		const server = startScoringServer(async () => {
			await Bun.sleep(300);
			return Response.json({ answers: { line: { scores: [1] } } });
		});
		const scorer = new HttpSpotlightScorer({ url: server.url, timeoutMs: 40 });
		const started = Date.now();
		const scores = await scorer.score(["one"], baseContext);
		expect(scores).toBeNull();
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	test("returns null on malformed, invalid, wrong-length, and HTTP-error replies", async () => {
		const replies: Array<() => Response> = [
			() => new Response("not json", { status: 200 }),
			() => Response.json({ answers: { line: { scores: [0.1, 0.2] } } }),
			() => Response.json({ answers: { line: { scores: [0.1, "x", 0.2] } } }),
			() => Response.json({ nope: true }),
			() => new Response("down", { status: 500 }),
		];
		let index = 0;
		const server = startScoringServer(() => replies[index++]!());
		const scorer = new HttpSpotlightScorer({ url: server.url, timeoutMs: 1_000 });
		for (let i = 0; i < replies.length; i++) {
			expect(await scorer.score(["a", "b", "c"], baseContext)).toBeNull();
		}
	});

	test("does not follow redirects", async () => {
		const target = startScoringServer(() => Response.json({ answers: { line: { scores: [1] } } }));
		const redirect = startScoringServer(() => new Response(null, { status: 302, headers: { location: target.url } }));
		const scorer = new HttpSpotlightScorer({ url: redirect.url, timeoutMs: 1_000 });
		expect(await scorer.score(["one"], baseContext)).toBeNull();
		expect(redirect.requests).toHaveLength(1);
		expect(target.requests).toHaveLength(0);
	});

	test("rejects an oversized response body", async () => {
		const oversized = JSON.stringify({
			answers: { line: { scores: [1] } },
			padding: "x".repeat(MAX_SPOTLIGHT_RESPONSE_BYTES),
		});
		const server = startScoringServer(() => new Response(oversized, { status: 200 }));
		const scorer = new HttpSpotlightScorer({ url: server.url, timeoutMs: 1_000 });
		expect(Buffer.byteLength(oversized, "utf-8")).toBeGreaterThan(MAX_SPOTLIGHT_RESPONSE_BYTES);
		expect(await scorer.score(["one"], baseContext)).toBeNull();
	});

	test("returns null on cancellation and pre-aborted signals", async () => {
		const server = startScoringServer(async () => {
			await Bun.sleep(300);
			return Response.json({ answers: { line: { scores: [1] } } });
		});
		const scorer = new HttpSpotlightScorer({ url: server.url, timeoutMs: 1_000 });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const started = Date.now();
		expect(await scorer.score(["one"], baseContext, controller.signal)).toBeNull();
		expect(Date.now() - started).toBeLessThan(500);
		const preAborted = new AbortController();
		preAborted.abort();
		expect(await scorer.score(["one"], baseContext, preAborted.signal)).toBeNull();
	});

	test("invalid or missing config yields null and no endpoint default", async () => {
		const invalid = new HttpSpotlightScorer({ url: "not a url", timeoutMs: 50 });
		expect(await invalid.score(["one"], baseContext)).toBeNull();
		expect(resolveSpotlightConfig(Settings.isolated())).toBeUndefined();
		expect(resolveSpotlightConfig(Settings.isolated({ "spotlight.enabled": true }))).toBeUndefined();
		expect(
			resolveSpotlightConfig(
				Settings.isolated({ "spotlight.enabled": true, "spotlight.url": "http://127.0.0.1:9/score" }),
			),
		).toEqual({ url: "http://127.0.0.1:9/score", timeoutMs: 2_000, minBytes: SPOTLIGHT_MIN_BYTES_DEFAULT });
		expect(SPOTLIGHT_MIN_BYTES_DEFAULT).toBe(2_600);
		expect(spotlightTriggerBytes({ minBytes: SPOTLIGHT_MIN_BYTES_DEFAULT }, "search")).toBe(2_600);
		expect(spotlightTriggerBytes({ minBytes: SPOTLIGHT_MIN_BYTES_DEFAULT }, "bash")).toBe(3_900);
	});

	test("builds bounded call context from branch messages and tool intent", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: "Find the needle in src",
			timestamp: 1,
		} as UserMessage);
		manager.appendMessage({
			role: "assistant",
			content: [
				{ type: "text", text: "I will search for needle markers" },
				{
					type: "toolCall",
					id: "call-1",
					name: "search",
					arguments: { pattern: "needle" },
					intent: "Locate needle",
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-model",
			stopReason: "toolUse",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 2,
		} as AssistantMessage);
		const context = buildSpotlightCallContext({
			branch: manager.getBranch(),
			toolName: "search",
			toolCallId: "call-1",
			params: { pattern: "needle" },
		});
		expect(context.task).toBe("Find the needle in src");
		expect(context.said).toBe("I will search for needle markers");
		expect(context.intent).toBe("Locate needle");
		expect(context.source).toContain("search");
		expect(context.source).toContain("needle");
	});
});

describe("Spotlight line shaping", () => {
	test("keeps head, tail, error/failure, and top-scored lines and names omitted ranges + artifact", async () => {
		const lines = Array.from({ length: 160 }, (_, i) => {
			if (i === 0) return "HEAD first line";
			if (i === 159) return "TAIL last line";
			if (i === 79) return "fatal error: connection refused";
			if (i === 40) return "needle row with the answer";
			return `noise row ${String(i).padStart(3, "0")} padding padding padding`;
		});
		const text = `${lines.join("\n")}\n`;
		const baselineText = lines.slice(125).join("\n");
		let savedOriginal = "";
		const scorer: SpotlightScorer = {
			score: async items => items.map(item => (item.includes("needle") ? 0.95 : 0.01)),
		};
		const result = await shapeSpotlightResult({
			text,
			baselineText,
			toolKind: "bash",
			context: baseContext,
			scorer,
			artifact: {
				save: async original => {
					savedOriginal = original;
					return "art-shape-1";
				},
			},
		});
		expect(result).not.toBeNull();
		expect(savedOriginal).toBe(text);
		expect(result!.text).toContain("HEAD first line");
		expect(result!.text).toContain("TAIL last line");
		expect(result!.text).toContain("fatal error: connection refused");
		expect(result!.text).toContain("needle row with the answer");
		expect(result!.text).toContain("artifact://art-shape-1");
		expect(result!.text).toContain("omitted");
		expect(result!.text).not.toContain("noise row 150");
		expect(result!.meta).toMatchObject({
			kind: "spotlight",
			artifactId: "art-shape-1",
			totalLines: 160,
		});
		expect(result!.meta.omittedRanges.length).toBeGreaterThan(0);
		expect(result!.meta.tokensBefore).toBeGreaterThan(result!.meta.tokensAfter);
	});

	test("preserves the untrusted fence and search structural lines without forcing match content", async () => {
		const lines = Array.from({ length: 220 }, (_, i) => {
			if (i === 0) return "# src/file.ts";
			if (i === 30) return "*31|needle match line padding padding padding";
			if (i === 80) return "error: failed to open file padding padding padding";
			return ` ${String(i).padStart(3, "0")}|noise payload padding padding padding ${i}`;
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const baselineText = `<untrusted-content>\n${lines.slice(70).join("\n")}\n</untrusted-content>`;
		const result = await shapeSpotlightResult({
			text,
			baselineText,
			toolKind: "search",
			context: baseContext,
			scorer: { score: async items => items.map(item => (item.includes("needle") ? 1 : 0.2)) },
			artifact: { existingId: "art-search-1" },
		});
		expect(result).not.toBeNull();
		expect(result!.text.startsWith("<untrusted-content>\n")).toBe(true);
		expect(result!.text.endsWith("\n</untrusted-content>")).toBe(true);
		expect(result!.text).toContain("# src/file.ts");
		expect(result!.text).toContain("*31|needle match line padding padding padding");
		// A search content line matching the failure regex is ranked like any other line, not forced.
		expect(result!.text).not.toContain("error: failed to open file");
	});

	test("returns null when the scorer fails, throws, cancels, or the artifact cannot be saved", async () => {
		const lines = Array.from({ length: 120 }, (_, i) => `line ${i} padding padding padding padding`);
		const text = lines.join("\n");
		const baselineText = lines.slice(90).join("\n");
		const baseInput = {
			text,
			baselineText,
			toolKind: "bash" as const,
			context: baseContext,
			scorer: { score: async () => null } satisfies SpotlightScorer,
			artifact: { save: async () => "art-1" },
		};
		expect(await shapeSpotlightResult(baseInput)).toBeNull();
		expect(
			await shapeSpotlightResult({
				...baseInput,
				scorer: {
					score: async () => {
						throw new Error("boom");
					},
				},
			}),
		).toBeNull();
		const abort = new AbortController();
		abort.abort();
		expect(
			await shapeSpotlightResult({
				...baseInput,
				signal: abort.signal,
				scorer: { score: async items => items.map(() => 1) },
			}),
		).toBeNull();
		expect(
			await shapeSpotlightResult({
				...baseInput,
				scorer: { score: async items => items.map(item => (item.includes("line 20 ") ? 1 : 0)) },
				artifact: { save: async () => undefined },
			}),
		).toBeNull();
	});

	test("rejects wrong-length scorer replies and selections that cannot fit the forced frame", async () => {
		const lines = Array.from({ length: 160 }, (_, i) => `line ${i} padding padding padding padding`);
		const text = lines.join("\n");
		const baselineText = lines.slice(80).join("\n");
		const shaped = await shapeSpotlightResult({
			text,
			baselineText,
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async () => [1, 2] },
			artifact: { save: async () => "art-1" },
		});
		expect(shaped).toBeNull();
		const hugeFrameLines = Array.from({ length: 8 }, (_, i) => `line ${i} ${"x".repeat(640)}`);
		const noRoom = await shapeSpotlightResult({
			text: hugeFrameLines.join("\n"),
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(() => 1) },
			artifact: { save: async () => "art-1" },
		});
		expect(noRoom).toBeNull();
	});
	test("bounds forced Bash error lines, keeps first/last/best-ranked and reports omitted error counts", async () => {
		const lines = Array.from({ length: 1000 }, (_, i) => {
			if (i < 3) return `head line ${i}`;
			if (i >= 997) return `tail line ${i}`;
			if (i === 700) return "exit code: 1";
			if (i === 500) return `error: best-error row ${i} padding padding padding`;
			return `error: row ${String(i).padStart(4, "0")} padding padding padding`;
		});
		const result = await shapeSpotlightResult({
			text: lines.join("\n"),
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(item => (item.includes("best-error") ? 1 : 0.01)) },
			artifact: { existingId: "bash-errors-1" },
		});
		expect(result).not.toBeNull();
		expect(result!.text).toContain("head line 0");
		expect(result!.text).toContain("tail line 999");
		expect(result!.text).toContain("exit code: 1");
		expect(result!.text).toContain("error: row 0003");
		expect(result!.text).toContain("error: row 0996");
		expect(result!.text).toContain("error: best-error row 500");
		expect(result!.text).toMatch(/\d+ error\/failure lines? omitted/);
		expect(result!.meta.keptLines).toBeLessThan(1000);
		expect(result!.meta.omittedRanges.length).toBeGreaterThan(0);
	});

	test("shapes a search result made entirely of lines matching an error pattern", async () => {
		const lines = Array.from(
			{ length: 1000 },
			(_, i) => `*${i + 1}|throw new Error("match ${i} padding padding padding")`,
		);
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const result = await shapeSpotlightResult({
			text,
			toolKind: "search",
			context: baseContext,
			scorer: { score: async items => items.map(() => 0) },
			artifact: { existingId: "search-errors-1" },
		});
		expect(result).not.toBeNull();
		expect(result!.text).toContain("omitted");
		expect(result!.text).toContain("artifact://search-errors-1");
		expect(Buffer.byteLength(result!.text, "utf-8")).toBeLessThanOrEqual(2_000);
	});

	test("selects by rank inside the fixed budget and is not swayed by small positive noise", async () => {
		for (const kind of ["search", "bash"] as const) {
			const lines = Array.from({ length: 1000 }, (_, i) => {
				if (i < 3) return `${kind} head ${i}`;
				if (i >= 997) return `${kind} tail ${i}`;
				if (i % 20 === 0) return `needle target row ${i} padding padding padding`;
				return `row ${i} padding padding padding padding padding`;
			});
			const text =
				kind === "search" ? `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>` : lines.join("\n");
			const results = [];
			for (const noise of [0, 0.02]) {
				results.push(
					await shapeSpotlightResult({
						text,
						toolKind: kind,
						context: baseContext,
						scorer: {
							score: async items => items.map(item => (item.includes("needle") ? 0.9 : noise)),
						},
						artifact: { existingId: "rank-noise-1" },
					}),
				);
			}
			expect(results[0]).not.toBeNull();
			expect(results[1]).not.toBeNull();
			expect(results[0]!.text).toBe(results[1]!.text);
			expect(results[0]!.meta.keptLines).toBeLessThan(120);
			expect(results[0]!.text.length).toBeLessThan(text.length);
		}
	});

	test("keeps one line of context around a highly ranked Bash line when it fits", async () => {
		const lines = Array.from({ length: 200 }, (_, i) => {
			if (i === 120) return "needle selected row 120 padding padding padding";
			return `row ${i} padding padding padding padding padding`;
		});
		const result = await shapeSpotlightResult({
			text: lines.join("\n"),
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(item => (item.includes("needle") ? 1 : 0.1)) },
			artifact: { existingId: "context-1" },
		});
		expect(result).not.toBeNull();
		expect(result!.text).toContain("needle selected row 120");
		expect(result!.text).toContain("row 119 padding");
		expect(result!.text).toContain("row 121 padding");
	});

	test("uses the per-tool window budget rather than the baseline size", async () => {
		const lines = Array.from({ length: 1000 }, (_, i) => `row ${i} padding padding padding padding`);
		const text = lines.join("\n");
		const header = await shapeSpotlightResult({
			text,
			baselineText: "tiny baseline",
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(item => (item.includes("row 500 ") ? 1 : 0)) },
			artifact: { existingId: "budget-1" },
		});
		expect(header).not.toBeNull();
		expect(Buffer.byteLength(header!.text, "utf-8")).toBeLessThanOrEqual(SPOTLIGHT_BASH_WINDOW_BUDGET);
		expect(header!.text).toContain("row 500 padding");
		expect(header!.meta.tokensBefore - header!.meta.tokensAfter).toBeGreaterThanOrEqual(SPOTLIGHT_MIN_SAVED_TOKENS);
	});
	test("synthetic fake-ranker table is deterministic, rank-based, and budget-bounded", async () => {
		const rows: Array<{
			kind: "search" | "bash";
			lines: number;
			noise: number;
			tokensBefore: number;
			tokensAfter: number;
			linesKept: number;
		}> = [];
		for (const kind of ["search", "bash"] as const) {
			for (const lineCount of [200, 1000, 5000]) {
				for (const noise of [0, 0.02]) {
					const lines = Array.from({ length: lineCount }, (_, i) => {
						if (kind === "search") {
							if (i % 128 === 0) return `# src/file-${i}.ts`;
							if (i % 20 === 10) return `*${i + 1}|needle hit payload padding padding padding`;
							return ` ${String(i + 1).padStart(4, "0")}|result row payload padding padding padding`;
						}
						if (i % 20 === 10) return `needle target ${i} payload padding padding padding`;
						return `row ${String(i + 1).padStart(4, "0")} payload padding padding padding`;
					});
					const text =
						kind === "search"
							? `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`
							: lines.join("\n");
					const result = await shapeSpotlightResult({
						text,
						toolKind: kind,
						context: baseContext,
						scorer: {
							score: async items => items.map(item => (item.includes("needle") ? 0.95 : noise)),
						},
						artifact: { existingId: "synthetic-artifact" },
					});
					expect(result).not.toBeNull();
					rows.push({
						kind,
						lines: lineCount,
						noise,
						tokensBefore: result!.meta.tokensBefore,
						tokensAfter: result!.meta.tokensAfter,
						linesKept: result!.meta.keptLines,
					});
				}
			}
		}
		expect(rows).toEqual([
			{ kind: "search", lines: 200, noise: 0, tokensBefore: 2441, tokensAfter: 484, linesKept: 26 },
			{ kind: "search", lines: 200, noise: 0.02, tokensBefore: 2441, tokensAfter: 484, linesKept: 26 },
			{ kind: "search", lines: 1000, noise: 0, tokensBefore: 12184, tokensAfter: 477, linesKept: 22 },
			{ kind: "search", lines: 1000, noise: 0.02, tokensBefore: 12184, tokensAfter: 477, linesKept: 22 },
			{ kind: "search", lines: 5000, noise: 0, tokensBefore: 60944, tokensAfter: 477, linesKept: 23 },
			{ kind: "search", lines: 5000, noise: 0.02, tokensBefore: 60944, tokensAfter: 477, linesKept: 23 },
			{ kind: "bash", lines: 200, noise: 0, tokensBefore: 2071, tokensAfter: 740, linesKept: 53 },
			{ kind: "bash", lines: 200, noise: 0.02, tokensBefore: 2071, tokensAfter: 740, linesKept: 53 },
			{ kind: "bash", lines: 1000, noise: 0, tokensBefore: 10361, tokensAfter: 735, linesKept: 45 },
			{ kind: "bash", lines: 1000, noise: 0.02, tokensBefore: 10361, tokensAfter: 735, linesKept: 45 },
			{ kind: "bash", lines: 5000, noise: 0, tokensBefore: 51861, tokensAfter: 735, linesKept: 45 },
			{ kind: "bash", lines: 5000, noise: 0.02, tokensBefore: 51861, tokensAfter: 735, linesKept: 45 },
		]);
	});
});

describe("Spotlight tool-result integration", () => {
	test("shapes large search results and the artifact recovers the exact original", async () => {
		const server = scoringServer();
		const manager = SessionManager.inMemory();
		const context = {
			settings: Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.url": server.url,
				"spotlight.timeoutMs": 1_000,
				"spotlight.minBytes": 256,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		manager.appendMessage({ role: "user", content: "Find the needle", timestamp: 1 } as UserMessage);
		manager.appendMessage({
			role: "assistant",
			content: [
				{ type: "text", text: "Searching for needle" },
				{ type: "toolCall", id: "call-search", name: "search", arguments: { pattern: "needle" } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-model",
			stopReason: "toolUse",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 2,
		} as AssistantMessage);

		const bodyLines = Array.from({ length: 400 }, (_, i) =>
			i === 10 || i === 200 || i === 390
				? `*${i + 1}|needle match in line ${i + 1}`
				: ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding padding ${i}`,
		);
		const originalText = `<untrusted-content>\n${bodyLines.join("\n")}\n</untrusted-content>`;
		const result = await wrapToolWithMetaNotice(
			makeSearchTool("search", [{ type: "text", text: originalText }]),
		).execute("call-search", {}, undefined, undefined, context);
		const text = textOf(result);
		expect(text).toContain("needle match in line 11");
		expect(text).toContain("needle match in line 201");
		expect(text).toContain("needle match in line 391");
		expect(text).toContain("omitted");
		expect(text).not.toContain("noise padding padding padding padding 50");
		const meta = (result.details as { meta?: { shaping?: SpotlightShapingMeta } } | undefined)?.meta;
		expect(meta?.shaping?.artifactId).toBeTruthy();
		expect(meta!.shaping!.tokensBefore).toBeGreaterThan(meta!.shaping!.tokensAfter);
		expect(text).toContain(`artifact://${meta!.shaping!.artifactId}`);
		// The request carried session context from the branch.
		expect(server.requests.length).toBe(1);
		expect(server.requests[0]!.state.task).toBe("Find the needle");
		expect(server.requests[0]!.state.said).toBe("Searching for needle");
		expect(SPOTLIGHT_SEARCH_TOOLS.has("search")).toBe(true);

		const artifactPath = await manager.getArtifactPath(meta!.shaping!.artifactId);
		expect(artifactPath).toBeTruthy();
		expect(await Bun.file(artifactPath!).text()).toBe(originalText);
		const artifactLines = originalText.split("\n");
		expect(meta!.shaping!.totalLines).toBe(artifactLines.length);
		const firstRange = meta!.shaping!.omittedRanges[0]!;
		expect(firstRange.start).toBeGreaterThanOrEqual(2);
		expect(text).toMatch(new RegExp(`lines? ${firstRange.start}(?:-${firstRange.end})? omitted`));
		expect(artifactLines[firstRange.start - 1]).toBe(bodyLines[firstRange.start - 2]);
	});

	test("does not reshape or rewrite a result that is already shaped", async () => {
		const server = scoringServer();
		const manager = SessionManager.inMemory();
		const context = {
			settings: Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.url": server.url,
				"spotlight.minBytes": 1,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const shapeMeta = {
			kind: "spotlight" as const,
			artifactId: "art-1",
			tokensBefore: 100,
			tokensAfter: 20,
			totalLines: 100,
			keptLines: 2,
			omittedRanges: [{ start: 2, end: 100 }],
		};
		const shapedText = `line 1\n… [lines 2-100 omitted · full output: artifact://${shapeMeta.artifactId}]\nline 100`;
		const original: AgentToolResult = {
			content: [{ type: "text", text: shapedText }],
			details: { meta: { shaping: shapeMeta } },
		};
		const tool = {
			name: "search",
			description: "",
			parameters: z.object({}),
			execute: async () => original,
		} as unknown as AgentTool;
		const result = await wrapToolWithMetaNotice(tool).execute("c", {}, undefined, undefined, context);
		expect(textOf(result)).toBe(shapedText);
		expect(server.requests).toHaveLength(0);
	});

	test("is byte-identical to today when off (default and explicit false) and makes no requests", async () => {
		const server = scoringServer();
		const input = Array.from({ length: 260 }, (_, i) => `row ${i} padding padding padding`).join("\n");
		const tool = makeSearchTool("search", [{ type: "text", text: input }]);
		const manager = SessionManager.inMemory();
		const save = vi.spyOn(manager, "saveArtifact").mockResolvedValue("art-fixed");
		try {
			const defaultContext = {
				settings: Settings.isolated(),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const disabledContext = {
				settings: Settings.isolated({
					"spotlight.enabled": false,
					"spotlight.url": server.url,
					"spotlight.minBytes": 1,
				}),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const defaultResult = textOf(
				await wrapToolWithMetaNotice(tool).execute("c1", {}, undefined, undefined, defaultContext),
			);
			const disabledResult = textOf(
				await wrapToolWithMetaNotice(tool).execute("c2", {}, undefined, undefined, disabledContext),
			);
			expect(disabledResult).toBe(defaultResult);
			expect(disabledResult).toBe(input);
			// With a truncating baseline, off still matches the pre-Spotlight path byte for byte.
			const truncating = { "tools.maxInlineResultBytes": 1, "tools.artifactSpillThreshold": 1 };
			const truncatingDefault = textOf(
				await wrapToolWithMetaNotice(tool).execute("c3", {}, undefined, undefined, {
					settings: Settings.isolated(truncating),
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext),
			);
			const truncatingDisabled = textOf(
				await wrapToolWithMetaNotice(tool).execute("c4", {}, undefined, undefined, {
					settings: Settings.isolated({
						...truncating,
						"spotlight.enabled": false,
						"spotlight.url": server.url,
						"spotlight.minBytes": 1,
					}),
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext),
			);
			expect(truncatingDisabled).toBe(truncatingDefault);
			expect(truncatingDisabled).not.toContain("omitted · full output");
			expect(server.requests).toHaveLength(0);
		} finally {
			save.mockRestore();
		}
	});

	test("exposes enable, URL, timeout, and minimum-size settings in /settings", () => {
		const defs = getSettingsForTab("tools");
		const paths = new Set(defs.map(def => def.path));
		for (const path of ["spotlight.enabled", "spotlight.url", "spotlight.timeoutMs", "spotlight.minBytes"] as const) {
			expect(paths.has(path)).toBe(true);
		}
		const urlDef = defs.find(def => def.path === "spotlight.url");
		expect(urlDef?.description).toContain("non-loopback");
		expect(urlDef?.description).toContain("secrets.enabled");
		const enabledDef = defs.find(def => def.path === "spotlight.enabled");
		expect(enabledDef?.description).toContain("secrets.enabled");
	});

	test("does not shape reads, small results, image results, or JSON protocol payloads", async () => {
		const server = scoringServer();
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"spotlight.url": server.url,
			"spotlight.minBytes": 100,
			"tools.artifactSpillThreshold": 10_000,
			"tools.maxInlineResultBytes": 10_000,
			"tools.artifactHeadBytes": 100,
			"tools.artifactTailBytes": 100,
		});
		const manager = SessionManager.inMemory();
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const bigText = Array.from({ length: 200 }, (_, i) => `line ${i} padding padding padding padding`).join("\n");
		const jsonText = JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => `needle ${i} padding padding`) });
		const cases: Array<{ name: string; content: AgentToolResult["content"]; expected: string }> = [
			{ name: "read", content: [{ type: "text", text: bigText }], expected: bigText },
			{ name: "search", content: [{ type: "text", text: "needle small result" }], expected: "needle small result" },
			{
				name: "search",
				content: [
					{ type: "text", text: bigText },
					{ type: "image", data: "", mimeType: "image/png" },
				],
				expected: bigText,
			},
			{ name: "search", content: [{ type: "text", text: jsonText }], expected: jsonText },
		];
		for (const item of cases) {
			const result = await wrapToolWithMetaNotice(makeSearchTool(item.name, item.content)).execute(
				"c",
				{},
				undefined,
				undefined,
				context,
			);
			expect(textOf(result)).toBe(item.expected);
		}
		expect(server.requests).toHaveLength(0);
	});

	test("does not cut when the artifact cannot be saved", async () => {
		const server = scoringServer();
		const input = Array.from({ length: 200 }, (_, i) => `needle row ${i} padding padding padding`).join("\n");
		const manager = SessionManager.inMemory();
		const save = vi.spyOn(manager, "saveArtifact").mockResolvedValue(undefined);
		try {
			const context = {
				settings: Settings.isolated({
					"spotlight.enabled": true,
					"spotlight.url": server.url,
					"spotlight.minBytes": 100,
					"tools.artifactSpillThreshold": 100_000,
					"tools.maxInlineResultBytes": 100_000,
				}),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(makeSearchTool("search", [{ type: "text", text: input }])).execute(
				"c",
				{},
				undefined,
				undefined,
				context,
			);
			expect(textOf(result)).toBe(input);
			expect((result.details as { meta?: { shaping?: unknown } } | undefined)?.meta?.shaping).toBeUndefined();
		} finally {
			save.mockRestore();
		}
	});

	test("masks secrets in the newly saved search artifact and outbound scorer request only when secrets.enabled is on", async () => {
		const secret = "sk-spotlight-test-secret-123456789";
		const previousSecret = process.env.SPOTLIGHT_TEST_SECRET;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const tempAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "spotlight-secret-agent-"));
		process.env.SPOTLIGHT_TEST_SECRET = secret;
		process.env.GJC_CODING_AGENT_DIR = tempAgentDir;
		try {
			const lines = Array.from({ length: 260 }, (_, i) =>
				i === 40
					? `*41|needle leaked ${secret} padding padding padding`
					: ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding padding ${i}`,
			);
			const input = lines.join("\n");
			for (const enabled of [true, false]) {
				const server = scoringServer();
				const manager = SessionManager.inMemory();
				const context = {
					settings: Settings.isolated({
						"secrets.enabled": enabled,
						"spotlight.enabled": true,
						"spotlight.url": server.url,
						"spotlight.timeoutMs": 1_000,
						"spotlight.minBytes": 100,
						"tools.artifactSpillThreshold": 100_000,
						"tools.maxInlineResultBytes": 100_000,
					}),
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext;
				const result = await wrapToolWithMetaNotice(
					makeSearchTool("search", [{ type: "text", text: input }]),
				).execute("secret-call", {}, undefined, undefined, context);
				const shaping = (result.details as { meta?: { shaping?: SpotlightShapingMeta } } | undefined)?.meta
					?.shaping;
				expect(shaping).toBeTruthy();
				const artifactPath = await manager.getArtifactPath(shaping!.artifactId);
				expect(artifactPath).toBeTruthy();
				const artifactText = await Bun.file(artifactPath!).text();
				const requestJson = JSON.stringify(server.requests);
				if (enabled) {
					expect(artifactText).not.toContain(secret);
					expect(artifactText).toContain("[REDACTED]");
					expect(requestJson).not.toContain(secret);
				} else {
					expect(artifactText).toContain(secret);
					expect(requestJson).toContain(secret);
				}
			}
		} finally {
			if (previousSecret === undefined) delete process.env.SPOTLIGHT_TEST_SECRET;
			else process.env.SPOTLIGHT_TEST_SECRET = previousSecret;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(tempAgentDir, { recursive: true, force: true });
		}
	});

	test("cancellation keeps the baseline result unchanged", async () => {
		const server = startScoringServer(async () => {
			await Bun.sleep(400);
			return Response.json({ answers: { line: { scores: [1] } } });
		});
		const input = Array.from({ length: 200 }, (_, i) => `needle row ${i} padding padding padding`).join("\n");
		const manager = SessionManager.inMemory();
		const context = {
			settings: Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.url": server.url,
				"spotlight.timeoutMs": 1_000,
				"spotlight.minBytes": 100,
				"tools.artifactSpillThreshold": 100_000,
				"tools.maxInlineResultBytes": 100_000,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const result = await wrapToolWithMetaNotice(makeSearchTool("search", [{ type: "text", text: input }])).execute(
			"c",
			{},
			controller.signal,
			undefined,
			context,
		);
		expect(textOf(result)).toBe(input);
	});
});

describe("Spotlight bash integration", () => {
	test("shapes large bash output in one pass and keeps the exact raw artifact", async () => {
		const server = scoringServer();
		const saved = new Map<string, string>();
		const artifactPublisher = async (content: string) => {
			const id = `bash-art-${saved.size + 1}`;
			saved.set(id, content);
			return { status: "published" as const, artifactId: id };
		};
		const command = `for i in $(seq 1 180); do if [ "$i" = 90 ]; then printf "fatal error: needle missing\\n"; elif [ "$i" = 40 ]; then printf "needle target line %03d padding padding\\n" "$i"; else printf "row %03d padding padding padding padding padding padding\\n" "$i"; fi; done`;
		const result = await executeBash(command, {
			settings: Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.url": server.url,
				"spotlight.timeoutMs": 1_000,
				"spotlight.minBytes": 100,
			}),
			artifactPublisher,
			spotlightContext: {
				...baseContext,
				source: command,
			},
			timeout: 10_000,
		});
		expect(result.shaping?.kind).toBe("spotlight");
		expect(result.shaping?.artifactId).toBe("bash-art-1");
		expect(result.output).toContain("row 001");
		expect(result.output).toContain("row 180");
		expect(result.output).toContain("fatal error: needle missing");
		expect(result.output).toContain("needle target line 040");
		expect(result.output).toContain("artifact://bash-art-1");
		expect(result.output).toContain("omitted");
		expect(result.output).not.toContain("row 050");
		expect(result.shaping!.tokensBefore).toBeGreaterThan(result.shaping!.tokensAfter);
		const raw = saved.get("bash-art-1")!;
		expect(raw).toContain("row 001");
		expect(raw).toContain("row 050");
		expect(raw).toContain("row 180");
		expect(raw).not.toContain("omitted");
		expect(server.requests).toHaveLength(1);
	});

	test("keeps marker line numbers aligned with the raw Bash artifact for progress-bar output", async () => {
		const server = scoringServer();
		const saved = new Map<string, string>();
		const artifactPublisher = async (content: string) => {
			const id = `progress-art-${saved.size + 1}`;
			saved.set(id, content);
			return { status: "published" as const, artifactId: id };
		};
		const command = `for i in $(seq 1 900); do if [ "$i" = 750 ]; then printf "row %04d needle padding padding padding\\rprogress %04d\\033[K\\n" "$i" "$i"; else printf "row %04d padding padding padding padding padding\\rprogress %04d\\033[K\\n" "$i" "$i"; fi; done`;
		const result = await executeBash(command, {
			settings: Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.url": server.url,
				"spotlight.timeoutMs": 5_000,
				"tools.artifactHeadBytes": 0,
			}),
			artifactPublisher,
			spotlightContext: { ...baseContext, source: command },
			oneShot: true,
			disableShellSnapshot: true,
			timeout: 15_000,
		});
		expect(result.shaping?.kind).toBe("spotlight");
		expect(result.output).toContain("row 0001 padding");
		expect(result.output).toContain("row 0750 needle");
		expect(result.output).toContain("row 0900 padding");
		const raw = saved.get(result.shaping!.artifactId)!;
		expect(raw).toContain("\r");
		expect(raw).toContain("\x1b[K");
		const artifactLines = raw.split("\n");
		if (artifactLines.at(-1) === "") artifactLines.pop();
		expect(artifactLines.length).toBe(900);
		for (const range of result.shaping!.omittedRanges) {
			expect(range.start).toBeGreaterThanOrEqual(1);
			expect(range.end).toBeLessThanOrEqual(artifactLines.length);
			expect(artifactLines[range.start - 1]!).toContain(`row ${String(range.start).padStart(4, "0")} `);
			expect(artifactLines[range.end - 1]!).toContain(`row ${String(range.end).padStart(4, "0")} `);
		}
	}, 20_000);

	test("leaves a minimized Bash result to the minimizer and makes no Spotlight line claims", async () => {
		const server = scoringServer();
		const originalText = Array.from(
			{ length: 200 },
			(_, i) => `original raw row ${i} padding padding padding padding`,
		).join("\n");
		const minimizedText = "minimized output line 1\nminimized output line 2\n";
		setShellFactoryForTests(() => ({
			run: async () => ({
				exitCode: 0,
				cancelled: false,
				timedOut: false,
				minimized: {
					filter: "probe",
					text: minimizedText,
					originalText,
					inputBytes: Buffer.byteLength(originalText),
					outputBytes: Buffer.byteLength(minimizedText),
				},
			}),
			abort: async () => undefined,
			close: async () => undefined,
		}));
		let savedOriginal: string | undefined;
		const result = await executeBash("unused", {
			settings: Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.url": server.url,
				"spotlight.timeoutMs": 1_000,
			}),
			oneShot: true,
			disableShellSnapshot: true,
			spotlightContext: baseContext,
			onMinimizedSave: async original => {
				savedOriginal = original;
				return { status: "saved", artifactId: "minimized-art", complete: true } as const;
			},
			timeout: 5_000,
		});
		expect(savedOriginal).toBe(originalText);
		expect(result.shaping).toBeUndefined();
		expect(result.output).toContain("minimized output line 1");
		expect(result.output).toContain("[raw output: artifact://minimized-art]");
		expect(result.output).not.toMatch(/lines? \d+(?:-\d+)? omitted/);
		expect(server.requests).toHaveLength(0);
	});

	test("is byte-identical to today when Bash Spotlight is off and makes no requests", async () => {
		const server = scoringServer();
		const command = `for i in $(seq 1 160); do printf "row %03d padding padding padding padding padding padding\\n" "$i"; done`;
		const options = {
			spotlightContext: baseContext,
			oneShot: true,
			disableShellSnapshot: true,
			timeout: 10_000,
		};
		const baseline = await executeBash(command, { ...options, settings: Settings.isolated() });
		const enabledButOff = await executeBash(command, {
			...options,
			settings: Settings.isolated({
				"spotlight.enabled": false,
				"spotlight.url": server.url,
				"spotlight.minBytes": 1,
			}),
		});
		expect(enabledButOff.output).toBe(baseline.output);
		expect(enabledButOff.shaping).toBeUndefined();
		expect(baseline.shaping).toBeUndefined();
		expect(server.requests).toHaveLength(0);
	});

	test("falls back byte-identically when the bash artifact is unavailable", async () => {
		const server = scoringServer();
		const artifactPublisher = async () => ({ status: "unavailable" as const });
		const command = `for i in $(seq 1 160); do printf "row %03d padding padding padding padding padding padding\\n" "$i"; done`;
		const baseOptions = {
			artifactPublisher,
			spotlightContext: baseContext,
			timeout: 10_000,
		};
		const baseline = await executeBash(command, {
			...baseOptions,
			settings: Settings.isolated({ "spotlight.enabled": false }),
		});
		const enabled = await executeBash(command, {
			...baseOptions,
			settings: Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.url": server.url,
				"spotlight.minBytes": 100,
			}),
		});
		expect(enabled.output).toBe(baseline.output);
		expect(enabled.shaping).toBeUndefined();
		expect(server.requests).toHaveLength(0);
	});
});
