import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import type { UserMessage } from "@gajae-code/ai/core";
import { toolWireSchema } from "@gajae-code/ai/utils/schema/wire";
import { Settings } from "../../src/config/settings";
import { executeBash } from "../../src/exec/bash-executor";
import { createReadonlySessionManager, SessionManager } from "../../src/session/session-manager";
import { Bm25SpotlightScorer, buildBm25Query, SPOTLIGHT_BM25_MAX_CANDIDATES } from "../../src/spotlight/bm25";
import { HttpSpotlightScorer } from "../../src/spotlight/client";
import { createSpotlightScorer, resolveSpotlightConfig } from "../../src/spotlight/config";
import { buildSpotlightCallContext } from "../../src/spotlight/context";
import { type ShapeSpotlightSuccess, shapeSpotlightResult } from "../../src/spotlight/shape";
import type { SpotlightCallContext } from "../../src/spotlight/types";
import { BUILTIN_TOOL_DESCRIPTORS, LazyAgentTool, type ToolSession } from "../../src/tools";
import { AstGrepTool } from "../../src/tools/ast-grep";
import { BashTool } from "../../src/tools/bash";
import { FindTool } from "../../src/tools/find";
import {
	resolveBashOutputSinkHeadBytes,
	resolveBashOutputSinkTailBytes,
	wrapToolWithMetaNotice,
} from "../../src/tools/output-meta";
import { SearchTool } from "../../src/tools/search";
import { tokenizeSearchText } from "../../src/utils/bm25";

function makeContext(overrides: Partial<SpotlightCallContext> = {}): SpotlightCallContext {
	return {
		task: "",
		recentTask: "",
		said: "",
		intent: "",
		searchTerms: "",
		commands: [],
		source: "",
		...overrides,
	};
}

function makeSearchTool(content: string): AgentTool {
	return {
		name: "search",
		description: "",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: content }] }),
	} as unknown as AgentTool;
}

function textOf(result: AgentToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function sampleLines(count: number, relevantIndexes: Record<number, string>): string[] {
	return Array.from({ length: count }, (_, index) => {
		if (relevantIndexes[index] !== undefined) return relevantIndexes[index]!;
		return ` ${String(index + 1).padStart(4, "0")}|noise padding padding padding padding ${index}`;
	});
}

async function shapeSearch(
	lines: string[],
	context: SpotlightCallContext,
	options?: { minBytes?: number; baselineTruncated?: boolean; baselineText?: string },
): Promise<{ shaped: ShapeSpotlightSuccess | null; saved: string[] }> {
	const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
	const saved: string[] = [];
	const shaped = await shapeSpotlightResult({
		text,
		baselineText: options?.baselineText ?? text,
		baselineTruncated: options?.baselineTruncated,
		toolKind: "search",
		context,
		scorer: new Bm25SpotlightScorer(),
		minBytes: options?.minBytes ?? 1,
		artifact: {
			save: async original => {
				saved.push(original);
				return "art-bm25";
			},
		},
	});
	return { shaped, saved };
}

describe("Shared search tokenizer and BM25 helpers", () => {
	test("handles paths, camelCase, snake_case, error codes, and numbers", () => {
		expect(tokenizeSearchText("/src/auth/LoginController.ts")).toEqual(
			expect.arrayContaining(["src", "auth", "login", "controller", "ts"]),
		);
		expect(tokenizeSearchText("getUserID")).toEqual(expect.arrayContaining(["get", "user", "id"]));
		expect(tokenizeSearchText("snake_case_name")).toEqual(expect.arrayContaining(["snake", "case", "name"]));
		expect(tokenizeSearchText("ERR_AUTH_401")).toEqual(expect.arrayContaining(["err", "auth", "401"]));
		expect(tokenizeSearchText("HTTP 401 Unauthorized")).toEqual(
			expect.arrayContaining(["http", "401", "unauthorized"]),
		);
		expect(tokenizeSearchText("ECONNREFUSED E401")).toEqual(expect.arrayContaining(["econnrefused", "e", "401"]));
	});

	test("segments CJK text into searchable terms without breaking", () => {
		const korean = tokenizeSearchText("로그인에 실패했습니다");
		const japanese = tokenizeSearchText("ログインに失敗しました");
		const chinese = tokenizeSearchText("登录失败");
		expect(korean.length).toBeGreaterThan(0);
		expect(japanese.length).toBeGreaterThan(0);
		expect(chinese.length).toBeGreaterThan(0);
		expect(tokenizeSearchText("로그인 실패")).toEqual(expect.arrayContaining(["로그", "그인"]));
		expect(tokenizeSearchText("ログイン失敗")).toEqual(expect.arrayContaining(["ログ", "グイ", "イン"]));
		expect(tokenizeSearchText("登录失败")).toEqual(expect.arrayContaining(["登录", "失败"]));
	});
});

describe("Built-in BM25 scorer without a URL", () => {
	test("uses BM25 when Spotlight is enabled and no URL is configured", async () => {
		const settings = Settings.isolated({ "spotlight.enabled": true });
		const config = resolveSpotlightConfig(settings)!;
		expect(config.url).toBeUndefined();
		expect(config.timeoutMs).toBe(2_000);
		const scorer = await createSpotlightScorer(settings, config);
		expect(scorer).toBeInstanceOf(Bm25SpotlightScorer);
	});

	test("forwards recent request and search terms in the existing HTTP state keys", async () => {
		const captured: {
			value: { state?: { task?: string; intent?: string; commands?: string[]; said?: string } } | null;
		} = { value: null };
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				captured.value = (await request.json()) as typeof captured.value;
				return new Response(JSON.stringify({ answers: { line: { scores: [1] } } }), {
					headers: { "content-type": "application/json" },
				});
			},
		});
		try {
			const scorer = new HttpSpotlightScorer({
				url: `http://127.0.0.1:${server.port}/score`,
				timeoutMs: 1_000,
				redact: text => text.replaceAll("bm25-secret", "[REDACTED]"),
			});
			const scores = await scorer.score(
				["line"],
				makeContext({
					task: "Old login task",
					recentTask: "New migration task bm25-secret",
					said: "checking",
					intent: "Locate error",
					searchTerms: "login 401 bm25-secret",
					commands: ["cat bm25-secret.log"],
				}),
			);
			expect(scores).toEqual([1]);
			expect(captured.value?.state).toEqual({
				task: "New migration task [REDACTED]\nEarlier request: Old login task",
				commands: ["cat [REDACTED].log"],
				said: "checking",
				intent: "Locate error login 401 [REDACTED]",
			});
			expect(Object.keys(captured.value?.state ?? {}).sort()).toEqual(["commands", "intent", "said", "task"]);
		} finally {
			server.stop(true);
		}
	});

	test("keeps the HTTP scorer when a URL is configured", async () => {
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"spotlight.url": "http://127.0.0.1:9/score",
		});
		const config = resolveSpotlightConfig(settings)!;
		expect(config.url).toBe("http://127.0.0.1:9/score");
		const scorer = await createSpotlightScorer(settings, config);
		expect(scorer).not.toBeInstanceOf(Bm25SpotlightScorer);
		expect(scorer?.constructor.name).toBe("HttpSpotlightScorer");
	});

	test("rejects an explicit invalid URL instead of silently using BM25", () => {
		expect(
			resolveSpotlightConfig(
				Settings.isolated({ "spotlight.enabled": true, "spotlight.url": "ftp://127.0.0.1/score" }),
			),
		).toBeUndefined();
	});

	test("ranks matching lines higher than noise", async () => {
		const scorer = new Bm25SpotlightScorer();
		const scores = await scorer.score(
			["noise padding padding", "HTTP 401: JWT token expired during login", "noise padding padding"],
			makeContext({ searchTerms: "login auth jwt expired 401" }),
		);
		expect(scores).not.toBeNull();
		expect(scores![1]!).toBeGreaterThan(scores![0]!);
		expect(scores![1]!).toBeGreaterThan(scores![2]!);
	});

	test("uses recent request over the first request after a task change", async () => {
		const oldTask = "Fix the login flow";
		const newTask = "Debug why the database migration fails";
		const context = makeContext({ task: oldTask, recentTask: newTask });
		const query = buildBm25Query(context);
		expect(query.get("migration")).toBeGreaterThan(query.get("login")!);
		const scores = await new Bm25SpotlightScorer().score(
			[
				"login flow regression test passes",
				"database migration fails with lock timeout",
				"unrelated padding padding padding",
			],
			context,
		);
		expect(scores![1]!).toBeGreaterThan(scores![0]!);
	});

	test("returns null when no term matches or all scores are equal", async () => {
		const scorer = new Bm25SpotlightScorer();
		expect(await scorer.score(["alpha", "beta"], makeContext({ intent: "login" }))).toBeNull();
		expect(await scorer.score(["login alpha", "login beta"], makeContext({ intent: "login" }))).toBeNull();
		expect(await scorer.score(["alpha", "beta"], makeContext())).toBeNull();
		const controller = new AbortController();
		controller.abort();
		expect(await scorer.score(["login"], makeContext({ intent: "login" }), controller.signal)).toBeNull();
		expect(await scorer.score([], makeContext({ intent: "login" }))).toEqual([]);
	});

	test("uses search terms in shaped search output with no network and keeps relevant lines", async () => {
		const settings = Settings.isolated({ "spotlight.enabled": true, "spotlight.minBytes": 1 });
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "Find why login fails", timestamp: 1 } as UserMessage);
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const lines = sampleLines(220, {
			20: "*21|src/auth: HTTP 401 Unauthorized: JWT token expired during login",
			40: "*41|noise unrelated row",
			120: "*121|handler login failed after token expired",
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const result = await wrapToolWithMetaNotice(makeSearchTool(text)).execute(
			"bm25-call",
			{ searchTerms: "login auth JWT expired 401" },
			undefined,
			undefined,
			context,
		);
		const shaped = textOf(result);
		const meta = (result.details as { meta?: { shaping?: { tokensBefore: number; tokensAfter: number } } })?.meta
			?.shaping;
		expect(meta).toBeDefined();
		expect(meta!.tokensAfter).toBeLessThan(meta!.tokensBefore);
		expect(shaped).toContain("HTTP 401 Unauthorized: JWT token expired during login");
		expect(shaped).toContain("handler login failed after token expired");
		expect(shaped).toContain("omitted");
	});

	test("Korean intent over an English log has no BM25 signal and returns today's output unchanged", async () => {
		const settings = Settings.isolated({ "spotlight.enabled": true, "spotlight.minBytes": 1 });
		const lines = sampleLines(160, {
			20: "*21|HTTP 401 Unauthorized: JWT token expired during login",
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;

		const manager = SessionManager.inMemory();
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const baseline = await wrapToolWithMetaNotice(makeSearchTool(text)).execute(
			"bm25-korean",
			{ intent: "로그인 실패 원인" },
			undefined,
			undefined,
			context,
		);
		const contextEnabled = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const result = await wrapToolWithMetaNotice(makeSearchTool(text)).execute(
			"bm25-korean",
			{ intent: "로그인 실패 원인" },
			undefined,
			undefined,
			contextEnabled,
		);
		expect(textOf(result)).toBe(textOf(baseline));
		expect((result.details as { meta?: { shaping?: unknown } } | undefined)?.meta?.shaping).toBeUndefined();

		const direct = await shapeSearch(lines, makeContext({ intent: "로그인 실패 원인" }));
		expect(direct.shaped).toBeNull();
		expect(direct.saved).toHaveLength(0);
	});

	test("CJK query over CJK result scores and shapes without breaking", async () => {
		const lines = sampleLines(140, {
			30: "*31|認証エラー: ログインに失敗しました",
			70: "*71|設定を読み込みました",
		});
		const { shaped } = await shapeSearch(lines, makeContext({ searchTerms: "ログイン 失敗" }));
		expect(shaped).not.toBeNull();
		expect(shaped!.text).toContain("ログインに失敗しました");
	});

	test("Bash BM25 shaping works with no URL and keeps matching lines", async () => {
		const settings = Settings.isolated({ "spotlight.enabled": true });
		const saved = new Map<string, string>();
		const artifactPublisher = async (content: string) => {
			const id = `bash-bm25-${saved.size + 1}`;
			saved.set(id, content);
			return { status: "published" as const, artifactId: id };
		};
		const command = `for i in $(seq 1 260); do if [ "$i" = "77" ]; then echo "target needle row $i"; else echo "noise row $i padding padding padding padding padding"; fi; done`;
		const result = await executeBash(command, {
			settings,
			spillThreshold: resolveBashOutputSinkTailBytes(settings),
			headBytes: resolveBashOutputSinkHeadBytes(settings),
			artifactPublisher,
			spotlightContext: makeContext({ searchTerms: "needle target" }),
			baselineIncludesTruncationNotice: true,
			oneShot: true,
			disableShellSnapshot: true,
			timeout: 15_000,
		});
		expect(result.shaping).toBeDefined();
		expect(result.output).toContain("target needle row 77");
		expect(result.output).toContain("omitted");
		expect(result.output).toContain("artifact://");
	});

	test("never produces a larger result and returns null when no signal or artifact save fails", async () => {
		const lines = sampleLines(180, {
			40: "*41|needle authentication failure payload",
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const baseline = estimateTextTokensHeuristic(text);

		const shaped = await shapeSearch(lines, makeContext({ searchTerms: "needle authentication" }));
		expect(shaped.shaped).not.toBeNull();
		expect(estimateTextTokensHeuristic(shaped.shaped!.text)).toBeLessThanOrEqual(baseline);
		expect(shaped.shaped!.meta.tokensAfter).toBeLessThanOrEqual(shaped.shaped!.meta.tokensBefore);
		expect(shaped.shaped!.text).toContain("needle authentication failure payload");
		expect(shaped.shaped!.text).toContain(`artifact://${shaped.shaped!.meta.artifactId}`);

		const failedArtifact = await shapeSpotlightResult({
			text,
			baselineText: text,
			toolKind: "search",
			context: makeContext({ searchTerms: "needle authentication" }),
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => undefined },
		});
		expect(failedArtifact).toBeNull();

		const noSignal = await shapeSpotlightResult({
			text,
			baselineText: text,
			toolKind: "search",
			context: makeContext({ intent: "no-such-term-xyz" }),
			scorer: new Bm25SpotlightScorer(),
			minBytes: 1,
			artifact: { save: async () => "art" },
		});
		expect(noSignal).toBeNull();
	});

	test("extracts search terms into context without changing source or leaking secrets", () => {
		const secret = "bm25-secret-value-123456";
		const redact = (text: string) => text.replaceAll(secret, "[REDACTED]");
		const context = buildSpotlightCallContext({
			branch: [],
			toolName: "search",
			params: { pattern: "needle", searchTerms: `login ${secret} 401` },
			redact,
		});
		expect(context.searchTerms).toBe("login [REDACTED] 401");
		expect(context.source).not.toContain("searchTerms");
		expect(context.source).not.toContain("login");
		expect(context.source).not.toContain(secret);
	});

	test("keeps tool schemas byte-identical when Spotlight is off and adds searchTerms when on", () => {
		const disabled = Settings.isolated({ "spotlight.enabled": false });
		const enabled = Settings.isolated({ "spotlight.enabled": true });
		const makeSession = (settings: Settings): ToolSession =>
			({
				settings,
				cwd: "/tmp",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			}) as unknown as ToolSession;
		const disabledTools = [
			["bash", new BashTool(makeSession(disabled))],
			["search", new SearchTool(makeSession(disabled))],
			["find", new FindTool(makeSession(disabled))],
			["ast_grep", new AstGrepTool(makeSession(disabled))],
		] as const;
		const expectedDisabledHashes: Record<string, string> = {
			bash: "1ba1ee4088572bfb4252752fda2ed6bded981ec3d57d3d2129bc8d3ad02b786c",
			search: "f21c6e422670ded454c8a122b77a1294a6d8348bd7168c92d72afa2c3f17740e",
			find: "5e3f0689fa5e166565b8b1ec31a8908dc3a4c04d60a24b009ba46af13d6c9a5b",
			ast_grep: "b63b81a8438966632ad1046974f6539745aed02242ca3ce937b9facbf4cfb379",
		};
		for (const [name, tool] of disabledTools) {
			const wire = JSON.stringify(toolWireSchema(tool));
			expect(crypto.createHash("sha256").update(wire).digest("hex")).toBe(expectedDisabledHashes[name]!);
			expect(wire).not.toContain("searchTerms");
		}
		const enabledTools = [
			new BashTool(makeSession(enabled)),
			new SearchTool(makeSession(enabled)),
			new FindTool(makeSession(enabled)),
			new AstGrepTool(makeSession(enabled)),
		];
		for (const tool of enabledTools) {
			const schema = toolWireSchema(tool);
			const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
			expect(properties.searchTerms).toMatchObject({ type: "string" });
			expect(String(properties.searchTerms?.description)).toContain("When a result is large");
			expect(schema.required ?? []).not.toContain("searchTerms");
		}
	});

	test("deferred discoverable tools advertise the enabled Spotlight schema and keep it stable after materialization", async () => {
		const makeSession = (settings: Settings): ToolSession =>
			({
				settings,
				cwd: "/tmp",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			}) as unknown as ToolSession;
		const enabledSession = makeSession(Settings.isolated({ "spotlight.enabled": true }));
		for (const name of ["search", "find", "ast_grep"] as const) {
			const descriptor = BUILTIN_TOOL_DESCRIPTORS[name]!;
			const lazy = new LazyAgentTool(descriptor, undefined, () => descriptor.load(enabledSession), enabledSession);
			const before = JSON.stringify(toolWireSchema(lazy));
			expect(before).toContain('"searchTerms"');
			await lazy.materialize();
			expect(JSON.stringify(toolWireSchema(lazy))).toBe(before);
		}
		const disabledSession = makeSession(Settings.isolated({ "spotlight.enabled": false }));
		for (const name of ["search", "find", "ast_grep"] as const) {
			const descriptor = BUILTIN_TOOL_DESCRIPTORS[name]!;
			const lazy = new LazyAgentTool(descriptor, undefined, () => descriptor.load(disabledSession), disabledSession);
			const before = JSON.stringify(toolWireSchema(lazy));
			expect(before).not.toContain('"searchTerms"');
			await lazy.materialize();
			expect(JSON.stringify(toolWireSchema(lazy))).toBe(before);
		}
	});

	test("already-loaded tools refresh the searchTerms schema when spotlight.enabled changes", () => {
		const settings = Settings.isolated({ "spotlight.enabled": false });
		const session = {
			settings,
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;
		const tools = [
			["bash", new BashTool(session)],
			["search", new SearchTool(session)],
			["find", new FindTool(session)],
			["ast_grep", new AstGrepTool(session)],
		] as const;
		const offWires = new Map<string, string>();
		for (const [name, tool] of tools) {
			const wire = JSON.stringify(toolWireSchema(tool));
			offWires.set(name, wire);
			expect(wire).not.toContain('"searchTerms"');
		}
		settings.set("spotlight.enabled", true);
		for (const [, tool] of tools) {
			const schema = toolWireSchema(tool);
			const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
			expect(properties.searchTerms).toMatchObject({ type: "string" });
		}
		settings.set("spotlight.enabled", false);
		for (const [name, tool] of tools) {
			expect(JSON.stringify(toolWireSchema(tool))).toBe(offWires.get(name)!);
		}
	});

	test("falls back to today's output above the local scorer candidate bound", async () => {
		const items = Array.from({ length: SPOTLIGHT_BM25_MAX_CANDIDATES + 10 }, (_, index) =>
			index === 5_000 ? "needle login target row" : `noise row ${index} padding padding padding padding`,
		);
		expect(await new Bm25SpotlightScorer().score(items, makeContext({ searchTerms: "needle login" }))).toBeNull();
		const text = items.join("\n");
		const shaped = await shapeSpotlightResult({
			text,
			baselineText: text,
			toolKind: "bash",
			context: makeContext({ searchTerms: "needle login" }),
			scorer: new Bm25SpotlightScorer(),
			artifact: { save: async () => "over-bound" },
		});
		expect(shaped).toBeNull();
	});

	test("searchTerms never changes what SearchTool executes", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "spotlight-search-terms-"));
		try {
			await Bun.write(path.join(root, "sample.txt"), "needle one\nnoise\nneedle two\n");
			const session = {
				cwd: root,
				hasUI: false,
				settings: Settings.isolated({ "spotlight.enabled": true, "spotlight.minBytes": 1_000_000 }),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			} as unknown as ToolSession;
			const tool = new SearchTool(session);
			const without = await tool.execute("call-1", { pattern: "needle", paths: ["sample.txt"] });
			const withTerms = await tool.execute("call-2", {
				pattern: "needle",
				paths: ["sample.txt"],
				searchTerms: "login auth jwt",
			});
			expect(withTerms.content).toEqual(without.content);
			expect(textOf(withTerms)).toContain("needle one");
			expect(textOf(withTerms)).toContain("needle two");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("scores and shapes a 5,000-line result quickly", async () => {
		const lines = sampleLines(5000, {
			2500: "target needle authentication failed with code 401",
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const context = makeContext({ searchTerms: "needle authentication 401" });
		const started = performance.now();
		for (let i = 0; i < 3; i++) {
			const shaped = await shapeSpotlightResult({
				text,
				baselineText: text,
				toolKind: "search",
				context,
				scorer: new Bm25SpotlightScorer(),
				artifact: { save: async () => "perf-artifact" },
			});
			expect(shaped).not.toBeNull();
			expect(shaped!.text).toContain("target needle authentication failed with code 401");
		}
		const elapsedPerRun = (performance.now() - started) / 3;
		expect(elapsedPerRun).toBeLessThan(200);
	});
});
