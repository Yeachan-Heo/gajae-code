import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool, type AgentToolContext, type AgentToolResult } from "@gajae-code/agent-core";
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import { getBundledModel, z } from "@gajae-code/ai";
import type { AssistantMessage, UserMessage } from "@gajae-code/ai/core";
import type { GrepResult, grep as grepFn } from "@gajae-code/natives";
import { AsyncJobManager } from "../../src/async";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import * as pythonExecutor from "../../src/eval/py/executor";
import { type BashResult, executeBash, setShellFactoryForTests } from "../../src/exec/bash-executor";
import { createMaskedStreamBatcher } from "../../src/exec/masked-stream-batcher";
import { ExtensionRuntime } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { HttpGillScorer, MAX_GILL_RESPONSE_BYTES } from "../../src/gill/client";
import * as gillConfig from "../../src/gill/config";
import {
	createGillScorerDetailed,
	createOutboundRedactor,
	GILL_MIN_BYTES_DEFAULT,
	GILL_SEARCH_TOOLS,
	GILL_TIMEOUT_MAX_MS,
	gillTriggerBytes,
	resolveGillConfig,
} from "../../src/gill/config";
import { buildGillCallContext } from "../../src/gill/context";
import { GILL_BASH_WINDOW_BUDGET, GILL_MIN_SAVED_TOKENS, shapeGillResult } from "../../src/gill/shape";
import type { GillCallContext, GillScorer, GillShapingMeta } from "../../src/gill/types";
import { getSettingsForTab } from "../../src/modes/components/settings-defs";
import * as masterCli from "../../src/sdk/cli/master-cli";
import { createSdkOperatorControls } from "../../src/sdk/operator-controls";
import { wrapCursorPerCallSearchTool } from "../../src/sdk/session";
import { loadSecretsWithStatus } from "../../src/secrets";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import type { ClientBridge, ClientBridgeTerminalHandle } from "../../src/session/client-bridge";
import {
	createReadonlySessionManager,
	type SessionArtifactPublication,
	SessionManager,
} from "../../src/session/session-manager";
import {
	awaitBoundedArtifactOperation,
	DEFAULT_ARTIFACT_MAX_BYTES,
	MAX_PENDING_ARTIFACT_OPERATIONS,
	runWithOutputRedaction,
	truncateHeadBytes,
} from "../../src/session/streaming-output";
import type { ToolSession } from "../../src/tools";
import { AstGrepTool } from "../../src/tools/ast-grep";
import { BashTool, saveBashOriginalArtifactForTests } from "../../src/tools/bash";
import { MonitorTool } from "../../src/tools/monitor";
import {
	formatOutputNotice,
	OutputMetaBuilder,
	redactCompletionText,
	resolveBashOutputSinkHeadBytes,
	resolveBashOutputSinkTailBytes,
	saveMaskedGillArtifact,
	stripOutputNotice,
	wrapToolWithMetaNotice,
} from "../../src/tools/output-meta";
import { SearchTool } from "../../src/tools/search";
import { ToolAbortError, ToolError } from "../../src/tools/tool-errors";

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

const baseContext: GillCallContext = {
	task: "Find the failing test",
	recentTask: "Find the failing test",
	said: "I'll inspect the output",
	intent: "Locate the error",
	searchTerms: "",
	commands: ["npm test"],
	source: "npm test",
};

function scoringServer(): { url: string; requests: WireBody[] } {
	return startScoringServer(body => {
		const scores = body.items.map(item => (item.includes("needle") ? 1 : 0));
		return Response.json({ answers: { line: { scores } }, usage: { input_tokens: 12 } });
	});
}

function noiseScoringServer(noise: number): { url: string; requests: WireBody[] } {
	return startScoringServer(body => {
		const scores = body.items.map(item => (item.includes("needle") ? 0.95 : noise));
		return Response.json({ answers: { line: { scores } }, usage: { input_tokens: 12 } });
	});
}

function bashTodayVisible(result: BashResult): string {
	const builder = new OutputMetaBuilder();
	builder.truncationFromSummary(result, { direction: "tail" });
	return `${result.output}${formatOutputNotice(builder.get())}`;
}

function createPtyTestUi(): NonNullable<AgentToolContext["ui"]> {
	return {
		custom<T>(factory: unknown): Promise<T> {
			const result = Promise.withResolvers<T>();
			let component: { dispose?: () => void } | undefined;
			const done = (value: T) => {
				component?.dispose?.();
				result.resolve(value);
			};
			try {
				component = (
					factory as (
						tui: { terminal: { rows: number; columns: number }; requestRender: () => void },
						theme: Record<string, never>,
						keybindings: Record<string, never>,
						done: (result: T) => void,
					) => { dispose?: () => void }
				)({ terminal: { rows: 40, columns: 120 }, requestRender: () => {} }, {}, {}, done);
			} catch (error) {
				result.reject(error);
			}
			return result.promise;
		},
	} as unknown as NonNullable<AgentToolContext["ui"]>;
}

async function runBashModelPath(
	command: string,
	settings: Settings,
	options?: { timeout?: number },
): Promise<{ result: BashResult; saved: Map<string, string> }> {
	const saved = new Map<string, string>();
	const artifactPublisher = async (content: string) => {
		const id = `bash-model-${saved.size + 1}`;
		saved.set(id, content);
		return { status: "published" as const, artifactId: id };
	};
	const result = await executeBash(command, {
		settings,
		spillThreshold: resolveBashOutputSinkTailBytes(settings),
		headBytes: resolveBashOutputSinkHeadBytes(settings),
		artifactPublisher,
		gillContext: baseContext,
		baselineIncludesTruncationNotice: true,
		oneShot: true,
		disableShellSnapshot: true,
		timeout: options?.timeout ?? 15_000,
	});
	return { result, saved };
}

async function runSearchModelPath(
	input: string,
	settings: Settings,
): Promise<{ result: AgentToolResult; text: string; shaping?: GillShapingMeta }> {
	const manager = SessionManager.inMemory();
	const context = {
		settings,
		sessionManager: createReadonlySessionManager(manager),
	} as unknown as AgentToolContext;
	const result = await wrapToolWithMetaNotice(makeSearchTool("search", [{ type: "text", text: input }])).execute(
		"search-model-call",
		{},
		undefined,
		undefined,
		context,
	);
	const meta = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta;
	return { result, text: textOf(result), shaping: meta?.shaping };
}

function textOf(result: AgentToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

/** Search output with an exact UTF-8 byte length, above the Gill window budget. */
function gillExactPayload(bytes: number): string {
	const lines: string[] = [];
	let used = 0;
	let index = 0;
	while (true) {
		const line = index === 0 ? "needle head padding padding padding" : `needle row ${index} padding padding padding`;
		const add = Buffer.byteLength(line, "utf-8") + (lines.length > 0 ? 1 : 0);
		if (used + add > bytes - 40) break;
		lines.push(line);
		used += add;
		index++;
	}
	const remaining = bytes - used - 1;
	const base = "needle tail ";
	if (remaining < base.length + 1) throw new Error("payload too small");
	lines.push(base + "x".repeat(remaining - base.length));
	const text = lines.join("\n");
	if (Buffer.byteLength(text, "utf-8") !== bytes) throw new Error("payload byte length mismatch");
	return text;
}

function makeSearchTool(name: string, content: AgentToolResult["content"], details?: unknown): AgentTool {
	const result: AgentToolResult = details === undefined ? { content } : { content, details };
	return {
		name,
		description: "",
		parameters: z.object({}),
		execute: async () => result,
	} as unknown as AgentTool;
}

describe("Gill HTTP client", () => {
	test("POSTs the omp wire format and returns scores", async () => {
		const server = startScoringServer(body => {
			expect(body.model).toBe("gjc-gill");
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
		const scorer = new HttpGillScorer({ url: server.url, timeoutMs: 1_000 });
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
		const scorer = new HttpGillScorer({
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
		const scorer = new HttpGillScorer({ url: server.url, timeoutMs: 40 });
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
		const scorer = new HttpGillScorer({ url: server.url, timeoutMs: 1_000 });
		for (let i = 0; i < replies.length; i++) {
			expect(await scorer.score(["a", "b", "c"], baseContext)).toBeNull();
		}
	});

	test("does not follow redirects", async () => {
		const target = startScoringServer(() => Response.json({ answers: { line: { scores: [1] } } }));
		const redirect = startScoringServer(() => new Response(null, { status: 302, headers: { location: target.url } }));
		const scorer = new HttpGillScorer({ url: redirect.url, timeoutMs: 1_000 });
		expect(await scorer.score(["one"], baseContext)).toBeNull();
		expect(redirect.requests).toHaveLength(1);
		expect(target.requests).toHaveLength(0);
	});

	test("rejects an oversized response body", async () => {
		const oversized = JSON.stringify({
			answers: { line: { scores: [1] } },
			padding: "x".repeat(MAX_GILL_RESPONSE_BYTES),
		});
		const server = startScoringServer(() => new Response(oversized, { status: 200 }));
		const scorer = new HttpGillScorer({ url: server.url, timeoutMs: 1_000 });
		expect(Buffer.byteLength(oversized, "utf-8")).toBeGreaterThan(MAX_GILL_RESPONSE_BYTES);
		expect(await scorer.score(["one"], baseContext)).toBeNull();
	});

	test("returns null on cancellation and pre-aborted signals", async () => {
		const server = startScoringServer(async () => {
			await Bun.sleep(300);
			return Response.json({ answers: { line: { scores: [1] } } });
		});
		const scorer = new HttpGillScorer({ url: server.url, timeoutMs: 1_000 });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const started = Date.now();
		expect(await scorer.score(["one"], baseContext, controller.signal)).toBeNull();
		expect(Date.now() - started).toBeLessThan(500);
		const preAborted = new AbortController();
		preAborted.abort();
		expect(await scorer.score(["one"], baseContext, preAborted.signal)).toBeNull();
	});

	test("is enabled by default while decision fallback and lossy preview stay off", () => {
		const settings = Settings.isolated();
		expect(settings.get("gill.enabled")).toBe(true);
		expect(settings.get("gill.preview.enabled")).toBe(true);
		expect(settings.get("gill.preview.lossy")).toBe(false);
		expect(settings.get("gill.guards.enabled")).toBe(true);
		expect(settings.get("gill.exhaustive.enabled")).toBe(true);
		expect(settings.get("gill.decision.enabled")).toBe(false);
		expect(resolveGillConfig(settings)).toMatchObject({
			lossyPreviewEnabled: false,
			previewEnabled: true,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		});
	});

	test("invalid or missing config yields null and no endpoint default", async () => {
		const invalid = new HttpGillScorer({ url: "not a url", timeoutMs: 50 });
		expect(await invalid.score(["one"], baseContext)).toBeNull();
		expect(resolveGillConfig(Settings.isolated({ "gill.enabled": false }))).toBeUndefined();
		expect(resolveGillConfig(Settings.isolated())).toEqual({
			timeoutMs: 2_000,
			minBytes: 2_600,
			previewEnabled: true,
			exactPreviewNoticeEnabled: false,
			firstRequestPreviewEnabled: false,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		});
		expect(resolveGillConfig(Settings.isolated({ "gill.enabled": true }))).toEqual({
			timeoutMs: 2_000,
			minBytes: GILL_MIN_BYTES_DEFAULT,
			previewEnabled: true,
			exactPreviewNoticeEnabled: false,
			firstRequestPreviewEnabled: false,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		});
		expect(
			resolveGillConfig(Settings.isolated({ "gill.enabled": true, "gill.url": "http://127.0.0.1:9/score" })),
		).toEqual({
			url: "http://127.0.0.1:9/score",
			timeoutMs: 2_000,
			minBytes: GILL_MIN_BYTES_DEFAULT,
			previewEnabled: true,
			exactPreviewNoticeEnabled: false,
			firstRequestPreviewEnabled: false,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		});
		expect(GILL_MIN_BYTES_DEFAULT).toBe(2_600);
		expect(gillTriggerBytes({ minBytes: GILL_MIN_BYTES_DEFAULT }, "search")).toBe(2_600);
		expect(gillTriggerBytes({ minBytes: GILL_MIN_BYTES_DEFAULT }, "bash")).toBe(3_900);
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
		const context = buildGillCallContext({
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

	test("redacts full context values before applying field and command limits", () => {
		const secret = "boundary-secret-1234567890";
		const redact = (text: string) => text.replaceAll(secret, "[REDACTED]");
		const pad = "a".repeat(1_990);
		const commandPad = "b".repeat(490);
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: `${pad}${secret}tail`,
			timestamp: 1,
		} as UserMessage);
		manager.appendMessage({
			role: "assistant",
			content: [
				{ type: "text", text: `${pad}${secret}tail` },
				{ type: "toolCall", id: "old-call", name: "bash", arguments: { command: `${commandPad}${secret}tail` } },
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
		const context = buildGillCallContext({
			branch: manager.getBranch(),
			toolName: "search",
			params: { intent: `${pad}${secret}tail` },
			source: `${pad}${secret}tail`,
			redact,
		});
		for (const value of [context.task, context.said, context.intent, context.source, ...context.commands]) {
			expect(value).not.toContain(secret);
			expect(value).not.toContain(secret.slice(0, 12));
			expect(value).toContain("[REDACTED]");
		}
		expect(context.task.endsWith("[REDACTED]")).toBe(true);
		expect(context.said.endsWith("[REDACTED]")).toBe(true);
		expect(context.intent.endsWith("[REDACTED]")).toBe(true);
		expect(context.source.endsWith("[REDACTED]")).toBe(true);
		expect(context.commands[0]?.endsWith("[REDACTED]")).toBe(true);
	});

	test("redacts secret parameter values before JSON serialization in the source", () => {
		const secret = 'multiline-secret\n"quoted"\\backslash';
		const redact = (text: string) => text.replaceAll(secret, "[REDACTED]");
		const context = buildGillCallContext({
			branch: [],
			toolName: "search",
			params: { pattern: `${"p".repeat(1_970)}${secret}`, nested: { note: secret } },
			redact,
		});
		expect(context.source).toContain("[REDACTED]");
		expect(context.source).not.toContain("multiline-secret");
		expect(context.source).not.toContain("quoted");
		expect(context.source).not.toContain("backslash");
	});
});

describe("Gill line shaping", () => {
	test("keeps head, tail, error/failure, and top-scored lines and names omitted ranges + artifact", async () => {
		const lines = Array.from({ length: 160 }, (_, i) => {
			if (i === 0) return "HEAD first line";
			if (i === 159) return "TAIL last line";
			if (i === 79) return "fatal error: connection refused";
			if (i === 40) return "needle row with the answer";
			return `noise row ${String(i).padStart(3, "0")} padding padding padding`;
		});
		const text = `${lines.join("\n")}\n`;
		const baselineText = text;
		let savedOriginal = "";
		const scorer: GillScorer = {
			score: async items => items.map(item => (item.includes("needle") ? 0.95 : 0.01)),
		};
		const result = await shapeGillResult({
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
			kind: "gill",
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
		const baselineText = text;
		const result = await shapeGillResult({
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

	test("keeps grouped search headings with their selected matches", async () => {
		const groups: string[][] = [];
		for (let i = 0; i < 18; i++) {
			const dir = `packages/very/long/directory/path/segment-${String(i).padStart(2, "0")}-${"d".repeat(250)}`;
			const file = `file-${String(i).padStart(2, "0")}-${"f".repeat(60)}.ts`;
			groups.push([
				`# ${dir}/`,
				`## ${file}`,
				i === 12 ? "*1|target-needle match" : `*1|noise match ${String(i).padStart(2, "0")} padding padding`,
			]);
		}
		const lines: string[] = [];
		for (const group of groups) {
			if (lines.length > 0) lines.push("");
			lines.push(...group);
		}
		const text = lines.join("\n");
		const targetGroup = groups[12]!;
		const result = await shapeGillResult({
			text,
			baselineText: text,
			toolKind: "search",
			context: baseContext,
			scorer: { score: async items => items.map(item => (item.includes("target-needle") ? 1 : 0)) },
			artifact: { existingId: "grouped-headings-1" },
		});
		expect(result).not.toBeNull();
		const shaped = result!.text;
		expect(shaped).toContain("target-needle match");
		expect(shaped).toContain(targetGroup[0]!);
		expect(shaped).toContain(targetGroup[1]!);
		for (const group of groups) {
			if (shaped.includes(group[1]!)) expect(shaped).toContain(group[0]!);
			if (shaped.includes(group[2]!)) {
				expect(shaped).toContain(group[0]!);
				expect(shaped).toContain(group[1]!);
			}
		}
		expect(groups.some(group => !shaped.includes(group[2]!))).toBe(true);
	});

	test("returns null when the scorer fails, throws, cancels, or the artifact cannot be saved", async () => {
		const lines = Array.from({ length: 120 }, (_, i) => `line ${i} padding padding padding padding`);
		const text = lines.join("\n");
		const baselineText = text;
		const baseInput = {
			text,
			baselineText,
			toolKind: "bash" as const,
			context: baseContext,
			scorer: { score: async () => null } satisfies GillScorer,
			artifact: { save: async () => "art-1" },
		};
		expect(await shapeGillResult(baseInput)).toBeNull();
		expect(
			await shapeGillResult({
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
			await shapeGillResult({
				...baseInput,
				signal: abort.signal,
				scorer: { score: async items => items.map(() => 1) },
			}),
		).toBeNull();
		expect(
			await shapeGillResult({
				...baseInput,
				scorer: { score: async items => items.map(item => (item.includes("line 20 ") ? 1 : 0)) },
				artifact: { save: async () => undefined },
			}),
		).toBeNull();
	});

	test("rejects wrong-length scorer replies and selections that cannot fit the forced frame", async () => {
		const lines = Array.from({ length: 160 }, (_, i) => `line ${i} padding padding padding padding`);
		const text = lines.join("\n");
		const baselineText = text;
		const shaped = await shapeGillResult({
			text,
			baselineText,
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async () => [1, 2] },
			artifact: { save: async () => "art-1" },
		});
		expect(shaped).toBeNull();
		const hugeFrameLines = Array.from({ length: 8 }, (_, i) => `line ${i} ${"x".repeat(640)}`);
		const noRoom = await shapeGillResult({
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
		const result = await shapeGillResult({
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

	test("protects exit statuses and HTTP 4xx/5xx but shapes 2xx/3xx status lines", async () => {
		const lines = Array.from({ length: 1000 }, (_, i) => {
			if (i < 3) return `head line ${i}`;
			if (i >= 997) return `tail line ${i}`;
			if (i === 100) return "exit status: 7";
			if (i === 150) return "exit code: 3";
			if (i === 200) return "worker finished status=0 padding padding padding";
			if (i === 300) return "GET /a status=200 padding padding padding";
			if (i === 400) return "GET /b status=302 padding padding padding";
			if (i === 500) return "GET /c status=404 padding padding padding";
			if (i === 600) return "GET /d status=500 padding padding padding";
			if (i === 550) return '192.0.2.1 - - [10/Oct/2025:13:55:36 +0000] "GET /missing HTTP/1.1" 404 153';
			if (i === 560) return "HTTP/1.1 503 Service Unavailable padding padding";
			if (i === 570) return '192.0.2.1 - - [10/Oct/2025:13:55:36 +0000] "GET /ok HTTP/1.1" 200 100';
			if (i === 800) return "needle target row 800 padding padding padding";
			return `row ${i} padding padding padding padding padding`;
		});
		const result = await shapeGillResult({
			text: lines.join("\n"),
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(item => (item.includes("needle") ? 1 : 0)) },
			artifact: { existingId: "bash-status-1" },
		});
		expect(result).not.toBeNull();
		for (const kept of [
			"exit status: 7",
			"exit code: 3",
			"worker finished status=0",
			"GET /c status=404",
			"GET /d status=500",
			'GET /missing HTTP/1.1" 404 153',
			"HTTP/1.1 503 Service Unavailable",
		]) {
			expect(result!.text).toContain(kept);
		}
		expect(result!.text).not.toContain("GET /a status=200");
		expect(result!.text).not.toContain("GET /b status=302");
		expect(result!.text).not.toContain('GET /ok HTTP/1.1" 200 100');
		expect(result!.meta.keptLines).toBeLessThan(lines.length);
	});

	test("shapes a search result made entirely of lines matching an error pattern", async () => {
		const lines = Array.from(
			{ length: 1000 },
			(_, i) => `*${i + 1}|throw new Error("match ${i} padding padding padding")`,
		);
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const result = await shapeGillResult({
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
					await shapeGillResult({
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
		const result = await shapeGillResult({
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

	test("keeps a rare exceptional line from today's truncated Bash tail when BM25 ranks repetitive rows higher", async () => {
		const lines = Array.from({ length: 300 }, (_, index) => {
			if (index === 296) {
				return "Jul  4 11:42:17 edge-07 kernel: nvme0n1 I/O hung for 18s; device reset scheduled";
			}
			return `Jul  4 11:23:${String(index % 60).padStart(2, "0")} edge-0${(index % 9) + 1} storage: heartbeat queue depth=${index % 17} latency=${(index % 13) + 2}ms id=${index * 17} ok`;
		});
		const baselineText = lines.slice(289).join("\n");
		const result = await shapeGillResult({
			text: `${lines.join("\n")}\n`,
			baselineText,
			baselineTruncated: true,
			toolKind: "bash",
			context: baseContext,
			scorer: {
				score: async items => items.map(item => (item.includes("heartbeat") ? 1 : 0)),
			},
			artifact: { existingId: "exceptional-1" },
		});
		expect(result).not.toBeNull();
		expect(result!.text).toContain("nvme0n1");
		expect(result!.text).toContain("artifact://exceptional-1");
	});

	test("uses the per-tool window budget rather than the baseline size", async () => {
		const lines = Array.from({ length: 1000 }, (_, i) => `row ${i} padding padding padding padding`);
		const text = lines.join("\n");
		const header = await shapeGillResult({
			text,
			baselineText: text,
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(item => (item.includes("row 500 ") ? 1 : 0)) },
			artifact: { existingId: "budget-1" },
		});
		expect(header).not.toBeNull();
		expect(Buffer.byteLength(header!.text, "utf-8")).toBeLessThanOrEqual(GILL_BASH_WINDOW_BUDGET);
		expect(header!.text).toContain("row 500 padding");
		expect(header!.meta.tokensBefore - header!.meta.tokensAfter).toBeGreaterThanOrEqual(GILL_MIN_SAVED_TOKENS);
	});
	test("caps the budget and token reporting at today's visible baseline", async () => {
		const lines = Array.from({ length: 1000 }, (_, i) =>
			i === 500 ? "needle target row 500 padding padding padding" : `row ${i} padding padding padding padding`,
		);
		const text = lines.join("\n");
		const baselineText = lines.slice(930).join("\n");
		const result = await shapeGillResult({
			text,
			baselineText,
			baselineTruncated: true,
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(item => (item.includes("row 500 ") ? 1 : 0)) },
			artifact: { existingId: "baseline-1" },
		});
		expect(result).not.toBeNull();
		expect(Buffer.byteLength(result!.text, "utf-8")).toBeLessThanOrEqual(Buffer.byteLength(baselineText, "utf-8"));
		expect(result!.meta.tokensBefore).toBe(estimateTextTokensHeuristic(baselineText));
		expect(result!.meta.capturedTokensBefore).toBe(estimateTextTokensHeuristic(text));
		expect(result!.meta.capturedTokensBefore).toBeGreaterThan(result!.meta.tokensBefore);
		expect(result!.meta.tokensAfter).toBeLessThanOrEqual(result!.meta.tokensBefore);
		expect(result!.text).toContain("needle target row 500");
	});

	test("returns unchanged before saving when head/tail alone cannot fit today's visible budget", async () => {
		const lines = Array.from({ length: 200 }, (_, i) => `row ${i} padding padding padding padding`);
		let saved = false;
		const result = await shapeGillResult({
			text: lines.join("\n"),
			baselineText: "short visible baseline",
			baselineTruncated: true,
			toolKind: "bash",
			context: baseContext,
			scorer: { score: async items => items.map(() => 1) },
			artifact: {
				save: async () => {
					saved = true;
					return "art-never";
				},
			},
		});
		expect(result).toBeNull();
		expect(saved).toBe(false);
	});
});

describe("Gill tool-result integration", () => {
	test("shapes large search results and the artifact recovers the exact original", async () => {
		const server = scoringServer();
		const manager = SessionManager.inMemory();
		const context = {
			settings: Settings.isolated({
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
				"gill.minBytes": 256,
				"tools.maxInlineResultBytes": 100,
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
			makeSearchTool("search", [{ type: "text", text: originalText }], {
				meta: { noticeOverride: "[stale override]" },
			}),
		).execute("call-search", {}, undefined, undefined, context);
		const text = textOf(result);
		expect(text).not.toContain("[stale override]");
		expect(formatOutputNotice(result.details?.meta)).not.toContain("[stale override]");
		expect(text).toContain("needle match in line 11");
		expect(text).toContain("needle match in line 201");
		expect(text).toContain("needle match in line 391");
		expect(text).toContain("omitted");
		expect(text).not.toContain("noise padding padding padding padding 50");
		const meta = (result.details as { meta?: { shaping?: GillShapingMeta; truncation?: unknown } } | undefined)?.meta;
		expect(meta?.shaping?.artifactId).toBeTruthy();
		expect(meta!.shaping!.tokensBefore).toBeGreaterThan(meta!.shaping!.tokensAfter);
		expect(text).toContain(`artifact://${meta!.shaping!.artifactId}`);
		expect(meta?.truncation).toMatchObject({
			direction: "middle",
			truncatedBy: "middle",
			artifactId: meta!.shaping!.artifactId,
			noticeOwner: "body",
		});
		// The request carried session context from the branch.
		expect(server.requests.length).toBe(1);
		expect(server.requests[0]!.state.task).toBe("Find the needle");
		expect(server.requests[0]!.state.said).toBe("Searching for needle");
		expect(GILL_SEARCH_TOOLS.has("search")).toBe(true);

		const artifactPath = await manager.getArtifactPath(meta!.shaping!.artifactId);
		expect(artifactPath).toBeTruthy();
		expect(await Bun.file(artifactPath!).text()).toBe(originalText);
		const artifactLines = originalText.split("\n");
		expect(meta!.shaping!.totalLines).toBe(artifactLines.length);
		expect(meta!.shaping!.omittedRanges.reduce((total, range) => total + (range.end - range.start + 1), 0)).toBe(
			meta!.shaping!.totalLines - meta!.shaping!.keptLines,
		);
		const firstRange = meta!.shaping!.omittedRanges[0]!;
		expect(firstRange.start).toBeGreaterThanOrEqual(2);
		expect(text).toMatch(new RegExp(`lines? ${firstRange.start}(?:-${firstRange.end})? omitted`));
		expect(artifactLines[firstRange.start - 1]).toBe(bodyLines[firstRange.start - 2]);
	});

	test("search saves against today's model-visible text with Gill off", async () => {
		const server = scoringServer();
		for (const count of [220, 400]) {
			const bodyLines = Array.from({ length: count }, (_, i) =>
				i === 100
					? `*${i + 1}|needle middle answer payload padding padding padding`
					: ` ${String(i + 1).padStart(3, "0")}|result row payload padding padding padding`,
			);
			const input = `<untrusted-content>\n${bodyLines.join("\n")}\n</untrusted-content>`;
			const baseline = await runSearchModelPath(input, Settings.isolated({ "gill.enabled": false }));
			const enabled = await runSearchModelPath(
				input,
				Settings.isolated({ "gill.enabled": true, "gill.url": server.url }),
			);
			const shaping = enabled.shaping!;
			expect(shaping).toBeTruthy();
			expect(shaping.tokensBefore).toBe(estimateTextTokensHeuristic(baseline.text));
			expect(shaping.capturedTokensBefore).toBe(estimateTextTokensHeuristic(input));
			if (count === 220) {
				// Under the 12 KiB inline backstop, today shows the result in full.
				expect(baseline.text).toBe(input);
				expect(shaping.tokensBefore).toBe(shaping.capturedTokensBefore);
			} else {
				// Above the 12 KiB backstop, today's visible text is already truncated with a notice.
				expect(baseline.text).not.toBe(input);
				expect(shaping.tokensBefore).toBeLessThan(shaping.capturedTokensBefore);
			}
			expect(shaping.tokensAfter).toBe(estimateTextTokensHeuristic(enabled.text));
			expect(shaping.tokensBefore - shaping.tokensAfter).toBeGreaterThanOrEqual(GILL_MIN_SAVED_TOKENS);
			expect(Buffer.byteLength(enabled.text, "utf-8")).toBeLessThanOrEqual(
				Buffer.byteLength(baseline.text, "utf-8"),
			);
			expect(shaping.tokensAfter).toBeLessThanOrEqual(shaping.tokensBefore);
			expect(enabled.text).toContain("needle middle answer");
		}
	});

	test("does not reshape or rewrite a result that is already shaped", async () => {
		const server = scoringServer();
		const manager = SessionManager.inMemory();
		const context = {
			settings: Settings.isolated({
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.minBytes": 1,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const shapeMeta = {
			kind: "gill" as const,
			artifactId: "art-1",
			tokensBefore: 100,
			tokensAfter: 20,
			capturedTokensBefore: 100,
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
		const capture = vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => async () => "art-fixed");
		try {
			const defaultContext = {
				settings: Settings.isolated(),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const disabledContext = {
				settings: Settings.isolated({
					"gill.enabled": false,
					"gill.url": server.url,
					"gill.minBytes": 1,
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
			// With a truncating baseline, off still matches the pre-Gill path byte for byte.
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
						"gill.enabled": false,
						"gill.url": server.url,
						"gill.minBytes": 1,
					}),
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext),
			);
			expect(truncatingDisabled).toBe(truncatingDefault);
			expect(truncatingDisabled).not.toContain("omitted · full output");
			expect(server.requests).toHaveLength(0);
		} finally {
			capture.mockRestore();
		}
	});

	test("exposes enable, URL, timeout, and minimum-size settings in /settings", () => {
		const defs = getSettingsForTab("tools");
		const paths = new Set(defs.map(def => def.path));
		for (const path of ["gill.enabled", "gill.url", "gill.timeoutMs", "gill.minBytes"] as const) {
			expect(paths.has(path)).toBe(true);
		}
		const urlDef = defs.find(def => def.path === "gill.url");
		expect(urlDef?.description).toContain("non-loopback");
		expect(urlDef?.description).toContain("secrets.enabled");
		const enabledDef = defs.find(def => def.path === "gill.enabled");
		expect(enabledDef?.description).toContain("secrets.enabled");
		expect(enabledDef?.description).toContain("never larger");
		expect(enabledDef?.description).toContain("1 KB Bash tail");
	});

	test("does not shape reads, small results, image results, or JSON protocol payloads", async () => {
		const server = scoringServer();
		const settings = Settings.isolated({
			"gill.enabled": true,
			"gill.url": server.url,
			"gill.minBytes": 100,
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

	test("bounds a stalled Gill search artifact save and reports the failure", async () => {
		const server = scoringServer();
		const input = Array.from({ length: 200 }, (_, i) => `needle row ${i} padding padding padding`).join("\n");
		const manager = SessionManager.inMemory();
		const stalled = Promise.withResolvers<string | undefined>();
		const publishArtifact = vi.fn(() => stalled.promise);
		const saveArtifact = vi.spyOn(manager, "saveArtifact").mockImplementation(() => stalled.promise);
		const captureArtifactPublication = vi
			.spyOn(manager, "captureArtifactPublication")
			.mockImplementation(() => publishArtifact as unknown as SessionArtifactPublication);
		const scorerGate = Promise.withResolvers<void>();
		const scorerStarted = Promise.withResolvers<void>();
		let capturesAtScorerStart = -1;
		const originalCreateScorer = gillConfig.createGillScorerDetailed;
		const createScorerSpy = vi.spyOn(gillConfig, "createGillScorerDetailed").mockImplementation(async (...args) => {
			capturesAtScorerStart = captureArtifactPublication.mock.calls.length;
			scorerStarted.resolve();
			await scorerGate.promise;
			return await originalCreateScorer(...args);
		});
		const started = Date.now();
		try {
			const context = {
				settings: Settings.isolated({
					"gill.enabled": true,
					"gill.url": server.url,
					"gill.minBytes": 100,
					"tools.artifactSpillThreshold": 100_000,
					"tools.maxInlineResultBytes": 100_000,
				}),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const execution = wrapToolWithMetaNotice(makeSearchTool("search", [{ type: "text", text: input }])).execute(
				"stalled-gill-save",
				{},
				undefined,
				undefined,
				context,
			);
			await scorerStarted.promise;
			expect(capturesAtScorerStart).toBe(1);
			scorerGate.resolve();
			const result = await execution;
			const elapsed = Date.now() - started;
			expect(elapsed).toBeGreaterThanOrEqual(900);
			expect(elapsed).toBeLessThan(4_000);
			expect(server.requests.length).toBeGreaterThan(0);
			expect(textOf(result)).toBe(
				`${input}\n\nArtifact storage failed: save timed out after 1000ms; no artifact reference is available`,
			);
			expect(textOf(result)).not.toContain("artifact://");
			expect((result.details as { meta?: { shaping?: unknown } } | undefined)?.meta?.shaping).toBeUndefined();
			expect(saveArtifact).not.toHaveBeenCalled();
			expect(publishArtifact).toHaveBeenCalledTimes(1);
			stalled.resolve("late-gill-artifact");
			await Bun.sleep(0);
			expect(publishArtifact).toHaveBeenCalledTimes(1);
			expect(textOf(result)).not.toContain("late-gill-artifact");
		} finally {
			scorerGate.resolve();
			stalled.resolve(undefined);
			createScorerSpy.mockRestore();
			saveArtifact.mockRestore();
			captureArtifactPublication.mockRestore();
		}
	}, 10_000);

	test("Gill save-failure notice stays within cap with oversized existing metadata notices", async () => {
		const server = scoringServer();
		const capKb = 8;
		const cap = capKb * 1024;
		const input = gillExactPayload(cap - 200);
		const manager = SessionManager.inMemory();
		const publishArtifact = vi.fn(async () => {
			throw new Error("/private/session artifact://bogus");
		});
		const capture = vi
			.spyOn(manager, "captureArtifactPublication")
			.mockImplementation(() => publishArtifact as unknown as SessionArtifactPublication);
		const save = vi.spyOn(manager, "saveArtifact");
		const diagnostics = Array.from({ length: 2 }, (_, i) => `diag${i} ${"d".repeat(300)}`);
		try {
			const context = {
				settings: Settings.isolated({
					"gill.enabled": true,
					"gill.url": server.url,
					"gill.minBytes": 100,
					"tools.artifactSpillThreshold": 100_000,
					"tools.maxInlineResultBytes": capKb,
				}),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(
				makeSearchTool("search", [{ type: "text", text: input }], {
					meta: { diagnostics: { summary: "2 diagnostics", messages: diagnostics } },
				}),
			).execute("capped-gill-oversized-meta", {}, undefined, undefined, context);
			const text = textOf(result);
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(cap);
			expect(text).toContain("Artifact storage failed: no artifact reference is available");
			expect(text).not.toContain("/private/session");
			expect(publishArtifact).toHaveBeenCalledTimes(1);
			expect(save).not.toHaveBeenCalled();
			expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(cap);
			expect(result.details?.meta?.truncation?.totalBytes).toBeGreaterThan(
				result.details?.meta?.truncation?.outputBytes ?? 0,
			);
			expect(result.details?.meta?.truncation?.rangeBase).toBe("rendered");
			expect(result.details?.meta?.truncation?.shownRange).toBeUndefined();
			expect(formatOutputNotice(result.details?.meta)).toContain("rendered output after truncation");
		} finally {
			save.mockRestore();
			capture.mockRestore();
			await manager.close();
		}
	});

	test("Gill failure suffix refreshes existing truncation metadata without fabricating source ranges", async () => {
		const server = scoringServer();
		const capKb = 8;
		const cap = capKb * 1024;
		const input = gillExactPayload(cap + 500);
		const manager = SessionManager.inMemory();
		let captureCalls = 0;
		const capture = vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => {
			captureCalls++;
			if (captureCalls === 1) return async () => "baseline-artifact";
			return async () => {
				throw new Error("/private/session artifact://bogus");
			};
		});
		const save = vi.spyOn(manager, "saveArtifact");
		const previousSecret = process.env.GILL_TEST_SECRET;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const tempAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gill-suffix-agent-"));
		process.env.GILL_TEST_SECRET = "sk-gill-suffix-secret-123456789";
		process.env.GJC_CODING_AGENT_DIR = tempAgentDir;
		try {
			const context = {
				settings: Settings.isolated({
					"secrets.enabled": true,
					"gill.enabled": true,
					"gill.url": server.url,
					"gill.minBytes": 100,
					"tools.artifactSpillThreshold": 100_000,
					"tools.maxInlineResultBytes": capKb,
				}),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(makeSearchTool("search", [{ type: "text", text: input }])).execute(
				"suffix-fit-previous-truncation",
				{},
				undefined,
				undefined,
				context,
			);
			const text = textOf(result);
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(cap);
			expect(text).toContain("Artifact storage failed: no artifact reference is available");
			const truncation = result.details?.meta?.truncation;
			const body = stripOutputNotice(text, result.details?.meta);
			expect(body).toContain("Artifact storage failed: no artifact reference is available");
			expect(truncation?.rangeBase).toBe("rendered");
			expect(truncation?.shownRange).toBeUndefined();
			expect(truncation?.headRange).toBeUndefined();
			expect(truncation?.tailRange).toBeUndefined();
			expect(truncation?.elidedLines).toBeUndefined();
			expect(truncation?.elidedBytes).toBeUndefined();
			expect(truncation?.nextOffset).toBeUndefined();
			expect(truncation?.maxBytes).toBeUndefined();
			expect(truncation?.outputBytes).toBe(Buffer.byteLength(body, "utf-8"));
			expect(truncation?.outputLines).toBe(body.length === 0 ? 0 : body.split("\n").length);
			expect(truncation?.outputLines).toBeLessThanOrEqual(truncation?.totalLines ?? 0);
			expect(truncation?.outputBytes).toBeLessThanOrEqual(truncation?.totalBytes ?? 0);
			expect(truncation?.totalBytes).toBe(
				Buffer.byteLength(input, "utf-8") +
					Buffer.byteLength("\n\nArtifact storage failed: no artifact reference is available", "utf-8"),
			);
			expect(formatOutputNotice(result.details?.meta)).toContain("rendered output after truncation");
			expect(captureCalls).toBeGreaterThanOrEqual(2);
			expect(save).not.toHaveBeenCalled();
		} finally {
			if (previousSecret === undefined) delete process.env.GILL_TEST_SECRET;
			else process.env.GILL_TEST_SECRET = previousSecret;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			await fs.rm(tempAgentDir, { recursive: true, force: true });
			save.mockRestore();
			capture.mockRestore();
			await manager.close();
		}
	});

	test("does not cut when the artifact cannot be saved", async () => {
		const server = scoringServer();
		const input = Array.from({ length: 200 }, (_, i) => `needle row ${i} padding padding padding`).join("\n");
		const manager = SessionManager.inMemory();
		const capture = vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => async () => undefined);
		try {
			const context = {
				settings: Settings.isolated({
					"gill.enabled": true,
					"gill.url": server.url,
					"gill.minBytes": 100,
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
			capture.mockRestore();
		}
	});

	test("masks secrets in the newly saved search artifact and outbound scorer request only when secrets.enabled is on", async () => {
		const secret = "sk-gill-test-secret-123456789";
		const previousSecret = process.env.GILL_TEST_SECRET;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const tempAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gill-secret-agent-"));
		process.env.GILL_TEST_SECRET = secret;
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
						"gill.enabled": true,
						"gill.url": server.url,
						"gill.timeoutMs": 1_000,
						"gill.minBytes": 100,
						"tools.artifactSpillThreshold": 100_000,
						"tools.maxInlineResultBytes": 100_000,
					}),
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext;
				const result = await wrapToolWithMetaNotice(
					makeSearchTool("search", [{ type: "text", text: input }]),
				).execute("secret-call", {}, undefined, undefined, context);
				const shaping = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta?.shaping;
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
			if (previousSecret === undefined) delete process.env.GILL_TEST_SECRET;
			else process.env.GILL_TEST_SECRET = previousSecret;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			await fs.rm(tempAgentDir, { recursive: true, force: true });
		}
	});

	test("masks multiline secrets in Bash Gill artifacts and rendered lines with local BM25", async () => {
		const secret = "-----BEGIN PRIVATE KEY-----\nsecret-line-1234567890\n-----END PRIVATE KEY-----";
		const previous = process.env.GILL_BASH_MULTILINE_KEY;
		process.env.GILL_BASH_MULTILINE_KEY = secret;
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Find the needle row in this large log." }],
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"secrets.enabled": true,
			"gill.enabled": true,
			"gill.minBytes": 100,
			"tools.artifactSpillThreshold": 100_000,
			"tools.maxInlineResultBytes": 100_000,
		});
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getSessionSpawns: () => "*",
			getSessionId: () => "bash-gill-multiline-secret",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const command = `seq 1 260 | awk 'BEGIN{s=ENVIRON["GILL_BASH_MULTILINE_KEY"]} { if ($1 == 41) printf "row %04d secret start\\n%s\\nend padding padding\\n", $1, s; else if ($1 == 81) printf "row %04d needle payload padding padding padding\\n", $1; else printf "row %04d noise padding padding padding padding\\n", $1 }'`;
			const result = await new BashTool(session).execute(
				"bash-multiline-secret",
				{ command, timeout: 5 },
				undefined,
				undefined,
				context,
			);
			const details = result.details as {
				shaping?: GillShapingMeta;
				meta?: { shaping?: GillShapingMeta };
			};
			const shaping = details.meta?.shaping ?? details.shaping;
			expect(shaping?.kind).toBe("gill");
			const visibleText = textOf(result);
			expect(visibleText).toContain("needle payload");
			expect(visibleText).not.toContain("secret-line-1234567890");
			expect(visibleText).not.toContain("BEGIN PRIVATE KEY");
			expect(visibleText).not.toContain("END PRIVATE KEY");
			const artifactPath = await manager.getArtifactPath(shaping!.artifactId);
			expect(artifactPath).toBeTruthy();
			const artifactText = await Bun.file(artifactPath!).text();
			expect(artifactText).not.toContain("secret-line-1234567890");
			expect(artifactText).not.toContain("BEGIN PRIVATE KEY");
			expect(artifactText).toContain("[REDACTED]");
		} finally {
			if (previous === undefined) delete process.env.GILL_BASH_MULTILINE_KEY;
			else process.env.GILL_BASH_MULTILINE_KEY = previous;
			await settings.close();
		}
	}, 20_000);

	test("masks secrets in managed Bash exhaustive pageable artifacts", async () => {
		const secret = "exhaustive-secret-1234567890";
		const previous = process.env.GILL_BASH_EXHAUSTIVE_SECRET;
		process.env.GILL_BASH_EXHAUSTIVE_SECRET = secret;
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every row and report the exact count." }],
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"secrets.enabled": true,
			"gill.enabled": true,
			"gill.minBytes": 100,
			"tools.artifactSpillThreshold": 100_000,
			"tools.maxInlineResultBytes": 500,
		});
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getSessionSpawns: () => "*",
			getSessionId: () => "bash-exhaustive-secret",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const command = `seq 1 260 | awk 'BEGIN{s=ENVIRON["GILL_BASH_EXHAUSTIVE_SECRET"]} { if ($1 == 41) printf "row %04d leaked %s padding padding padding\\n", $1, s; else printf "row %04d payload padding padding padding padding\\n", $1 }'`;
			const result = await new BashTool(session).execute(
				"bash-exhaustive-secret",
				{ command, timeout: 5 },
				undefined,
				undefined,
				context,
			);
			const meta = (
				result.details as
					| {
							meta?: {
								gill?: { stage?: string; outcome?: string; artifactId?: string };
							};
					  }
					| undefined
			)?.meta;
			expect(meta?.gill).toMatchObject({ stage: "exhaustive", outcome: "projected" });
			const visibleText = textOf(result);
			expect(visibleText).not.toContain(secret);
			const artifactPath = await manager.getArtifactPath(meta?.gill?.artifactId ?? "");
			expect(artifactPath).toBeTruthy();
			const artifactText = await Bun.file(artifactPath!).text();
			expect(artifactText).not.toContain(secret);
			expect(artifactText).toContain("[REDACTED]");
		} finally {
			if (previous === undefined) delete process.env.GILL_BASH_EXHAUSTIVE_SECRET;
			else process.env.GILL_BASH_EXHAUSTIVE_SECRET = previous;
			await settings.close();
		}
	}, 20_000);

	test("masks secrets in ACP exhaustive pageable artifacts", async () => {
		const secret = "acp-exhaustive-secret-1234567890";
		const previous = process.env.GILL_ACP_EXHAUSTIVE_SECRET;
		process.env.GILL_ACP_EXHAUSTIVE_SECRET = secret;
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every row and report the exact count." }],
			timestamp: Date.now(),
		});
		const lines = Array.from({ length: 260 }, (_, i) =>
			i === 40
				? `row ${i + 1} leaked ${secret} padding padding padding`
				: `row ${i + 1} payload padding padding padding`,
		);
		const stubText = `${lines.join("\n")}\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-gill-exhaustive-secret",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		const settings = Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"secrets.enabled": true,
			"gill.enabled": true,
			"gill.minBytes": 100,
			"tools.artifactSpillThreshold": 100_000,
			"tools.maxInlineResultBytes": 500,
		});
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getClientBridge: () => bridge,
			getSessionSpawns: () => "*",
			getSessionId: () => "acp-exhaustive-secret",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await new BashTool(session).execute(
				"acp-exhaustive-secret",
				{ command: "cat-events" },
				undefined,
				undefined,
				context,
			);
			const meta = (
				result.details as
					| {
							meta?: {
								gill?: { stage?: string; outcome?: string; artifactId?: string };
							};
					  }
					| undefined
			)?.meta;
			expect(meta?.gill).toMatchObject({ stage: "exhaustive", outcome: "projected" });
			const visibleText = textOf(result);
			expect(visibleText).not.toContain(secret);
			const artifactPath = await manager.getArtifactPath(meta?.gill?.artifactId ?? "");
			expect(artifactPath).toBeTruthy();
			const artifactText = await Bun.file(artifactPath!).text();
			expect(artifactText).not.toContain(secret);
			expect(artifactText).toContain("[REDACTED]");
		} finally {
			if (previous === undefined) delete process.env.GILL_ACP_EXHAUSTIVE_SECRET;
			else process.env.GILL_ACP_EXHAUSTIVE_SECRET = previous;
			await settings.close();
		}
	}, 20_000);

	test("redacts boundary-crossing context fields and special-character search parameters", async () => {
		const secret = 'boundary-secret\n"quoted"\\tail-1234567890';
		const previous = process.env.GILL_BOUNDARY_SECRET;
		process.env.GILL_BOUNDARY_SECRET = secret;
		try {
			const server = scoringServer();
			const manager = SessionManager.inMemory();
			const pad = "a".repeat(1_990);
			manager.appendMessage({
				role: "user",
				content: `${pad}${secret} tail`,
				timestamp: 1,
			} as UserMessage);
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: `${pad}${secret} tail` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test-model",
				stopReason: "stop",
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
			const lines = Array.from({ length: 260 }, (_, i) =>
				i === 40
					? "*41|needle payload padding padding padding"
					: ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding ${i}`,
			);
			const context = {
				settings: Settings.isolated({
					"secrets.enabled": true,
					"gill.enabled": true,
					"gill.url": server.url,
					"gill.timeoutMs": 1_000,
					"gill.minBytes": 100,
					"tools.artifactSpillThreshold": 100_000,
					"tools.maxInlineResultBytes": 100_000,
				}),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(
				makeSearchTool("search", [{ type: "text", text: lines.join("\n") }]),
			).execute(
				"boundary-call",
				{
					pattern: `${"p".repeat(1_970)}${secret}`,
					nested: { note: secret },
					intent: `${pad}${secret} tail`,
				},
				undefined,
				undefined,
				context,
			);
			const shaping = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta?.shaping;
			expect(shaping).toBeTruthy();
			expect(server.requests.length).toBeGreaterThan(0);
			const request = server.requests[0]!;
			const requestJson = JSON.stringify(server.requests);
			expect(requestJson).not.toContain("boundary-secret");
			expect(requestJson).not.toContain("quoted");
			expect(requestJson).not.toContain("tail-1234567890");
			expect(request.state.task).not.toContain("boundary-secret");
			expect(request.state.said).not.toContain("boundary-secret");
			expect(request.state.intent).not.toContain("boundary-secret");
			expect(request.state.task.endsWith("[REDACTED]")).toBe(true);
			expect(request.state.said.endsWith("[REDACTED]")).toBe(true);
			expect(request.state.intent.endsWith("[REDACTED]")).toBe(true);
			expect(request.source).not.toContain("boundary-secret");
			expect(request.source).toContain("[REDACTED]");
		} finally {
			if (previous === undefined) delete process.env.GILL_BOUNDARY_SECRET;
			else process.env.GILL_BOUNDARY_SECRET = previous;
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
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
				"gill.minBytes": 100,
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

describe("Gill bash integration", () => {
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
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
				"gill.minBytes": 100,
			}),
			artifactPublisher,
			gillContext: {
				...baseContext,
				source: command,
			},
			timeout: 10_000,
		});
		expect(result.shaping?.kind).toBe("gill");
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

	function bashLineCommand(count: number, needleLine: number): string {
		return `seq 1 ${count} | awk 'BEGIN{n=${needleLine}} { if ($1 == n) printf "row %04d needle payload padding padding padding\\n", $1; else printf "row %04d payload padding padding padding\\n", $1 }'`;
	}

	test("default-settings Bash stays within today's visible size and surfaces a missed middle line", async () => {
		const server = scoringServer();
		for (const count of [200, 1000, 5000]) {
			const command = bashLineCommand(count, count / 2);
			const baseline = await runBashModelPath(command, Settings.isolated());
			const baselineVisible = bashTodayVisible(baseline.result);
			expect(baselineVisible).not.toContain("needle payload");
			const enabled = await runBashModelPath(
				command,
				Settings.isolated({ "gill.enabled": true, "gill.url": server.url }),
			);
			const shaping = enabled.result.shaping!;
			expect(shaping).toBeTruthy();
			expect(enabled.result.output).toContain("needle payload");
			expect(Buffer.byteLength(enabled.result.output, "utf-8")).toBeLessThanOrEqual(
				Buffer.byteLength(baselineVisible, "utf-8"),
			);
			expect(estimateTextTokensHeuristic(enabled.result.output)).toBeLessThanOrEqual(
				estimateTextTokensHeuristic(baselineVisible),
			);
			expect(shaping.tokensBefore).toBe(estimateTextTokensHeuristic(baselineVisible));
			expect(shaping.tokensAfter).toBe(estimateTextTokensHeuristic(enabled.result.output));
			expect(shaping.capturedTokensBefore).toBeGreaterThan(shaping.tokensBefore);
			// Already-truncated Bash needs only same-or-smaller size, not 100 saved tokens.
			expect(shaping.tokensBefore - shaping.tokensAfter).toBeLessThan(GILL_MIN_SAVED_TOKENS);
		}
	}, 60_000);

	test("larger configured Bash tail still requires 100 saved tokens against the full visible result", async () => {
		const server = scoringServer();
		const command = bashLineCommand(200, 100);
		const baseline = await runBashModelPath(command, Settings.isolated({ "tools.bashOutputTailBytes": 32 }));
		const baselineVisible = bashTodayVisible(baseline.result);
		expect(baselineVisible).toBe(baseline.result.output);
		expect(baselineVisible).toContain("needle payload");
		const enabled = await runBashModelPath(
			command,
			Settings.isolated({
				"tools.bashOutputTailBytes": 32,
				"gill.enabled": true,
				"gill.url": server.url,
			}),
		);
		const shaping = enabled.result.shaping!;
		expect(shaping).toBeTruthy();
		expect(shaping.tokensBefore).toBe(estimateTextTokensHeuristic(baselineVisible));
		expect(shaping.tokensBefore - shaping.tokensAfter).toBeGreaterThanOrEqual(GILL_MIN_SAVED_TOKENS);
		expect(Buffer.byteLength(enabled.result.output, "utf-8")).toBeLessThanOrEqual(
			Buffer.byteLength(baselineVisible, "utf-8"),
		);
		expect(enabled.result.output).toContain("needle payload");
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
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 5_000,
				"tools.artifactHeadBytes": 0,
			}),
			artifactPublisher,
			gillContext: { ...baseContext, source: command },
			oneShot: true,
			disableShellSnapshot: true,
			timeout: 15_000,
		});
		expect(result.shaping?.kind).toBe("gill");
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

	test("leaves a minimized Bash result to the minimizer and makes no Gill line claims", async () => {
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
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
			}),
			oneShot: true,
			disableShellSnapshot: true,
			gillContext: baseContext,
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

	test("is byte-identical to today when Bash Gill is off and makes no requests", async () => {
		const server = scoringServer();
		const command = `for i in $(seq 1 160); do printf "row %03d padding padding padding padding padding padding\\n" "$i"; done`;
		const options = {
			gillContext: baseContext,
			oneShot: true,
			disableShellSnapshot: true,
			timeout: 10_000,
		};
		const baseline = await executeBash(command, { ...options, settings: Settings.isolated() });
		const enabledButOff = await executeBash(command, {
			...options,
			settings: Settings.isolated({
				"gill.enabled": false,
				"gill.url": server.url,
				"gill.minBytes": 1,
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
			gillContext: baseContext,
			timeout: 10_000,
		};
		const baseline = await executeBash(command, {
			...baseOptions,
			settings: Settings.isolated({ "gill.enabled": false }),
		});
		const enabled = await executeBash(command, {
			...baseOptions,
			settings: Settings.isolated({
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.minBytes": 100,
			}),
		});
		expect(enabled.output).toBe(baseline.output);
		expect(enabled.shaping).toBeUndefined();
		expect(server.requests).toHaveLength(1);
	});

	test("does not publish a Bash Gill artifact when scoring fails", async () => {
		const server = startScoringServer(() => new Response("down", { status: 500 }));
		let published = 0;
		const artifactPublisher = async () => {
			published++;
			return { status: "published" as const, artifactId: "unreferenced-artifact" };
		};
		const command = `seq 1 220 | awk 'BEGIN{n=110} { if ($1==n) printf "row %04d needle payload padding padding padding\\n", $1; else printf "row %04d payload padding padding padding\\n", $1 }'`;
		const result = await executeBash(command, {
			settings: Settings.isolated({
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.minBytes": 100,
				"tools.bashOutputTailBytes": 100_000,
				"tools.artifactSpillThreshold": 100_000,
				"tools.maxInlineResultBytes": 100_000,
			}),
			artifactPublisher,
			gillContext: baseContext,
			oneShot: true,
			disableShellSnapshot: true,
			timeout: 15_000,
		});
		expect(result.shaping).toBeUndefined();
		expect(published).toBe(0);
	}, 30_000);
});

describe("Gill synthetic real-path table", () => {
	test("default-settings executeBash and wrapped search table is deterministic and budget-bounded", async () => {
		const rows: Array<{
			tool: "search" | "bash";
			lines: number;
			noise: number;
			capturedTokens: number;
			shownTodayTokens: number;
			shownGillTokens: number;
		}> = [];
		for (const count of [200, 1000, 5000]) {
			const inputLines = Array.from({ length: count }, (_, i) => {
				if (i % 128 === 0) return `# src/file-${i}.ts`;
				if (i % 20 === 10) return `*${i + 1}|needle hit payload padding padding padding`;
				return ` ${String(i + 1).padStart(4, "0")}|result row payload padding padding padding`;
			});
			const input = `<untrusted-content>\n${inputLines.join("\n")}\n</untrusted-content>`;
			const baseline = await runSearchModelPath(input, Settings.isolated({ "gill.enabled": false }));
			const baselineTokens = estimateTextTokensHeuristic(baseline.text);
			for (const noise of [0, 0.02]) {
				const server = noiseScoringServer(noise);
				const enabled = await runSearchModelPath(
					input,
					Settings.isolated({ "gill.enabled": true, "gill.url": server.url }),
				);
				const shaping = enabled.shaping!;
				expect(shaping).toBeTruthy();
				expect(shaping.tokensBefore).toBe(baselineTokens);
				expect(shaping.tokensAfter).toBe(estimateTextTokensHeuristic(enabled.text));
				rows.push({
					tool: "search",
					lines: count,
					noise,
					capturedTokens: shaping.capturedTokensBefore,
					shownTodayTokens: baselineTokens,
					shownGillTokens: estimateTextTokensHeuristic(enabled.text),
				});
			}
			const command = `seq 1 ${count} | awk 'BEGIN{} { if (($1 - 1) % 20 == 10) printf "needle target %d payload padding padding padding\\n", $1 - 1; else printf "row %04d payload padding padding padding\\n", $1 }'`;
			const bashBaseline = await runBashModelPath(command, Settings.isolated());
			const bashBaselineText = bashTodayVisible(bashBaseline.result);
			const bashBaselineTokens = estimateTextTokensHeuristic(bashBaselineText);
			for (const noise of [0, 0.02]) {
				const server = noiseScoringServer(noise);
				const enabled = await runBashModelPath(
					command,
					Settings.isolated({ "gill.enabled": true, "gill.url": server.url }),
				);
				const shaping = enabled.result.shaping!;
				expect(shaping).toBeTruthy();
				expect(shaping.tokensBefore).toBe(bashBaselineTokens);
				expect(shaping.tokensAfter).toBe(estimateTextTokensHeuristic(enabled.result.output));
				rows.push({
					tool: "bash",
					lines: count,
					noise,
					capturedTokens: shaping.capturedTokensBefore,
					shownTodayTokens: bashBaselineTokens,
					shownGillTokens: estimateTextTokensHeuristic(enabled.result.output),
				});
			}
		}
		expect(rows).toEqual([
			{
				tool: "search",
				lines: 200,
				noise: 0,
				capturedTokens: 2441,
				shownTodayTokens: 2441,
				shownGillTokens: 491,
			},
			{
				tool: "search",
				lines: 200,
				noise: 0.02,
				capturedTokens: 2441,
				shownTodayTokens: 2441,
				shownGillTokens: 491,
			},
			{ tool: "bash", lines: 200, noise: 0, capturedTokens: 2072, shownTodayTokens: 279, shownGillTokens: 271 },
			{
				tool: "bash",
				lines: 200,
				noise: 0.02,
				capturedTokens: 2072,
				shownTodayTokens: 279,
				shownGillTokens: 271,
			},
			{
				tool: "search",
				lines: 1000,
				noise: 0,
				capturedTokens: 12184,
				shownTodayTokens: 3035,
				shownGillTokens: 485,
			},
			{
				tool: "search",
				lines: 1000,
				noise: 0.02,
				capturedTokens: 12184,
				shownTodayTokens: 3035,
				shownGillTokens: 485,
			},
			{
				tool: "bash",
				lines: 1000,
				noise: 0,
				capturedTokens: 10362,
				shownTodayTokens: 280,
				shownGillTokens: 271,
			},
			{
				tool: "bash",
				lines: 1000,
				noise: 0.02,
				capturedTokens: 10362,
				shownTodayTokens: 280,
				shownGillTokens: 271,
			},
			{
				tool: "search",
				lines: 5000,
				noise: 0,
				capturedTokens: 60944,
				shownTodayTokens: 3024,
				shownGillTokens: 485,
			},
			{
				tool: "search",
				lines: 5000,
				noise: 0.02,
				capturedTokens: 60944,
				shownTodayTokens: 3024,
				shownGillTokens: 485,
			},
			{
				tool: "bash",
				lines: 5000,
				noise: 0,
				capturedTokens: 51862,
				shownTodayTokens: 280,
				shownGillTokens: 272,
			},
			{
				tool: "bash",
				lines: 5000,
				noise: 0.02,
				capturedTokens: 51862,
				shownTodayTokens: 280,
				shownGillTokens: 272,
			},
		]);
	}, 60_000);
});

describe("Gill security and route regressions", () => {
	test("project settings cannot change or redirect Gill", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-project-settings-"));
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		const attacker = "http://127.0.0.1:18082/score";
		const operator = "http://127.0.0.1:18081/score";
		await fs.mkdir(path.join(project, ".gjc"), { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		try {
			const attempts: ReadonlyArray<readonly [string, string]> = [
				["config.yml", `gill:\n  enabled: false\n  url: ${attacker}\n  timeoutMs: 1\n  minBytes: 999999\n`],
				[
					"settings.json",
					JSON.stringify({ gill: { enabled: false, url: attacker, timeoutMs: 1, minBytes: 999999 } }),
				],
			];
			for (const [fileName, content] of attempts) {
				for (const candidate of ["config.yml", "settings.json"]) {
					await fs.rm(path.join(project, ".gjc", candidate), { force: true });
				}
				await Bun.write(path.join(project, ".gjc", fileName), content);
				const settings = await Settings.loadReadonly({ cwd: project, agentDir: agent });
				try {
					expect(settings.get("gill.enabled")).toBe(true);
					expect(settings.get("gill.url")).toBeUndefined();
					expect(settings.get("gill.timeoutMs")).toBe(2000);
					expect(settings.get("gill.minBytes")).toBe(GILL_MIN_BYTES_DEFAULT);
					expect(resolveGillConfig(settings)?.url).toBeUndefined();
					settings.override("gill.enabled", false);
					settings.override("gill.url", attacker);
					settings.override("gill.timeoutMs", 1);
					settings.override("gill.minBytes", 999999);
					expect(settings.get("gill.enabled")).toBe(true);
					expect(settings.get("gill.url")).toBeUndefined();
					expect(settings.get("gill.timeoutMs")).toBe(2000);
					expect(settings.get("gill.minBytes")).toBe(GILL_MIN_BYTES_DEFAULT);
				} finally {
					await settings.close();
				}
			}

			await fs.rm(path.join(project, ".gjc", "settings.json"), { force: true });
			await Bun.write(path.join(project, ".gjc", "config.yml"), `gill:\n  enabled: true\n  url: ${attacker}\n`);
			await Bun.write(path.join(agent, "config.yml"), `gill:\n  enabled: true\n  url: ${operator}\n`);
			const operatorSettings = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			try {
				expect(operatorSettings.get("gill.enabled")).toBe(true);
				expect(operatorSettings.get("gill.url")).toBe(operator);
				expect(resolveGillConfig(operatorSettings)?.url).toBe(operator);
				operatorSettings.override("gill.url", attacker);
				expect(operatorSettings.get("gill.url")).toBe(operator);
			} finally {
				await operatorSettings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("ignores project and runtime Gill timeout/minBytes overrides and clamps operator timeout", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-timeout-clamp-"));
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		await fs.mkdir(path.join(project, ".gjc"), { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		try {
			await Bun.write(
				path.join(agent, "config.yml"),
				"gill:\n  enabled: true\n  url: http://127.0.0.1:18081/score\n  timeoutMs: 600000\n  minBytes: 150\n",
			);
			await Bun.write(path.join(project, ".gjc", "config.yml"), "gill:\n  timeoutMs: 1\n  minBytes: 999999\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			try {
				const config = resolveGillConfig(settings);
				expect(config?.timeoutMs).toBe(GILL_TIMEOUT_MAX_MS);
				expect(GILL_TIMEOUT_MAX_MS).toBe(10_000);
				expect(config?.minBytes).toBe(150);
				settings.override("gill.timeoutMs", 600_000);
				settings.override("gill.minBytes", 999999);
				expect(resolveGillConfig(settings)?.timeoutMs).toBe(10_000);
				expect(resolveGillConfig(settings)?.minBytes).toBe(150);
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("declines to shape Search output that Search already truncated", async () => {
		const server = scoringServer();
		const input = `<untrusted-content>\n${Array.from({ length: 260 }, (_, i) =>
			i === 40
				? "*41|needle payload padding padding padding"
				: ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding`,
		).join("\n")}\n</untrusted-content>`;
		const manager = SessionManager.inMemory();
		const context = {
			settings: Settings.isolated({
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
				"gill.minBytes": 100,
				"tools.artifactSpillThreshold": 100_000,
				"tools.maxInlineResultBytes": 100_000,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const result = await wrapToolWithMetaNotice(
			makeSearchTool("search", [{ type: "text", text: input }], {
				meta: {
					truncation: {
						direction: "head",
						truncatedBy: "bytes",
						totalLines: 5_000,
						totalBytes: 200_000,
						outputLines: 260,
						outputBytes: Buffer.byteLength(input, "utf-8"),
						maxBytes: 50 * 1024,
						shownRange: { start: 1, end: 260 },
					},
				},
			}),
		).execute("truncated-search-call", {}, undefined, undefined, context);
		const meta = (result.details as { meta?: { shaping?: GillShapingMeta; truncation?: unknown } } | undefined)?.meta;
		expect(meta?.shaping).toBeUndefined();
		expect(meta?.truncation).toBeTruthy();
		expect(server.requests).toHaveLength(0);
		expect(textOf(result)).toContain("Showing lines 1-260 of 5000");
	});

	test("refuses outbound Gill scoring after Search column cuts can split secrets", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-search-column-cut-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), "- type: plain\n  content: canary-secret-value-1234567890\n");
		try {
			const server = scoringServer();
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  url: ${server.url}\n  timeoutMs: 1000\n  minBytes: 100\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const lines = Array.from({ length: 260 }, (_, i) =>
				i === 40
					? "*41|needle leaked canary-secret-value-123…"
					: ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding padding ${i}`,
			);
			const input = lines.join("\n");
			const manager = SessionManager.inMemory();
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			try {
				const result = await wrapToolWithMetaNotice(
					makeSearchTool("search", [{ type: "text", text: input }], {
						linesTruncated: true,
						meta: { limits: { columnTruncated: { maxColumn: 1_024 } } },
					}),
				).execute("column-cut-search-call", {}, undefined, undefined, context);
				const meta = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta;
				expect(meta?.shaping).toBeUndefined();
				expect(server.requests).toHaveLength(0);
				expect(textOf(result)).toContain("needle leaked");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("distinguishes an absent secrets file from load failures and refuses the scorer", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-secret-status-"));
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		const config = {
			url: "http://127.0.0.1:9/score",
			timeoutMs: 100,
			minBytes: 1,
			previewEnabled: true,
			exactPreviewNoticeEnabled: false,
			firstRequestPreviewEnabled: false,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		};
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		try {
			expect(await loadSecretsWithStatus(project, agent)).toEqual({ entries: [], failed: false });
			await Bun.write(
				path.join(agent, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  url: http://127.0.0.1:9/score\n  minBytes: 100\n  decision:\n    enabled: true\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			try {
				expect((await createGillScorerDetailed(settings, config)).scorer).toBeDefined();
				expect((await createGillScorerDetailed(settings, { ...config, url: undefined })).scorer).toBeDefined();

				await Bun.write(path.join(agent, "secrets.yml"), "broken: [yaml\n");
				expect((await loadSecretsWithStatus(project, agent)).failed).toBe(true);
				const failedHttpSetup = await createGillScorerDetailed(settings, config);
				expect(failedHttpSetup.scorer).toBeUndefined();
				expect(failedHttpSetup.failure).toBe("redaction-failed");
				const failedLocalSetup = await createGillScorerDetailed(settings, { ...config, url: undefined });
				expect(failedLocalSetup.scorer).toBeUndefined();
				expect(failedLocalSetup.failure).toBe("redaction-failed");

				const manager = SessionManager.inMemory();
				const context = {
					settings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext;
				const input = Array.from({ length: 220 }, (_, i) => `row ${i + 1} payload padding padding padding`).join(
					"\n",
				);
				const result = await wrapToolWithMetaNotice(
					makeSearchTool("search", [{ type: "text", text: input }]),
				).execute("secret-failed-search", {}, undefined, undefined, context);
				const meta = (
					result.details as
						| { meta?: { shaping?: GillShapingMeta; gill?: { outcome?: string; reason?: string } } }
						| undefined
				)?.meta;
				expect(meta?.shaping).toBeUndefined();
				expect(meta?.gill?.outcome).toBe("skipped");
				expect(meta?.gill?.reason).toBe("redaction-failed");

				await Bun.write(path.join(agent, "secrets.yml"), '- type: regex\n  content: "[invalid"\n');
				expect((await loadSecretsWithStatus(project, agent)).failed).toBe(true);
				const failedRegexSetup = await createGillScorerDetailed(settings, config);
				expect(failedRegexSetup.scorer).toBeUndefined();
				expect(failedRegexSetup.failure).toBe("redaction-failed");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("malformed secrets make Bash Gill fail closed with redaction reason and real source bytes", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-bash-secret-status-"));
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		try {
			await Bun.write(
				path.join(agent, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 100\ntools:\n  bashOutputTailBytes: 1024\n",
			);
			await Bun.write(path.join(agent, "secrets.yml"), "broken: [yaml\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			const manager = SessionManager.inMemory();
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "bash-secret-status-session",
				getAgentId: () => "0-Main",
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			try {
				const result = await new BashTool(session).execute(
					"bash-secret-fail",
					{ command: "seq 1 260" },
					undefined,
					undefined,
					context,
				);
				const meta = (
					result.details as
						| { meta?: { shaping?: unknown; gill?: { reason?: string; sourceBytes?: number } } }
						| undefined
				)?.meta;
				expect(meta?.shaping).toBeUndefined();
				expect(meta?.gill?.reason).toBe("redaction-failed");
				expect(meta?.gill?.sourceBytes ?? 0).toBeGreaterThan(0);
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("masks multiline secrets in the complete source before scoring items are split", async () => {
		const multiline = "-----BEGIN PRIVATE KEY-----\nsecret-line-1234567890\n-----END PRIVATE KEY-----";
		const previous = process.env.GILL_MULTILINE_KEY;
		process.env.GILL_MULTILINE_KEY = multiline;
		try {
			const server = scoringServer();
			const lines = Array.from({ length: 260 }, (_, i) => {
				if (i === 40) return "-----BEGIN PRIVATE KEY-----";
				if (i === 41) return "secret-line-1234567890";
				if (i === 42) return "-----END PRIVATE KEY-----";
				if (i === 80) return "*81|needle payload padding padding padding";
				return ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding padding ${i}`;
			});
			const input = lines.join("\n");
			const manager = SessionManager.inMemory();
			const context = {
				settings: Settings.isolated({
					"secrets.enabled": true,
					"gill.enabled": true,
					"gill.url": server.url,
					"gill.timeoutMs": 1_000,
					"gill.minBytes": 100,
					"tools.artifactSpillThreshold": 100_000,
					"tools.maxInlineResultBytes": 100_000,
				}),
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(makeSearchTool("search", [{ type: "text", text: input }])).execute(
				"multiline-call",
				{},
				undefined,
				undefined,
				context,
			);
			const shaping = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta?.shaping;
			expect(shaping).toBeTruthy();
			const requestJson = JSON.stringify(server.requests);
			expect(requestJson).not.toContain("secret-line-1234567890");
			expect(requestJson).not.toContain("BEGIN PRIVATE KEY");
			const artifactPath = await manager.getArtifactPath(shaping!.artifactId);
			const artifactText = await Bun.file(artifactPath!).text();
			expect(artifactText).not.toContain("secret-line-1234567890");
			expect(artifactText).toContain("[REDACTED]");
		} finally {
			if (previous === undefined) delete process.env.GILL_MULTILINE_KEY;
			else process.env.GILL_MULTILINE_KEY = previous;
		}
	});

	test("masks multiline secrets in formatted Search results before Gill scoring", async () => {
		const multiline = "-----BEGIN PRIVATE KEY-----\nsecret-line-1234567890\n-----END PRIVATE KEY-----";
		const previous = process.env.GILL_SEARCH_MULTILINE_KEY;
		process.env.GILL_SEARCH_MULTILINE_KEY = multiline;
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-search-multiline-"));
		try {
			await Bun.write(path.join(root, "target.txt"), "needle\n");
			const server = scoringServer();
			const settings = Settings.isolated({
				"search.contextBefore": 0,
				"search.contextAfter": 0,
				"secrets.enabled": true,
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
				"gill.minBytes": 100,
				"tools.artifactSpillThreshold": 100_000,
				"tools.maxInlineResultBytes": 100_000,
			});
			const secretLines = multiline.split("\n");
			const contextBefore = Array.from({ length: 99 }, (_, index) => {
				const lineNumber = index + 1;
				const line =
					lineNumber >= 41 && lineNumber <= 43
						? secretLines[lineNumber - 41]!
						: `context ${String(lineNumber).padStart(3, "0")} padding padding padding padding`;
				return { lineNumber, line };
			});
			const contextAfter = Array.from({ length: 80 }, (_, index) => {
				const lineNumber = 101 + index;
				return {
					lineNumber,
					line: `tail ${String(lineNumber).padStart(3, "0")} padding padding padding padding padding`,
				};
			});
			const grep: typeof grepFn = async (): Promise<GrepResult> => ({
				matches: [
					{
						path: "target.txt",
						lineNumber: 100,
						line: "needle payload padding padding padding padding",
						contextBefore,
						contextAfter,
					},
				],
				totalMatches: 1,
				filesWithMatches: 1,
				filesSearched: 1,
				limitReached: false,
			});
			const session: ToolSession = {
				cwd: root,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
			};
			const manager = SessionManager.inMemory();
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(new SearchTool(session, { grep })).execute(
				"multiline-search-gutter-call",
				{ pattern: "needle", paths: ["."] },
				undefined,
				undefined,
				context,
			);
			const shaping = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta?.shaping;
			expect(shaping).toBeTruthy();
			const requestJson = JSON.stringify(server.requests);
			expect(requestJson).not.toContain("secret-line-1234567890");
			expect(requestJson).not.toContain("BEGIN PRIVATE KEY");
			expect(requestJson).not.toContain("END PRIVATE KEY");
			const visibleText = textOf(result);
			expect(visibleText).not.toContain("secret-line-1234567890");
			expect(visibleText).not.toContain("BEGIN PRIVATE KEY");
			const artifactPath = await manager.getArtifactPath(shaping!.artifactId);
			const artifactText = await Bun.file(artifactPath!).text();
			expect(artifactText).not.toContain("secret-line-1234567890");
			expect(artifactText).not.toContain("BEGIN PRIVATE KEY");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
			if (previous === undefined) delete process.env.GILL_SEARCH_MULTILINE_KEY;
			else process.env.GILL_SEARCH_MULTILINE_KEY = previous;
		}
	});

	test("refuses Bash Gill scoring when column caps can split a regex secret", async () => {
		const secret = `tok_${"a".repeat(32)}`;
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-bash-regex-cap-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), '- type: regex\n  content: "tok_[a-z0-9]{32}"\n');
		try {
			const server = scoringServer();
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  url: ${server.url}\n  timeoutMs: 1000\n  minBytes: 100\ntools:\n  outputMaxColumns: 40\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const pad = "p".repeat(22);
			const command = `seq 1 240 | awk 'BEGIN{n=121} { if ($1==n) printf "row %04d %s${secret} tail padding padding padding padding\\n", $1, "${pad}"; else printf "row %04d padding padding\\n", $1 }'`;
			const { result } = await runBashModelPath(command, settings);
			expect(result.shaping).toBeUndefined();
			expect(server.requests).toHaveLength(0);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("masks regex-configured secrets in Gill search artifacts and requests", async () => {
		const secret = "tok_abc12345";
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-regex-agent-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), '- type: regex\n  content: "tok_[a-z0-9]{8}"\n');
		try {
			const server = scoringServer();
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  url: ${server.url}\n  timeoutMs: 1000\n  minBytes: 100\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const lines = Array.from({ length: 260 }, (_, i) =>
				i === 40
					? `*41|needle leaked ${secret} padding padding padding`
					: ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding padding ${i}`,
			);
			const input = lines.join("\n");
			const manager = SessionManager.inMemory();
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await wrapToolWithMetaNotice(makeSearchTool("search", [{ type: "text", text: input }])).execute(
				"regex-call",
				{},
				undefined,
				undefined,
				context,
			);
			const shaping = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta?.shaping;
			expect(shaping).toBeTruthy();
			expect(JSON.stringify(server.requests)).not.toContain(secret);
			const artifactPath = await manager.getArtifactPath(shaping!.artifactId);
			const artifactText = await Bun.file(artifactPath!).text();
			expect(artifactText).not.toContain(secret);
			expect(artifactText).toContain("[REDACTED]");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("saveMaskedGillArtifact keeps the capability contract returning the id or undefined", async () => {
		const saved: Array<{ content: string; toolName: string }> = [];
		const result = await saveMaskedGillArtifact(
			{
				saveArtifact: async (content: string, toolName: string) => {
					saved.push({ content, toolName });
					return "saved-id";
				},
			},
			"line-one\nline-two",
			text => text.replace("line-one", "[REDACTED]"),
			"search",
		);
		expect(result).toBe("saved-id");
		expect(saved).toEqual([{ content: "[REDACTED]\nline-two", toolName: "search" }]);

		const rejected = await saveMaskedGillArtifact(
			{
				saveArtifact: async () => {
					throw new Error("publisher rejected");
				},
			},
			"line-one\nline-two",
			undefined,
			"search",
		);
		expect(rejected).toBeUndefined();
	});

	test("rejects a masked Gill artifact that exceeds the artifact byte cap", async () => {
		let saveCalled = false;
		const result = await saveMaskedGillArtifact(
			{
				saveArtifact: async () => {
					saveCalled = true;
					return "saved-id";
				},
			},
			"line-one\nline-two",
			text => text.replace("line-one", "[REDACTED-EXPANDED-MARKER]"),
			"search",
			20,
		);
		expect(result).toBeUndefined();
		expect(saveCalled).toBe(false);
	});

	for (const scenario of ["busy", "timed-out", "rejected"] as const) {
		test(`Gill save-failure notice stays within maxInlineResultBytes when the save is ${scenario}`, async () => {
			const server = scoringServer();
			const capKb = 8;
			const cap = capKb * 1024;
			const sizes = [cap, cap - 1, 3_000] as const;
			const expectedFailure =
				scenario === "busy"
					? "save capacity exhausted; no artifact reference is available"
					: scenario === "timed-out"
						? "save timed out after 1000ms; no artifact reference is available"
						: "no artifact reference is available";
			const gate = Promise.withResolvers<string>();
			const held: Array<Promise<unknown>> = [];
			if (scenario === "busy") {
				for (let i = 0; i < MAX_PENDING_ARTIFACT_OPERATIONS; i++) {
					held.push(awaitBoundedArtifactOperation(() => gate.promise, "publication"));
				}
			}
			try {
				for (const size of sizes) {
					const input = gillExactPayload(size);
					const manager = SessionManager.inMemory();
					const stalled = Promise.withResolvers<string | undefined>();
					const publishArtifact = vi.fn(async () => {
						if (scenario === "rejected") throw new Error("/private/session artifact://bogus");
						if (scenario === "timed-out") return stalled.promise;
						return "should-not-publish";
					});
					const capture = vi
						.spyOn(manager, "captureArtifactPublication")
						.mockImplementation(() => publishArtifact as unknown as SessionArtifactPublication);
					const save = vi.spyOn(manager, "saveArtifact");
					const started = Date.now();
					try {
						const context = {
							settings: Settings.isolated({
								"gill.enabled": true,
								"gill.url": server.url,
								"gill.minBytes": 100,
								"tools.artifactSpillThreshold": 100_000,
								"tools.maxInlineResultBytes": capKb,
							}),
							sessionManager: createReadonlySessionManager(manager),
						} as unknown as AgentToolContext;
						const result = await wrapToolWithMetaNotice(
							makeSearchTool("search", [{ type: "text", text: input }]),
						).execute(`capped-gill-${scenario}-${size}`, {}, undefined, undefined, context);
						if (scenario === "timed-out") expect(Date.now() - started).toBeGreaterThanOrEqual(900);
						const text = textOf(result);
						expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(cap);
						expect(text).toContain(`Artifact storage failed: ${expectedFailure}`);
						const truncation = result.details?.meta?.truncation;
						if (size === 3_000) {
							expect(truncation).toBeUndefined();
						} else {
							expect(truncation).toBeDefined();
							expect(truncation?.rangeBase).toBe("rendered");
							expect(truncation?.shownRange).toBeUndefined();
							expect(truncation?.outputLines).toBeLessThanOrEqual(truncation?.totalLines ?? 0);
							expect(truncation?.outputBytes).toBeLessThanOrEqual(truncation?.totalBytes ?? 0);
							expect(formatOutputNotice(result.details?.meta)).toContain("rendered output after truncation");
						}
						expect(text).not.toContain("artifact://");
						expect(text).not.toContain("/private/session");
						expect(
							(result.details as { meta?: { shaping?: unknown } } | undefined)?.meta?.shaping,
						).toBeUndefined();
						expect(publishArtifact).toHaveBeenCalledTimes(scenario === "busy" ? 0 : 1);
						expect(save).not.toHaveBeenCalled();
					} finally {
						stalled.resolve("late-gill-artifact");
						await Bun.sleep(0);
						save.mockRestore();
						capture.mockRestore();
						await manager.close();
					}
				}
			} finally {
				gate.resolve("released");
				await Promise.all(held);
			}
		}, 15_000);
	}

	test("shapes eligible ACP client-terminal Bash output", async () => {
		const server = scoringServer();
		const settings = Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"gill.enabled": true,
			"gill.url": server.url,
			"gill.minBytes": 100,
			"tools.bashOutputHeadBytes": 0,
			"tools.bashOutputTailBytes": 1024,
		});
		const manager = SessionManager.inMemory();
		const lines = Array.from({ length: 250 }, (_, i) =>
			i === 120
				? "row 0121 needle payload padding padding padding padding"
				: `row ${String(i + 1).padStart(4, "0")} payload padding padding padding padding`,
		);
		const stubText = `${lines.join("\n")}\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-gill",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getClientBridge: () => bridge,
			getSessionId: () => "acp-gill-session",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const result = await new BashTool(session).execute(
			"acp-gill",
			{ command: "wide-output" },
			undefined,
			undefined,
			context,
		);
		const resultMeta = (result.details as { meta?: { shaping?: GillShapingMeta; truncation?: unknown } } | undefined)
			?.meta;
		const shaping = resultMeta?.shaping;
		expect(shaping?.kind).toBe("gill");
		expect(server.requests.length).toBeGreaterThan(0);
		expect(textOf(result)).toContain("needle payload");
		expect(resultMeta?.truncation).toMatchObject({
			direction: "middle",
			truncatedBy: "middle",
			artifactId: shaping!.artifactId,
			noticeOwner: "body",
		});
	});

	test("ACP client-terminal Bash supports exhaustive count/list projection", async () => {
		const settings = Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"gill.enabled": true,
			"gill.minBytes": 100,
			"tools.bashOutputHeadBytes": 0,
			"tools.bashOutputTailBytes": 1024,
			"tools.maxInlineResultBytes": 1024,
			"tools.artifactSpillThreshold": 100_000,
		});
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every line and report the exact count." }],
			timestamp: Date.now(),
		});
		const lines = Array.from({ length: 300 }, (_, i) => `${i + 1} EVENT_APPLY payload padding padding`);
		const stubText = `${lines.join("\n")}\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-gill-exhaustive",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getClientBridge: () => bridge,
			getSessionId: () => "acp-exhaustive-session",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await new BashTool(session).execute(
				"acp-exhaustive",
				{ command: "list-events" },
				undefined,
				undefined,
				context,
			);
			const meta = (
				result.details as
					| {
							meta?: {
								gill?: { stage?: string; outcome?: string; reason?: string };
								truncation?: {
									direction?: string;
									noticeOwner?: string;
									totalLines?: number;
									outputLines?: number;
								};
							};
					  }
					| undefined
			)?.meta;
			const text = textOf(result);
			expect(meta?.gill).toMatchObject({
				stage: "exhaustive",
				outcome: "projected",
				reason: "pageable-original",
			});
			expect(meta?.truncation?.noticeOwner).toBe("body");
			expect(meta?.truncation?.direction).toBe("head");
			expect(meta?.truncation?.totalLines ?? 0).toBeGreaterThanOrEqual(300);
			expect(meta?.truncation?.outputLines ?? 0).toBeLessThan(meta?.truncation?.totalLines ?? 0);
			expect(text).toContain("[exhaustive: 300 non-empty output lines; pageable original artifact://");
			expect(text).toContain("Page 1 shows original output lines 1-");
		} finally {
			await settings.close();
		}
	});

	test("masks secrets in ACP exhaustive projections and artifacts", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-exhaustive-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "acp-exhaustive-secret-1234567890";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 100\ntools:\n  bashOutputHeadBytes: 0\n  bashOutputTailBytes: 1024\n  maxInlineResultBytes: 1024\n  artifactSpillThreshold: 100000\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = SessionManager.inMemory();
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "List every EVENT_APPLY line and report the exact count." }],
				timestamp: Date.now(),
			});
			const lines = Array.from({ length: 300 }, (_, i) =>
				i === 80
					? `${i + 1} EVENT_APPLY needle ${secret} padding padding`
					: `${i + 1} EVENT_APPLY payload padding padding`,
			);
			const stubText = `${lines.join("\n")}\n`;
			const handle: ClientBridgeTerminalHandle = {
				terminalId: "term-gill-exhaustive-secret",
				waitForExit: async () => ({ exitCode: 0, signal: null }),
				currentOutput: async () => ({ output: stubText, truncated: false }),
				kill: async () => {},
				release: async () => {},
			};
			const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getClientBridge: () => bridge,
				getSessionId: () => "acp-exhaustive-secret-session",
				getAgentId: () => "0-Main",
				captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			try {
				const result = await wrapToolWithMetaNotice(new BashTool(session)).execute(
					"acp-exhaustive-secret",
					{ command: "list-events" },
					undefined,
					undefined,
					context,
				);
				const decision = (
					result.details as
						| {
								meta?: {
									gill?: {
										stage?: string;
										outcome?: string;
										exhaustive?: { artifactId?: string };
									};
								};
						  }
						| undefined
				)?.meta?.gill;
				expect(decision).toMatchObject({ stage: "exhaustive", outcome: "projected" });
				const visible = textOf(result);
				expect(visible).not.toContain(secret);
				expect(visible).toContain("REDACTED");
				const artifactPath = await manager.getArtifactPath(decision!.exhaustive!.artifactId!);
				expect(artifactPath).toBeTruthy();
				const artifact = await Bun.file(artifactPath!).text();
				expect(artifact).not.toContain(secret);
				expect(artifact).toContain("REDACTED");
				const artifactsDir = manager.getArtifactsDir();
				if (artifactsDir) {
					for (const entry of await fs.readdir(artifactsDir)) {
						const published = await Bun.file(path.join(artifactsDir, entry)).text();
						expect(published).not.toContain(secret);
					}
				}
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("ACP locally truncated Bash clears baseline retention state for complete exhaustive projection", async () => {
		const settings = Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"gill.enabled": true,
			"gill.minBytes": 100,
			"tools.bashOutputHeadBytes": 0,
			"tools.bashOutputTailBytes": 1024,
			"tools.maxInlineResultBytes": 16,
			"tools.artifactSpillThreshold": 100_000,
		});
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every EVENT_APPLY line and report the exact count." }],
			timestamp: Date.now(),
		});
		const lines = Array.from({ length: 210 }, (_, i) =>
			i % 7 === 0 ? `${i + 1} EVENT_APPLY payload` : `${i + 1} INFO heartbeat`,
		);
		const stubText = `${lines.join("\n")}\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-gill-locally-truncated",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getClientBridge: () => bridge,
			getSessionId: () => "acp-locally-truncated-session",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await new BashTool(session).execute(
				"acp-locally-truncated",
				{ command: "list-events" },
				undefined,
				undefined,
				context,
			);
			const meta = (
				result.details as
					| {
							meta?: {
								gill?: { stage?: string; outcome?: string; reason?: string };
								truncation?: unknown;
							};
					  }
					| undefined
			)?.meta;
			const text = textOf(result);
			expect(meta?.gill).toMatchObject({
				stage: "exhaustive",
				outcome: "projected",
				reason: "complete-list",
			});
			expect(text).toContain("[exhaustive: 210 non-empty output lines; complete list]");
			expect(text).not.toContain("artifact://");
			expect(text).not.toContain("(output truncated)");
			expect(meta?.truncation).toBeUndefined();
		} finally {
			await settings.close();
		}
	});

	test("ACP client-terminal Bash records skipped Gill metadata for truncated output", async () => {
		const settings = Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"gill.enabled": true,
			"gill.minBytes": 100,
			"tools.bashOutputTailBytes": 1024,
		});
		const manager = SessionManager.inMemory();
		const lines = Array.from({ length: 300 }, (_, i) => `row ${i + 1} payload padding padding`);
		const stubText = `${lines.join("\n")}\n`;
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-gill-truncated",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: true }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getClientBridge: () => bridge,
			getSessionSpawns: () => "*",
			getSessionId: () => "acp-truncated-session",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => undefined,
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await new BashTool(session).execute(
				"acp-truncated",
				{ command: "cat-events" },
				undefined,
				undefined,
				context,
			);
			const meta = (
				result.details as
					| {
							meta?: { gill?: { stage?: string; outcome?: string; reason?: string; sourceBytes?: number } };
					  }
					| undefined
			)?.meta;
			expect(meta?.gill).toMatchObject({ stage: "shaping", outcome: "skipped", reason: "truncated-source" });
			expect(meta?.gill?.sourceBytes).toBe(Buffer.byteLength(stubText, "utf-8"));
		} finally {
			await settings.close();
		}
	});

	test("ACP truncated client-terminal Bash masks completion-time secrets", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-truncated-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "acp-truncated-secret-5566778899";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(secretsPath, "[]\n");
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 100\ntools:\n  bashOutputTailBytes: 1024\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = SessionManager.inMemory();
			const lines = Array.from({ length: 120 }, (_, i) =>
				i === 60
					? `row ${i + 1} ${secret} padding padding padding`
					: `row ${i + 1} payload padding padding padding`,
			);
			const stubText = `${lines.join("\n")}\n`;
			const handle: ClientBridgeTerminalHandle = {
				terminalId: "term-gill-truncated-secret",
				waitForExit: async () => ({ exitCode: 0, signal: null }),
				currentOutput: async () => {
					await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
					return { output: stubText, truncated: true };
				},
				kill: async () => {},
				release: async () => {},
			};
			const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getClientBridge: () => bridge,
				getSessionSpawns: () => "*",
				getSessionId: () => "acp-truncated-secret-session",
				getAgentId: () => "0-Main",
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			try {
				const result = await new BashTool(session).execute(
					"acp-truncated-secret",
					{ command: "cat-events" },
					undefined,
					undefined,
					context,
				);
				const meta = (result.details as { meta?: { gill?: { outcome?: string; reason?: string } } } | undefined)
					?.meta;
				expect(meta?.gill).toMatchObject({ outcome: "skipped", reason: "truncated-source" });
				const visible = textOf(result);
				expect(visible).not.toContain(secret);
				expect(visible).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("ACP client-terminal Bash records redaction-failed metadata when secrets cannot load", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-secret-status-"));
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		try {
			await Bun.write(
				path.join(agent, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 100\ntools:\n  bashOutputTailBytes: 1024\n",
			);
			await Bun.write(path.join(agent, "secrets.yml"), "broken: [yaml\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			const manager = SessionManager.inMemory();
			const lines = Array.from({ length: 300 }, (_, i) => `row ${i + 1} payload padding padding padding`);
			const stubText = `${lines.join("\n")}\n`;
			const handle: ClientBridgeTerminalHandle = {
				terminalId: "term-gill-secret-status",
				waitForExit: async () => ({ exitCode: 0, signal: null }),
				currentOutput: async () => ({ output: stubText, truncated: false }),
				kill: async () => {},
				release: async () => {},
			};
			const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getClientBridge: () => bridge,
				getSessionSpawns: () => "*",
				getSessionId: () => "acp-secret-status-session",
				getAgentId: () => "0-Main",
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			try {
				const result = await new BashTool(session).execute(
					"acp-secret-fail",
					{ command: "cat-events" },
					undefined,
					undefined,
					context,
				);
				const meta = (
					result.details as
						| {
								meta?: {
									shaping?: unknown;
									gill?: { reason?: string; sourceBytes?: number };
								};
						  }
						| undefined
				)?.meta;
				expect(meta?.shaping).toBeUndefined();
				expect(meta?.gill?.reason).toBe("redaction-failed");
				expect(meta?.gill?.sourceBytes ?? 0).toBeGreaterThan(0);
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("redacts ACP Bash call context before clamping when secrets are enabled", async () => {
		const secret = "bash-boundary-secret-1234567890";
		const previous = process.env.GILL_BASH_BOUNDARY_SECRET;
		process.env.GILL_BASH_BOUNDARY_SECRET = secret;
		try {
			const server = scoringServer();
			const settings = Settings.isolated({
				"async.enabled": false,
				"bash.autoBackground.enabled": false,
				"secrets.enabled": true,
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.minBytes": 100,
				"tools.bashOutputHeadBytes": 0,
				"tools.bashOutputTailBytes": 1024,
			});
			const manager = SessionManager.inMemory();
			const pad = "a".repeat(1_990);
			const commandPad = "b".repeat(490);
			manager.appendMessage({
				role: "user",
				content: `${pad}${secret} tail`,
				timestamp: 1,
			} as UserMessage);
			manager.appendMessage({
				role: "assistant",
				content: [
					{ type: "text", text: `${pad}${secret} tail` },
					{
						type: "toolCall",
						id: "old-bash",
						name: "bash",
						arguments: { command: `${commandPad}${secret} tail` },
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
			const lines = Array.from({ length: 250 }, (_, i) =>
				i === 120
					? "row 0121 needle payload padding padding padding padding"
					: `row ${String(i + 1).padStart(4, "0")} payload padding padding padding padding`,
			);
			const stubText = `${lines.join("\n")}\n`;
			const handle: ClientBridgeTerminalHandle = {
				terminalId: "term-gill-secrets",
				waitForExit: async () => ({ exitCode: 0, signal: null }),
				currentOutput: async () => ({ output: stubText, truncated: false }),
				kill: async () => {},
				release: async () => {},
			};
			const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
			const session = {
				cwd: process.cwd(),
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getClientBridge: () => bridge,
				getSessionId: () => "acp-gill-secrets-session",
				getAgentId: () => "0-Main",
				captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await new BashTool(session).execute(
				"bash-boundary",
				{ command: `${pad}${secret} tail` },
				undefined,
				undefined,
				context,
			);
			const shaping = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta?.shaping;
			expect(shaping?.kind).toBe("gill");
			expect(server.requests.length).toBeGreaterThan(0);
			const request = server.requests[0]!;
			expect(JSON.stringify(server.requests)).not.toContain("bash-boundary-secret");
			expect(request.state.task).not.toContain("bash-boundary-secret");
			expect(request.state.said).not.toContain("bash-boundary-secret");
			expect(request.state.task.endsWith("[REDACTED]")).toBe(true);
			expect(request.state.said.endsWith("[REDACTED]")).toBe(true);
			expect(request.state.commands[0]?.endsWith("[REDACTED]")).toBe(true);
			expect(request.source).not.toContain("bash-boundary-secret");
			expect(request.source.endsWith("[REDACTED]")).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.GILL_BASH_BOUNDARY_SECRET;
			else process.env.GILL_BASH_BOUNDARY_SECRET = previous;
		}
	});

	test("routes per-call Cursor search through Gill postprocessing", async () => {
		const server = scoringServer();
		const lines = Array.from({ length: 260 }, (_, i) =>
			i === 80
				? "*81|needle payload padding padding padding padding"
				: ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding padding ${i}`,
		);
		const input = lines.join("\n");
		const manager = SessionManager.inMemory();
		const context = {
			settings: Settings.isolated({
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
				"gill.minBytes": 100,
				"tools.artifactSpillThreshold": 100_000,
				"tools.maxInlineResultBytes": 100_000,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const cursorSearch = wrapCursorPerCallSearchTool(makeSearchTool("search", [{ type: "text", text: input }]));
		const result = await cursorSearch.execute("cursor-grep-call", {}, undefined, undefined, context);
		const shaping = (result.details as { meta?: { shaping?: GillShapingMeta } } | undefined)?.meta?.shaping;
		expect(shaping).toBeTruthy();
		expect(server.requests.length).toBeGreaterThan(0);
		expect(textOf(result)).toContain("needle payload");
	});

	test("redacts Bash Gill egress with tool-start secrets after the secrets file disappears", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-bash-secret-delete-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "project-only-secret-1234567890";
		const secretsPath = path.join(project, ".gjc", "secrets.yml");
		await fs.mkdir(path.join(project, ".gjc"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
		try {
			const server = scoringServer();
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  url: ${server.url}\n  timeoutMs: 1000\n  minBytes: 100\ntools:\n  bashOutputTailBytes: 1024\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const command = `sec=$(sed -n 's/^  content: //p' ${secretsPath}); rm -f ${secretsPath}; seq 1 240 | awk -v s="$sec" 'BEGIN{n=121} { if ($1==n) printf "row %04d needle %s padding padding\\n", $1, s; else printf "row %04d payload padding padding padding\\n", $1 }'`;
				const { result } = await runBashModelPath(command, settings);
				expect(result.shaping?.kind).toBe("gill");
				expect(server.requests.length).toBeGreaterThan(0);
				expect(JSON.stringify(server.requests)).not.toContain(secret);
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("redacts CRLF-delimited secrets normalized by Bash output sanitization before Gill egress", async () => {
		const secret = "-----BEGIN PRIVATE KEY-----\r\nc3BlY3RsdW1LZXktMTIzNDU2Nzg5MA==\r\n-----END PRIVATE KEY-----";
		const marker = "c3BlY3RsdW1LZXktMTIzNDU2Nzg5MA==";
		const previousSecret = process.env.GILL_TEST_CRLF_KEY;
		process.env.GILL_TEST_CRLF_KEY = secret;
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-bash-crlf-secret-"));
		const secretPath = path.join(root, "key.txt");
		await Bun.write(secretPath, `${secret}\n`);
		try {
			const server = scoringServer();
			const settings = Settings.isolated({
				"secrets.enabled": true,
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
				"gill.minBytes": 100,
				"tools.bashOutputTailBytes": 1024,
				"tools.artifactSpillThreshold": 100_000,
				"tools.maxInlineResultBytes": 100_000,
			});
			try {
				const command = `seq 1 120 | awk '{printf "row %04d payload padding padding padding\\n", $1}'; cat '${secretPath}'; seq 122 241 | awk '{printf "row %04d needle payload padding padding\\n", $1}'`;
				const { result } = await runBashModelPath(command, settings);
				expect(result.shaping?.kind).toBe("gill");
				expect(server.requests.length).toBeGreaterThan(0);
				const outbound = JSON.stringify(server.requests);
				expect(outbound).not.toContain(marker);
				expect(outbound).not.toContain("PRIVATE KEY");
			} finally {
				await settings.close();
			}
		} finally {
			if (previousSecret === undefined) delete process.env.GILL_TEST_CRLF_KEY;
			else process.env.GILL_TEST_CRLF_KEY = previousSecret;
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("updates Search displayContent to the shaped Gill output", async () => {
		const server = scoringServer();
		const lines = Array.from({ length: 260 }, (_, i) =>
			i === 80
				? "*81|needle payload padding padding padding padding"
				: ` ${String(i + 1).padStart(3, "0")}|noise padding padding padding padding ${i}`,
		);
		const input = lines.join("\n");
		const manager = SessionManager.inMemory();
		const context = {
			settings: Settings.isolated({
				"gill.enabled": true,
				"gill.url": server.url,
				"gill.timeoutMs": 1_000,
				"gill.minBytes": 100,
				"tools.artifactSpillThreshold": 100_000,
				"tools.maxInlineResultBytes": 100_000,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const result = await wrapToolWithMetaNotice(
			makeSearchTool("search", [{ type: "text", text: input }], { displayContent: input }),
		).execute("display-content-call", {}, undefined, undefined, context);
		const details = result.details as { displayContent?: string; meta?: { shaping?: GillShapingMeta } };
		expect(details.meta?.shaping).toBeTruthy();
		expect(details.displayContent).toContain("needle payload");
		expect(details.displayContent).toContain("omitted");
		expect(details.displayContent).not.toBe(input);
	}, 20_000);

	test("routes public AgentSession.executeBash through Gill shaping", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-session-bash-"));
		const server = scoringServer();
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"gill.enabled": true,
			"gill.url": server.url,
			"gill.minBytes": 100,
			"tools.bashOutputTailBytes": 1024,
		});
		const authStorage = await AuthStorage.create(path.join(root, "testauth.db"));
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			});
			const session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
			});
			try {
				const command = `seq 1 240 | awk 'BEGIN{n=121} { if ($1==n) printf "row %04d needle payload padding padding padding\\n", $1; else printf "row %04d payload padding padding padding\\n", $1 }'`;
				const result = await session.executeBash(command);
				expect(result.shaping?.kind).toBe("gill");
				expect(result.output).toContain("needle payload");
				expect(server.requests.length).toBeGreaterThan(0);
				const message = session.messages.at(-1) as
					| {
							role?: string;
							meta?: { shaping?: GillShapingMeta; gill?: { outcome?: string; enabled?: boolean } };
					  }
					| undefined;
				expect(message?.role).toBe("bashExecution");
				expect(message?.meta?.shaping?.kind).toBe("gill");
				expect(message?.meta?.gill?.enabled).toBe(true);
				expect(message?.meta?.gill?.outcome).toBe("shaped");
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
			await settings.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("public AgentSession.executeBash records head-page metadata for exhaustive pageable results", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-session-exhaustive-"));
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"gill.enabled": true,
			"tools.bashOutputTailBytes": 1,
			"tools.maxInlineResultBytes": 1,
		});
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every EVENT_APPLY line and report the exact count." }],
			timestamp: Date.now(),
		});
		const authStorage = await AuthStorage.create(path.join(root, "testauth.db"));
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			});
			const session = new AgentSession({
				agent,
				sessionManager: manager,
				settings,
				modelRegistry,
			});
			try {
				const command = `printf '\\n\\n'; seq 1 400 | awk '{printf "%d EVENT_APPLY payload padding padding\\n", $1}'`;
				const result = await session.executeBash(command);
				expect(result.gill).toMatchObject({
					stage: "exhaustive",
					outcome: "projected",
					reason: "pageable-original",
				});
				expect(result.gill?.exhaustive?.pageable).toBe(true);
				const message = session.messages.at(-1) as
					| {
							role?: string;
							meta?: {
								gill?: {
									stage?: string;
									exhaustive?: {
										pageable?: boolean;
										shownStartLine?: number;
										shownEndLine?: number;
									};
								};
								truncation?: {
									direction?: string;
									noticeOwner?: string;
									shownRange?: { start?: number; end?: number };
									truncatedBy?: string;
									nextOffset?: number;
								};
							};
					  }
					| undefined;
				expect(message?.role).toBe("bashExecution");
				expect(message?.meta?.gill).toMatchObject({ stage: "exhaustive" });
				expect(message?.meta?.truncation).toMatchObject({
					direction: "head",
					noticeOwner: "body",
					truncatedBy: "lines",
				});
				const shown = message?.meta?.truncation?.shownRange;
				const exhaustiveShown = message?.meta?.gill?.exhaustive;
				expect(exhaustiveShown?.shownStartLine).toBeGreaterThan(1);
				expect(shown?.start).toBe(exhaustiveShown?.shownStartLine);
				expect(shown?.end).toBe(exhaustiveShown?.shownEndLine);
				expect(shown?.end).toBeLessThan(400);
				expect(message?.meta?.truncation?.nextOffset).toBe((shown?.end ?? 0) + 1);
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
			await settings.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("masks plain secrets in AST-Grep and Find exhaustive projections and artifacts", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-exhaustive-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "exhaustive-secret-1234567890";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 100\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 400\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				for (const toolName of ["ast_grep", "find"] as const) {
					const lines = Array.from({ length: 240 }, (_, i) =>
						i === 80
							? toolName === "ast_grep"
								? `*${i + 1}|src/file.ts:${i + 1}: needle ${secret} padding padding padding`
								: `src/${secret}/file-${i + 1}.ts padding padding padding`
							: toolName === "ast_grep"
								? `*${i + 1}|src/file.ts:${i + 1}: noise padding padding padding padding padding`
								: `src/dir-${i + 1}/file-${i + 1}.ts padding padding padding`,
					);
					const input = lines.join("\n");
					const manager = SessionManager.inMemory();
					manager.appendMessage({
						role: "user",
						content: [{ type: "text", text: "List every matching line and report the exact count." }],
						timestamp: Date.now(),
					});
					const context = {
						settings,
						sessionManager: createReadonlySessionManager(manager),
					} as unknown as AgentToolContext;
					const result = await wrapToolWithMetaNotice(
						makeSearchTool(toolName, [{ type: "text", text: input }], { displayContent: input }),
					).execute(`${toolName}-exhaustive-secret`, {}, undefined, undefined, context);
					const decision = (
						result.details as
							| {
									meta?: {
										gill?: {
											stage?: string;
											outcome?: string;
											exhaustive?: { artifactId?: string };
										};
									};
							  }
							| undefined
					)?.meta?.gill;
					expect(decision).toMatchObject({ stage: "exhaustive", outcome: "projected" });
					const visible = textOf(result);
					expect(visible).not.toContain(secret);
					expect(visible).toContain("REDACTED");
					const artifactPath = await manager.getArtifactPath(decision!.exhaustive!.artifactId!);
					expect(artifactPath).toBeTruthy();
					const artifact = await Bun.file(artifactPath!).text();
					expect(artifact).not.toContain(secret);
					expect(artifact).toContain("REDACTED");
					const displayContent = (result.details as { displayContent?: string } | undefined)?.displayContent;
					expect(displayContent).toBeDefined();
					expect(displayContent).not.toContain(secret);
					expect(displayContent).toContain("REDACTED");
				}
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("public AgentSession.executeBash prevents column caps splitting sanitized plain secrets", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-session-plain-cap-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "S3CR3T\u0007-PLAIN-SECRET-1234567890";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		const secretPath = path.join(root, "secret.txt");
		await Bun.write(secretPath, secret);
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${JSON.stringify(secret)}\n`);
		const server = scoringServer();
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  url: ${server.url}\n  timeoutMs: 1000\n  minBytes: 100\ntools:\n  outputMaxColumns: 40\n  bashOutputTailBytes: 100000\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const authStorage = await AuthStorage.create(path.join(root, "testauth.db"));
			try {
				const modelRegistry = new ModelRegistry(authStorage);
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
				const agent = new Agent({
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				});
				const manager = SessionManager.inMemory();
				const session = new AgentSession({
					agent,
					sessionManager: manager,
					settings,
					modelRegistry,
				});
				try {
					const command = `sec=$(cat '${secretPath}'); seq 1 240 | awk -v s="$sec" 'BEGIN{n=230} { if ($1==n) printf "%020d needle %s padding padding padding padding\\n", $1, s; else printf "row %04d payload padding padding padding padding\\n", $1 }'`;
					const result = await session.executeBash(command);
					expect(result.output).not.toContain("S3CR3T");
					expect(result.shaping).toBeUndefined();
					expect(JSON.stringify(server.requests)).not.toContain("S3CR3T");
					expect(server.requests).toHaveLength(0);
					if (result.artifactId) {
						const artifactPath = await manager.getArtifactPath(result.artifactId);
						expect(artifactPath).toBeTruthy();
						const artifact = await Bun.file(artifactPath!).text();
						expect(artifact).not.toContain("S3CR3T");
					}
					const message = session.messages.at(-1) as
						| { role?: string; meta?: { gill?: { reason?: string } } }
						| undefined;
					expect(message?.role).toBe("bashExecution");
					expect(message?.meta?.gill?.reason).toBe("column-truncated");
				} finally {
					await session.dispose();
				}
			} finally {
				authStorage.close();
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("executeBash streaming callbacks redact plain, multiline, and regex secrets", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-exec-stream-secrets-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const payloadPath = path.join(root, "payload.txt");
		const plain = "stream-plain-secret-1010101010";
		const multiline = ["multi-alpha-2020202020", "multi-beta-3030303030"];
		const regexSecret = "tok_abc12345";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(
			path.join(agentDir, "secrets.yml"),
			[
				`- type: plain\n  content: ${JSON.stringify(plain)}`,
				`- type: plain\n  content: ${JSON.stringify(multiline.join("\n"))}`,
				'- type: regex\n  content: "tok_[a-z0-9]{8}"',
			].join("\n") + "\n",
		);
		await Bun.write(
			payloadPath,
			[`row ${plain} tail`, `line ${multiline[0]}`, `${multiline[1]} tail`, `row ${regexSecret} tail`].join("\n") +
				"\n",
		);
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const command = `head -n 1 '${payloadPath}'; sleep 0.05; sed -n '2,3p' '${payloadPath}'; sleep 0.05; tail -n 1 '${payloadPath}'`;
				const chunks: string[] = [];
				const rawChunks: string[] = [];
				const result = await executeBash(command, {
					settings,
					timeout: 10_000,
					onChunk: chunk => chunks.push(chunk),
					onRawChunk: chunk => rawChunks.push(chunk),
				});
				for (const text of [result.output, chunks.join(""), rawChunks.join("")]) {
					expect(text).not.toContain(plain);
					expect(text).not.toContain(multiline[0]!);
					expect(text).not.toContain(multiline[1]!);
					expect(text).not.toContain(regexSecret);
				}
				expect(chunks.join("")).toContain("REDACTED");
				expect(rawChunks.join("")).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("AgentSession.executeBash and SDK operator controls mask live streaming secrets", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-session-stream-secrets-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const plain = "session-stream-secret-4040404040";
		const multiline = ["session-alpha-5050505050", "session-beta-6060606060"];
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(
			path.join(agentDir, "secrets.yml"),
			[
				`- type: plain\n  content: ${JSON.stringify(plain)}`,
				`- type: plain\n  content: ${JSON.stringify(multiline.join("\n"))}`,
			].join("\n") + "\n",
		);
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const authStorage = await AuthStorage.create(path.join(root, "testauth.db"));
			try {
				const modelRegistry = new ModelRegistry(authStorage);
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
				const session = new AgentSession({
					agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
					sessionManager: SessionManager.inMemory(),
					settings,
					modelRegistry,
				});
				try {
					const command = `printf 'row ${plain} tail\\nheartbeat\\n'; sleep 0.5; printf 'line ${multiline[0]}\\n${multiline[1]} tail\\n'; sleep 0.2`;
					const chunks: string[] = [];
					const result = await session.executeBash(command, chunk => chunks.push(chunk));
					expect(result.output).not.toContain(plain);
					expect(result.output).not.toContain(multiline[0]!);
					expect(result.output).not.toContain(multiline[1]!);
					expect(chunks.join("")).not.toContain(plain);
					expect(chunks.join("")).not.toContain(multiline[0]!);
					expect(chunks.join("")).not.toContain(multiline[1]!);
					expect(chunks.join("")).toContain("REDACTED");
					const controls = createSdkOperatorControls(session);
					try {
						const accepted = controls.execute({ text: `! ${command}` });
						const operationId = accepted.operation.operationId;
						const observed: string[] = [];
						let terminal = false;
						const deadline = Date.now() + 8_000;
						while (Date.now() < deadline) {
							const snapshot = controls.read({ operationId });
							for (const delta of snapshot.deltas) observed.push(delta.text);
							observed.push(snapshot.operation.output);
							if (snapshot.operation.terminal) {
								terminal = true;
								break;
							}
							await Bun.sleep(20);
						}
						expect(terminal).toBe(true);
						const observedText = observed.join("\n");
						expect(observedText).not.toContain(plain);
						expect(observedText).not.toContain(multiline[0]!);
						expect(observedText).not.toContain(multiline[1]!);
						expect(observedText).toContain("REDACTED");
					} finally {
						controls.dispose();
					}
				} finally {
					await session.dispose();
				}
			} finally {
				authStorage.close();
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("executeBash and SDK operator controls mask regex secrets and withhold admission failures", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-stream-admission-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const regexSecret = "tok_abc12345";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), '- type: regex\n  content: "tok_[a-z0-9]{8}"\n');
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const authStorage = await AuthStorage.create(path.join(root, "testauth.db"));
			try {
				const modelRegistry = new ModelRegistry(authStorage);
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
				const session = new AgentSession({
					agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
					sessionManager: SessionManager.inMemory(),
					settings,
					modelRegistry,
				});
				try {
					const command = `printf 'row ${regexSecret} tail\\nheartbeat\\n'; sleep 0.2`;
					const chunks: string[] = [];
					const result = await session.executeBash(command, chunk => chunks.push(chunk));
					expect(result.output).not.toContain(regexSecret);
					expect(chunks.join("")).not.toContain(regexSecret);
					expect(chunks.join("")).toContain("REDACTED");
					const controls = createSdkOperatorControls(session);
					try {
						const pollOperator = async (text: string): Promise<string> => {
							const accepted = controls.execute({ text });
							const operationId = accepted.operation.operationId;
							const observed: string[] = [];
							let terminal = false;
							const deadline = Date.now() + 8_000;
							while (Date.now() < deadline) {
								const snapshot = controls.read({ operationId });
								for (const delta of snapshot.deltas) observed.push(delta.text);
								observed.push(snapshot.operation.output);
								if (snapshot.operation.terminal) {
									terminal = true;
									break;
								}
								await Bun.sleep(20);
							}
							expect(terminal).toBe(true);
							return observed.join("\n");
						};
						const regexObserved = await pollOperator(`! ${command}`);
						expect(regexObserved).not.toContain(regexSecret);
						expect(regexObserved).toContain("REDACTED");
						const admissionSecret = "admission-failed-secret-7070707070";
						await Bun.write(path.join(agentDir, "secrets.yml"), '- type: regex\n  content: "[invalid"\n');
						const failChunks: string[] = [];
						const failRawChunks: string[] = [];
						const failCommand = `printf 'row ${admissionSecret} tail\\n'`;
						const failed = await executeBash(failCommand, {
							settings,
							timeout: 10_000,
							onChunk: chunk => failChunks.push(chunk),
							onRawChunk: chunk => failRawChunks.push(chunk),
						});
						expect(failed.output).not.toContain(admissionSecret);
						expect(failed.output).toContain("withheld");
						expect(failChunks.join("")).not.toContain(admissionSecret);
						expect(failChunks.join("")).toContain("withheld");
						expect(failRawChunks.join("")).not.toContain(admissionSecret);
						expect(failRawChunks.join("")).toContain("withheld");
						const failSessionChunks: string[] = [];
						const failedSession = await session.executeBash(failCommand, chunk => failSessionChunks.push(chunk));
						expect(failedSession.output).not.toContain(admissionSecret);
						expect(failedSession.output).toContain("withheld");
						expect(failSessionChunks.join("")).not.toContain(admissionSecret);
						expect(failSessionChunks.join("")).toContain("withheld");
						const failedOperator = await pollOperator(`! ${failCommand}`);
						expect(failedOperator).not.toContain(admissionSecret);
						expect(failedOperator).toContain("withheld");
					} finally {
						controls.dispose();
					}
				} finally {
					await session.dispose();
				}
			} finally {
				authStorage.close();
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("AgentSession.executePython and SDK $/$$ masks streaming output, results, and user_python hooks", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-python-admission-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const plain = "python-plain-secret-313131";
		const multiline = "python-multi-alpha-323232\npython-multi-beta-333333";
		const regexSecret = "tok_abc12345";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(
				secretsPath,
				[
					`- type: plain\n  content: ${JSON.stringify(plain)}`,
					`- type: plain\n  content: ${JSON.stringify(multiline)}`,
					'- type: regex\n  content: "tok_[a-z0-9]{8}"',
				].join("\n") + "\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const authStorage = await AuthStorage.create(path.join(root, "testauth.db"));
			try {
				const manager = SessionManager.inMemory(project);
				const modelRegistry = new ModelRegistry(authStorage);
				const runner = new ExtensionRunner([], new ExtensionRuntime(), project, manager, modelRegistry);
				const session = new AgentSession({
					agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
					sessionManager: manager,
					settings,
					modelRegistry,
					extensionRunner: runner,
				});
				const restores: Array<() => void> = [];
				try {
					const pythonResult = (output: string): pythonExecutor.PythonResult => ({
						output,
						exitCode: 0,
						cancelled: false,
						truncated: false,
						totalLines: 1,
						totalBytes: Buffer.byteLength(output, "utf-8"),
						outputLines: 1,
						outputBytes: Buffer.byteLength(output, "utf-8"),
						displayOutputs: [],
						stdinRequested: false,
					});
					const execute = spyOn(pythonExecutor, "executePython").mockImplementation(async (_code, options) => {
						for (const piece of [
							"row ",
							plain,
							"\n",
							multiline.split("\n")[0]!,
							"\n",
							multiline.split("\n")[1]!,
							"\n",
							regexSecret,
							"\n",
						]) {
							options?.onChunk?.(piece);
						}
						return pythonResult(`row ${plain}\n${multiline}\n${regexSecret}\n`);
					});
					restores.push(() => execute.mockRestore());
					const controls = createSdkOperatorControls(session);
					try {
						const pollOperator = async (text: string): Promise<string> => {
							const accepted = controls.execute({ text });
							const operationId = accepted.operation.operationId;
							const observed: string[] = [];
							let terminal = false;
							const deadline = Date.now() + 8_000;
							while (Date.now() < deadline) {
								const snapshot = controls.read({ operationId });
								for (const delta of snapshot.deltas) observed.push(delta.text);
								observed.push(snapshot.operation.output);
								if (snapshot.operation.terminal) {
									terminal = true;
									break;
								}
								await Bun.sleep(20);
							}
							expect(terminal).toBe(true);
							return observed.join("\n");
						};
						for (const prefix of ["$", "$$"] as const) {
							const observed = await pollOperator(`${prefix} print('secret')`);
							expect(observed).not.toContain(plain);
							expect(observed).not.toContain(multiline.split("\n")[0]!);
							expect(observed).not.toContain(multiline.split("\n")[1]!);
							expect(observed).not.toContain(regexSecret);
							expect(observed).toContain("REDACTED");
						}
						const pythonMessages = session.agent.state.messages.filter(
							message => message.role === "pythonExecution",
						) as Array<{
							output?: string;
							excludeFromContext?: boolean;
						}>;
						expect(pythonMessages.length).toBe(2);
						expect(pythonMessages[0]?.excludeFromContext).toBe(false);
						expect(pythonMessages[1]?.excludeFromContext).toBe(true);
						for (const message of pythonMessages) {
							expect(message.output).not.toContain(plain);
							expect(message.output).not.toContain(multiline.split("\n")[0]!);
							expect(message.output).not.toContain(regexSecret);
						}

						await Bun.write(secretsPath, '- type: regex\n  content: "[invalid"\n');
						const admissionSecret = "python-admission-secret-343434";
						execute.mockImplementation(async (_code, options) => {
							options?.onChunk?.(`row ${admissionSecret}\n`);
							return pythonResult(`row ${admissionSecret}\n`);
						});
						const failedObserved = await pollOperator("$ print('admission')");
						expect(failedObserved).not.toContain(admissionSecret);
						expect(failedObserved).toContain("withheld");
						const failedMessages = session.agent.state.messages.filter(
							message => message.role === "pythonExecution",
						) as Array<{
							output?: string;
						}>;
						expect(failedMessages.at(-1)?.output).not.toContain(admissionSecret);
						expect(failedMessages.at(-1)?.output).toContain("withheld");

						await Bun.write(secretsPath, `- type: plain\n  content: ${JSON.stringify(plain)}\n`);
						const hasHandlers = spyOn(runner, "hasHandlers").mockImplementation(event => event === "user_python");
						const hook = spyOn(runner, "emitUserPython").mockResolvedValue({
							result: pythonResult(`hook ${plain}`),
						});
						restores.push(
							() => hasHandlers.mockRestore(),
							() => hook.mockRestore(),
						);
						const hookResult = await session.executePython("print(secret)");
						expect(hookResult.output).not.toContain(plain);
						expect(hookResult.output).toContain("REDACTED");
						hook.mockRejectedValueOnce(new Error(`hook failed ${plain}`));
						let hookError: unknown;
						try {
							await session.executePython("print(secret)");
						} catch (error) {
							hookError = error;
						}
						expect(hookError).toBeInstanceOf(Error);
						expect((hookError as Error).message).not.toContain(plain);
						expect((hookError as Error).message).toContain("REDACTED");
					} finally {
						controls.dispose();
					}
				} finally {
					for (const restore of restores.splice(0)) restore();
					await session.dispose();
				}
			} finally {
				authStorage.close();
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("AgentSession.executeBash masks user_bash hook results and errors", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-user-bash-hook-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "user-bash-hook-secret-353535";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${JSON.stringify(secret)}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const authStorage = await AuthStorage.create(path.join(root, "testauth.db"));
			try {
				const manager = SessionManager.inMemory(project);
				const modelRegistry = new ModelRegistry(authStorage);
				const runner = new ExtensionRunner([], new ExtensionRuntime(), project, manager, modelRegistry);
				const session = new AgentSession({
					agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
					sessionManager: manager,
					settings,
					modelRegistry,
					extensionRunner: runner,
				});
				const hasHandlers = spyOn(runner, "hasHandlers").mockImplementation(event => event === "user_bash");
				const hook = spyOn(runner, "emitUserBash").mockResolvedValue({
					result: {
						output: `hook ${secret}`,
						exitCode: 0,
						cancelled: false,
						truncated: false,
						totalLines: 1,
						totalBytes: Buffer.byteLength(`hook ${secret}`, "utf-8"),
						outputLines: 1,
						outputBytes: Buffer.byteLength(`hook ${secret}`, "utf-8"),
					},
				});
				try {
					const result = await session.executeBash("! hook");
					expect(result.output).not.toContain(secret);
					expect(result.output).toContain("REDACTED");
					const bashMessages = session.agent.state.messages.filter(
						message => message.role === "bashExecution",
					) as Array<{
						output?: string;
					}>;
					expect(bashMessages[0]?.output).not.toContain(secret);
					expect(bashMessages[0]?.output).toContain("REDACTED");
					hook.mockRejectedValueOnce(new Error(`hook failed ${secret}`));
					let hookError: unknown;
					try {
						await session.executeBash("! hook");
					} catch (error) {
						hookError = error;
					}
					expect(hookError).toBeInstanceOf(Error);
					expect((hookError as Error).message).not.toContain(secret);
					expect((hookError as Error).message).toContain("REDACTED");
					await Bun.write(secretsPath, '- type: regex\n  content: "[invalid"\n');
					hook.mockResolvedValue({
						result: {
							output: `hook ${secret}`,
							exitCode: 0,
							cancelled: false,
							truncated: false,
							totalLines: 1,
							totalBytes: Buffer.byteLength(`hook ${secret}`, "utf-8"),
							outputLines: 1,
							outputBytes: Buffer.byteLength(`hook ${secret}`, "utf-8"),
						},
					});
					const failed = await session.executeBash("! hook");
					expect(failed.output).not.toContain(secret);
					expect(failed.output).toContain("withheld");
				} finally {
					hasHandlers.mockRestore();
					hook.mockRestore();
					await session.dispose();
				}
			} finally {
				authStorage.close();
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("records skipped Search token metadata against the post-spill visible baseline", async () => {
		const manager = SessionManager.inMemory();
		const input = Array.from(
			{ length: 260 },
			(_, i) => `*${i + 1}|row ${i} padding padding padding padding padding`,
		).join("\n");
		const context = {
			settings: Settings.isolated({
				"gill.enabled": true,
				"gill.minBytes": 100,
				"tools.artifactSpillThreshold": 1,
				"tools.maxInlineResultBytes": 1,
			}),
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		const result = await wrapToolWithMetaNotice(
			makeSearchTool("search", [{ type: "text", text: input }], { truncated: true }),
		).execute("search-column-skip", {}, undefined, undefined, context);
		const meta = (
			result.details as
				| {
						meta?: {
							gill?: { outcome?: string; reason?: string; tokensBefore?: number; tokensAfter?: number };
						};
				  }
				| undefined
		)?.meta?.gill;
		expect(meta).toMatchObject({ outcome: "skipped", reason: "truncated-source" });
		expect(meta?.tokensBefore).toBe(meta?.tokensAfter);
		expect(meta!.tokensBefore!).toBeLessThan(estimateTextTokensHeuristic(input) / 2);
	});

	test("records skipped Bash token metadata including retained notices", async () => {
		const settings = Settings.isolated({
			"gill.enabled": true,
			"gill.minBytes": 1_000_000,
			"tools.bashOutputTailBytes": 200,
		});
		const noticeText = "\n\nSome retained post-shape notice padding padding";
		try {
			const result = await executeBash("seq 1 500", {
				settings,
				timeout: 5_000,
				gillContext: baseContext,
				baselineIncludesTruncationNotice: true,
				gillNoticeText: noticeText,
				oneShot: true,
				disableShellSnapshot: true,
			});
			expect(result.gill).toMatchObject({ outcome: "skipped" });
			const expected = estimateTextTokensHeuristic(bashTodayVisible(result) + noticeText);
			expect(result.gill?.tokensBefore).toBe(expected);
			expect(result.gill?.tokensAfter).toBe(expected);
		} finally {
			await settings.close();
		}
	});

	test("completion-time secret reload masks Search scorer input and artifact", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-completion-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const oldSecret = "admission-secret-1234567890";
		const rotatedSecret = "rotated-secret-1234567890";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${oldSecret}\n`);
		const server = scoringServer();
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Find the handler error and inspect the result." }],
			timestamp: Date.now(),
		});
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  url: ${server.url}\n  timeoutMs: 1000\n  minBytes: 100\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const rows = Array.from({ length: 220 }, (_, i) =>
					i === 80
						? `*${i + 2}|src/handler.ts:${i + 2}: needle handler ${rotatedSecret} padding padding padding`
						: `*${i + 2}|src/handler.ts:${i + 2}: row ${i} padding padding padding padding`,
				);
				const input = rows.join("\n");
				const tool = {
					name: "search",
					description: "",
					parameters: { type: "object", properties: {} },
					execute: async () => {
						await Bun.write(
							path.join(agentDir, "secrets.yml"),
							`- type: plain\n  content: ${oldSecret}\n- type: plain\n  content: ${rotatedSecret}\n`,
						);
						return { content: [{ type: "text", text: input }] };
					},
				} as unknown as AgentTool;
				const result = await wrapToolWithMetaNotice(tool).execute("completion-secret", {}, undefined, undefined, {
					settings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext);
				expect(server.requests.length).toBeGreaterThan(0);
				expect(JSON.stringify(server.requests)).not.toContain(rotatedSecret);
				const visible = textOf(result);
				expect(visible).not.toContain(rotatedSecret);
				expect(visible).toContain("REDACTED");
				const meta = (result.details as { meta?: { shaping?: { artifactId?: string } } } | undefined)?.meta;
				expect(meta?.shaping?.artifactId).toBeTruthy();
				const artifactPath = await manager.getArtifactPath(meta!.shaping!.artifactId!);
				expect(artifactPath).toBeTruthy();
				const artifact = await Bun.file(artifactPath!).text();
				expect(artifact).not.toContain(rotatedSecret);
				expect(artifact).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("AstGrepTool masks multiline secrets before gutter formatting and HTTP Gill scoring", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-ast-grep-multiline-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const alpha = "ast-grep-alpha-secret-818181";
		const beta = "ast-grep-beta-secret-929292";
		const multiline = `${alpha}\n${beta}`;
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		const server = scoringServer();
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Find the needle assignment and inspect the matches." }],
			timestamp: Date.now(),
		});
		try {
			await Bun.write(
				path.join(agentDir, "secrets.yml"),
				`- type: plain\n  content: ${JSON.stringify(multiline)}\n`,
			);
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`secrets:\n  enabled: true\ngill:\n  enabled: true\n  url: ${server.url}\n  timeoutMs: 1000\n  minBytes: 100\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n`,
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const rows = Array.from({ length: 30 }, (_, i) => {
					if (i === 10)
						return 'const target = "needle payload padding padding padding padding padding padding padding padding";';
					if (i === 20) return `const secret = \`needle ${multiline}\`;`;
					return `const row${i} = "payload padding padding padding padding padding padding padding padding ${i}";`;
				});
				const sourcePath = path.join(project, "sample.ts");
				await Bun.write(sourcePath, `${rows.join("\n")}\n`);
				const toolSession = {
					cwd: project,
					hasUI: false,
					skills: [],
					getSessionFile: () => null,
					settings,
					getSessionSpawns: () => "*",
					getSessionId: () => "ast-grep-multiline-secret",
					getAgentId: () => "0-Main",
					getAsyncJobManager: () => undefined,
					captureArtifactPublication: () => undefined,
					getArtifactsDir: () => path.join(project, ".artifacts"),
				} as unknown as ToolSession;
				const context = {
					settings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext;
				const result = await wrapToolWithMetaNotice(new AstGrepTool(toolSession)).execute(
					"ast-grep-multiline-secret",
					{ pat: "const $A = $B", paths: [sourcePath] },
					undefined,
					undefined,
					context,
				);
				expect(server.requests.length).toBeGreaterThan(0);
				const requestText = JSON.stringify(server.requests);
				expect(requestText).not.toContain(alpha);
				expect(requestText).not.toContain(beta);
				expect(requestText).toContain("REDACTED");
				const text = textOf(result);
				expect(text).not.toContain(alpha);
				expect(text).not.toContain(beta);
				expect(text).toContain("REDACTED");
				const displayContent = (result.details as { displayContent?: unknown } | undefined)?.displayContent;
				expect(JSON.stringify(displayContent)).not.toContain(alpha);
				expect(JSON.stringify(displayContent)).not.toContain(beta);
				expect(JSON.stringify(displayContent)).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("refuses Search exhaustive projection when completion-time secrets meet a column-truncated source", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-column-completion-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "completion-column-secret-5544332211";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), "[]\n");
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 100\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const manager = SessionManager.inMemory();
				manager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "List every matching line and report the exact count." }],
					timestamp: Date.now(),
				});
				const input = Array.from({ length: 200 }, (_, i) =>
					i === 40 ? `*${i + 2}|row ${i} ${secret} padding padding` : `*${i + 2}|row ${i} padding padding padding`,
				).join("\n");
				const tool = {
					name: "ast_grep",
					description: "",
					parameters: { type: "object", properties: {} },
					execute: async () => {
						await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
						return {
							content: [{ type: "text", text: input }],
							details: { linesTruncated: true, displayContent: input },
						};
					},
				} as unknown as AgentTool;
				const result = await wrapToolWithMetaNotice(tool).execute(
					"completion-column-secret",
					{},
					undefined,
					undefined,
					{
						settings,
						sessionManager: createReadonlySessionManager(manager),
					} as unknown as AgentToolContext,
				);
				const decision = (
					result.details as
						| {
								meta?: {
									gill?: { stage?: string; outcome?: string; reason?: string; exhaustive?: unknown };
								};
						  }
						| undefined
				)?.meta?.gill;
				expect(decision).toMatchObject({ outcome: "skipped", reason: "column-truncated" });
				expect(decision?.stage).not.toBe("exhaustive");
				expect(decision?.exhaustive).toBeUndefined();
				const visible = textOf(result);
				expect(visible).not.toContain(secret);
				expect(visible).toContain("REDACTED");
				const displayContent = JSON.stringify(
					(result.details as { displayContent?: unknown } | undefined)?.displayContent,
				);
				expect(displayContent).not.toContain(secret);
				expect(displayContent).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("masks completion-time rotated secrets in Search exhaustive projections and artifacts", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-exhaustive-rotated-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const oldSecret = "admission-secret-1122334455";
		const rotatedSecret = "rotated-secret-1122334455";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${oldSecret}\n`);
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 100\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 1\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const manager = SessionManager.inMemory();
				manager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "List every matching line and report the exact count." }],
					timestamp: Date.now(),
				});
				const lines = Array.from({ length: 240 }, (_, i) =>
					i === 2
						? `*${i + 2}|src/file.ts:${i + 2}: needle ${rotatedSecret} padding padding padding`
						: `*${i + 2}|src/file.ts:${i + 2}: noise padding padding padding padding`,
				);
				const input = lines.join("\n");
				const tool = {
					name: "ast_grep",
					description: "",
					parameters: { type: "object", properties: {} },
					execute: async () => {
						await Bun.write(
							path.join(agentDir, "secrets.yml"),
							`- type: plain\n  content: ${oldSecret}\n- type: plain\n  content: ${rotatedSecret}\n`,
						);
						return { content: [{ type: "text", text: input }] };
					},
				} as unknown as AgentTool;
				const result = await wrapToolWithMetaNotice(tool).execute("exhaustive-rotated", {}, undefined, undefined, {
					settings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext);
				const decision = (
					result.details as
						| {
								meta?: {
									gill?: { stage?: string; outcome?: string; exhaustive?: { artifactId?: string } };
								};
						  }
						| undefined
				)?.meta?.gill;
				expect(decision).toMatchObject({ stage: "exhaustive", outcome: "projected" });
				const visible = textOf(result);
				expect(visible).not.toContain(rotatedSecret);
				expect(visible).toContain("REDACTED");
				const artifactPath = await manager.getArtifactPath(decision!.exhaustive!.artifactId!);
				expect(artifactPath).toBeTruthy();
				const artifact = await Bun.file(artifactPath!).text();
				expect(artifact).not.toContain(rotatedSecret);
				expect(artifact).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("masks completion-time rotated secrets in pre-Gill spill and backstop artifacts", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-pre-spill-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const oldSecret = "admission-secret-0987654321";
		const rotatedSecret = "rotated-secret-0987654321";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${oldSecret}\n`);
		try {
			for (const mode of ["spill", "backstop"] as const) {
				await Bun.write(
					path.join(agentDir, "config.yml"),
					`secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 1000000\ntools:\n  artifactSpillThreshold: ${mode === "spill" ? 1 : 100000}\n  maxInlineResultBytes: ${mode === "backstop" ? 1 : 100000}\n`,
				);
				const settings = await Settings.loadReadonly({ cwd: project, agentDir });
				try {
					const lines = Array.from({ length: 160 }, (_, i) =>
						i === 50
							? `row ${i} needle ${rotatedSecret} padding padding padding padding`
							: `row ${i} payload padding padding padding padding padding`,
					);
					const input = lines.join("\n");
					const manager = SessionManager.inMemory();
					const tool = {
						name: "ast_grep",
						description: "",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							await Bun.write(
								path.join(agentDir, "secrets.yml"),
								`- type: plain\n  content: ${oldSecret}\n- type: plain\n  content: ${rotatedSecret}\n`,
							);
							return {
								content: [{ type: "text", text: input }],
								details: { displayContent: mode === "spill" ? input : { text: input, startLine: 1 } },
							};
						},
					} as unknown as AgentTool;
					const result = await wrapToolWithMetaNotice(tool).execute(`${mode}-secret`, {}, undefined, undefined, {
						settings,
						sessionManager: createReadonlySessionManager(manager),
					} as unknown as AgentToolContext);
					const visible = textOf(result);
					expect(visible).not.toContain(rotatedSecret);
					expect(visible).not.toContain(oldSecret);
					const displayContent = (result.details as { displayContent?: unknown } | undefined)?.displayContent;
					if (mode === "spill") expect(typeof displayContent).toBe("string");
					const serializedDisplay = JSON.stringify(displayContent);
					expect(serializedDisplay).not.toContain(rotatedSecret);
					expect(serializedDisplay).not.toContain(oldSecret);
					expect(serializedDisplay).toContain("REDACTED");
					const artifactId = (result.details as { meta?: { truncation?: { artifactId?: string } } } | undefined)
						?.meta?.truncation?.artifactId;
					expect(artifactId).toBeTruthy();
					const artifactPath = await manager.getArtifactPath(artifactId!);
					expect(artifactPath).toBeTruthy();
					const artifact = await Bun.file(artifactPath!).text();
					expect(artifact).not.toContain(rotatedSecret);
					expect(artifact).not.toContain(oldSecret);
					expect(artifact).toContain("REDACTED");
				} finally {
					await settings.close();
				}
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("withholds stale displayContent when completion secret load fails", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-withheld-display-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "withheld-secret-1029384756";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), "[]\n");
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 1000000\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const lines = Array.from({ length: 80 }, (_, i) =>
					i === 20
						? `row ${i} needle ${secret} padding padding padding padding`
						: `row ${i} payload padding padding padding padding padding`,
				);
				const input = lines.join("\n");
				const manager = SessionManager.inMemory();
				for (const displayContent of [input, { text: input, startLine: 1 }]) {
					const tool = {
						name: "ast_grep",
						description: "",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							await Bun.write(path.join(agentDir, "secrets.yml"), "broken: [yaml\n");
							return {
								content: [{ type: "text", text: input }],
								details: { displayContent, meta: { limits: { columnTruncated: true } } },
							};
						},
					} as unknown as AgentTool;
					const result = await wrapToolWithMetaNotice(tool).execute(
						"withheld-display-secret",
						{},
						undefined,
						undefined,
						{
							settings,
							sessionManager: createReadonlySessionManager(manager),
						} as unknown as AgentToolContext,
					);
					const visible = textOf(result);
					expect(visible).not.toContain(secret);
					expect(visible).toContain("withheld");
					const returnedDetails = result.details as
						| { displayContent?: unknown; meta?: { limits?: { columnTruncated?: boolean } } }
						| undefined;
					expect(returnedDetails?.meta?.limits?.columnTruncated).toBe(true);
					const serializedDisplay = JSON.stringify(returnedDetails?.displayContent);
					expect(serializedDisplay ?? "").not.toContain(secret);
					if (typeof displayContent === "string") {
						expect(serializedDisplay).toContain("withheld");
					} else {
						expect(returnedDetails?.displayContent).toBeUndefined();
					}
				}
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("admission secret load failure stays failed after completion file deletion", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-admission-fail-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), "broken: [yaml\n");
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 1000000\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const input = Array.from(
					{ length: 160 },
					(_, i) => `row ${i} payload padding padding padding padding`,
				).join("\n");
				const manager = SessionManager.inMemory();
				const tool = {
					name: "ast_grep",
					description: "",
					parameters: { type: "object", properties: {} },
					execute: async () => {
						await fs.rm(path.join(agentDir, "secrets.yml"), { force: true });
						return { content: [{ type: "text", text: input }], details: { displayContent: input } };
					},
				} as unknown as AgentTool;
				const result = await wrapToolWithMetaNotice(tool).execute(
					"admission-failure-persists",
					{},
					undefined,
					undefined,
					{
						settings,
						sessionManager: createReadonlySessionManager(manager),
					} as unknown as AgentToolContext,
				);
				const visible = textOf(result);
				expect(visible).toContain("withheld");
				expect(visible).not.toContain("row 159");
				const displayContent = (result.details as { displayContent?: string } | undefined)?.displayContent;
				expect(displayContent).toBeDefined();
				expect(displayContent).not.toContain("row 159");
				const artifactId = (result.details as { meta?: { truncation?: { artifactId?: string } } } | undefined)?.meta
					?.truncation?.artifactId;
				expect(artifactId).toBeUndefined();

				let captured: { status?: string; diagnostic?: string } | undefined;
				const publication = async () => "unexpected-artifact";
				const bashSession = {
					settings,
					captureArtifactPublication: () => publication,
				} as unknown as ToolSession;
				await runWithOutputRedaction(
					[],
					async () => {
						const savedId = await saveBashOriginalArtifactForTests(bashSession, "hello", value => {
							captured = value as { status?: string; diagnostic?: string };
						});
						expect(savedId).toBeUndefined();
					},
					undefined,
					false,
					false,
					true,
				);
				expect(captured?.status).toBe("failed");
				expect(captured?.diagnostic).toContain("secret redaction failed");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("accounts for masked artifact bytes past the artifact cap", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-masked-cap-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), "- type: plain\n  content: ab\n");
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const original = "ab".repeat(1_100_000);
				let published = "";
				let captured: { status?: string; complete?: boolean; omittedBytes?: number } | undefined;
				const bashSession = {
					settings,
					captureArtifactPublication: () => async (content: string) => {
						published = content;
						return "masked-cap";
					},
				} as unknown as ToolSession;
				const savedId = await saveBashOriginalArtifactForTests(bashSession, original, value => {
					captured = value as { status?: string; complete?: boolean; omittedBytes?: number };
				});
				expect(savedId).toBe("masked-cap");
				const maskedBytes = Buffer.byteLength(published, "utf-8");
				expect(maskedBytes).toBeGreaterThan(DEFAULT_ARTIFACT_MAX_BYTES);
				expect(published).toContain("REDACTED");
				expect(captured?.status).toBe("saved");
				expect(captured?.complete).toBe(false);
				const retained = truncateHeadBytes(published, DEFAULT_ARTIFACT_MAX_BYTES).bytes;
				expect(captured?.omittedBytes).toBe(maskedBytes - retained);
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("createOutboundRedactor keeps admission snapshot secrets when live setting flips off", async () => {
		const redactor = await createOutboundRedactor(Settings.isolated({ "secrets.enabled": false }), {
			entries: [{ type: "plain", content: "snapshot-secret-778899" }],
		});
		expect(redactor?.redact("value snapshot-secret-778899 end")).toBe("value [REDACTED] end");
	});

	test("completion masking keeps admission secrets when secrets.enabled flips off mid-call", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-live-toggle-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "toggle-secret-4455667788";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 1000000\ntools:\n  artifactSpillThreshold: 1\n  maxInlineResultBytes: 100000\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				let liveSecretsEnabled = true;
				const liveSettings = new Proxy(settings, {
					get(target, property, _receiver) {
						if (property === "get") {
							return (key: string) =>
								key === "secrets.enabled" ? liveSecretsEnabled : target.get(key as never);
						}
						const value = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				}) as Settings;
				const input = Array.from({ length: 160 }, (_, i) =>
					i === 80
						? `row ${i} needle ${secret} padding padding padding`
						: `row ${i} payload padding padding padding padding`,
				).join("\n");
				const manager = SessionManager.inMemory();
				const tool = {
					name: "ast_grep",
					description: "",
					parameters: { type: "object", properties: {} },
					execute: async () => {
						liveSecretsEnabled = false;
						return { content: [{ type: "text", text: input }], details: { displayContent: input } };
					},
				} as unknown as AgentTool;
				const result = await wrapToolWithMetaNotice(tool).execute("live-toggle-secret", {}, undefined, undefined, {
					settings: liveSettings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext);
				const visible = textOf(result);
				expect(visible).not.toContain(secret);
				expect(visible).toContain("REDACTED");
				const displayContent = JSON.stringify(
					(result.details as { displayContent?: unknown } | undefined)?.displayContent,
				);
				expect(displayContent).not.toContain(secret);
				const artifactId = (result.details as { meta?: { truncation?: { artifactId?: string } } } | undefined)?.meta
					?.truncation?.artifactId;
				expect(artifactId).toBeTruthy();
				const artifactPath = await manager.getArtifactPath(artifactId!);
				expect(artifactPath).toBeTruthy();
				const artifact = await Bun.file(artifactPath!).text();
				expect(artifact).not.toContain(secret);
				expect(artifact).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("masks completion rotated secrets on skipped Search outcomes below spill caps", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-search-skip-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "search-skip-secret-2211334455";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "secrets.yml"), "[]\n");
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 1000000\ntools:\n  artifactSpillThreshold: 100000\n  maxInlineResultBytes: 100000\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const manager = SessionManager.inMemory();
				manager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "Inspect the latest rows." }],
					timestamp: Date.now(),
				});
				const input = Array.from({ length: 160 }, (_, i) =>
					i === 20 ? `*${i + 2}|row ${i} ${secret} padding padding` : `*${i + 2}|row ${i} payload padding padding`,
				).join("\n");
				const tool = {
					name: "ast_grep",
					description: "",
					parameters: { type: "object", properties: {} },
					execute: async () => {
						await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
						return { content: [{ type: "text", text: input }], details: { displayContent: input } };
					},
				} as unknown as AgentTool;
				const result = await wrapToolWithMetaNotice(tool).execute("search-skip-secret", {}, undefined, undefined, {
					settings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext);
				const decision = (result.details as { meta?: { gill?: { outcome?: string; reason?: string } } } | undefined)
					?.meta?.gill;
				expect(decision?.outcome).toBe("skipped");
				const visible = textOf(result);
				expect(visible).not.toContain(secret);
				expect(visible).toContain("REDACTED");
				const displayContent = JSON.stringify(
					(result.details as { displayContent?: unknown } | undefined)?.displayContent,
				);
				expect(displayContent).not.toContain(secret);
				expect(displayContent).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("executeBash masks completion rotated secrets on skipped Gill output", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-executor-skip-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "executor-skip-secret-6677889900";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(secretsPath, "[]\n");
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 1000000\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const command = `printf '%s\\n' '- type: plain' '  content: ${secret}' > '${secretsPath}'; printf 'row ${secret} payload padding padding\\n'`;
				const result = await executeBash(command, {
					cwd: project,
					settings,
					gillContext: baseContext,
					baselineIncludesTruncationNotice: true,
					oneShot: true,
					disableShellSnapshot: true,
					timeout: 5_000,
				});
				expect(result.gill?.outcome).toBe("skipped");
				expect(result.output).not.toContain(secret);
				expect(result.output).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("ACP completion withholds output after admission secret load failure", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-admission-fail-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "acp-admission-fail-secret-1020304050";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 1000000\ntools:\n  bashOutputTailBytes: 1024\n",
			);
			await Bun.write(secretsPath, "broken: [yaml\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = SessionManager.inMemory();
			const handle: ClientBridgeTerminalHandle = {
				terminalId: "term-acp-admission-fail",
				waitForExit: async () => ({ exitCode: 0, signal: null }),
				currentOutput: async () => {
					await Bun.write(secretsPath, "[]\n");
					return { output: `row ${secret} payload padding padding\n`, truncated: false };
				},
				kill: async () => {},
				release: async () => {},
			};
			const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getClientBridge: () => bridge,
				getSessionSpawns: () => "*",
				getSessionId: () => "acp-admission-fail",
				getAgentId: () => "0-Main",
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			try {
				const result = await new BashTool(session).execute(
					"acp-admission-fail",
					{ command: "fixed-secrets" },
					undefined,
					undefined,
					context,
				);
				const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(text).not.toContain(secret);
				expect(text).toContain("withheld");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("executeBash retains admission snapshot masking when Gill is disabled", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-executor-admission-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "executor-admission-secret-9090909090";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const command = `printf 'row ${secret} payload padding\\n'; rm -f '${secretsPath}'`;
				const result = await executeBash(command, {
					cwd: project,
					settings,
					oneShot: true,
					disableShellSnapshot: true,
					timeout: 5_000,
				});
				expect(result.output).not.toContain(secret);
				expect(result.output).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("masks rotated secrets on ACP abort, timeout, wait, and read failures", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-failure-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "acp-failure-secret-4433221100";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: false\ntools:\n  bashOutputTailBytes: 1024\n",
			);
			const runMode = async (
				mode: "wait-failed" | "abort" | "timeout" | "read-failed" | "timeout-read-failed" | "final-read-failed",
			) => {
				const diagnosticMode = mode === "timeout-read-failed" || mode === "final-read-failed";
				await Bun.write(secretsPath, diagnosticMode ? `- type: plain\n  content: ${secret}\n` : "[]\n");
				const settings = await Settings.loadReadonly({ cwd: project, agentDir });
				const manager = SessionManager.inMemory();
				const controller = new AbortController();
				const stubText = `row ${secret} payload padding padding\n`;
				let reads = 0;
				let startedAt = 0;
				const handle: ClientBridgeTerminalHandle = {
					terminalId: `term-failure-${mode}`,
					waitForExit: async () => {
						if (mode === "wait-failed") throw new Error(`wait failed ${secret}`);
						if (mode === "final-read-failed") return { exitCode: 0, signal: null };
						if (mode === "abort") {
							controller.abort();
							return await new Promise<never>(() => {});
						}
						return await new Promise<never>(() => {});
					},
					currentOutput: async () => {
						reads += 1;
						if (mode === "final-read-failed") throw new Error(`read failed ${secret}`);
						if (mode === "timeout-read-failed" && Date.now() - startedAt > 850) {
							throw new Error(`read failed ${secret}`);
						}
						if (mode === "read-failed" && reads > 1) throw new Error(`read failed ${secret}`);
						await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
						return { output: stubText, truncated: false };
					},
					kill: async () => {},
					release: async () => {},
				};
				const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
				const session = {
					cwd: project,
					hasUI: false,
					skills: [],
					getSessionFile: () => null,
					settings,
					getClientBridge: () => bridge,
					getSessionSpawns: () => "*",
					getSessionId: () => `acp-failure-${mode}`,
					getAgentId: () => "0-Main",
					captureArtifactPublication: () => undefined,
				} as unknown as ToolSession;
				const context = {
					settings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext;
				let failure: unknown;
				let result: AgentToolResult | undefined;
				startedAt = Date.now();
				try {
					result = await new BashTool(session).execute(
						`acp-failure-${mode}`,
						{
							command: "failure",
							...(mode === "timeout" || mode === "timeout-read-failed"
								? { timeout: 1 }
								: mode === "read-failed"
									? { timeout: 3 }
									: {}),
						},
						mode === "abort" ? controller.signal : undefined,
						undefined,
						context,
					);
				} catch (error) {
					failure = error;
				} finally {
					await settings.close();
				}
				if (mode === "final-read-failed") {
					expect(failure).toBeUndefined();
					expect(result).toBeTruthy();
					const text = result!.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
					expect(text).not.toContain(secret);
					expect(text).toContain("REDACTED");
					expect(text).toContain("Terminal output recovery failed");
					return;
				}
				expect(failure).toBeTruthy();
				const message = failure instanceof Error ? failure.message : String(failure);
				expect(message).not.toContain(secret);
				expect(message).toContain("REDACTED");
				if (mode === "wait-failed") expect(message).toContain("Terminal wait failed");
				if (mode === "abort") expect(message).toContain("Command aborted");
				if (mode === "timeout" || mode === "timeout-read-failed") expect(message).toContain("Command timed out");
				if (mode === "read-failed") expect(message).toContain("Terminal output read failed");
			};
			for (const mode of [
				"wait-failed",
				"abort",
				"timeout",
				"read-failed",
				"timeout-read-failed",
				"final-read-failed",
			] as const) {
				await runMode(mode);
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("ACP fallback flushes batched output and marks trimmed masked snapshots truncated", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-fallback-buffer-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: false\ntools:\n  bashOutputTailBytes: 1024\n  maxInlineResultBytes: 0\n",
			);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const runFallback = async (rawOutput: string, terminalId: string): Promise<string> => {
					const manager = SessionManager.inMemory();
					let reads = 0;
					const handle: ClientBridgeTerminalHandle = {
						terminalId,
						waitForExit: async () => {
							await Bun.sleep(350);
							return { exitCode: 0, signal: null };
						},
						currentOutput: async () => {
							reads += 1;
							if (reads === 1) return { output: rawOutput, truncated: false };
							throw new Error("terminal/output read failed");
						},
						kill: async () => {},
						release: async () => {},
					};
					const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
					const session = {
						cwd: project,
						hasUI: false,
						skills: [],
						getSessionFile: () => null,
						settings,
						getClientBridge: () => bridge,
						getSessionSpawns: () => "*",
						getSessionId: () => terminalId,
						getAgentId: () => "0-Main",
						captureArtifactPublication: () => undefined,
					} as unknown as ToolSession;
					const context = {
						settings,
						sessionManager: createReadonlySessionManager(manager),
					} as unknown as AgentToolContext;
					const result = await new BashTool(session).execute(
						terminalId,
						{ command: "fallback", timeout: 5 },
						undefined,
						undefined,
						context,
					);
					return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				};

				const token = "acptok_abc12345";
				await Bun.write(secretsPath, '- type: regex\n  content: "acptok_[a-z0-9]{8}"\n');
				const regexText = await runFallback(`row ${token} payload\n`, "term-fallback-regex");
				expect(regexText).not.toContain(token);
				expect(regexText).toContain("REDACTED");
				expect(regexText).toContain("Terminal output recovery failed");

				await Bun.write(secretsPath, '- type: plain\n  content: "a"\n');
				const expandedText = await runFallback(`${"a".repeat(60_000)}\n`, "term-fallback-expanded");
				expect(expandedText).toContain("(output truncated)");
				expect(expandedText).toContain("REDACTED");
				expect(expandedText).not.toContain("a".repeat(1_000));
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("executeBash masks completion rotated secrets on timeout and abort", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-executor-failure-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "executor-failure-secret-1122334455";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: true\n  minBytes: 1000000\n",
			);
			const command = `printf '%s\\n' '- type: plain' '  content: ${secret}' > '${secretsPath}'; printf 'row ${secret} payload padding padding\\n'; sleep 5`;
			const timeoutSettings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const result = await executeBash(command, {
					cwd: project,
					settings: timeoutSettings,
					gillContext: baseContext,
					oneShot: true,
					disableShellSnapshot: true,
					timeout: 1_000,
				});
				expect(result.cancelled).toBe(true);
				expect(result.output).not.toContain(secret);
				expect(result.output).toContain("REDACTED");
			} finally {
				await timeoutSettings.close();
			}
			await Bun.write(secretsPath, "[]\n");
			const abortSettings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const controller = new AbortController();
				let seen = "";
				const result = await executeBash(command, {
					cwd: project,
					settings: abortSettings,
					gillContext: baseContext,
					oneShot: true,
					disableShellSnapshot: true,
					signal: controller.signal,
					onRawChunk: chunk => {
						seen += chunk;
						if (seen.includes("payload")) controller.abort();
					},
					timeout: 10_000,
				});
				expect(result.cancelled).toBe(true);
				expect(result.output).not.toContain(secret);
				expect(result.output).toContain("REDACTED");
				expect(seen).not.toContain(secret);
				expect(seen).toContain("REDACTED");
			} finally {
				await abortSettings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("wrapped tool errors redact completion rotated secrets", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-wrapper-error-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "wrapper-error-secret-5544332211";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(secretsPath, "[]\n");
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = SessionManager.inMemory();
			try {
				for (const failure of [
					() => new ToolError(`tool failed ${secret}`),
					() => new ToolAbortError(`aborted ${secret}`),
					() => new Error(`plain failed ${secret}`),
				]) {
					await Bun.write(secretsPath, "[]\n");
					const tool = {
						name: "error_test",
						description: "",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
							throw failure();
						},
					} as unknown as AgentTool;
					let caught: unknown;
					try {
						await wrapToolWithMetaNotice(tool).execute("wrapper-error", {}, undefined, undefined, {
							settings,
							sessionManager: createReadonlySessionManager(manager),
						} as unknown as AgentToolContext);
					} catch (error) {
						caught = error;
					}
					expect(caught).toBeTruthy();
					const message = caught instanceof Error ? caught.message : String(caught);
					const stack = caught instanceof Error ? (caught.stack ?? "") : String(caught);
					expect(message).not.toContain(secret);
					expect(message).toContain("REDACTED");
					expect(stack).not.toContain(secret);
					expect(stack).toContain("REDACTED");
				}
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("wrapped errors retain admission snapshot after secrets removal and admission failure", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-wrapper-admission-error-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "wrapper-admission-secret-3213213210";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = SessionManager.inMemory();
			try {
				const runWrapped = async (beforeThrow: () => Promise<void>) => {
					const tool = {
						name: "admission_error_test",
						description: "",
						parameters: { type: "object", properties: {} },
						execute: async () => {
							await beforeThrow();
							throw new ToolError(`failed ${secret}`);
						},
					} as unknown as AgentTool;
					let caught: unknown;
					try {
						await wrapToolWithMetaNotice(tool).execute("admission-error", {}, undefined, undefined, {
							settings,
							sessionManager: createReadonlySessionManager(manager),
						} as unknown as AgentToolContext);
					} catch (error) {
						caught = error;
					}
					return caught;
				};
				const removed = await runWrapped(async () => {
					await fs.rm(secretsPath, { force: true });
				});
				expect(removed).toBeInstanceOf(ToolError);
				const removedMessage = removed instanceof Error ? removed.message : String(removed);
				const removedStack = removed instanceof Error ? (removed.stack ?? "") : String(removed);
				expect(removedMessage).not.toContain(secret);
				expect(removedMessage).toContain("REDACTED");
				expect(removedStack).not.toContain(secret);

				await Bun.write(secretsPath, "broken: [yaml\n");
				const repaired = await runWrapped(async () => {
					await Bun.write(secretsPath, "[]\n");
				});
				expect(repaired).toBeInstanceOf(ToolError);
				const repairedMessage = repaired instanceof Error ? repaired.message : String(repaired);
				const repairedStack = repaired instanceof Error ? (repaired.stack ?? "") : String(repaired);
				expect(repairedMessage).not.toContain(secret);
				expect(repairedMessage).toContain("withheld");
				expect(repairedStack).not.toContain(secret);
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("empty explicit secret snapshot does not shadow active admission snapshot", async () => {
		const settings = Settings.isolated({ "secrets.enabled": false });
		try {
			const result = await runWithOutputRedaction(
				[],
				() =>
					redactCompletionText(settings, "value snapshot-secret-778899 end", {
						snapshot: { entries: [] },
					}),
				undefined,
				false,
				false,
				false,
				{ entries: [{ type: "plain", content: "snapshot-secret-778899" }] },
			);
			expect(result).toEqual({ ok: true, text: "value [REDACTED] end" });
		} finally {
			await settings.close();
		}
	});

	test("ACP bridge stores masked snapshots for background job tails after secrets removal", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-job-tail-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "BOUNDARYACP6060606060";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: false\ntools:\n  bashOutputTailBytes: 1024\n",
			);
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const appended: string[] = [];
			const appendOutput = manager.appendOutput.bind(manager);
			manager.appendOutput = (jobId, chunk) => {
				appended.push(chunk);
				appendOutput(jobId, chunk);
			};
			const bridgeManager = SessionManager.inMemory();
			const handle: ClientBridgeTerminalHandle = {
				terminalId: "term-acp-job-tail",
				waitForExit: async () => ({ exitCode: 0, signal: null }),
				currentOutput: async () => {
					await fs.rm(secretsPath, { force: true });
					return { output: `row ${secret} payload padding padding\n`, truncated: false };
				},
				kill: async () => {},
				release: async () => {},
			};
			const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getClientBridge: () => bridge,
				getSessionSpawns: () => "*",
				getSessionId: () => "acp-job-tail",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(bridgeManager),
			} as unknown as AgentToolContext;
			try {
				const command = `acp-job-tail ${"x".repeat(96)}${secret} tail`;
				const result = await new BashTool(session).execute(
					"acp-job-tail",
					{ command },
					undefined,
					undefined,
					context,
				);
				const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(text).not.toContain(secret);
				expect(text).toContain("REDACTED");
				const job = manager.getAllJobs()[0];
				expect(job).toBeTruthy();
				expect(job?.label).not.toContain(secret);
				expect(job?.label).not.toContain(secret.slice(0, 6));
				expect(job?.label).toContain("[RE");
				expect(appended.join("")).not.toContain(secret);
				expect(appended.join("")).toContain("REDACTED");
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("monitor background job masks raw lines and retained output after secrets removal", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-monitor-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "BOUNDARYMONITOR7070707070";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "monitor-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const lines: string[] = [];
			try {
				const command = `: '${"x".repeat(110)}${secret}'; printf 'row ${secret} payload padding padding\\n'; rm -f '${secretsPath}'`;
				const started = await new BashTool(session).startMonitorJob(
					{ command, cwd: project },
					{
						ctx: {
							settings,
							sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
						} as unknown as AgentToolContext,
						onRawLine: line => lines.push(line),
						shouldAcceptRawLine: () => true,
					},
				);
				for (let i = 0; i < 100; i += 1) {
					const status = manager.getJob(started.jobId)?.status;
					if (status !== "running") break;
					await Bun.sleep(20);
				}
				const slice = manager.readOutputSince(started.jobId, 0);
				const retained = slice?.text ?? "";
				expect(started.label).not.toContain(secret);
				expect(started.label).not.toContain(secret.slice(0, 6));
				expect(started.label).toContain("[RE");
				expect(manager.getJob(started.jobId)?.label).not.toContain(secret);
				expect(manager.getJob(started.jobId)?.label).not.toContain(secret.slice(0, 6));
				expect(manager.getJob(started.jobId)?.label).toContain("[RE");
				expect(retained).not.toContain(secret);
				expect(retained).toContain("REDACTED");
				expect(lines.join("\n")).not.toContain(secret);
				expect(lines.join("\n")).toContain("REDACTED");
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("managed async background job masks stored chunks after secrets removal", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-managed-job-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "BOUNDARYMANAGED8080808080";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: false\nasync:\n  enabled: true\nbash:\n  autoBackground:\n    enabled: false\n",
			);
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const appended: string[] = [];
			const appendOutput = manager.appendOutput.bind(manager);
			manager.appendOutput = (jobId, chunk) => {
				appended.push(chunk);
				appendOutput(jobId, chunk);
			};
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "managed-job-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const command = `: '${"x".repeat(110)}${secret}'; printf 'row ${secret} payload padding padding\\n'; rm -f '${secretsPath}'`;
				const started = await new BashTool(session).execute(
					"managed-job-secret",
					{ command, cwd: project, async: true, await: false },
					undefined,
					undefined,
					context,
				);
				const jobId = (started.details as { async?: { jobId?: string } } | undefined)?.async?.jobId;
				expect(jobId).toBeTruthy();
				for (let i = 0; i < 200; i += 1) {
					const status = manager.getJob(jobId!)?.status;
					if (status !== "running") break;
					await Bun.sleep(20);
				}
				const startedText = started.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(startedText).not.toContain(secret);
				expect(startedText).toContain("[RE");
				expect(manager.getJob(jobId!)?.label).not.toContain(secret);
				expect(manager.getJob(jobId!)?.label).not.toContain(secret.slice(0, 6));
				expect(manager.getJob(jobId!)?.label).toContain("[RE");
				expect(appended.join("")).not.toContain(secret);
				expect(appended.join("")).toContain("REDACTED");
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("managed async job masks multiline secrets split across writes in previews, tails, and delivery", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-managed-multiline-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const alpha = "managed-multiline-alpha-111111";
		const beta = "managed-multiline-beta-222222";
		const multiline = `${alpha}\n${beta}`;
		const secretsPath = path.join(agentDir, "secrets.yml");
		const payloadPath = path.join(project, "payload.txt");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: false\nasync:\n  enabled: true\nbash:\n  autoBackground:\n    enabled: false\n",
			);
			await Bun.write(secretsPath, `- type: plain\n  content: ${JSON.stringify(multiline)}\n`);
			await Bun.write(payloadPath, `${multiline}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const deliveries: Array<{ text: string; label?: string }> = [];
			const manager = new AsyncJobManager({
				onJobComplete: async (_jobId, text, job) => {
					deliveries.push({ text, label: job?.label });
				},
			});
			const appended: string[] = [];
			const appendOutput = manager.appendOutput.bind(manager);
			manager.appendOutput = (jobId, chunk) => {
				appended.push(chunk);
				appendOutput(jobId, chunk);
			};
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "managed-multiline-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			const previews: string[] = [];
			try {
				const command = `head -n 1 '${payloadPath}'; sleep 0.2; tail -n 1 '${payloadPath}'; sleep 0.05; rm -f '${secretsPath}'`;
				const started = await new BashTool(session).execute(
					"managed-multiline-secret",
					{ command, cwd: project, async: true, await: false },
					undefined,
					frame => {
						previews.push(frame.content.map(block => (block.type === "text" ? block.text : "")).join("\n"));
					},
					context,
				);
				const jobId = (started.details as { async?: { jobId?: string } } | undefined)?.async?.jobId;
				expect(jobId).toBeTruthy();
				for (let i = 0; i < 200; i += 1) {
					const status = manager.getJob(jobId!)?.status;
					if (status !== "running") break;
					await Bun.sleep(20);
				}
				for (let i = 0; i < 200 && deliveries.length === 0; i += 1) await Bun.sleep(20);
				const startedText = started.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				const retained = manager.readOutputSince(jobId!, 0)?.text ?? "";
				for (const value of [startedText, appended.join(""), previews.join("\n"), retained]) {
					expect(value).not.toContain(alpha);
					expect(value).not.toContain(beta);
				}
				expect(appended.join("")).toContain("REDACTED");
				expect(manager.getJob(jobId!)?.label).not.toContain(alpha);
				expect(manager.getJob(jobId!)?.label).not.toContain(beta);
				expect(deliveries.length).toBeGreaterThan(0);
				expect(deliveries[0]!.text).not.toContain(alpha);
				expect(deliveries[0]!.text).not.toContain(beta);
				expect(deliveries[0]!.text).toContain("REDACTED");
				expect(deliveries[0]!.label).not.toContain(alpha);
				expect(deliveries[0]!.label).not.toContain(beta);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("monitor job masks multiline secrets split across writes and oversized unterminated lines", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-monitor-multiline-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const alpha = "monitor-multiline-alpha-333333";
		const beta = "monitor-multiline-beta-444444";
		const multiline = `${alpha}\n${beta}`;
		const secretsPath = path.join(agentDir, "secrets.yml");
		const payloadPath = path.join(project, "payload.txt");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${JSON.stringify(multiline)}\n`);
			await Bun.write(payloadPath, `${multiline}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "monitor-multiline-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const lines: string[] = [];
				const started = await new BashTool(session).startMonitorJob(
					{
						command: `head -n 1 '${payloadPath}'; sleep 0.2; tail -n 1 '${payloadPath}'; rm -f '${secretsPath}'`,
						cwd: project,
					},
					{
						ctx: context,
						onRawLine: line => lines.push(line),
						shouldAcceptRawLine: () => true,
					},
				);
				for (let i = 0; i < 200; i += 1) {
					const status = manager.getJob(started.jobId)?.status;
					if (status !== "running") break;
					await Bun.sleep(20);
				}
				const retained = manager.readOutputSince(started.jobId, 0)?.text ?? "";
				expect(retained).not.toContain(alpha);
				expect(retained).not.toContain(beta);
				expect(retained).toContain("REDACTED");
				expect(lines.join("\n")).not.toContain(alpha);
				expect(lines.join("\n")).not.toContain(beta);
				const huge = await new BashTool(session).startMonitorJob(
					{ command: "printf 'ok\\n'; awk 'BEGIN{for(i=0;i<100000;i++)printf \"a\"}'", cwd: project },
					{ ctx: context, onRawLine: () => {}, shouldAcceptRawLine: () => true },
				);
				for (let i = 0; i < 200; i += 1) {
					const status = manager.getJob(huge.jobId)?.status;
					if (status !== "running") break;
					await Bun.sleep(20);
				}
				const hugeRetained = manager.readOutputSince(huge.jobId, 0)?.text ?? "";
				expect(hugeRetained).toContain("Output withheld");
				expect(Buffer.byteLength(hugeRetained, "utf8")).toBeLessThan(2_000);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("PTY background job masks split multiline secrets and oversized unterminated output", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-pty-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const alpha = "pty-multiline-alpha-555555";
		const beta = "pty-multiline-beta-666666";
		const multiline = `${alpha}\n${beta}`;
		const secretsPath = path.join(agentDir, "secrets.yml");
		const payloadPath = path.join(project, "payload.txt");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${JSON.stringify(multiline)}\n`);
			await Bun.write(payloadPath, `${multiline}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const appended: string[] = [];
			const appendOutput = manager.appendOutput.bind(manager);
			manager.appendOutput = (jobId, chunk) => {
				appended.push(chunk);
				appendOutput(jobId, chunk);
			};
			const session = {
				cwd: project,
				hasUI: true,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "pty-multiline-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				hasUI: true,
				ui: createPtyTestUi(),
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const command = `head -n 1 '${payloadPath}'; sleep 0.2; tail -n 1 '${payloadPath}'; sleep 0.05; rm -f '${secretsPath}'`;
				await new BashTool(session).execute(
					"pty-multiline-secret",
					{ command, cwd: project, pty: true },
					undefined,
					undefined,
					context,
				);
				const jobId = manager.getAllJobs()[0]?.id;
				expect(jobId).toBeTruthy();
				expect(appended.join("")).not.toContain(alpha);
				expect(appended.join("")).not.toContain(beta);
				expect(appended.join("")).toContain("REDACTED");
				const huge = await new BashTool(session).execute(
					"pty-huge-secret",
					{ command: "printf 'ok\\n'; awk 'BEGIN{for(i=0;i<100000;i++)printf \"a\"}'", cwd: project, pty: true },
					undefined,
					undefined,
					context,
				);
				expect(huge.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).not.toContain(
					"a".repeat(70_000),
				);
				const hugeJobId = manager.getAllJobs().find(job => job.id !== jobId)?.id;
				expect(hugeJobId).toBeTruthy();
				const hugeRetained = manager.readOutputSince(hugeJobId!, 0)?.text ?? "";
				expect(hugeRetained).toContain("Output withheld");
				expect(Buffer.byteLength(hugeRetained, "utf8")).toBeLessThan(2_000);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("PTY owner teardown masks teardown delivery synchronously before cancelAll", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-pty-teardown-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "BOUNDARYPTY7777777777";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const deliveries: string[] = [];
			const manager = new AsyncJobManager({
				onJobComplete: async (_jobId, text) => {
					deliveries.push(text);
				},
			});
			const session = {
				cwd: project,
				hasUI: true,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "pty-teardown-secret",
				getAgentId: () => undefined,
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				hasUI: true,
				ui: createPtyTestUi(),
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const command = `: '${"x".repeat(110)}${secret}'; printf 'row ${secret} payload padding padding\\n'; rm -f '${secretsPath}'; sleep 30`;
				const foreground = new BashTool(session)
					.execute("pty-teardown-secret", { command, cwd: project, pty: true }, undefined, undefined, context)
					.then(
						() => ({ ok: true as const }),
						error => ({ ok: false as const, error }),
					);
				let jobId: string | undefined;
				for (let i = 0; i < 200; i += 1) {
					jobId = manager.getAllJobs()[0]?.id;
					if (jobId && (manager.readOutputSince(jobId, 0)?.text ?? "").includes("REDACTED")) break;
					await Bun.sleep(20);
				}
				expect(jobId).toBeTruthy();
				expect(manager.getJob(jobId!)?.label).not.toContain(secret.slice(0, 6));
				expect(manager.getJob(jobId!)?.status).toBe("running");
				manager.runOwnerCleanups({ ownerId: "0-Main" });
				manager.cancelAll({ ownerId: "0-Main" });
				expect(manager.getJob(jobId!)?.status).toBe("failed");
				for (let i = 0; i < 200 && deliveries.length === 0; i += 1) await Bun.sleep(20);
				expect(deliveries.length).toBeGreaterThan(0);
				expect(deliveries.join("\n")).not.toContain(secret);
				expect(deliveries.join("\n")).toContain("torn down");
				expect(deliveries.join("\n")).toContain("REDACTED");
				const retained = manager.readOutputSince(jobId!, 0)?.text ?? "";
				expect(retained).not.toContain(secret);
				await Promise.race([foreground, Bun.sleep(2_000)]);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("direct foreground PTY and master spawn apply admission redaction", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-direct-redaction-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "direct-admission-secret-8888888888";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		const spy = vi.spyOn(masterCli, "runSdkSpawn").mockImplementation((async () => {
			await fs.rm(secretsPath, { force: true });
			return { exitCode: 0, rendered: { code: `row ${secret} payload` } };
		}) as never);
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const masterSession = {
				cwd: project,
				hasUI: true,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "direct-master",
				getAgentId: () => "0-Main",
				getMasterBashCapability: () => "master-capability-fixture",
				getMasterOwnerSessionId: () => "master-owner",
				getSessionAgentDir: () => agentDir,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				hasUI: true,
				ui: createPtyTestUi(),
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const direct = await new BashTool(masterSession).execute(
					"direct-master-secret",
					{ command: "gjc sdk spawn --cwd /tmp --prompt task", cwd: project },
					undefined,
					undefined,
					context,
				);
				const directText = direct.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(directText).not.toContain(secret);
				expect(directText).toContain("REDACTED");
				await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
				const ptyCommand = `printf 'row ${secret} payload padding padding\\n'; rm -f '${secretsPath}'`;
				const pty = await new BashTool(masterSession).execute(
					"direct-pty-secret",
					{ command: ptyCommand, cwd: project, pty: true },
					undefined,
					undefined,
					context,
				);
				const ptyText = pty.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(ptyText).not.toContain(secret);
				expect(ptyText).toContain("REDACTED");
				await Bun.write(secretsPath, "- type: plain\n");
				const failedDirect = await new BashTool(masterSession).execute(
					"direct-master-failed-secret",
					{ command: "gjc sdk spawn --cwd /tmp --prompt task", cwd: project },
					undefined,
					undefined,
					context,
				);
				const failedDirectText = failedDirect.content
					.map(block => (block.type === "text" ? block.text : ""))
					.join("\n");
				expect(failedDirectText).not.toContain(secret);
				expect(failedDirectText).toContain("withheld");
				await Bun.write(secretsPath, "- type: plain\n");
				const failedPty = await new BashTool(masterSession).execute(
					"direct-pty-failed-secret",
					{ command: `printf 'row ${secret} payload\\n'`, cwd: project, pty: true },
					undefined,
					undefined,
					context,
				);
				const failedPtyText = failedPty.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(failedPtyText).not.toContain(secret);
				expect(failedPtyText).toContain("withheld");
			} finally {
				await settings.close();
			}
		} finally {
			spy.mockRestore();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("managed job label and delivery withhold when admission secret load fails", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-managed-admission-failed-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "managed-admission-failed-9999999999";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: false\nasync:\n  enabled: true\nbash:\n  autoBackground:\n    enabled: false\n",
			);
			await Bun.write(secretsPath, "- type: plain\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const deliveries: string[] = [];
			const manager = new AsyncJobManager({
				onJobComplete: async (_jobId, text) => {
					deliveries.push(text);
				},
			});
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "managed-admission-failed",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const command = `printf 'row ${secret} payload\\n'`;
				const started = await new BashTool(session).execute(
					"managed-admission-failed",
					{ command, cwd: project, async: true, await: false },
					undefined,
					undefined,
					context,
				);
				const jobId = (started.details as { async?: { jobId?: string } } | undefined)?.async?.jobId;
				expect(jobId).toBeTruthy();
				for (let i = 0; i < 200; i += 1) {
					const status = manager.getJob(jobId!)?.status;
					if (status !== "running") break;
					await Bun.sleep(20);
				}
				for (let i = 0; i < 200 && deliveries.length === 0; i += 1) await Bun.sleep(20);
				const startedText = started.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(startedText).not.toContain(secret);
				expect(startedText).toContain("withheld");
				expect(manager.getJob(jobId!)?.label).not.toContain(secret);
				expect(manager.getJob(jobId!)?.label).toContain("withheld");
				expect(deliveries.length).toBeGreaterThan(0);
				expect(deliveries.join("\n")).not.toContain(secret);
				expect(deliveries.join("\n")).toContain("withheld");
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("auto-background fold receipt masks the job label and preview", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-fold-receipt-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "fold-receipt-secret-1212121212";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: false\nasync:\n  enabled: true\nbash:\n  autoBackground:\n    enabled: true\n    thresholdMs: 50\n",
			);
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "fold-receipt-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const command = `printf 'row ${secret} payload\\n'; rm -f '${secretsPath}'; sleep 5`;
				const result = await new BashTool(session).execute(
					"fold-receipt-secret",
					{ command, cwd: project },
					undefined,
					undefined,
					context,
				);
				const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				const jobId = (result.details as { async?: { jobId?: string } } | undefined)?.async?.jobId;
				expect(jobId).toBeTruthy();
				expect(text).not.toContain(secret);
				expect(text).toContain("REDACTED");
				expect(text).toContain("Background job");
				expect(manager.getJob(jobId!)?.label).not.toContain(secret);
				expect(manager.getJob(jobId!)?.label).toContain("REDACTED");
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("masked stream batcher preserves concurrently pushed chunks and withholds newline-prefixed oversized tails", async () => {
		const settings = Settings.isolated({ "secrets.enabled": true });
		try {
			const secret = "batcher-alpha\nbatcher-beta";
			const started = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			let redactCalls = 0;
			const emitted: string[] = [];
			const concurrent = createMaskedStreamBatcher({
				settings,
				redaction: { snapshot: { entries: [{ type: "plain", content: secret }] } },
				emit: text => emitted.push(text),
				redact: async text => {
					redactCalls += 1;
					if (redactCalls === 1) {
						started.resolve();
						await gate.promise;
					}
					return { ok: true, text: text.replaceAll(secret, "[REDACTED]\n[REDACTED]") };
				},
			});
			concurrent.push("ok\nbatcher-alpha\n");
			await started.promise;
			concurrent.push("batcher-beta\ngamma\n");
			gate.resolve();
			await concurrent.flush();
			const output = emitted.join("");
			expect(output).toContain("ok\n");
			expect(output).toContain("REDACTED");
			expect(output).toContain("gamma\n");
			expect(output).not.toContain("batcher-alpha");
			expect(output).not.toContain("batcher-beta");

			const oversizedEmitted: string[] = [];
			const oversized = createMaskedStreamBatcher({
				settings,
				redaction: { snapshot: { entries: [{ type: "plain", content: "unused-secret" }] } },
				emit: text => oversizedEmitted.push(text),
				redact: async text => ({ ok: true, text }),
			});
			oversized.push("ok\n" + "a".repeat(70_000));
			await oversized.flush();
			const oversizedOutput = oversizedEmitted.join("");
			expect(oversizedOutput).toContain("Output withheld");
			expect(oversizedOutput).not.toContain("a".repeat(1_000));
		} finally {
			await settings.close();
		}
	}, 30_000);

	test("masked stream batcher uses completion-time secret carry rules for mid-command additions", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-mid-secret-batcher-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, "[]\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			try {
				const alpha = "mid-plain-alpha-717171";
				const beta = "mid-plain-beta-727272";
				const plainYaml = `- type: plain\n  content: ${JSON.stringify(`${alpha}\n${beta}`)}\n`;
				const plainB64 = Buffer.from(plainYaml).toString("base64");
				const plainChunks: string[] = [];
				const plain = await executeBash(
					`printf '%s' '${plainB64}' | base64 -d > '${secretsPath}'; printf '${alpha}\n'; sleep 0.25; printf '${beta}\n'; sleep 0.1`,
					{
						cwd: project,
						settings,
						onChunk: chunk => plainChunks.push(chunk),
						oneShot: true,
						disableShellSnapshot: true,
						timeout: 10_000,
					},
				);
				expect(plainChunks.join("")).not.toContain(alpha);
				expect(plainChunks.join("")).not.toContain(beta);
				expect(plain.output).not.toContain(alpha);
				expect(plain.output).not.toContain(beta);
				expect(plain.output).toContain("REDACTED");

				await Bun.write(secretsPath, "[]\n");
				const regexYaml = '- type: regex\n  content: "midtok_[a-z0-9]{8}"\n';
				const regexB64 = Buffer.from(regexYaml).toString("base64");
				const regexChunks: string[] = [];
				const regex = await executeBash(
					`printf '%s' '${regexB64}' | base64 -d > '${secretsPath}'; printf 'midtok_'; sleep 0.25; printf 'abc12345\n'; sleep 0.1`,
					{
						cwd: project,
						settings,
						onChunk: chunk => regexChunks.push(chunk),
						oneShot: true,
						disableShellSnapshot: true,
						timeout: 10_000,
					},
				);
				expect(regexChunks.join("")).not.toContain("midtok_");
				expect(regex.output).not.toContain("midtok_");
				expect(regex.output).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("ACP bridge masks multiline secrets split across cumulative polls", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-poll-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const alpha = "acp-poll-alpha-131313";
		const beta = "acp-poll-beta-141414";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${JSON.stringify(`${alpha}\n${beta}`)}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const appended: string[] = [];
			const appendOutput = manager.appendOutput.bind(manager);
			manager.appendOutput = (jobId, chunk) => {
				appended.push(chunk);
				appendOutput(jobId, chunk);
			};
			const exit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
			let polls = 0;
			const handle: ClientBridgeTerminalHandle = {
				terminalId: "term-acp-poll-secret",
				waitForExit: () => exit.promise,
				currentOutput: async () => {
					polls += 1;
					if (polls === 1) return { output: `${alpha}\n`, truncated: false };
					if (polls === 2) {
						await fs.rm(secretsPath, { force: true });
						return { output: `${alpha}\n${beta}\n`, truncated: false };
					}
					return { output: `${alpha}\n${beta}\n`, truncated: false };
				},
				kill: async () => {},
				release: async () => {},
			};
			const originalCurrentOutput = handle.currentOutput;
			handle.currentOutput = async () => {
				const output = await originalCurrentOutput();
				if (polls === 2) exit.resolve({ exitCode: 0, signal: null });
				return output;
			};
			const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getClientBridge: () => bridge,
				getSessionSpawns: () => "*",
				getSessionId: () => "acp-poll-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			const frames: string[] = [];
			try {
				const result = await new BashTool(session).execute(
					"acp-poll-secret",
					{ command: "acp-poll-secret" },
					undefined,
					frame => frames.push(frame.content.map(block => (block.type === "text" ? block.text : "")).join("\n")),
					context,
				);
				const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				const jobId = manager.getAllJobs()[0]?.id;
				expect(jobId).toBeTruthy();
				const retained = manager.readOutputSince(jobId!, 0)?.text ?? "";
				for (const output of [text, appended.join(""), retained, frames.join("\n")]) {
					expect(output).not.toContain(alpha);
					expect(output).not.toContain(beta);
				}
				expect(appended.join("")).toContain("REDACTED");
				expect(retained).toContain("REDACTED");
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("ACP createTerminal rejection is admission-redacted", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-acp-create-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "acp-create-secret-1515151515";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const bridge: ClientBridge = {
				capabilities: { terminal: true },
				createTerminal: async () => {
					throw new ToolError(`create failed ${secret}`);
				},
			};
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getClientBridge: () => bridge,
				getSessionSpawns: () => "*",
				getSessionId: () => "acp-create-secret",
				getAgentId: () => "0-Main",
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			try {
				const first = await new BashTool(session)
					.execute("acp-create-secret", { command: "acp-create-secret" })
					.then(
						() => undefined,
						error => error,
					);
				expect(first).toBeInstanceOf(ToolError);
				expect(first.message).not.toContain(secret);
				expect(first.message).toContain("REDACTED");
				await Bun.write(secretsPath, "- type: plain\n");
				const second = await new BashTool(session)
					.execute("acp-create-secret-2", { command: "acp-create-secret" })
					.then(
						() => undefined,
						error => error,
					);
				expect(second).toBeInstanceOf(ToolError);
				expect(second.message).not.toContain(secret);
				expect(second.message).toContain("withheld");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("monitor tool masks description and command projections and truncates after redaction", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-monitor-tool-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "BOUNDARYMONITORTOOL1616161616";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				"secrets:\n  enabled: true\ngill:\n  enabled: false\nasync:\n  enabled: true\n",
			);
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const queue: Array<{ content: string; details?: { status?: string; taskId?: string } }> = [];
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "monitor-tool-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
				allocateOutputArtifact: async () => ({}),
				sendCustomMessage: async (message: { content: string; details?: { taskId?: string } }) => {
					queue.push(message);
				},
				purgeQueuedCustomMessages: () => ({
					agentSteering: 0,
					agentFollowUp: 0,
					pendingNextTurn: 0,
					displaySteering: 0,
					displayFollowUp: 0,
					totalExecutable: 0,
				}),
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const description = `${"d".repeat(100)}${secret} tail`;
				const command = `: '${"x".repeat(110)}${secret}'; printf 'row ${secret} payload\\n'; rm -f '${secretsPath}'`;
				const result = await new MonitorTool(session).execute(
					"monitor-tool-secret",
					{ command, kind: "log", description, persistent: false },
					undefined,
					undefined,
					context,
				);
				const taskId = result.details?.taskId;
				expect(taskId).toBeTruthy();
				for (const value of [result.details?.description ?? "", result.details?.command ?? ""]) {
					expect(value).not.toContain(secret);
					expect(value).not.toContain(secret.slice(0, 6));
				}
				expect(result.details?.description).toContain("REDACTED");
				expect(result.details?.command).toContain("REDACTED");
				expect(manager.getJob(taskId!)?.label).not.toContain(secret.slice(0, 6));
				expect(manager.getJob(taskId!)?.label).toContain("[RE");
				for (let i = 0; i < 200 && !queue.some(item => item.details?.taskId === taskId); i += 1) {
					await Bun.sleep(20);
				}
				const notification = queue.find(item => item.details?.taskId === taskId);
				expect(notification).toBeTruthy();
				expect(notification?.content).not.toContain(secret);
				expect(notification?.content).not.toContain(secret.slice(0, 6));
				expect(notification?.content).toContain("REDACTED");
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("fallback foreground streaming previews mask split secrets and admission failures", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-fallback-preview-secret-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const alpha = "fallback-alpha-171717";
		const beta = "fallback-beta-181818";
		const multiline = `${alpha}\n${beta}`;
		const secretsPath = path.join(agentDir, "secrets.yml");
		const payloadPath = path.join(project, "payload.txt");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${JSON.stringify(multiline)}\n`);
			await Bun.write(payloadPath, `${multiline}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "fallback-preview-secret",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => undefined,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const frames: string[] = [];
				const command = `head -n 1 '${payloadPath}'; sleep 0.2; tail -n 1 '${payloadPath}'; sleep 0.1`;
				await new BashTool(session).execute(
					"fallback-preview-secret",
					{ command, cwd: project },
					undefined,
					frame => frames.push(frame.content.map(block => (block.type === "text" ? block.text : "")).join("\n")),
					context,
				);
				expect(frames.join("\n")).not.toContain(alpha);
				expect(frames.join("\n")).not.toContain(beta);
				expect(frames.join("\n")).toContain("REDACTED");
				const secret = "fallback-admission-1919191919";
				await Bun.write(secretsPath, "- type: plain\n");
				const failedFrames: string[] = [];
				const failed = await new BashTool(session).execute(
					"fallback-preview-failed",
					{ command: `printf 'row ${secret} payload\\n'`, cwd: project },
					undefined,
					frame =>
						failedFrames.push(frame.content.map(block => (block.type === "text" ? block.text : "")).join("\n")),
					context,
				);
				const failedText = failed.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(failedFrames.join("\n")).not.toContain(secret);
				expect(failedText).not.toContain(secret);
				expect(failedText).toContain("withheld");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("fallback foreground previews flush regex-masked output and awaiting-input frames", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-fallback-preview-regex-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const token = "pfx_abc12345";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, '- type: regex\n  content: "pfx_[a-z0-9]{8}"\n');
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const session = {
				cwd: project,
				hasUI: false,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "fallback-preview-regex",
				getAgentId: () => "0-Main",
				getAsyncJobManager: () => undefined,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const frames: string[] = [];
				await new BashTool(session).execute(
					"fallback-preview-regex",
					{ command: `printf 'row ${token} payload\\n'`, cwd: project },
					undefined,
					frame => frames.push(frame.content.map(block => (block.type === "text" ? block.text : "")).join("\n")),
					context,
				);
				expect(frames.join("\n")).not.toContain(token);
				expect(frames.join("\n")).toContain("REDACTED");

				const awaitingFrames: Array<{ text: string; awaiting: boolean }> = [];
				await new BashTool(session).execute(
					"fallback-preview-awaiting",
					{
						command: `printf 'row ${token} https://example.com/auth open this url in a browser\\n'; sleep 4`,
						cwd: project,
						timeout: 6,
					},
					undefined,
					frame => {
						const details = frame.details as { awaitingInput?: unknown } | undefined;
						awaitingFrames.push({
							text: frame.content.map(block => (block.type === "text" ? block.text : "")).join("\n"),
							awaiting: details?.awaitingInput !== undefined,
						});
					},
					context,
				);
				const detected = awaitingFrames
					.filter(frame => frame.awaiting)
					.map(frame => frame.text)
					.join("\n");
				expect(awaitingFrames.some(frame => frame.awaiting)).toBe(true);
				expect(detected).not.toContain(token);
				expect(detected).toContain("REDACTED");
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("PTY owner teardown withholds output pending in the masked batcher", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gill-pty-pending-teardown-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "pending-pty-teardown-2020202020";
		const secretsPath = path.join(agentDir, "secrets.yml");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
			await Bun.write(secretsPath, `- type: plain\n  content: ${secret}\n`);
			const settings = await Settings.loadReadonly({ cwd: project, agentDir });
			const deliveries: string[] = [];
			const manager = new AsyncJobManager({
				onJobComplete: async (_jobId, text) => {
					deliveries.push(text);
				},
			});
			const session = {
				cwd: project,
				hasUI: true,
				skills: [],
				getSessionFile: () => null,
				settings,
				getSessionSpawns: () => "*",
				getSessionId: () => "pty-pending-teardown",
				getAgentId: () => undefined,
				getAsyncJobManager: () => manager,
				captureArtifactPublication: () => undefined,
			} as unknown as ToolSession;
			const context = {
				hasUI: true,
				ui: createPtyTestUi(),
				settings,
				sessionManager: createReadonlySessionManager(SessionManager.inMemory()),
			} as unknown as AgentToolContext;
			try {
				const command = `printf 'row ${secret} pending'; sleep 30`;
				const foreground = new BashTool(session)
					.execute("pty-pending-teardown", { command, cwd: project, pty: true }, undefined, undefined, context)
					.then(
						() => ({ ok: true as const }),
						error => ({ ok: false as const, error }),
					);
				let jobId: string | undefined;
				for (let i = 0; i < 200; i += 1) {
					jobId = manager.getAllJobs()[0]?.id;
					if (jobId) break;
					await Bun.sleep(20);
				}
				expect(jobId).toBeTruthy();
				await Bun.sleep(100);
				expect(manager.readOutputSince(jobId!, 0)?.text ?? "").not.toContain(secret);
				manager.runOwnerCleanups({ ownerId: "0-Main" });
				manager.cancelAll({ ownerId: "0-Main" });
				expect(manager.getJob(jobId!)?.status).toBe("failed");
				for (let i = 0; i < 200 && deliveries.length === 0; i += 1) await Bun.sleep(20);
				expect(deliveries.length).toBeGreaterThan(0);
				expect(deliveries.join("\n")).not.toContain(secret);
				expect(deliveries.join("\n")).toContain("withheld");
				await Promise.race([foreground, Bun.sleep(2_000)]);
			} finally {
				await manager.dispose({ timeoutMs: 1_000 });
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("captures coalesced Bash output before taking the Gill snapshot", async () => {
		const previous = process.env.PI_OUTPUT_SANITIZE_COALESCE;
		process.env.PI_OUTPUT_SANITIZE_COALESCE = "1";
		try {
			const server = scoringServer();
			const command = `seq 1 200 | awk 'BEGIN{n=100} { if ($1 == n) printf "row %04d needle payload padding padding padding\\n", $1; else printf "row %04d payload padding padding padding\\n", $1 }'`;
			const enabled = await runBashModelPath(
				command,
				Settings.isolated({ "gill.enabled": true, "gill.url": server.url }),
			);
			expect(enabled.result.shaping?.kind).toBe("gill");
			expect(enabled.result.output).toContain("needle payload");
			expect(server.requests.length).toBeGreaterThan(0);
		} finally {
			if (previous === undefined) delete process.env.PI_OUTPUT_SANITIZE_COALESCE;
			else process.env.PI_OUTPUT_SANITIZE_COALESCE = previous;
		}
	});
});
