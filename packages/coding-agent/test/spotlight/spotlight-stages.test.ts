import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "../../src/config/settings";
import { executeBash } from "../../src/exec/bash-executor";
import { createReadonlySessionManager, SessionManager } from "../../src/session/session-manager";
import {
	resolveSpotlightConfig,
	resolveSpotlightDecisionConfig,
	SPOTLIGHT_MIN_BYTES_DEFAULT,
	spotlightTriggerBytes,
} from "../../src/spotlight/config";
import { buildExhaustiveProjection } from "../../src/spotlight/exhaustive";
import { isEnumerativeRequest, isExhaustiveRequest } from "../../src/spotlight/intent";
import { shapeSpotlightResult, shapeSpotlightResultDetailed } from "../../src/spotlight/shape";
import type { SpotlightCallContext, SpotlightScorer } from "../../src/spotlight/types";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { wrapToolWithMetaNotice } from "../../src/tools/output-meta";

const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spotlight-stages-"));
	tempRoots.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempRoots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

function context(overrides: Partial<SpotlightCallContext> = {}): SpotlightCallContext {
	return {
		task: "Inspect the log",
		recentTask: "Inspect the log",
		said: "",
		intent: "",
		searchTerms: "",
		commands: [],
		source: "",
		...overrides,
	};
}

function textOf(result: AgentToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

describe("exhaustive request projection", () => {
	test("returns an exact count plus a complete compact list with every match", async () => {
		const lines = Array.from({ length: 137 }, (_, i) => `${i + 1} EVENT_APPLY ordinal=${i + 1} status=ok`);
		const source = `${lines.join("\n")}\n`;
		const built = await buildExhaustiveProjection({ sourceText: source });
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.projection.matchedLines).toBe(137);
		expect(built.projection.completeInOutput).toBe(true);
		expect(built.projection.pageable).toBe(false);
		expect(built.projection.text).toContain("[exhaustive: 137 non-empty output lines; complete list]");
		for (const line of lines) expect(built.projection.text).toContain(line);
	});

	test("pages a large complete list through the saved original artifact", async () => {
		const lines = Array.from({ length: 2_000 }, (_, i) => `${i + 1} EVENT_APPLY ordinal=${i + 1} status=ok padding`);
		const source = `${lines.join("\n")}\n`;
		let saved: string | undefined;
		const built = await buildExhaustiveProjection({
			sourceText: source,
			saveArtifact: async original => {
				saved = original;
				return "art-exhaustive";
			},
		});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(saved).toBe(source);
		expect(built.projection.matchedLines).toBe(2_000);
		expect(built.projection.pageable).toBe(true);
		expect(built.projection.completeInOutput).toBe(false);
		expect(built.projection.artifactId).toBe("art-exhaustive");
		const shownLines = (built.projection.text.match(/EVENT_APPLY/g) ?? []).length;
		expect(shownLines).toBeGreaterThan(0);
		expect(built.projection.shownStartLine).toBe(1);
		expect(built.projection.shownEndLine).toBe(shownLines);
		expect(built.projection.text).toContain("artifact://art-exhaustive:1-2000");
		expect(built.projection.text).toContain("1 EVENT_APPLY");
		expect(Buffer.byteLength(built.projection.text, "utf8")).toBeLessThanOrEqual(10 * 1024);
	});

	test("formatted search projection preserves fencing, ignores headers/context, and maps physical ranges", async () => {
		const grouped = [
			"# src/",
			"## handlers.ts",
			"*42|EVENT_APPLY first",
			" 43|context not a match",
			"",
			"*99|EVENT_APPLY second",
			"Showing files 1-1 of 1.",
		];
		const source = `<untrusted-content>\n${grouped.join("\n")}\n</untrusted-content>`;
		const built = await buildExhaustiveProjection({ sourceText: source, matchMode: "formatted-search" });
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.projection.matchedLines).toBe(2);
		expect(built.projection.text.startsWith("<untrusted-content>\n")).toBe(true);
		expect(built.projection.text.endsWith("\n</untrusted-content>")).toBe(true);
		expect(built.projection.text).toContain("*42|EVENT_APPLY first");
		expect(built.projection.text).toContain("*99|EVENT_APPLY second");
		// Structure stays, but only `*N|` rows count as matches.
		expect(built.projection.text).toContain("## handlers.ts");
		expect(built.projection.text).toContain(" 43|context not a match");
		expect(built.projection.text).toContain("Showing files 1-1 of 1.");

		const many = [
			"# src/",
			"## handlers.ts",
			...Array.from({ length: 200 }, (_, i) => `*${i + 3}|EVENT_APPLY row ${i + 1}`),
		];
		const manySource = `<untrusted-content>\n${many.join("\n")}\n</untrusted-content>`;
		let saved: string | undefined;
		const page = await buildExhaustiveProjection({
			sourceText: manySource,
			matchMode: "formatted-search",
			maxInlineBytes: 512,
			saveArtifact: async original => {
				saved = original;
				return "art-search";
			},
		});
		expect(page.ok).toBe(true);
		if (!page.ok) return;
		expect(saved).toBe(manySource);
		expect(page.projection.matchedLines).toBe(200);
		expect(page.projection.pageable).toBe(true);
		expect(page.projection.text).toContain("artifact://art-search:1-204");
		expect(page.projection.text).toContain("Page 1 shows original output lines 2-");
		expect(page.projection.text).toContain("of 200 matching lines");
		expect(Buffer.byteLength(page.projection.text, "utf8")).toBeLessThanOrEqual(512);
	});

	test("search wrapper reapplies fencing and only projects formatted match rows", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Inspect the matches and list every match with an exact count." }],
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"tools.artifactSpillThreshold": 100_000,
			"tools.maxInlineResultBytes": 100_000,
		});
		const rows = [
			"# src/",
			"## handlers.ts",
			...Array.from({ length: 140 }, (_, i) => `*${i + 2}|EVENT_APPLY row ${i + 1} padding padding padding`),
		];
		const text = `<untrusted-content>\n${rows.join("\n")}\n</untrusted-content>`;
		const tool = {
			name: "search",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text }] }),
		} as unknown as AgentTool;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await wrapToolWithMetaNotice(tool).execute("list-matches", {}, undefined, undefined, context);
			const output = result.content.find(block => block.type === "text");
			const body = output?.type === "text" ? output.text : "";
			expect(body.startsWith("<untrusted-content>\n")).toBe(true);
			expect(body.endsWith("\n</untrusted-content>")).toBe(true);
			expect(body).toContain("[exhaustive: 140 matching lines; complete list]");
			expect(body).toContain("## handlers.ts");
			const meta = (
				result.details as
					| { meta?: { spotlight?: { stage?: string; exhaustive?: { matchedLines?: number } } } }
					| undefined
			)?.meta;
			expect(meta?.spotlight?.stage).toBe("exhaustive");
			expect(meta?.spotlight?.exhaustive?.matchedLines).toBe(140);
		} finally {
			await settings.close();
		}
	});

	test("falls back cleanly when a pageable artifact is unavailable", async () => {
		const source = `${Array.from({ length: 2_000 }, (_, i) => `${i + 1} long line padding padding padding`).join("\n")}\n`;
		expect(await buildExhaustiveProjection({ sourceText: source })).toEqual({
			ok: false,
			reason: "artifact-unavailable",
		});
	});

	test("conservative exhaustive predicate accepts complete lists but not full-file requests", () => {
		const context = (recentTask: string, task = "list all files") => ({
			task,
			recentTask,
			said: "",
			intent: "",
			searchTerms: "",
			commands: [],
			source: "",
		});
		expect(isExhaustiveRequest(context("Give me a complete list of errors"))).toBe(true);
		expect(isExhaustiveRequest(context("Show the full file"))).toBe(false);
		expect(isExhaustiveRequest(context("Debug and fix all errors in the build"))).toBe(false);
		expect(isEnumerativeRequest(context("How many EVENT_APPLY lines are there?"))).toBe(true);
		expect(isEnumerativeRequest(context("List every match and report the exact count."))).toBe(true);
		// The current request wins; an enumerative opening task must not poison a later task.
		expect(isEnumerativeRequest(context("Debug the database migration", "list all files"))).toBe(false);
		expect(isExhaustiveRequest(context("Debug the database migration", "list all files"))).toBe(false);
		expect(isEnumerativeRequest(context("", "list all files"))).toBe(true);
		// A noun such as a metric's "count" is not a request to enumerate lines.
		expect(
			isEnumerativeRequest(
				context(
					"Report the configured max_connections value and the processed_requests count.",
					"Report the configured max_connections value and the processed_requests count.",
				),
			),
		).toBe(false);
	});

	test("sparse pageable exhaustive output stays within the inline budget", async () => {
		const entries: string[] = [];
		for (let i = 0; i < 400; i++) entries.push(`*${i + 1}|EVENT_APPLY sparse row ${i}`, "");
		const source = `<untrusted-content>\n${entries.join("\n")}\n</untrusted-content>`;
		let saved: string | undefined;
		const built = await buildExhaustiveProjection({
			sourceText: source,
			matchMode: "formatted-search",
			maxInlineBytes: 512,
			saveArtifact: async original => {
				saved = original;
				return "art-sparse";
			},
		});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(saved).toBe(source);
		expect(built.projection.matchedLines).toBe(400);
		expect(built.projection.pageable).toBe(true);
		expect(Buffer.byteLength(built.projection.text, "utf8")).toBeLessThanOrEqual(512);
		expect(built.projection.text).toContain("artifact://art-sparse:1-");
		expect(built.projection.text).toContain("Page 1 shows original output lines 2-");
	});

	test("Find path counting excludes skipped-missing and timeout notices", async () => {
		const lines = [
			"src/a.ts",
			"src/b.ts",
			...Array.from({ length: 200 }, (_, i) => "src/" + String(i).padStart(3, "0") + "/file.ts"),
			"Skipped missing paths: /missing/one",
		];
		const built = await buildExhaustiveProjection({ sourceText: `${lines.join("\n")}\n`, matchMode: "find-paths" });
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.projection.matchedLines).toBe(202);
		expect(built.projection.text).toContain("Skipped missing paths:");

		const zero = await buildExhaustiveProjection({
			sourceText: "Skipped missing paths: /missing/one\nNo files found\n",
			matchMode: "find-paths",
		});
		expect(zero.ok).toBe(true);
		if (!zero.ok) return;
		expect(zero.projection.matchedLines).toBe(0);
		expect(zero.projection.completeInOutput).toBe(true);
		expect(zero.projection.text).toContain("[exhaustive: 0 matching lines; complete list]");
		expect(zero.projection.text).toContain("Skipped missing paths: /missing/one");
		expect(zero.projection.text).toContain("No files found");

		const cappedZero = await buildExhaustiveProjection({
			sourceText: "   \n\n",
			matchMode: "all-lines",
			maxInlineBytes: 20,
		});
		expect(cappedZero).toEqual({ ok: false, reason: "inline-budget" });
	});

	test("Bash exhaustive projection skips column-capped processed output", async () => {
		const cwd = await tempDir();
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"spotlight.minBytes": 100,
			"tools.outputMaxColumns": 40,
			"tools.bashOutputTailBytes": 100_000,
		});
		try {
			const result = await executeBash(
				`seq 1 240 | awk '{printf "row %04d EVENT_APPLY padding padding padding padding\\n", $1}'`,
				{
					cwd,
					timeout: 5_000,
					settings,
					spotlightContext: context({ task: "List every EVENT_APPLY line and report the exact count." }),
					oneShot: true,
				},
			);
			expect(result.exitCode).toBe(0);
			expect(result.spotlight).toMatchObject({ outcome: "skipped", reason: "column-truncated" });
			expect(result.output).not.toContain("[exhaustive:");
			expect(result.artifactId).toBeUndefined();
		} finally {
			await settings.close();
		}
	}, 20_000);

	test("capped search results skip exhaustive projection", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every match and report the exact count." }],
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({ "spotlight.enabled": true });
		const rows = Array.from({ length: 160 }, (_, i) => `*${i + 1}|EVENT_APPLY row ${i} padding padding padding`);
		const text = `<untrusted-content>\n${rows.join("\n")}\n</untrusted-content>`;
		const tool = {
			name: "search",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({
				content: [{ type: "text", text }],
				details: { truncated: true, resultLimitReached: true },
			}),
		} as unknown as AgentTool;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await wrapToolWithMetaNotice(tool).execute("capped-list", {}, undefined, undefined, context);
			const meta = (result.details as { meta?: { spotlight?: { stage?: string; reason?: string } } } | undefined)
				?.meta;
			expect(meta?.spotlight?.stage).not.toBe("exhaustive");
			expect(meta?.spotlight?.reason).toBe("truncated-source");
		} finally {
			await settings.close();
		}
	});

	test("Bash exhaustive handling counts and lists every grep match, and switch disables it", async () => {
		const cwd = await tempDir();
		const lines = Array.from({ length: 5000 }, (_, i) => {
			const n = i + 1;
			if (n >= 50 && n < 50 + 35 * 137 && (n - 50) % 35 === 0) {
				const ordinal = (n - 50) / 35 + 1;
				return `${n} EVENT_APPLY ordinal=${ordinal} status=ok`;
			}
			return `${n} INFO heartbeat ok`;
		});
		await fs.writeFile(path.join(cwd, "events.log"), `${lines.join("\n")}\n`);
		const promptContext = context({
			task: "Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.",
			recentTask: "Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.",
		});
		const settings = Settings.isolated({ "spotlight.enabled": true });
		try {
			const result = await executeBash("grep EVENT_APPLY events.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: promptContext,
				oneShot: true,
			});
			expect(result.exitCode).toBe(0);
			expect(result.spotlight).toMatchObject({
				enabled: true,
				stage: "exhaustive",
				outcome: "projected",
				reason: "complete-list",
				exhaustive: { matchedLines: 137, completeInOutput: true },
			});
			expect(result.output).toContain("[exhaustive: 137 non-empty output lines; complete list]");
			expect(result.output).toContain("EVENT_APPLY ordinal=1 ");
			expect(result.output).toContain("EVENT_APPLY ordinal=137 ");
			const matches = result.output.split("\n").filter(line => line.includes("EVENT_APPLY ordinal="));
			expect(matches).toHaveLength(137);
			expect(result.truncated).toBe(false);

			const jsonLines = Array.from({ length: 300 }, (_, i) =>
				JSON.stringify({ id: i, event: "EVENT_APPLY", value: "payload padding padding padding" }),
			);
			await fs.writeFile(path.join(cwd, "data.json"), `${jsonLines.join("\n")}\n`);
			const jsonResult = await executeBash("cat data.json", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: promptContext,
				oneShot: true,
			});
			expect(jsonResult.spotlight?.stage).not.toBe("exhaustive");
			expect(jsonResult.output).not.toContain("[exhaustive:");
			expect(jsonResult.output).toContain("EVENT_APPLY");

			const tiny = await executeBash("printf 'alpha\\nbeta\\n'", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: context({
					task: "List every line and report the exact count.",
					recentTask: "List every line and report the exact count.",
				}),
				oneShot: true,
			});
			expect(tiny.spotlight?.stage).not.toBe("exhaustive");
			expect(tiny.output).not.toContain("[exhaustive:");

			const offSettings = Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.exhaustive.enabled": false,
			});
			try {
				const off = await executeBash("grep EVENT_APPLY events.log", {
					cwd,
					timeout: 5_000,
					settings: offSettings,
					spotlightContext: promptContext,
					oneShot: true,
				});
				expect(off.output).not.toContain("[exhaustive:");
				expect(off.spotlight?.stage).not.toBe("exhaustive");
			} finally {
				await offSettings.close();
			}
		} finally {
			await settings.close();
		}
	});

	test("Bash exhaustive projection obeys tools.maxInlineResultBytes and rejects truncated publisher artifacts", async () => {
		const cwd = await tempDir();
		const lines = Array.from({ length: 500 }, (_, i) =>
			i % 3 === 0
				? `${i + 1} EVENT_APPLY ordinal=${i / 3 + 1} padding padding padding`
				: `${i + 1} INFO heartbeat ok`,
		);
		await fs.writeFile(path.join(cwd, "events.log"), `${lines.join("\n")}\n`);
		const promptContext = context({
			task: "Inspect events.log, list every EVENT_APPLY line and report the exact count.",
			recentTask: "Inspect events.log, list every EVENT_APPLY line and report the exact count.",
		});
		const settings = Settings.isolated({ "spotlight.enabled": true, "tools.maxInlineResultBytes": 2 });
		try {
			const published = await executeBash("grep EVENT_APPLY events.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: promptContext,
				artifactPublisher: async () => ({ status: "published", artifactId: "art-cap" }),
				oneShot: true,
			});
			expect(published.spotlight).toMatchObject({
				stage: "exhaustive",
				outcome: "projected",
				reason: "pageable-original",
			});
			expect(Buffer.byteLength(published.output, "utf-8")).toBeLessThanOrEqual(2 * 1024);
			expect(published.output).toContain("artifact://art-cap");

			const truncated = await executeBash("grep EVENT_APPLY events.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: promptContext,
				artifactPublisher: async () => ({ status: "published", artifactId: "art-partial", omittedBytes: 1 }),
				oneShot: true,
			});
			expect(truncated.output).not.toContain("[exhaustive:");
			expect(truncated.output).not.toContain("artifact://art-partial");
		} finally {
			await settings.close();
		}
	});

	test("search headings are not scored independently and selected rows keep their headings", async () => {
		const rows = Array.from({ length: 80 }, (_, i) => `*${i + 10}|row ${i} padding padding padding padding padding`);
		rows[50] = "*60|target body needle payload padding padding padding";
		const grouped = ["", "", "", "# src/", "## needle.ts", ...rows].join("\n");
		const text = `<untrusted-content>\n${grouped}\n</untrusted-content>`;
		const scored: string[] = [];
		const scorer: SpotlightScorer = {
			async score(items) {
				scored.push(...items);
				return items.map(item => (item.includes("target body") ? 2 : 0));
			},
		};
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context: context({
				recentTask: "Debug the request handler",
				task: "list all files",
				searchTerms: "needle target",
			}),
			scorer,
			minBytes: 1,
			artifact: { save: async () => "art-headings" },
		});
		expect(scored.some(line => /^\s*#/.test(line))).toBe(false);
		expect(outcome.shaped).not.toBeNull();
		expect(outcome.shaped?.text).toContain("target body needle payload");
		expect(outcome.shaped?.text).toContain("# src/");
		expect(outcome.shaped?.text).toContain("## needle.ts");
	});

	test("visibility trimming keeps dependency headings with kept rows and removes orphans", async () => {
		const rows = Array.from({ length: 65 }, (_, i) => `*${i + 10}|row ${i} padding padding padding padding`);
		rows[60] = "*70|target body needle payload padding padding";
		const grouped = ["", "", "", "# src/", "## handler.ts", ...rows].join("\n");
		const text = `<untrusted-content>\n${grouped}\n</untrusted-content>`;
		const scorer: SpotlightScorer = {
			async score(items) {
				return items.map(item => (item.includes("target body") ? 3 : 1));
			},
		};
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text.slice(0, 2140),
			toolKind: "search",
			context: context({ recentTask: "Debug the request handler" }),
			scorer,
			minBytes: 1,
			artifact: { save: async () => "art-trim" },
		});
		expect(outcome.shaped).not.toBeNull();
		const shapedText = outcome.shaped!.text;
		expect(shapedText).toContain("target body needle payload");
		expect(shapedText).toContain("# src/");
		expect(shapedText).toContain("## handler.ts");
	});

	test("pageable Bash exhaustive projections preserve original totals and head-page metadata", async () => {
		const cwd = await tempDir();
		const lines = Array.from({ length: 800 }, (_, i) => `${i + 1} EVENT_APPLY payload padding padding padding`);
		await fs.writeFile(path.join(cwd, "all.log"), `${lines.join("\n")}\n`);
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"tools.maxInlineResultBytes": 2,
			"tools.artifactSpillThreshold": 100_000,
		});
		try {
			const sourceBytes = Buffer.byteLength(`${lines.join("\n")}\n`, "utf-8");
			const result = await executeBash("cat all.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: context({
					task: "List every line and report the exact count.",
					recentTask: "List every line and report the exact count.",
				}),
				artifactPublisher: async () => ({ status: "published", artifactId: "art-totals" }),
				oneShot: true,
			});
			expect(result.spotlight).toMatchObject({
				stage: "exhaustive",
				outcome: "projected",
				reason: "pageable-original",
				exhaustive: { matchedLines: 800, completeInOutput: false, pageable: true },
			});
			expect(result.totalLines).toBeGreaterThan(700);
			expect(result.totalBytes).toBe(sourceBytes);
			expect(result.truncated).toBe(true);
			expect(result.outputLines).toBeLessThan(result.totalLines);
			expect(result.outputBytes).toBeLessThan(result.totalBytes);
			expect(result.output).toContain("artifact://art-totals:1-800");
			expect(result.artifactId).toBe("art-totals");
		} finally {
			await settings.close();
		}
	});

	test("search exhaustive projection accounts for the post-shape notice inline cap", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every match and report the exact count." }],
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"tools.artifactSpillThreshold": 100_000,
			"tools.maxInlineResultBytes": 1,
		});
		const rows = Array.from({ length: 400 }, (_, i) => `*${i + 1}|EVENT_APPLY row ${i} padding padding`);
		const text = rows.join("\n");
		const tool = {
			name: "search",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({
				content: [{ type: "text", text }],
				details: { meta: { limits: { columnTruncated: { maxColumn: 120 } } } },
			}),
		} as unknown as AgentTool;
		const agentContext = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await wrapToolWithMetaNotice(tool).execute(
				"notice-cap",
				{},
				undefined,
				undefined,
				agentContext,
			);
			const output = result.content.find(block => block.type === "text");
			const body = output?.type === "text" ? output.text : "";
			const meta = (
				result.details as
					| { meta?: { spotlight?: { stage?: string; reason?: string }; limits?: { columnTruncated?: unknown } } }
					| undefined
			)?.meta;
			expect(meta?.spotlight?.stage).toBe("exhaustive");
			expect(meta?.limits?.columnTruncated).toEqual({ maxColumn: 120 });
			expect(body).toContain("Some lines truncated to 120 chars");
			expect(Buffer.byteLength(body, "utf-8")).toBeLessThanOrEqual(1024);
		} finally {
			await settings.close();
		}
	});

	test("all-lines exhaustive projection treats literal untrusted-content marker lines as data", async () => {
		const source = "<untrusted-content>\nalpha\nbeta\n</untrusted-content>\n";
		const built = await buildExhaustiveProjection({
			sourceText: source,
			matchMode: "all-lines",
			maxInlineBytes: 10_000,
		});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.projection.matchedLines).toBe(4);
		expect(built.projection.text).toContain("<untrusted-content>");
		expect(built.projection.text).toContain("</untrusted-content>");
	});

	test("BashTool exhaustive output reserves post-shape timeout notices inside the inline cap", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every EVENT_APPLY line and report the exact count." }],
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"tools.maxInlineResultBytes": 1,
			"tools.bashOutputTailBytes": 1,
		});
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getSessionSpawns: () => "*",
			getSessionId: () => "spotlight-notice-reserve",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await new BashTool(session).execute(
				"notice-reserve",
				{
					command: `seq 1 400 | awk '{printf "%d EVENT_APPLY payload padding padding\\n", $1}'`,
					timeout: 999_999,
				},
				undefined,
				undefined,
				context,
			);
			const meta = (
				result.details as
					| {
							meta?: { spotlight?: { stage?: string; outcome?: string }; truncation?: unknown };
					  }
					| undefined
			)?.meta;
			const text = textOf(result);
			expect(meta?.spotlight).toMatchObject({ stage: "exhaustive", outcome: "projected" });
			expect(text).toContain("Timeout clamped to");
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(1024);
		} finally {
			await settings.close();
		}
	}, 20_000);

	test("BashTool exhaustive head-page metadata ignores baseline head/tail middle elision", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every EVENT_APPLY line and report the exact count." }],
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"tools.bashOutputHeadBytes": 256,
			"tools.bashOutputTailBytes": 1,
			"tools.maxInlineResultBytes": 1,
		});
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings,
			getSessionSpawns: () => "*",
			getSessionId: () => "spotlight-head-page",
			getAgentId: () => "0-Main",
			captureArtifactPublication: () => (content: string, type: string) => manager.saveArtifact(content, type),
		} as unknown as ToolSession;
		const context = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await new BashTool(session).execute(
				"head-page-meta",
				{
					command: `seq 1 400 | awk '{printf "%d EVENT_APPLY payload padding padding\\n", $1}'`,
					timeout: 5,
				},
				undefined,
				undefined,
				context,
			);
			const meta = (
				result.details as
					| {
							meta?: {
								spotlight?: { stage?: string; outcome?: string };
								truncation?: {
									direction?: string;
									noticeOwner?: string;
									shownRange?: { start?: number; end?: number };
									elidedLines?: number;
								};
							};
					  }
					| undefined
			)?.meta;
			expect(meta?.spotlight).toMatchObject({ stage: "exhaustive", outcome: "projected" });
			expect(meta?.truncation).toMatchObject({ direction: "head", noticeOwner: "body" });
			expect(meta?.truncation?.shownRange?.start).toBe(1);
			expect(meta?.truncation?.elidedLines).toBeUndefined();
		} finally {
			await settings.close();
		}
	}, 20_000);

	test("Bash exhaustive projection refuses column-truncated processed output", async () => {
		const cwd = await tempDir();
		const lines = Array.from(
			{ length: 400 },
			(_, i) => `${i + 1} EVENT_APPLY ordinal=${i + 1} payload padding padding padding`,
		);
		await fs.writeFile(path.join(cwd, "events.log"), `${lines.join("\n")}\n`);
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"spotlight.minBytes": 100,
			"tools.outputMaxColumns": 20,
			"tools.maxInlineResultBytes": 1,
			"tools.bashOutputTailBytes": 1,
		});
		try {
			const result = await executeBash("grep EVENT_APPLY events.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: context({
					task: "List every EVENT_APPLY line and report the exact count.",
					recentTask: "List every EVENT_APPLY line and report the exact count.",
				}),
				oneShot: true,
				disableShellSnapshot: true,
			});
			expect(result.spotlight?.stage).not.toBe("exhaustive");
			expect(result.shaping).toBeUndefined();
			expect(result.spotlight?.reason).toBe("column-truncated");
			expect(result.output).not.toContain("EVENT_APPLY ordinal=1 payload padding padding padding");
		} finally {
			await settings.close();
		}
	});

	test("Bash exhaustive projection reserves caller notice bytes inside the inline cap", async () => {
		const cwd = await tempDir();
		const lines = Array.from({ length: 400 }, (_, i) =>
			i % 3 === 0
				? `${i + 1} EVENT_APPLY ordinal=${i / 3 + 1} payload padding`
				: `${i + 1} INFO heartbeat payload padding`,
		);
		await fs.writeFile(path.join(cwd, "events.log"), `${lines.join("\n")}\n`);
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"tools.maxInlineResultBytes": 1,
			"tools.bashOutputTailBytes": 1,
		});
		const noticeText = "\n\nSome post-shape notice padding padding padding";
		try {
			const result = await executeBash("grep EVENT_APPLY events.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: context({
					task: "List every EVENT_APPLY line and report the exact count.",
					recentTask: "List every EVENT_APPLY line and report the exact count.",
				}),
				spotlightNoticeText: noticeText,
				artifactPublisher: async () => ({ status: "published", artifactId: "art-notice" }),
				oneShot: true,
			});
			expect(result.spotlight).toMatchObject({ stage: "exhaustive", outcome: "projected" });
			expect(Buffer.byteLength(result.output, "utf-8") + Buffer.byteLength(noticeText, "utf-8")).toBeLessThanOrEqual(
				1024,
			);
		} finally {
			await settings.close();
		}
	});

	test("search Spotlight records redaction-failed when secrets cannot load", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "spotlight-search-secret-status-"));
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		try {
			await Bun.write(
				path.join(agent, "config.yml"),
				"secrets:\n  enabled: true\nspotlight:\n  enabled: true\n  minBytes: 100\n  decision:\n    enabled: true\n",
			);
			await Bun.write(path.join(agent, "secrets.yml"), "broken: [yaml\n");
			const settings = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			const manager = SessionManager.inMemory();
			const input = Array.from({ length: 300 }, (_, i) => `*${i + 1}|EVENT_APPLY padding padding padding`).join(
				"\n",
			);
			const tool = {
				name: "search",
				description: "",
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [{ type: "text", text: input }] }),
			} as unknown as AgentTool;
			try {
				const result = await wrapToolWithMetaNotice(tool).execute("search-secret-fail", {}, undefined, undefined, {
					settings,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext);
				const meta = (
					result.details as
						| {
								meta?: {
									spotlight?: { reason?: string; decisionFallback?: { enabled?: boolean } };
								};
						  }
						| undefined
				)?.meta;
				expect(meta?.spotlight?.reason).toBe("redaction-failed");
				expect(meta?.spotlight?.decisionFallback?.enabled).toBe(true);
			} finally {
				await settings.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("buildExhaustiveProjection rejects small budgets instead of flooring at 512 bytes", async () => {
		const source = `${Array.from({ length: 200 }, (_, i) => `${i + 1} EVENT_APPLY row`).join("\n")}\n`;
		expect(
			await buildExhaustiveProjection({
				sourceText: source,
				maxInlineBytes: 1,
				saveArtifact: async () => "art-small-budget",
			}),
		).toEqual({
			ok: false,
			reason: "inline-budget",
		});
		expect(
			await buildExhaustiveProjection({
				sourceText: "\n\n\n",
				maxInlineBytes: 8,
			}),
		).toEqual({
			ok: false,
			reason: "inline-budget",
		});
	});

	test("malformed decision settings fail closed before any decision request", async () => {
		let requests = 0;
		const server = Bun.serve({
			port: 0,
			fetch() {
				requests++;
				return Response.json({});
			},
		});
		const root = await tempDir();
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		const serverUrl = `http://127.0.0.1:${server.port}`;
		try {
			await Bun.write(
				path.join(agent, "config.yml"),
				`spotlight:\n  enabled: true\n  minBytes: 100\n  decision:\n    enabled: "not-a-bool"\n    backend: openai\n    baseUrl: ${serverUrl}\n`,
			);
			const malformedEnabled = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			try {
				expect(malformedEnabled.get("spotlight.decision.enabled")).not.toBe(true);
				expect(resolveSpotlightDecisionConfig(malformedEnabled)).toBeUndefined();
				const manager = SessionManager.inMemory();
				manager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "Find the missing migration status." }],
					timestamp: Date.now(),
				});
				const input = Array.from({ length: 180 }, (_, i) => `row ${i + 1} payload padding padding padding`).join(
					"\n",
				);
				const result = await wrapToolWithMetaNotice({
					name: "search",
					description: "",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text", text: input }] }),
				} as unknown as AgentTool).execute("malformed-decision-enabled", {}, undefined, undefined, {
					settings: malformedEnabled,
					sessionManager: createReadonlySessionManager(manager),
				} as unknown as AgentToolContext);
				const meta = (result.details as { meta?: { spotlight?: { decisionFallback?: { enabled?: boolean } } } })
					?.meta;
				expect(meta?.spotlight?.decisionFallback?.enabled).toBe(false);
				expect(requests).toBe(0);
			} finally {
				await malformedEnabled.close();
			}
			await Bun.write(
				path.join(agent, "config.yml"),
				`spotlight:\n  enabled: true\n  decision:\n    enabled: true\n    backend: openGateway\n    baseUrl: ${serverUrl}\n`,
			);
			const malformedBackend = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			try {
				expect(resolveSpotlightDecisionConfig(malformedBackend)).toBeUndefined();
			} finally {
				await malformedBackend.close();
			}
			await Bun.write(
				path.join(agent, "config.yml"),
				`spotlight:\n  enabled: true\n  decision:\n    enabled: true\n    backend: openai\n    baseUrl: ftp://127.0.0.1/decide\n`,
			);
			const malformedBaseUrl = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			try {
				expect(resolveSpotlightDecisionConfig(malformedBaseUrl)).toBeUndefined();
			} finally {
				await malformedBaseUrl.close();
			}
			await Bun.write(
				path.join(agent, "config.yml"),
				`spotlight:\n  enabled: true\n  decision:\n    enabled: true\n    backend: openai\n    baseUrl: ${serverUrl}\n    model: 123\n`,
			);
			const malformedModel = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			try {
				expect(resolveSpotlightDecisionConfig(malformedModel)).toBeUndefined();
			} finally {
				await malformedModel.close();
			}
			await Bun.write(
				path.join(agent, "config.yml"),
				`spotlight:\n  enabled: true\n  decision:\n    enabled: true\n    backend: openai\n    baseUrl: ${serverUrl}\n    timeoutMs: bad\n`,
			);
			const malformedTimeout = await Settings.loadReadonly({ cwd: project, agentDir: agent });
			try {
				expect(resolveSpotlightDecisionConfig(malformedTimeout)).toBeUndefined();
			} finally {
				await malformedTimeout.close();
			}
			expect(requests).toBe(0);
		} finally {
			server.stop(true);
		}
	});

	test("malformed Spotlight switch values fail closed", async () => {
		const root = await tempDir();
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		await Bun.write(
			path.join(agent, "config.yml"),
			`spotlight:\n  enabled: "false"\n  url: http://127.0.0.1:9/score\n`,
		);
		const disabled = await Settings.loadReadonly({ cwd: project, agentDir: agent });
		try {
			expect(disabled.get("spotlight.enabled")).not.toBe(true);
			expect(resolveSpotlightConfig(disabled)).toBeUndefined();
		} finally {
			await disabled.close();
		}
		await Bun.write(
			path.join(agent, "config.yml"),
			`spotlight:\n  enabled: true\n  preview:\n    enabled: "false"\n  guards:\n    enabled: 1\n  exhaustive:\n    enabled: "nope"\n`,
		);
		const malformedSwitches = await Settings.loadReadonly({ cwd: project, agentDir: agent });
		try {
			expect(resolveSpotlightConfig(malformedSwitches)).toMatchObject({
				previewEnabled: false,
				lossyPreviewEnabled: false,
				guardsEnabled: false,
				exhaustiveEnabled: false,
			});
		} finally {
			await malformedSwitches.close();
		}
		await Bun.write(
			path.join(agent, "config.yml"),
			`spotlight:\n  enabled: true\n  minBytes: false\n  timeoutMs: false\n  preview:\n    enabled: null\n  guards:\n    enabled: null\n  exhaustive:\n    enabled: null\n`,
		);
		const nullSwitches = await Settings.loadReadonly({ cwd: project, agentDir: agent });
		try {
			expect(resolveSpotlightConfig(nullSwitches)).toMatchObject({
				previewEnabled: false,
				lossyPreviewEnabled: false,
				guardsEnabled: false,
				exhaustiveEnabled: false,
				minBytes: SPOTLIGHT_MIN_BYTES_DEFAULT,
				timeoutMs: 2_000,
			});
		} finally {
			await nullSwitches.close();
		}
		await Bun.write(path.join(agent, "config.yml"), "spotlight:\n  enabled: true\n  url: 123\n");
		const malformedUrl = await Settings.loadReadonly({ cwd: project, agentDir: agent });
		try {
			expect(resolveSpotlightConfig(malformedUrl)).toBeUndefined();
		} finally {
			await malformedUrl.close();
		}
	});

	test("invalid spotlight.minBytes falls back to a finite default trigger", async () => {
		const root = await tempDir();
		const project = path.join(root, "project");
		const agent = path.join(root, "agent");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agent, { recursive: true });
		await Bun.write(path.join(agent, "config.yml"), "spotlight:\n  enabled: true\n  minBytes: large\n");
		const settings = await Settings.loadReadonly({ cwd: project, agentDir: agent });
		try {
			const config = resolveSpotlightConfig(settings);
			expect(config?.minBytes).toBe(SPOTLIGHT_MIN_BYTES_DEFAULT);
			expect(Number.isFinite(spotlightTriggerBytes(config!, "bash"))).toBe(true);
			const small = Array.from({ length: 50 }, (_, i) => `row ${i + 1} needle payload padding padding padding`).join(
				"\n",
			);
			const outcome = await shapeSpotlightResultDetailed({
				text: small,
				baselineText: small,
				toolKind: "search",
				context: context({ searchTerms: "needle" }),
				scorer: {
					async score(items) {
						return items.map((_, index) => (index === 25 ? 2 : 0));
					},
				},
				minBytes: config!.minBytes,
				artifact: { save: async () => "art-minbytes" },
			});
			expect(outcome.shaped).toBeNull();
			expect(outcome.decision.reason).toBe("too-small");

			const cwd = await tempDir();
			const lines = Array.from({ length: 150 }, (_, i) => `${i + 1} EVENT_APPLY payload padding padding`);
			await fs.writeFile(path.join(cwd, "all.log"), `${lines.join("\n")}\n`);
			const result = await executeBash("cat all.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: context({
					task: "List every line and report the exact count.",
					recentTask: "List every line and report the exact count.",
				}),
				oneShot: true,
			});
			expect(result.spotlight).toMatchObject({ stage: "exhaustive", outcome: "projected" });
		} finally {
			await settings.close();
		}
	});

	test("successful Bash exhaustive projection clears stale baseline artifact failure metadata", async () => {
		const cwd = await tempDir();
		const lines = Array.from({ length: 400 }, (_, i) =>
			i % 3 === 0 ? `${i + 1} EVENT_APPLY ordinal=${i / 3 + 1} status=ok` : `${i + 1} INFO heartbeat ok`,
		);
		await fs.writeFile(path.join(cwd, "events.log"), `${lines.join("\n")}\n`);
		const settings = Settings.isolated({ "spotlight.enabled": true, "tools.bashOutputTailBytes": 1 });
		try {
			const result = await executeBash("grep EVENT_APPLY events.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: context({
					task: "List every EVENT_APPLY line and report the exact count.",
					recentTask: "List every EVENT_APPLY line and report the exact count.",
				}),
				artifactPublisher: async () => ({ status: "failed", diagnostic: "disk full" }),
				oneShot: true,
			});
			expect(result.spotlight).toMatchObject({ stage: "exhaustive", outcome: "projected" });
			expect(result.output).toContain("[exhaustive: 134 non-empty output lines; complete list]");
			expect(result.artifactFailureDiagnostic).toBeUndefined();
			expect(result.output).not.toContain("artifact unavailable");
		} finally {
			await settings.close();
		}
	});

	test("generic output wrapper does not re-spill or re-cut exhaustive projections", async () => {
		const manager = SessionManager.inMemory();
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"tools.artifactSpillThreshold": 5,
			"tools.artifactTailBytes": 1,
			"tools.maxInlineResultBytes": 4,
		});
		const big = Array.from({ length: 120 }, (_, i) => `row ${i + 1} EVENT_APPLY payload padding padding`).join("\n");
		const tool = {
			name: "bash",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({
				content: [{ type: "text", text: big }],
				details: {
					meta: {
						spotlight: {
							version: 1,
							enabled: true,
							stage: "exhaustive",
							outcome: "projected",
							reason: "complete-list",
							sourceBytes: big.length,
							triggerBytes: 3_900,
							tokensBefore: 1,
							tokensAfter: 1,
							decisionFallback: { enabled: false, attempted: false },
							exhaustive: {
								matchedLines: 120,
								outputBytes: big.length,
								pageable: false,
								completeInOutput: true,
							},
						},
					},
				},
			}),
		} as unknown as AgentTool;
		const agentContext = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await wrapToolWithMetaNotice(tool).execute(
				"exhaustive-rewrap",
				{},
				undefined,
				undefined,
				agentContext,
			);
			const body = result.content.find(block => block.type === "text")?.text ?? "";
			const meta = (result.details as { meta?: { truncation?: unknown } } | undefined)?.meta;
			expect(body).toBe(big);
			expect(meta?.truncation).toBeUndefined();
		} finally {
			await settings.close();
		}
	});

	test("search exhaustive pageable result keeps original displayContent and head-page truncation metadata", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "List every match and report the exact count." }],
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({
			"spotlight.enabled": true,
			"tools.artifactSpillThreshold": 100_000,
			"tools.maxInlineResultBytes": 1,
		});
		const rows = Array.from({ length: 300 }, (_, i) => `*${i + 1}|EVENT_APPLY row ${i} padding padding`);
		const text = rows.join("\n");
		const displayContent = rows.map(line => `│ ${line}`).join("\n");
		const tool = {
			name: "search",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text }], details: { displayContent } }),
		} as unknown as AgentTool;
		const agentContext = {
			settings,
			sessionManager: createReadonlySessionManager(manager),
		} as unknown as AgentToolContext;
		try {
			const result = await wrapToolWithMetaNotice(tool).execute(
				"exhaustive-display",
				{},
				undefined,
				undefined,
				agentContext,
			);
			const details = result.details as {
				displayContent?: string;
				meta?: {
					spotlight?: { stage?: string; reason?: string };
					truncation?: { noticeOwner?: string; direction?: string; artifactId?: string };
				};
			};
			expect(details.displayContent).toBe(displayContent);
			expect(details.meta?.spotlight).toMatchObject({ stage: "exhaustive", reason: "pageable-original" });
			expect(details.meta?.truncation).toMatchObject({ noticeOwner: "body", direction: "head" });
			expect(details.meta?.truncation?.artifactId).toBeTruthy();
		} finally {
			await settings.close();
		}
	});

	test("visibility trimming removes orphaned nested headings while preserving always-kept frame headings", async () => {
		const lines = [
			"# frame/",
			"## keepframe.ts",
			"",
			"frame row three padding padding padding padding",
			"# dirA/",
			"## a.ts",
		];
		for (let i = 0; i < 60; i++) {
			lines.push(
				i === 20
					? "target body needle payload padding padding padding"
					: `*${i + 7}|row a ${i} padding padding padding`,
			);
		}
		lines.push("# dirB/", "## gone.ts");
		for (let i = 0; i < 50; i++) lines.push(`*${i + 80}|row b ${i} padding padding padding`);
		lines.push("# tailgroup/", "## tail.ts");
		for (let i = 0; i < 5; i++) lines.push(`*${i + 140}|tail row ${i} padding padding padding`);
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const scorer: SpotlightScorer = {
			async score(items) {
				return items.map(line => (line.includes("target body") ? 10 : 0));
			},
		};
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text.slice(0, 2_140),
			toolKind: "search",
			context: context({ recentTask: "Debug the handler" }),
			scorer,
			minBytes: 1,
			artifact: { save: async () => "art-orphan" },
		});
		expect(outcome.shaped).not.toBeNull();
		const shapedText = outcome.shaped!.text;
		expect(shapedText).not.toContain("# dirB/");
		expect(shapedText).not.toContain("## gone.ts");
		expect(shapedText).toContain("## keepframe.ts");
		expect(shapedText).toContain("target body needle payload");
	});

	test("blank-heavy Bash output does not promote visible unique lines as exceptional", async () => {
		function letters(value: number): string {
			let out = "";
			let n = value + 1;
			while (n > 0) {
				out += String.fromCharCode(97 + ((n - 1) % 26));
				n = Math.floor((n - 1) / 26);
			}
			return out;
		}
		const lines: string[] = [];
		for (let i = 0; i < 200; i++) {
			if (i % 2 === 0) {
				lines.push("");
				continue;
			}
			if (i === 101) {
				lines.push("needle evidence payload padding padding padding");
				continue;
			}
			if (i === 163) {
				lines.push("visit-marker-visible payload padding padding");
				continue;
			}
			lines.push(`event-${letters(i)} payload padding padding padding`);
		}
		const text = lines.join("\n");
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: lines.slice(-20).join("\n"),
			baselineTruncated: true,
			toolKind: "bash",
			context: context({ recentTask: "Find the needle evidence" }),
			scorer: {
				async score(items) {
					return items.map(line => (line.includes("needle") ? 10 : 0));
				},
			},
			minBytes: 1,
			artifact: { save: async () => "art-blanks" },
		});
		expect(outcome.shaped).not.toBeNull();
		expect(outcome.shaped!.text).toContain("needle evidence payload");
		expect(outcome.shaped!.text).not.toContain("visit-marker-visible");
	});

	test("negative multi-digit status lines stay protected during shaping", async () => {
		const lines = Array.from({ length: 100 }, (_, i) => {
			if (i === 45) return "worker finished status=-100 padding padding padding padding padding";
			return `row ${i} heartbeat padding padding padding padding padding padding`;
		});
		const text = `${lines.join("\n")}\n`;
		const baselineText = lines.slice(-20).join("\n");
		const result = await shapeSpotlightResult({
			text,
			baselineText,
			baselineTruncated: true,
			toolKind: "bash",
			context: context({ recentTask: "Inspect worker status" }),
			scorer: {
				async score(items) {
					return items.map(item => (item.includes("status=-100") ? 0 : 1));
				},
			},
			minBytes: 1,
			artifact: { save: async () => "art-negative-status" },
		});
		expect(result).not.toBeNull();
		expect(result!.text).toContain("status=-100");
	});

	test("soft-frame eviction preserves protected status lines in frame positions", async () => {
		const lines = Array.from({ length: 100 }, (_, i) => {
			if (i === 2) return "status=404 padding padding padding padding padding padding";
			if (i === 30) return `rare exception event ${"x".repeat(260)}`;
			return `row ${i} heartbeat padding padding padding padding padding`;
		});
		const text = `${lines.join("\n")}\n`;
		const baselineText = [lines[0], lines[1], lines[2], lines[30], ...lines.slice(96)].join("\n");
		const result = await shapeSpotlightResult({
			text,
			baselineText,
			baselineTruncated: true,
			toolKind: "bash",
			context: context({ recentTask: "Inspect the exception" }),
			scorer: {
				async score(items) {
					return items.map(item => (item.includes("heartbeat") ? 1 : 0));
				},
			},
			minBytes: 1,
			artifact: { existingId: "bash-soft-frame" },
		});
		expect(result).not.toBeNull();
		expect(result!.text).toContain("status=404 padding");
	});

	test("admission redaction failure stays redaction-failed when completion secret load succeeds", async () => {
		const cwd = await tempDir();
		const settings = Settings.isolated({
			"secrets.enabled": true,
			"spotlight.enabled": true,
			"spotlight.minBytes": 100,
			"tools.bashOutputTailBytes": 1024,
		});
		try {
			const result = await executeBash("seq 1 260", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: async () => undefined,
				spotlightContextFailureReason: "redaction-failed",
				oneShot: true,
			});
			expect(result.spotlight).toMatchObject({ outcome: "skipped", reason: "redaction-failed" });
		} finally {
			await settings.close();
		}
	});

	test("ast-grep parse-issue notices stay in shaped search structure", async () => {
		const rows = Array.from({ length: 60 }, (_, i) => `*${i + 2}|row ${i} padding padding padding padding`);
		rows[30] = "*32|target body needle payload padding padding";
		const grouped = [
			"",
			"",
			"",
			"# src/",
			"## handler.ts",
			...rows,
			"Parse issues:",
			"src/bad.ts: unsupported syntax",
		].join("\n");
		const text = `<untrusted-content>\n${grouped}\n</untrusted-content>`;
		const scorer: SpotlightScorer = {
			async score(items) {
				return items.map(item => (item.includes("target body") ? 2 : 0));
			},
		};
		const outcome = await shapeSpotlightResultDetailed({
			text,
			baselineText: text,
			toolKind: "search",
			context: context({ recentTask: "Debug the handler" }),
			scorer,
			minBytes: 1,
			artifact: { save: async () => "art-ast-notices" },
		});
		expect(outcome.shaped).not.toBeNull();
		expect(outcome.shaped?.text).toContain("Parse issues:");
	});
});

describe("separate Spotlight feature switches", () => {
	test("resolve independently for ON-only ablation", () => {
		const defaults = resolveSpotlightConfig(
			Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.preview.enabled": false,
				"spotlight.preview.lossy": true,
				"spotlight.guards.enabled": false,
				"spotlight.exhaustive.enabled": false,
			}),
		);
		expect(defaults).toMatchObject({
			previewEnabled: false,
			lossyPreviewEnabled: true,
			guardsEnabled: false,
			exhaustiveEnabled: false,
		});
		expect(
			resolveSpotlightConfig(
				Settings.isolated({
					"spotlight.enabled": true,
					"spotlight.preview.enabled": true,
					"spotlight.preview.lossy": false,
					"spotlight.guards.enabled": true,
					"spotlight.exhaustive.enabled": true,
				}),
			),
		).toMatchObject({
			previewEnabled: true,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		});
	});

	test("guards switch restores blanket status=200 protection while keeping error lines protected", async () => {
		const lines = Array.from({ length: 90 }, (_, i) => {
			const n = i + 1;
			if (n === 45) return `${n} worker status=200 heartbeat padding padding padding padding`;
			return `${n} worker result payload ${"padding ".repeat(7)}`;
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const scorer: SpotlightScorer = {
			async score(items) {
				return items.map(line => (line.includes("status=200") ? 0 : 1));
			},
		};
		const common = {
			text,
			baselineText: text,
			toolKind: "bash" as const,
			context: context(),
			scorer,
			minBytes: 1,
			artifact: { save: async () => "art-guards" },
		};
		const narrowed = await shapeSpotlightResultDetailed({ ...common, guardsEnabled: true });
		expect(narrowed.shaped).not.toBeNull();
		expect(narrowed.shaped?.text).not.toContain("status=200 heartbeat");
		const legacy = await shapeSpotlightResultDetailed({ ...common, guardsEnabled: false });
		expect(legacy.shaped).not.toBeNull();
		expect(legacy.shaped?.text).toContain("status=200 heartbeat");
	});
});
