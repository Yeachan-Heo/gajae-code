import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "../../src/config/settings";
import {
	computeDeterministicLiteralMatches,
	extractDeterministicLiteralRequest,
	extractDeterministicSourcePaths,
	formatDeterministicLiteralResult,
} from "../../src/gill/deterministic";
import { createReadonlySessionManager, SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { wrapToolWithMetaNotice } from "../../src/tools/output-meta";
import { ReadTool, type ReadToolDetails } from "../../src/tools/read";

const tempRoots: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempRoots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

function textOf(result: AgentToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function createSession(cwd: string, settings: Settings): ToolSession {
	const sessionFile = path.join(cwd, "session.jsonl");
	const sessionDir = path.join(cwd, "session");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => sessionDir,
		allocateOutputArtifact: async (toolType: string) => ({
			id: `artifact-${toolType}`,
			path: path.join(sessionDir, `${toolType}.log`),
		}),
		settings,
	};
}

function wrappedRead(cwd: string, settings: Settings): ReadTool {
	return wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
}

function requestContext(settings: Settings, request: string): AgentToolContext {
	const manager = SessionManager.inMemory();
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: request }],
		timestamp: Date.now(),
	});
	return {
		settings,
		sessionManager: createReadonlySessionManager(manager),
	} as unknown as AgentToolContext;
}

describe("deterministic literal list-all/count requests", () => {
	test("accepts only unambiguous whole-request literal list/count forms", () => {
		const accepted: ReadonlyArray<{
			request: string;
			expected: { literal: string; wantsList: boolean; wantsCount: boolean };
		}> = [
			{
				request: "Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.",
				expected: { literal: "EVENT_APPLY", wantsList: true, wantsCount: true },
			},
			{
				request: 'List all lines in "data/events.log" matching "a.b[0](x)" and count them',
				expected: { literal: "a.b[0](x)", wantsList: true, wantsCount: true },
			},
			{
				request: "Count lines in data/events.log containing the word ERROR.",
				expected: { literal: "ERROR", wantsList: false, wantsCount: true },
			},
			{
				request: 'List every line in data/events.log containing "error code 500" and count them',
				expected: { literal: "error code 500", wantsList: true, wantsCount: true },
			},
			{
				request: 'List all lines in data/events.log containing "  padded  " and count them',
				expected: { literal: "  padded  ", wantsList: true, wantsCount: true },
			},
			{
				request: 'For "data/events.log", list all lines containing EVENT_APPLY',
				expected: { literal: "EVENT_APPLY", wantsList: true, wantsCount: false },
			},
			{
				request: "List every line in events.log containing MISSING_TOKEN and report the exact count.",
				expected: { literal: "MISSING_TOKEN", wantsList: true, wantsCount: true },
			},
			{
				request: "Inspect events.log, count lines containing MISSING_TOKEN.",
				expected: { literal: "MISSING_TOKEN", wantsList: false, wantsCount: true },
			},
			{
				request: "List all lines in events.log containing `code 500` and count them",
				expected: { literal: "code 500", wantsList: true, wantsCount: true },
			},
			{
				request: "List all lines in events.log containing 'single quoted' and report the exact count",
				expected: { literal: "single quoted", wantsList: true, wantsCount: true },
			},
			{
				request: "Count lines in data/events.log containing ERROR.",
				expected: { literal: "ERROR", wantsList: false, wantsCount: true },
			},
			{
				request: 'List all lines in data/events.log containing "ERROR!"',
				expected: { literal: "ERROR!", wantsList: true, wantsCount: false },
			},
			{
				request: 'List all lines in data/events.log containing "error."',
				expected: { literal: "error.", wantsList: true, wantsCount: false },
			},
			{
				request: "List all lines in data/events.log containing error.",
				expected: { literal: "error", wantsList: true, wantsCount: false },
			},
		];
		const rejected: readonly string[] = [
			"List all lines in data/events.log containing it",
			"List all lines in data/events.log containing it.",
			"List all lines in data/events.log containing it..",
			"List all lines in data/events.log containing it:",
			"List all lines in data/events.log containing the literal",
			"List all lines in data/events.log containing literal",
			"List all lines in data/events.log containing the phrase",
			"List all lines in data/events.log containing the",
			"List all lines in data/events.log containing a",
			"List all lines in data/events.log containing an",
			"List all lines in data/events.log containing error!",
			"List all lines in data/events.log containing error?",
			"List all lines in data/events.log containing error..",
			"List all lines in data/events.log containing error...",
			"List all lines in data/events.log containing error?!",
			"List all lines in data/events.log containing error…",
			"List all lines in data/events.log containing error:",
			'List all lines in data/events.log containing ""',
			'List all lines in data/events.log containing "   "',
			"List every line in data/events.log containing error code 500 and report the exact count",
			"Count lines in data/events.log matching 500 internal errors.",
			"List all lines in data/events.log containing error or warning",
			"List all lines in data/events.log containing foo and bar",
			"List all lines in data/events.log containing error, warning",
			"List all lines in data/events.log containing error; warning",
			'List all lines in data/events.log containing "foo" or "bar"',
			'List all lines in data/events.log containing foo or "bar"',
			'List all lines in data/events.log containing "error" or matching "failed"',
			"List all lines in data/events.log containing foo or containing bar",
			"List all lines in data/events.log containing foo and containing bar",
			'List all lines in data/events.log containing "foo"; matching "bar"',
			'List all lines in data/events.log containing "foo", matching "bar"',
			'List all lines in data/events.log containing "foo" matching "bar"',
			"List all lines in data/events.log containing foo and matching bar",
			"List all lines in data/events.log containing foo containing bar",
			'Count lines in data/events.log containing "error" or matching "failed"',
			"Count lines in data/events.log containing foo or containing bar",
			"Count lines in data/events.log containing foo and containing bar",
			'Count lines in data/events.log containing "foo"; matching "bar"',
			'Count lines in data/events.log containing "foo" and "bar"',
			'Count lines in data/events.log containing "foo" or "bar" and report the exact count',
			'List all lines in data/events.log containing "foo" or "bar" and count them',
			'List all lines in data/events.log containing "foo" and report the exact count or list "bar"',
			"List all lines in data/events.log containing foo and report the exact count please",
			"List all lines in data/events.log containing foo and report the exact count extra",
			"List all lines in data/events.log containing foo if bar",
			"List all lines in data/events.log containing foo because bar",
			"List all lines in data/events.log containing foo in the last hour",
			"If data/events.log has errors, list all lines containing error",
			"When data/events.log rotates, list all lines containing error",
			"Do not list all lines in data/events.log containing error",
			"List all lines in data/events.log not containing error",
			'List all lines in "data/events.log" and "other.log" containing error',
			'List all lines in data/events.log containing "other.log"',
			'For "login failures", list every line in data/events.log containing EVENT_APPLY',
			'For "login failures containing error", list all lines in data/events.log containing EVENT_APPLY',
			'For "login failures", list all lines in data/events.log',
			'In data/events.log, list all lines for "login failures containing error"',
			'List all lines in data/events.log containing "error',
			'List all lines in data/events.log containing error"',
			'List all lines in data/events.log containing "error""',
			'List all lines in "data/events.log containing EVENT_APPLY',
			"List all lines in data/events.log containing error`",
			"List all lines in data/events.log",
			"List all matching EVENT_APPLY lines in data/events.log.",
			"Debug why data/events.log stalls",
			"이벤트 로그에서 EVENT_APPLY가 포함된 모든 줄을 나열하고 개수를 알려줘.",
			"EVENT_APPLY を含む行をすべて列挙して件数を教えてください。",
		];
		const acceptedFailures = accepted
			.map(({ request, expected }) => ({ request, expected, actual: extractDeterministicLiteralRequest(request) }))
			.filter(({ expected, actual }) => JSON.stringify(actual) !== JSON.stringify(expected));
		expect(acceptedFailures).toEqual([]);
		const rejectedFailures = rejected
			.map(request => ({ request, actual: extractDeterministicLiteralRequest(request) }))
			.filter(({ actual }) => actual !== undefined);
		expect(rejectedFailures).toEqual([]);

		const request = "Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.";
		expect(extractDeterministicSourcePaths(request)).toEqual(["data/events.log"]);
	});

	test("rejects generated two-literal and connector combinations", () => {
		const literals = ["foo", "error", '"foo"', '"foo bar"', "'foo'", "`foo`"];
		const connectors = [" and ", " or ", ", ", "; ", ", and ", ", or ", " or matching ", " and containing "];
		const failures: Array<{ request: string; actual: unknown }> = [];
		for (const first of literals) {
			for (const second of literals) {
				for (const connector of connectors) {
					for (const request of [
						`List all lines in data/events.log containing ${first}${connector}${second}`,
						`Count lines in data/events.log containing ${first}${connector}${second}`,
						`List all lines in data/events.log containing ${first}${connector}${second} and count them`,
					]) {
						const actual = extractDeterministicLiteralRequest(request);
						if (actual !== undefined) failures.push({ request, actual });
					}
				}
			}
		}
		expect(failures).toEqual([]);
	});

	test("matches ordered rows, duplicates, numeric fields, CRLF, UTF-8 and regex metacharacters", () => {
		const source =
			"001 alpha 10\r\n007 beta duplicated\r\nexpected 007 beta duplicated\r\n" +
			"900 café αβγ récord\r\n777 a.b[0](x) literal regex meta\r\n";
		const ordinal = computeDeterministicLiteralMatches(source, "007 beta duplicated");
		expect(ordinal.ok).toBe(true);
		if (!ordinal.ok) return;
		expect(ordinal.totalLines).toBe(5);
		expect(ordinal.matchCount).toBe(2);
		expect(ordinal.matchedLines).toEqual([
			{ lineNumber: 2, text: "007 beta duplicated" },
			{ lineNumber: 3, text: "expected 007 beta duplicated" },
		]);

		const utf8 = computeDeterministicLiteralMatches(Buffer.from(source, "utf8"), "café αβγ");
		expect(utf8.ok).toBe(true);
		if (!utf8.ok) return;
		expect(utf8.matchCount).toBe(1);
		expect(utf8.matchedLines[0]?.text).toBe("900 café αβγ récord");

		const meta = computeDeterministicLiteralMatches(source, "a.b[0](x)");
		expect(meta.ok).toBe(true);
		if (!meta.ok) return;
		expect(meta.matchCount).toBe(1);
		expect(meta.matchedLines[0]?.text).toContain("a.b[0](x) literal regex meta");

		// Regex metacharacters and a dot in the literal are not interpreted; substring "axb" must not match.
		expect(computeDeterministicLiteralMatches("axb a.b", "a.b")).toMatchObject({
			ok: true,
			matchCount: 1,
			matchedLines: [{ lineNumber: 1, text: "axb a.b" }],
		});
	});

	test("handles zero matches and rejects empty literals", () => {
		const padded = computeDeterministicLiteralMatches("x  padded  y\nother\n", "  padded  ");
		expect(padded).toMatchObject({
			ok: true,
			matchCount: 1,
			matchedLines: [{ lineNumber: 1, text: "x  padded  y" }],
		});
		const none = computeDeterministicLiteralMatches("one\ntwo\n", "missing");
		expect(none.ok).toBe(true);
		if (!none.ok) return;
		expect(none.matchCount).toBe(0);
		expect(none.matchedLines).toEqual([]);
		const formatted = formatDeterministicLiteralResult("x.log", none);
		expect(formatted.split("\n")[0]).toContain("source=x.log");
		expect(formatted.split("\n")[0]).toContain('literal="missing"');
		expect(formatted).toContain("count=0");
		expect(computeDeterministicLiteralMatches("one\ntwo\n", "one", { maxLines: 2 })).toMatchObject({
			ok: true,
			totalLines: 2,
			matchCount: 1,
		});
		expect(computeDeterministicLiteralMatches("one\ntwo", "one", { maxLines: 2 })).toMatchObject({
			ok: true,
			totalLines: 2,
			matchCount: 1,
		});
		expect(computeDeterministicLiteralMatches("", "one")).toMatchObject({
			ok: true,
			totalLines: 0,
			matchCount: 0,
			matchedLines: [],
		});
		expect(computeDeterministicLiteralMatches("one\ntwo\n", "")).toEqual({
			ok: false,
			reason: "empty-literal",
		});
		expect(computeDeterministicLiteralMatches("one\ntwo\n", "one", { maxLines: 1 })).toEqual({
			ok: false,
			reason: "too-large",
		});
		expect(computeDeterministicLiteralMatches("one\ntwo\n", "one", { maxSourceBytes: 2 })).toEqual({
			ok: false,
			reason: "too-large",
		});
	});

	test("preserves all 137 ordered rows from a 5,000-line source with numeric prefixes", () => {
		const lines = Array.from({ length: 5000 }, (_, index) => {
			const number = index + 1;
			if (index >= 49 && (index - 49) % 35 === 0 && index <= 49 + 35 * 136) {
				return `${number} EVENT_APPLY ordinal=${index + 1} status=ok`;
			}
			return `${number} INFO heartbeat ok`;
		});
		const source = `${lines.join("\n")}\n`;
		const computed = computeDeterministicLiteralMatches(source, "EVENT_APPLY");
		expect(computed.ok).toBe(true);
		if (!computed.ok) return;
		expect(computed.totalLines).toBe(5000);
		expect(computed.matchCount).toBe(137);
		expect(computed.matchedLines).toHaveLength(137);
		expect(computed.matchedLines[0]?.text).toBe("50 EVENT_APPLY ordinal=50 status=ok");
		expect(computed.matchedLines[136]?.text).toBe("4810 EVENT_APPLY ordinal=4810 status=ok");
		expect(computed.matchedLines.map(match => match.lineNumber)).toEqual(
			Array.from({ length: 137 }, (_, i) => 50 + i * 35),
		);
	});
});

describe("read tool deterministic literal route", () => {
	test("returns exact computed rows and count for explicit list-all/count instead of a bare log read", async () => {
		const root = await makeTemp("gill-read-deterministic-");
		await fs.mkdir(path.join(root, "data"), { recursive: true });
		const lines = Array.from({ length: 200 }, (_, index) => {
			const number = index + 1;
			return number % 20 === 0 ? `${number} EVENT_APPLY ordinal=${number} status=ok` : `${number} INFO heartbeat ok`;
		});
		await fs.writeFile(path.join(root, "data/events.log"), `${lines.join("\n")}\n`);
		const settings = Settings.isolated({ "gill.enabled": true });
		try {
			const request = "Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.";
			const result = await wrappedRead(root, settings).execute(
				"deterministic-task",
				{ path: "data/events.log" },
				undefined,
				undefined,
				requestContext(settings, request),
			);
			const text = textOf(result);
			expect(text).toContain("[Gill exact literal result]");
			expect(text).toContain("source=");
			expect(text).toContain('literal="EVENT_APPLY"');
			expect(text).toContain("count=10");
			expect(text).toContain("total_lines=200");
			const rows = text.split("\n").filter(line => line.includes("EVENT_APPLY") && !line.startsWith("[Gill"));
			expect(rows).toEqual(
				Array.from({ length: 10 }, (_, i) => `${20 * (i + 1)} EVENT_APPLY ordinal=${20 * (i + 1)} status=ok`),
			);
			// The exact lane records its own decision instead of a bare log preview.
			const decision = (result.details as ReadToolDetails | undefined)?.meta?.gill;
			expect(decision?.outcome).toBe("computed");
			expect(decision?.stage).toBe("deterministic");
			expect(decision?.reason).toBe("exact-literal");
			expect(decision?.sourceBytes).toBeGreaterThan(0);
			expect(decision?.tokensBefore).toBeGreaterThan(0);
			expect(decision?.tokensAfter).toBeGreaterThan(0);
		} finally {
			await settings.close();
		}
	});

	test("returns the exact literal result for a supported code extension instead of a summary", async () => {
		const root = await makeTemp("gill-read-deterministic-summary-");
		const lines = [
			"export function sample() {",
			"  const alpha = 1;",
			"  const one = 2;",
			"  const two = 3;",
			"  const three = 4;",
			"  const four = 5;",
			"  const five = 6;",
			"  return alpha;",
			"}",
		];
		await fs.writeFile(path.join(root, "fixture.ts"), `${lines.join("\n")}\n`);
		const settings = Settings.isolated({ "gill.enabled": true });
		try {
			expect(settings.get("read.summarize.enabled")).toBe(true);
			const baseline = await wrappedRead(root, settings).execute(
				"summary-baseline",
				{ path: "fixture.ts" },
				undefined,
				undefined,
				requestContext(settings, "Read fixture.ts"),
			);
			expect((baseline.details as ReadToolDetails | undefined)?.summary?.elidedLines ?? 0).toBeGreaterThan(0);
			const request = "Inspect fixture.ts, count lines containing alpha.";
			const result = await wrappedRead(root, settings).execute(
				"deterministic-summary",
				{ path: "fixture.ts" },
				undefined,
				undefined,
				requestContext(settings, request),
			);
			const text = textOf(result);
			expect(text).toContain("[Gill exact literal result]");
			expect(text).toContain('literal="alpha"');
			expect(text).toContain("count=2");
			expect(text).toContain("total_lines=9");
			expect((result.details as ReadToolDetails | undefined)?.summary).toBeUndefined();
		} finally {
			await settings.close();
		}
	});

	test("falls back to the normal bounded read path when the deterministic result is oversized", async () => {
		const root = await makeTemp("gill-read-deterministic-oversized-");
		const lines = Array.from(
			{ length: 500 },
			(_, index) => `${index + 1} EVENT_APPLY ordinal=${index + 1} status=ok padding padding`,
		);
		await fs.writeFile(path.join(root, "events.log"), `${lines.join("\n")}\n`);
		const settings = Settings.isolated({ "gill.enabled": true });
		try {
			const request = "Inspect events.log, list every line containing EVENT_APPLY, and report the exact count.";
			const result = await wrappedRead(root, settings).execute(
				"deterministic-oversized",
				{ path: "events.log" },
				undefined,
				undefined,
				requestContext(settings, request),
			);
			expect(textOf(result)).not.toContain("[Gill exact literal result]");
		} finally {
			await settings.close();
		}
	});

	test("returns zero-match exact result and does not route a non-list request", async () => {
		const root = await makeTemp("gill-read-deterministic-none-");
		const logPath = path.join(root, "events.log");
		await fs.writeFile(logPath, "1 INFO ok\n2 INFO done\n");
		const settings = Settings.isolated({ "gill.enabled": true });
		try {
			const request = "List every line in events.log containing MISSING_TOKEN and report the exact count.";
			const result = await wrappedRead(root, settings).execute(
				"deterministic-none",
				{ path: "events.log" },
				undefined,
				undefined,
				requestContext(settings, request),
			);
			expect(textOf(result)).toContain("count=0");
			expect(textOf(result)).toContain("(no matching lines)");

			const normal = await wrappedRead(root, settings).execute(
				"normal-read",
				{ path: "events.log" },
				undefined,
				undefined,
				requestContext(settings, "Debug why events.log is quiet"),
			);
			expect(textOf(normal)).not.toContain("[Gill exact literal result]");
		} finally {
			await settings.close();
		}
	});
});
