import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "../../src/config/settings";
import { resolveGillConfig } from "../../src/gill/config";
import {
	buildExactLogPreview,
	buildLossyLogPreview,
	decodeExactLogPreview,
	GILL_LOG_PREVIEW_MAX_BYTES,
	GILL_LOG_PREVIEW_MAX_LINES,
} from "../../src/gill/log-preview";
import { createReadonlySessionManager, SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { wrapToolWithMetaNotice } from "../../src/tools/output-meta";
import { ReadTool, type ReadToolDetails, tryLogReadPreview } from "../../src/tools/read";
import { ToolAbortError } from "../../src/tools/tool-errors";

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

function logDecision(result: AgentToolResult<ReadToolDetails>) {
	return result.details?.meta?.gill;
}

function lineNumberedLog(count: number, extra?: string): string {
	const lines = Array.from({ length: count }, (_, index) => {
		const number = index + 1;
		return number === 130 && extra
			? extra
			: `${number} 2026-12-31T08:00:00Z INFO request id=${number} path=/api/items status=200 latency=15ms`;
	});
	return `${lines.join("\n")}\n`;
}

describe("exact reversible log preview codec", () => {
	test("collapses line-numbered runs and decodes byte-for-byte", () => {
		const source = Buffer.from(lineNumberedLog(900, "130 ERROR payment handler crashed: token expired"), "utf8");
		const built = buildExactLogPreview(source, { baselineBytes: 10 * 1024 });
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.preview.kind).toBe("exact");
		expect(built.preview.inputLines).toBe(900);
		expect(built.preview.collapsedRuns).toBeGreaterThanOrEqual(2);
		expect(decodeExactLogPreview(built.preview.text)).toEqual(source);
		expect(built.preview.text).toContain("line-numbered start=1 end=129");
		expect(built.preview.text).toContain("ERROR payment handler crashed");
	});

	test("collapses identical runs and preserves CRLF and a missing final newline", () => {
		const identicalCrlf = Buffer.from(Array.from({ length: 40 }, () => "same heartbeat line\r").join("\n"), "utf8");
		const built = buildExactLogPreview(identicalCrlf);
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(decodeExactLogPreview(built.preview.text)).toEqual(identicalCrlf);

		const noTrailing = Buffer.from(
			Array.from({ length: 12 }, (_, index) =>
				index === 11 ? `${index + 1} final line without newline` : `${index + 1} numbered line`,
			).join("\n"),
			"utf8",
		);
		const builtNoTrailing = buildExactLogPreview(noTrailing);
		expect(builtNoTrailing.ok).toBe(true);
		if (!builtNoTrailing.ok) return;
		expect(decodeExactLogPreview(builtNoTrailing.preview.text)).toEqual(noTrailing);
	});

	test("supports line-numbered output while preserving original anchors", () => {
		const source = Buffer.from(lineNumberedLog(60), "utf8");
		const built = buildExactLogPreview(source, { numbered: true });
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.preview.text).toContain("numbered=yes");
		expect(decodeExactLogPreview(built.preview.text)).toEqual(source);
	});

	test("falls back on invalid UTF-8", () => {
		const source = Buffer.from([0x31, 0x0a, 0x32, 0x0a, 0xff, 0xfe, 0x0a]);
		const built = buildExactLogPreview(source);
		expect(built).toEqual({ ok: false, reason: "invalid-utf8" });
	});

	test("enforces byte, line and record limits and only accepts a shorter display", () => {
		expect(buildExactLogPreview(Buffer.alloc(GILL_LOG_PREVIEW_MAX_BYTES + 1, 0x61))).toEqual({
			ok: false,
			reason: "bytes-limit",
		});
		const tooManyLines = Buffer.from(
			Array.from({ length: GILL_LOG_PREVIEW_MAX_LINES + 1 }, (_, i) => `l${i}`).join("\n"),
		);
		expect(buildExactLogPreview(tooManyLines)).toEqual({ ok: false, reason: "lines-limit" });
		const manyRecords = Buffer.from(
			Array.from(
				{ length: 121 },
				(_, i) => `record-${String.fromCharCode(65 + (i % 26))}-${"x".repeat((i % 7) + 1)}`,
			).join("\n"),
		);
		// Unique unmatchable words so no run collapses; 121 records exceeds the 120-record cap.
		const uniqueRecords = Buffer.from(
			Array.from(
				{ length: 121 },
				(_, i) => `${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(97 + ((i * 7) % 26))}wordonly`,
			).join("\n"),
		);
		expect(buildExactLogPreview(manyRecords)).toEqual({ ok: false, reason: "records-limit" });
		expect(buildExactLogPreview(uniqueRecords)).toEqual({ ok: false, reason: "records-limit" });
		const source = Buffer.from(lineNumberedLog(100), "utf8");
		expect(buildExactLogPreview(source, { baselineBytes: 20 })).toEqual({ ok: false, reason: "not-shorter" });
	});

	test("very long lines fall back when the preview is not shorter", () => {
		const long = "x".repeat(20_000);
		const source = Buffer.from(Array.from({ length: 8 }, () => long).join("\n"), "utf8");
		const builtWithBaseline = buildExactLogPreview(source, { baselineBytes: 10 * 1024 });
		expect(builtWithBaseline.ok).toBe(false);
		if (!builtWithBaseline.ok) expect(builtWithBaseline.reason).toBe("not-shorter");
		const singleLong = Buffer.from(`${long}\n${long}\n`, "utf8");
		expect(buildExactLogPreview(singleLong, { baselineBytes: 10 * 1024 }).ok).toBe(false);
	});

	test("lossy preview keeps original lines, marks omitted ranges, and remains opt-in", () => {
		const lines = Array.from(
			{ length: 200 },
			(_, i) =>
				`2026-07-01T00:00:00Z trace=${i.toString(16).padStart(12, "0")} latency=${(i % 41) + 1}ms INFO task done`,
		);
		lines[70] = "2026-07-01T00:00:00Z ERROR downstream timeout on shard-3";
		const source = Buffer.from(`${lines.join("\n")}\n`, "utf8");
		const exact = buildExactLogPreview(source, { baselineBytes: 10 * 1024 });
		expect(exact.ok).toBe(false);
		if (!exact.ok) expect(exact.reason).toBe("records-limit");
		const lossy = buildLossyLogPreview(source, { readPath: "logs/app.log", baselineBytes: 10 * 1024 });
		expect(lossy.ok).toBe(true);
		if (!lossy.ok) return;
		expect(lossy.preview.kind).toBe("lossy");
		expect(lossy.preview.text).toContain("[lossy log preview v1");
		expect(lossy.preview.text).toContain("ERROR downstream timeout on shard-3");
		expect(lossy.preview.text).toContain("omitted]");
		expect(lossy.preview.text).toContain(":raw");
		expect(lossy.preview.text).not.toContain("{{n}}");
	});

	test("lossy preview reserves first/last lines and latency extremes before alert neighbours", () => {
		const lines = Array.from(
			{ length: 400 },
			(_, i) =>
				`2026-07-01T00:00:00Z trace=${i.toString(16).padStart(12, "0")} latency=${(i % 47) + 1}ms INFO request done`,
		);
		for (let i = 5; i < 250; i += 10) {
			lines[i] =
				`2026-07-01T00:00:00Z trace=${i.toString(16).padStart(12, "0")} latency=${(i % 47) + 1}ms WARN downstream retry`;
		}
		lines[300] = "2026-07-01T00:00:00Z trace=eeeeeeeeeeee latency=999ms UNIQUE latency spike extremum-max";
		lines[0] = "2026-07-01T00:00:00Z trace=aaaaaaaaaaaa latency=3ms INFO first-line-marker";
		lines[1] = "2026-07-01T00:00:00Z trace=bbbbbbbbbbbb latency=4ms INFO second-line-marker";
		lines[398] = "2026-07-01T00:00:00Z trace=cccccccccccc latency=5ms INFO penultimate-marker";
		lines[399] = "2026-07-01T00:00:00Z trace=dddddddddddd latency=6ms INFO last-line-marker";
		const lossy = buildLossyLogPreview(Buffer.from(`${lines.join("\n")}\n`, "utf8"), {
			readPath: "logs/app.log",
			baselineBytes: 100 * 1024,
		});
		expect(lossy.ok).toBe(true);
		if (!lossy.ok) return;
		expect(lossy.preview.text).toContain("first-line-marker");
		expect(lossy.preview.text).toContain("second-line-marker");
		expect(lossy.preview.text).toContain("penultimate-marker");
		expect(lossy.preview.text).toContain("last-line-marker");
		expect(lossy.preview.text).toContain("extremum-max");
	});
});

describe("read tool log preview integration", () => {
	test("off stays byte-identical to today's read, on uses exact preview and records local metadata", async () => {
		const root = await makeTemp("gill-read-preview-");
		const logPath = path.join(root, "server.log");
		const source = lineNumberedLog(900);
		await fs.writeFile(logPath, source);
		const offSettings = Settings.isolated({ "gill.enabled": false });
		const onSettings = Settings.isolated({ "gill.enabled": true });
		try {
			const off = await wrappedRead(root, offSettings).execute("read-off", { path: logPath }, undefined, undefined, {
				settings: offSettings,
			} as AgentToolContext);
			const on = await wrappedRead(root, onSettings).execute("read-on", { path: logPath }, undefined, undefined, {
				settings: onSettings,
			} as AgentToolContext);
			const onText = textOf(on);
			expect(textOf(off)).not.toContain("[log-preview");
			expect(onText).toContain("[log-preview v1");
			expect(onText).toContain("line-numbered start=1 end=900");
			expect(decodeExactLogPreview(onText)).toEqual(Buffer.from(source, "utf8"));
			expect(logDecision(on)).toMatchObject({
				enabled: true,
				stage: "preview",
				outcome: "previewed",
				reason: "exact-reversible",
				preview: { kind: "exact", inputLines: 900 },
				scorer: "bm25",
				urlConfigured: false,
			});
			expect(logDecision(on)?.tokensAfter).toBeLessThan(logDecision(on)?.tokensBefore ?? 0);
			expect(on.details?.displayContent?.startLine).toBe(1);
			expect(on.details?.truncation).toBeUndefined();
		} finally {
			await offSettings.close();
			await onSettings.close();
		}
	});

	test("explicit line ranges and :raw stay unchanged", async () => {
		const root = await makeTemp("gill-read-explicit-");
		const logPath = path.join(root, "server.log");
		await fs.writeFile(logPath, lineNumberedLog(300));
		const off = Settings.isolated({ "gill.enabled": false });
		const on = Settings.isolated({ "gill.enabled": true });
		try {
			for (const selector of [":1-40", ":raw"]) {
				const base = await wrappedRead(root, off).execute(
					`read-off-${selector}`,
					{ path: `${logPath}${selector}` },
					undefined,
					undefined,
					{ settings: off } as AgentToolContext,
				);
				const preview = await wrappedRead(root, on).execute(
					`read-on-${selector}`,
					{ path: `${logPath}${selector}` },
					undefined,
					undefined,
					{ settings: on } as AgentToolContext,
				);
				expect(textOf(preview)).toBe(textOf(base));
				expect(textOf(preview)).not.toContain("[log-preview");
				expect(logDecision(preview)).toBeUndefined();
			}
		} finally {
			await off.close();
			await on.close();
		}
	});

	test("line-numbered preview keeps original line numbers for exceptional lines", async () => {
		const root = await makeTemp("gill-read-numbered-");
		const logPath = path.join(root, "numbered.log");
		await fs.writeFile(logPath, lineNumberedLog(300, "130 ERROR exceptional line"));
		const settings = Settings.isolated({ "gill.enabled": true, readLineNumbers: true });
		try {
			const result = await wrappedRead(root, settings).execute(
				"read-numbered",
				{ path: logPath },
				undefined,
				undefined,
				{ settings } as AgentToolContext,
			);
			const text = textOf(result);
			expect(text).toContain("130|130 ERROR exceptional line");
			expect(text).toContain("[log-preview v1");
			expect(logDecision(result)?.outcome).toBe("previewed");
		} finally {
			await settings.close();
		}
	});

	test("masked secrets never leak through preview and decode checks the masked stream", async () => {
		const root = await makeTemp("gill-read-secret-");
		const cwd = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		const secret = "GJC-SECRET-TOKEN-1234567890";
		await fs.writeFile(
			path.join(cwd, ".gjc", "secrets.yml"),
			`- type: plain\n  content: ${JSON.stringify(secret)}\n`,
		);
		await fs.writeFile(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: true\n");
		const logPath = path.join(cwd, "secret.log");
		const lines = Array.from({ length: 90 }, (_, i) => `${i + 1} token=${secret} heartbeat`);
		await fs.writeFile(logPath, `${lines.join("\n")}\n`);
		const settings = await Settings.loadForScope({ cwd, agentDir });
		try {
			expect(settings.get("secrets.enabled")).toBe(true);
			expect(settings.get("gill.enabled")).toBe(true);
			const result = await wrappedRead(cwd, settings).execute(
				"read-secret",
				{ path: logPath },
				undefined,
				undefined,
				{ settings } as AgentToolContext,
			);
			const text = textOf(result);
			expect(text).toContain("[log-preview");
			expect(text).not.toContain(secret);
			expect(logDecision(result)?.outcome).toBe("previewed");
		} finally {
			await settings.close();
		}
	});

	test("invalid UTF-8 and oversized files fall back to today's read output", async () => {
		const root = await makeTemp("gill-read-fallback-");
		const badPath = path.join(root, "invalid.log");
		await fs.writeFile(badPath, Buffer.from([0x31, 0x0a, 0x32, 0x0a, 0xff, 0xfe, 0x0a]));
		const hugePath = path.join(root, "huge.log");
		await fs.writeFile(hugePath, `${"a".repeat(600 * 1024)}\n`);
		const off = Settings.isolated({ "gill.enabled": false });
		const on = Settings.isolated({ "gill.enabled": true });
		try {
			for (const file of [badPath, hugePath]) {
				const baseline = await wrappedRead(root, off).execute("off-read", { path: file }, undefined, undefined, {
					settings: off,
				} as AgentToolContext);
				const result = await wrappedRead(root, on).execute("on-read", { path: file }, undefined, undefined, {
					settings: on,
				} as AgentToolContext);
				expect(textOf(result)).toBe(textOf(baseline));
				expect(textOf(result)).not.toContain("[log-preview");
				expect(logDecision(result)?.outcome).toBe("skipped");
				expect(["invalid-utf8", "bytes-limit"]).toContain(logDecision(result)?.reason ?? "");
			}
		} finally {
			await off.close();
			await on.close();
		}
	});

	test("whole-source column caps skip log preview even when the baseline receipt did not truncate columns", async () => {
		const settings = Settings.isolated({ "gill.enabled": true, "tools.outputMaxColumns": 64 });
		try {
			const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1} short heartbeat`);
			lines[15] = `late line ${"x".repeat(120)}`;
			const content = Buffer.from(`${lines.join("\n")}\n`, "utf8");
			const applied = await tryLogReadPreview({
				readPath: "logs/late.log",
				fileSize: content.byteLength,
				totalFileLines: lines.length,
				rawCapture: {
					maxBytes: 4096,
					chunks: [content],
					totalBytes: content.byteLength,
					overflow: false,
				},
				baselineOutputText: "baseline read output",
				lineNumbers: false,
				config: resolveGillConfig(settings)!,
				settings,
				callContext: { task: "", recentTask: "", said: "", intent: "", searchTerms: "", commands: [], source: "" },
				columnTruncated: 0,
			});
			expect(applied?.decision.outcome).toBe("skipped");
			expect(applied?.decision.reason).toBe("column-truncated");
			expect(applied?.text).toBe("baseline read output");
		} finally {
			await settings.close();
		}
	});

	test("a file whose byte count changes during the read falls back", async () => {
		const settings = Settings.isolated({ "gill.enabled": true });
		try {
			const config = resolveGillConfig(settings)!;
			const applied = await tryLogReadPreview({
				readPath: "logs/app.log",
				fileSize: 200,
				totalFileLines: 10,
				rawCapture: { maxBytes: 1024, chunks: [Buffer.from("changed\n")], totalBytes: 8, overflow: false },
				baselineOutputText: "baseline read output",
				lineNumbers: false,
				config,
				settings,
				callContext: { task: "", recentTask: "", said: "", intent: "", searchTerms: "", commands: [], source: "" },
				columnTruncated: 0,
			});
			expect(applied?.decision.outcome).toBe("skipped");
			expect(applied?.decision.reason).toBe("file-changed-during-read");
			expect(applied?.text).toBe("baseline read output");
		} finally {
			await settings.close();
		}
	});

	test("cancellation stops the read before preview", async () => {
		const root = await makeTemp("gill-read-abort-");
		const logPath = path.join(root, "server.log");
		await fs.writeFile(logPath, lineNumberedLog(300));
		const settings = Settings.isolated({ "gill.enabled": true });
		try {
			const tool = wrappedRead(root, settings);
			await expect(
				tool.execute("read-abort", { path: logPath }, AbortSignal.abort(), undefined, {
					settings,
				} as AgentToolContext),
			).rejects.toBeInstanceOf(ToolAbortError);
		} finally {
			await settings.close();
		}
	});

	test("preview.enabled=false does not run exact preview when lossy preview is enabled", async () => {
		const root = await makeTemp("gill-read-preview-switch-");
		const logPath = path.join(root, "high-variation.log");
		const lines = Array.from(
			{ length: 240 },
			(_, i) =>
				`2026-07-01T00:00:00Z trace=${i.toString(16).padStart(12, "0")} latency=${(i % 47) + 1}ms INFO request done`,
		);
		await fs.writeFile(logPath, `${lines.join("\n")}\n`);
		const settings = Settings.isolated({
			"gill.enabled": true,
			"gill.preview.enabled": false,
			"gill.preview.lossy": true,
		});
		try {
			const result = await wrappedRead(root, settings).execute(
				"read-lossy-only",
				{ path: logPath },
				undefined,
				undefined,
				{ settings } as AgentToolContext,
			);
			expect(logDecision(result)?.preview?.kind).toBe("lossy");
			expect(logDecision(result)?.reason).toBe("lossy-high-variation");
			expect(textOf(result)).toContain("[lossy log preview");
		} finally {
			await settings.close();
		}
	});

	test("a malformed secrets file fails closed for log preview", async () => {
		const root = await makeTemp("gill-read-secrets-fail-");
		const agent = path.join(root, "agent");
		await fs.mkdir(agent, { recursive: true });
		const logPath = path.join(root, "secret.log");
		await fs.writeFile(
			logPath,
			Array.from({ length: 120 }, (_, i) => `line ${i + 1} canary-secret-value-1234567890`).join("\n") + "\n",
		);
		await Bun.write(path.join(agent, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: true\n");
		await Bun.write(path.join(agent, "secrets.yml"), "broken: [yaml\n");
		const settings = await Settings.loadReadonly({ cwd: root, agentDir: agent });
		try {
			const result = await wrappedRead(root, settings).execute(
				"read-secrets-fail",
				{ path: logPath },
				undefined,
				undefined,
				{ settings } as AgentToolContext,
			);
			expect(logDecision(result)?.reason).toBe("redaction-failed");
			expect(textOf(result)).not.toContain("[log-preview");
		} finally {
			await settings.close();
		}
	});

	test("accepts a newline-terminated log at the 10,000-line preview limit", async () => {
		const root = await makeTemp("gill-read-preview-10k-");
		const logPath = path.join(root, "limit.log");
		await fs.writeFile(logPath, `${Array.from({ length: 10_000 }, () => "same line").join("\n")}\n`);
		const settings = Settings.isolated({ "gill.enabled": true });
		try {
			const result = await wrappedRead(root, settings).execute(
				"read-preview-10k",
				{ path: logPath },
				undefined,
				undefined,
				{ settings } as AgentToolContext,
			);
			expect(logDecision(result)?.reason).toBe("exact-reversible");
			expect(textOf(result)).toContain("[log-preview v1");
		} finally {
			await settings.close();
		}
	});

	test("only the first plain read of the same log takes the preview path", async () => {
		const root = await makeTemp("gill-read-first-only-");
		const logPath = path.join(root, "repeat.log");
		await fs.writeFile(logPath, lineNumberedLog(220));
		const settings = Settings.isolated({ "gill.enabled": true });
		try {
			const tool = wrappedRead(root, settings);
			const first = await tool.execute("read-first", { path: logPath }, undefined, undefined, {
				settings,
			} as AgentToolContext);
			expect(textOf(first)).toContain("[log-preview v1");
			const second = await tool.execute("read-second", { path: logPath }, undefined, undefined, {
				settings,
			} as AgentToolContext);
			expect(textOf(second)).not.toContain("[log-preview v1");
			expect(logDecision(second)?.stage).not.toBe("preview");
		} finally {
			await settings.close();
		}
	});

	test("lossy preview is off by default and is blocked for full/count requests", async () => {
		const root = await makeTemp("gill-read-lossy-");
		const logPath = path.join(root, "high-variation.log");
		const lines = Array.from(
			{ length: 240 },
			(_, i) =>
				`2026-07-01T00:00:00Z trace=${i.toString(16).padStart(12, "0")} latency=${(i % 47) + 1}ms INFO request done`,
		);
		await fs.writeFile(logPath, `${lines.join("\n")}\n`);
		const offLossy = Settings.isolated({ "gill.enabled": true });
		const onLossy = Settings.isolated({ "gill.enabled": true, "gill.preview.lossy": true });
		try {
			const defaultResult = await wrappedRead(root, offLossy).execute(
				"read-default-lossy",
				{ path: logPath },
				undefined,
				undefined,
				{ settings: offLossy } as AgentToolContext,
			);
			expect(textOf(defaultResult)).not.toContain("[lossy log preview");
			expect(logDecision(defaultResult)?.reason).toBe("records-limit");

			const manager = SessionManager.inMemory();
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "Read the full log and report every line" }],
				timestamp: Date.now(),
			});
			const context = {
				settings: onLossy,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const fullResult = await wrappedRead(root, onLossy).execute(
				"read-full-lossy",
				{ path: logPath },
				undefined,
				undefined,
				context,
			);
			expect(textOf(fullResult)).not.toContain("[lossy log preview");
			expect(logDecision(fullResult)?.reason).toBe("lossy-not-allowed-enumerative");

			const rangeBaseline = await wrappedRead(root, offLossy).execute(
				"read-range-base",
				{ path: `${logPath}:1-30` },
				undefined,
				undefined,
				{ settings: offLossy } as AgentToolContext,
			);
			const rangeLossy = await wrappedRead(root, onLossy).execute(
				"read-range-lossy",
				{ path: `${logPath}:1-30` },
				undefined,
				undefined,
				{ settings: onLossy } as AgentToolContext,
			);
			expect(textOf(rangeLossy)).toBe(textOf(rangeBaseline));
		} finally {
			await offLossy.close();
			await onLossy.close();
		}
	});

	test("disabling exact preview leaves experimental lossy preview independently controlled", async () => {
		const root = await makeTemp("gill-read-exact-off-lossy-on-");
		const logPath = path.join(root, "high-variation.log");
		const lines = Array.from(
			{ length: 240 },
			(_, i) =>
				`2026-07-01T00:00:00Z trace=${i.toString(16).padStart(12, "0")} latency=${(i % 47) + 1}ms INFO request done`,
		);
		await fs.writeFile(logPath, `${lines.join("\n")}\n`);
		const settings = Settings.isolated({
			"gill.enabled": true,
			"gill.preview.enabled": false,
			"gill.preview.lossy": true,
		});
		try {
			const result = await wrappedRead(root, settings).execute(
				"read-exact-off-lossy-on",
				{ path: logPath },
				undefined,
				undefined,
				{ settings } as AgentToolContext,
			);
			expect(logDecision(result)?.preview?.kind).toBe("lossy");
			expect(logDecision(result)?.reason).toBe("lossy-high-variation");
			expect(textOf(result)).toContain("[lossy log preview");
		} finally {
			await settings.close();
		}
	});

	test("exact preview notice is off by default and only appears when enabled and still shorter", async () => {
		const root = await makeTemp("gill-read-notice-");
		const logPath = path.join(root, "server.log");
		await fs.writeFile(logPath, lineNumberedLog(220));
		const off = Settings.isolated({ "gill.enabled": false });
		const on = Settings.isolated({ "gill.enabled": true, "gill.preview.notice.enabled": true });
		try {
			const baselineResult = await wrappedRead(root, off).execute(
				"notice-baseline",
				{ path: logPath },
				undefined,
				undefined,
				{ settings: off } as AgentToolContext,
			);
			const onResult = await wrappedRead(root, on).execute("notice-on", { path: logPath }, undefined, undefined, {
				settings: on,
			} as AgentToolContext);
			expect(logDecision(onResult)?.outcome).toBe("previewed");
			expect(logDecision(onResult)?.preview?.notice).toBe(true);
			expect(textOf(onResult)).toContain("All source lines are represented. Exception rows are verbatim.");
			expect(Buffer.byteLength(textOf(onResult), "utf-8")).toBeLessThan(
				Buffer.byteLength(textOf(baselineResult), "utf-8"),
			);

			const exactDefault = Settings.isolated({ "gill.enabled": true });
			try {
				const defaultResult = await wrappedRead(root, exactDefault).execute(
					"notice-default",
					{ path: logPath },
					undefined,
					undefined,
					{ settings: exactDefault } as AgentToolContext,
				);
				expect(logDecision(defaultResult)?.outcome).toBe("previewed");
				expect(textOf(defaultResult)).not.toContain("All source lines are represented");
				expect(logDecision(defaultResult)?.preview?.notice).toBeUndefined();
			} finally {
				await exactDefault.close();
			}
		} finally {
			await off.close();
			await on.close();
		}
	});

	test("exact preview notice skips lossy previews, full reads, exhaustive and verification requests", async () => {
		const root = await makeTemp("gill-read-notice-skip-");
		const exactPath = path.join(root, "exact.log");
		await fs.writeFile(exactPath, lineNumberedLog(220));
		const variedPath = path.join(root, "varied.log");
		const lines = Array.from(
			{ length: 240 },
			(_, i) =>
				`2026-07-01T00:00:00Z trace=${i.toString(16).padStart(12, "0")} latency=${(i % 47) + 1}ms INFO request done`,
		);
		await fs.writeFile(variedPath, `${lines.join("\n")}\n`);
		const settings = Settings.isolated({
			"gill.enabled": true,
			"gill.preview.notice.enabled": true,
			"gill.preview.lossy": true,
		});
		try {
			const range = await wrappedRead(root, settings).execute(
				"notice-range",
				{ path: `${exactPath}:1-30` },
				undefined,
				undefined,
				{ settings } as AgentToolContext,
			);
			expect(textOf(range)).not.toContain("All source lines are represented");

			const lossy = await wrappedRead(root, settings).execute(
				"notice-lossy",
				{ path: variedPath },
				undefined,
				undefined,
				{ settings } as AgentToolContext,
			);
			expect(logDecision(lossy)?.preview?.kind).toBe("lossy");
			expect(textOf(lossy)).not.toContain("All source lines are represented");

			for (const request of [
				"List every line and count them",
				"Verify the log output",
				"Read the log in full",
				"show the entire contents",
			]) {
				const manager = SessionManager.inMemory();
				manager.appendMessage({
					role: "user",
					content: [{ type: "text", text: request }],
					timestamp: Date.now(),
				});
				const context = {
					settings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext;
				const result = await wrappedRead(root, settings).execute(
					"notice-request",
					{ path: exactPath },
					undefined,
					undefined,
					context,
				);
				expect(logDecision(result)?.reason).toBe("exact-reversible");
				expect(textOf(result)).not.toContain("All source lines are represented");
				if (request === "Read the log in full" || request === "show the entire contents") {
					const variedResult = await wrappedRead(root, settings).execute(
						"lossy-full-request",
						{ path: variedPath },
						undefined,
						undefined,
						context,
					);
					expect(logDecision(variedResult)?.preview?.kind).not.toBe("lossy");
					expect(textOf(variedResult)).not.toContain("[lossy log preview");
				}
			}
		} finally {
			await settings.close();
		}
	});

	test("exact preview notice is omitted but exact preview still returns when preview plus notice is not shorter", async () => {
		const settings = Settings.isolated({ "gill.enabled": true, "gill.preview.notice.enabled": true });
		try {
			const content = Buffer.from(lineNumberedLog(100), "utf8");
			const preview = buildExactLogPreview(content);
			expect(preview.ok).toBe(true);
			if (!preview.ok) return;
			const applied = await tryLogReadPreview({
				readPath: "logs/app.log",
				fileSize: content.byteLength,
				totalFileLines: 100,
				rawCapture: {
					maxBytes: 4096,
					chunks: [content],
					totalBytes: content.byteLength,
					overflow: false,
				},
				baselineOutputText: "x".repeat(preview.preview.outputBytes + 1),
				lineNumbers: false,
				config: resolveGillConfig(settings)!,
				settings,
				callContext: { task: "", recentTask: "", said: "", intent: "", searchTerms: "", commands: [], source: "" },
				columnTruncated: 0,
			});
			expect(applied?.decision.outcome).toBe("previewed");
			expect(applied?.decision.reason).toBe("exact-reversible");
			expect(applied?.decision.preview?.kind).toBe("exact");
			expect(applied?.decision.preview?.notice).toBeUndefined();
			expect(applied?.text).toBe(preview.preview.text);
		} finally {
			await settings.close();
		}
	});

	test("lossy preview allows a later non-enumerative task after an earlier list-all request", async () => {
		const root = await makeTemp("gill-read-lossy-task-switch-");
		const logPath = path.join(root, "high-variation.log");
		const lines = Array.from(
			{ length: 240 },
			(_, i) =>
				`2026-07-01T00:00:00Z trace=${i.toString(16).padStart(12, "0")} latency=${(i % 47) + 1}ms INFO request done`,
		);
		await fs.writeFile(logPath, `${lines.join("\n")}\n`);
		const settings = Settings.isolated({ "gill.enabled": true, "gill.preview.lossy": true });
		try {
			const manager = SessionManager.inMemory();
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "list all files" }],
				timestamp: Date.now(),
			});
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "Debug the idle gateway timeout" }],
				timestamp: Date.now() + 1,
			});
			const context = {
				settings,
				sessionManager: createReadonlySessionManager(manager),
			} as unknown as AgentToolContext;
			const result = await wrappedRead(root, settings).execute(
				"read-lossy-switch",
				{ path: logPath },
				undefined,
				undefined,
				context,
			);
			expect(logDecision(result)?.preview?.kind).toBe("lossy");
			expect(logDecision(result)?.reason).toBe("lossy-high-variation");
		} finally {
			await settings.close();
		}
	});
});
