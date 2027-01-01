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
	test("extracts explicit request source and literal without parsing paths as literals", () => {
		const request = "Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.";
		expect(extractDeterministicSourcePaths(request)).toEqual(["data/events.log"]);
		expect(extractDeterministicLiteralRequest(request)).toEqual({
			literal: "EVENT_APPLY",
			wantsList: true,
			wantsCount: true,
		});
		expect(
			extractDeterministicLiteralRequest('List all lines in "data/events.log" matching "a.b[0](x)" and count them'),
		).toEqual({
			literal: "a.b[0](x)",
			wantsList: true,
			wantsCount: true,
		});
		expect(extractDeterministicLiteralRequest("Count lines in data/events.log containing the word ERROR.")).toEqual({
			literal: "ERROR",
			wantsList: false,
			wantsCount: true,
		});
		expect(extractDeterministicLiteralRequest("List all lines in data/events.log containing it")).toBeUndefined();
		expect(extractDeterministicLiteralRequest('List all lines in data/events.log containing ""')).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest(
				"List every line in data/events.log containing error code 500 and report the exact count",
			),
		).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest("Count lines in data/events.log matching 500 internal errors."),
		).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest(
				'List every line in data/events.log containing "error code 500" and count them',
			),
		).toEqual({ literal: "error code 500", wantsList: true, wantsCount: true });
		expect(
			extractDeterministicLiteralRequest('List all lines in data/events.log containing "  padded  " and count them'),
		).toEqual({
			literal: "  padded  ",
			wantsList: true,
			wantsCount: true,
		});
		expect(
			extractDeterministicLiteralRequest('For "data/events.log", list all lines containing EVENT_APPLY'),
		).toEqual({
			literal: "EVENT_APPLY",
			wantsList: true,
			wantsCount: false,
		});
		expect(
			extractDeterministicLiteralRequest(
				'For "login failures", list every line in data/events.log containing EVENT_APPLY',
			),
		).toEqual({
			literal: "EVENT_APPLY",
			wantsList: true,
			wantsCount: false,
		});
		expect(
			extractDeterministicLiteralRequest("List all lines in data/events.log containing error or warning"),
		).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest("List all lines in data/events.log containing foo and bar"),
		).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest("List all lines in data/events.log containing error, warning"),
		).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest("List all lines in data/events.log containing error; warning"),
		).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest('List all lines in data/events.log containing "foo" or "bar"'),
		).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest('List all lines in data/events.log containing foo or "bar"'),
		).toBeUndefined();
		expect(
			extractDeterministicLiteralRequest('For "login failures", list all lines in data/events.log'),
		).toBeUndefined();
		expect(extractDeterministicLiteralRequest("Debug why data/events.log stalls")).toBeUndefined();
		expect(extractDeterministicLiteralRequest("List all lines in data/events.log")).toBeUndefined();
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
		expect(formatDeterministicLiteralResult("x.log", none)).toContain("count=0");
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
