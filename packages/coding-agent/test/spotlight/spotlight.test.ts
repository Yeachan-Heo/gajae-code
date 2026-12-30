import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { z } from "@gajae-code/ai";
import type { AssistantMessage, UserMessage } from "@gajae-code/ai/core";
import { Settings } from "../../src/config/settings";
import { executeBash } from "../../src/exec/bash-executor";
import { getSettingsForTab } from "../../src/modes/components/settings-defs";
import { createReadonlySessionManager, SessionManager } from "../../src/session/session-manager";
import { HttpSpotlightScorer } from "../../src/spotlight/client";
import { resolveSpotlightConfig, SPOTLIGHT_SEARCH_TOOLS } from "../../src/spotlight/config";
import { buildSpotlightCallContext } from "../../src/spotlight/context";
import { shapeSpotlightResult } from "../../src/spotlight/shape";
import type { SpotlightCallContext, SpotlightScorer } from "../../src/spotlight/types";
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
		).toEqual({ url: "http://127.0.0.1:9/score", timeoutMs: 2_000, minBytes: 4_096 });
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
		expect(result!.text).not.toContain("noise row 010");
		expect(result!.meta).toMatchObject({
			kind: "spotlight",
			artifactId: "art-shape-1",
			totalLines: 160,
		});
		expect(result!.meta.omittedRanges.length).toBeGreaterThan(0);
		expect(result!.meta.tokensBefore).toBeGreaterThan(result!.meta.tokensAfter);
	});

	test("preserves the untrusted fence and search structural lines", async () => {
		const lines = Array.from({ length: 120 }, (_, i) => {
			if (i === 0) return "# src/file.ts";
			if (i === 30) return "*31|needle match line";
			if (i === 80) return "error: failed to open file";
			return ` ${String(i).padStart(3, "0")}|noise ${i}`;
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
		expect(result!.text).toContain("*31|needle match line");
		expect(result!.text).toContain("error: failed to open file");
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

	test("rejects wrong-length scorer replies and non-saving selections", async () => {
		const lines = Array.from({ length: 100 }, (_, i) => `line ${i} padding padding padding padding`);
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
		const noSaving = await shapeSpotlightResult({
			text,
			baselineText: "line 0",
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(() => 1) },
			artifact: { save: async () => "art-1" },
		});
		expect(noSaving).toBeNull();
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
		const meta = (
			result.details as { meta?: { shaping?: { artifactId: string; tokensBefore: number; tokensAfter: number } } }
		)?.meta;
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
