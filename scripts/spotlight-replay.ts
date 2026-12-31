/**
 * Replay comparison for the fixed Spotlight scenarios.
 *
 * Each scenario's replay output goes through:
 *   1. today's visible output (Spotlight disabled)
 *   2. BM25 without explicit search terms (existing intent/request context)
 *   3. BM25 with the scenario's explicit search terms
 *
 * Local only: no network access and no telemetry.
 *
 * Run: bun scripts/spotlight-replay.ts
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import { Settings } from "../packages/coding-agent/src/config/settings";
import { SessionManager, createReadonlySessionManager } from "../packages/coding-agent/src/session/session-manager";
import { OutputSink } from "../packages/coding-agent/src/session/streaming-output";
import { Bm25SpotlightScorer } from "../packages/coding-agent/src/spotlight/bm25";
import { buildExhaustiveProjection } from "../packages/coding-agent/src/spotlight/exhaustive";
import { buildExactLogPreview, buildLossyLogPreview } from "../packages/coding-agent/src/spotlight/log-preview";
import { shapeSpotlightResult } from "../packages/coding-agent/src/spotlight/shape";
import type { SpotlightCallContext } from "../packages/coding-agent/src/spotlight/types";
import {
	formatOutputNotice,
	OutputMetaBuilder,
	resolveBashOutputSinkHeadBytes,
	resolveBashOutputSinkTailBytes,
	wrapToolWithMetaNotice,
} from "../packages/coding-agent/src/tools/output-meta";
import {
	loadScenarios,
	materializeLines,
	materializeStartingState,
	replayOutputLines,
	type Scenario,
	type ScenarioReplay,
} from "./spotlight-scenarios-lib";

const HELD_OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "spotlight-held-out");

interface ArmResult {
	arm: "intent-only" | "search-terms";
	todayTokens: number;
	afterTokens: number;
	shaped: boolean;
	relevantKept: number;
	relevantTotal: number;
	relevantKeptToday: number;
	errorLinesKeptToday: number;
	errorLinesLost: number;
	todayText: string;
	afterText: string;
}

interface ScenarioResult {
	scenario: Scenario;
	arms: ArmResult[];
}

function textOf(result: AgentToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function sourceTextForOutput(toolKind: ScenarioReplay["toolKind"], lines: readonly string[]): string {
	const joined = lines.join("\n");
	if (toolKind === "search" || toolKind === "ast_grep") return `<untrusted-content>\n${joined}\n</untrusted-content>`;
	return `${joined}\n`;
}

async function todaySearchType(toolName: string, sourceText: string): Promise<string> {
	const settings = Settings.isolated({ "spotlight.enabled": false });
	const manager = SessionManager.inMemory();
	const tool = {
		name: toolName,
		description: "",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: sourceText }] }),
	} as unknown as AgentTool;
	const context = {
		settings,
		sessionManager: createReadonlySessionManager(manager),
	} as unknown as AgentToolContext;
	const result = await wrapToolWithMetaNotice(tool).execute("replay", {}, undefined, undefined, context);
	return textOf(result);
}

async function todayBash(sourceText: string): Promise<{ text: string; truncated: boolean }> {
	const settings = Settings.isolated({ "spotlight.enabled": false });
	const sink = new OutputSink({
		spillThreshold: resolveBashOutputSinkTailBytes(settings),
		headBytes: resolveBashOutputSinkHeadBytes(settings),
	});
	sink.push(sourceText);
	const summary = await sink.dump();
	const builder = new OutputMetaBuilder();
	builder.truncationFromSummary(summary, { direction: "tail" });
	return {
		text: `${summary.output}${formatOutputNotice(builder.get())}`,
		truncated: summary.truncated,
	};
}

function contextFor(scenario: Scenario, searchTerms: string): SpotlightCallContext {
	const prompts = scenario.prompts;
	return {
		task: scenario.replay.task ?? prompts[0] ?? "",
		recentTask: scenario.replay.recentTask ?? prompts[prompts.length - 1] ?? "",
		said: "",
		intent: scenario.replay.intent,
		searchTerms,
		commands: [],
		source: "",
	};
}

function relevantLines(scenario: Scenario, outputLines: readonly string[]): string[] {
	const explicit = scenario.replay.knownRelevantLines ?? [];
	if (explicit.length > 0) return explicit;
	const patterns = (scenario.replay.relevantPatterns ?? []).map(pattern => new RegExp(pattern));
	if (patterns.length === 0) return [];
	return outputLines.filter(line => patterns.some(pattern => pattern.test(line)));
}

async function runArm(
	scenario: Scenario,
	outputLines: readonly string[],
	sourceText: string,
	baselineText: string,
	baselineTruncated: boolean,
	arm: ArmResult["arm"],
	searchTerms: string,
): Promise<ArmResult> {
	const scorer = new Bm25SpotlightScorer();
	const shaped = await shapeSpotlightResult({
		text: sourceText,
		baselineText,
		baselineTruncated,
		toolKind: scenario.replay.toolKind === "bash" ? "bash" : "search",
		context: contextFor(scenario, searchTerms),
		scorer,
		artifact: { save: async () => `replay-${scenario.id}-${arm === "search-terms" ? "t" : "i"}` },
	});
	const visible = shaped ? shaped.text : baselineText;
	const relevant = relevantLines(scenario, outputLines);
	const errorLines = scenario.replay.knownErrorLines ?? [];
	const errorLinesKeptToday = errorLines.filter(line => baselineText.includes(line)).length;
	const errorLinesLost = errorLines.filter(line => baselineText.includes(line) && !visible.includes(line)).length;
	return {
		arm,
		todayTokens: estimateTextTokensHeuristic(baselineText),
		afterTokens: shaped ? shaped.meta.tokensAfter : estimateTextTokensHeuristic(baselineText),
		shaped: shaped !== null,
		relevantKept: relevant.filter(line => visible.includes(line)).length,
		relevantTotal: relevant.length,
		relevantKeptToday: relevant.filter(line => baselineText.includes(line)).length,
		errorLinesKeptToday,
		errorLinesLost,
		todayText: baselineText,
		afterText: visible,
	};
}

async function replayScenario(scenario: Scenario): Promise<ScenarioResult> {
	const outputLines = replayOutputLines(scenario);
	const sourceText =
		scenario.replay.output.kind === "rawText"
			? scenario.replay.output.text
			: sourceTextForOutput(scenario.replay.toolKind, outputLines);
	let baselineText: string;
	let baselineTruncated = false;
	if (scenario.replay.toolKind === "bash") {
		const baseline = await todayBash(sourceText);
		baselineText = baseline.text;
		baselineTruncated = baseline.truncated;
	} else {
		baselineText = await todaySearchType(scenario.replay.toolKind, sourceText);
	}
	const arms = [
		await runArm(scenario, outputLines, sourceText, baselineText, baselineTruncated, "intent-only", ""),
		await runArm(
			scenario,
			outputLines,
			sourceText,
			baselineText,
			baselineTruncated,
			"search-terms",
			scenario.replay.searchTerms,
		),
	];
	return { scenario, arms };
}

function percentile(values: readonly number[], p: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[index]!;
}

async function benchmarkShaping(): Promise<{ p50: number; p95: number; lines: number }> {
	const lines = materializeLines({
		kind: "lines",
		count: 5000,
		template: "{{n}} INFO request ok latency=10ms",
		overrides: {
			"2500": "2500 ERROR auth login failed: JWT token expired (401)",
		},
	});
	const source = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
	const samples: number[] = [];
	const context: SpotlightCallContext = {
		task: "Find why login fails",
		recentTask: "Find why login fails",
		said: "",
		intent: "find login failure",
		searchTerms: "login auth jwt expired 401",
		commands: [],
		source: "",
	};
	for (let i = 0; i < 20; i++) {
		const started = performance.now();
		await shapeSpotlightResult({
			text: source,
			baselineText: source,
			toolKind: "search",
			context,
			scorer: new Bm25SpotlightScorer(),
			artifact: { save: async () => "bench-artifact" },
		});
		samples.push(performance.now() - started);
	}
	return { p50: percentile(samples, 50), p95: percentile(samples, 95), lines: lines.length };
}

function summarize(results: readonly ScenarioResult[], arm: ArmResult["arm"]): string {
	let todayTokens = 0;
	let afterTokens = 0;
	let relevantToday = 0;
	let relevantAfter = 0;
	let errorLost = 0;
	let shapedCount = 0;
	for (const result of results) {
		const selected = result.arms.find(candidate => candidate.arm === arm)!;
		todayTokens += selected.todayTokens;
		afterTokens += selected.afterTokens;
		relevantToday += selected.relevantKeptToday;
		relevantAfter += selected.relevantKept;
		errorLost += selected.errorLinesLost;
		if (selected.shaped) shapedCount++;
	}
	const delta = todayTokens === 0 ? 0 : ((afterTokens - todayTokens) / todayTokens) * 100;
	return `arm=${arm} todayTokens=${todayTokens} afterTokens=${afterTokens} delta=${delta.toFixed(2)}% relevantKeptAfter=${relevantAfter} relevantKeptToday=${relevantToday} errorLinesLost=${errorLost} shaped=${shapedCount}/${results.length}`;
}

function totalsFor(results: readonly ScenarioResult[], arm: ArmResult["arm"]) {
	let todayTokens = 0;
	let afterTokens = 0;
	let relevantToday = 0;
	let relevantAfter = 0;
	let errorLost = 0;
	for (const result of results) {
		const selected = result.arms.find(candidate => candidate.arm === arm)!;
		todayTokens += selected.todayTokens;
		afterTokens += selected.afterTokens;
		relevantToday += selected.relevantKeptToday;
		relevantAfter += selected.relevantKept;
		errorLost += selected.errorLinesLost;
	}
	return { todayTokens, afterTokens, relevantToday, relevantAfter, errorLost };
}

async function runCommandChecks(scenarios: readonly Scenario[]): Promise<{ passed: number; total: number; failures: string[] }> {
	let passed = 0;
	let total = 0;
	const failures: string[] = [];
	for (const scenario of scenarios) {
		const deterministic = scenario.checks.filter(check => check.kind === "command" || check.kind === "fileContains");
		if (deterministic.length === 0) continue;
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "spotlight-replay-check-"));
		try {
			await materializeStartingState(scenario, root);
			for (const check of deterministic) {
				total++;
				if (check.kind === "command" && check.command) {
					const child = Bun.spawn(["bash", "-lc", check.command], { cwd: root, stdout: "pipe", stderr: "pipe" });
					const exitCode = await child.exited;
					if (exitCode === 0) passed++;
					else failures.push(`${scenario.slug} command exit=${exitCode}`);
				} else if (check.kind === "fileContains" && check.path && check.text !== undefined) {
					const text = await Bun.file(path.join(root, check.path)).text();
					if (text.includes(check.text)) passed++;
					else failures.push(`${scenario.slug} fileContains ${check.path}`);
				}
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}
	return { passed, total, failures };
}

function printTable(label: string, results: readonly ScenarioResult[]): void {
	console.log(`=== ${label} ===`);
	console.log("| # | Scenario | Tool | Arm | Today tok | After tok | Delta | Relevant kept (today→after) | Error lost | Shaped |");
	console.log("| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |");
	for (const result of results) {
		for (const arm of result.arms) {
			const delta =
				arm.todayTokens === 0 ? 0 : ((arm.afterTokens - arm.todayTokens) / arm.todayTokens) * 100;
			console.log(
				`| ${result.scenario.id} | ${result.scenario.title} | ${result.scenario.replay.toolKind} | ${arm.arm} | ${arm.todayTokens} | ${arm.afterTokens} | ${delta.toFixed(1)}% | ${arm.relevantKeptToday}→${arm.relevantKept}/${arm.relevantTotal} | ${arm.errorLinesLost} | ${arm.shaped ? "yes" : "no"} |`,
			);
		}
	}
	console.log("");
	for (const scenario of results) {
		for (const arm of scenario.arms) {
			if (arm.relevantKept < arm.relevantKeptToday) {
				console.log(
					`RELEVANT DROP scenario ${scenario.scenario.id} (${scenario.scenario.slug}) arm=${arm.arm}: kept ${arm.relevantKept}/${arm.relevantTotal}, today ${arm.relevantKeptToday}/${arm.relevantTotal}`,
				);
			}
			if (arm.errorLinesLost > 0) {
				console.log(
					`ERROR LINE LOST scenario ${scenario.scenario.id} (${scenario.scenario.slug}) arm=${arm.arm}: ${arm.errorLinesLost} line(s) kept today were not kept`,
				);
			}
		}
	}
	console.log("");
	console.log(`${label} ${summarize(results, "intent-only")}`);
	console.log(`${label} ${summarize(results, "search-terms")}`);
	console.log("");
}

async function verifyHeldOutNewStages(
	heldOut: readonly Scenario[],
): Promise<{ exhaustivePassed: number; exhaustiveTotal: number; previewFailures: string[] }> {
	let exhaustivePassed = 0;
	let exhaustiveTotal = 0;
	let exhaustiveSkippedCapped = 0;
	let pagedVerified = 0;
	const previewFailures: string[] = [];
	for (const scenario of heldOut) {
		const outputLines = replayOutputLines(scenario);
		const source =
			scenario.replay.output.kind === "rawText"
				? scenario.replay.output.text
				: sourceTextForOutput(scenario.replay.toolKind, outputLines);
		const matchMode =
			scenario.replay.toolKind === "search" || scenario.replay.toolKind === "ast_grep"
				? "formatted-search"
				: scenario.replay.toolKind === "find"
					? "find-paths"
					: "all-lines";
		const raw = source.split("\n");
		if (raw[raw.length - 1] === "") raw.pop();
		const fenced = raw[0] === "<untrusted-content>" && raw[raw.length - 1] === "</untrusted-content>";
		const inner = fenced ? raw.slice(1, -1) : raw;
		const displayEntries = inner
			.map((line, index) => ({ line, physicalLine: index + (fenced ? 2 : 1) }))
			.filter(entry => entry.line.trim().length > 0);
		const expected =
			matchMode === "formatted-search"
				? displayEntries.map(entry => entry.line).filter(line => /^\*\d+\|/.test(line))
				: matchMode === "find-paths"
					? displayEntries
							.map(entry => entry.line)
							.filter(
								line =>
									!/^(?:Skipped missing paths:|find timed out after |No files found(?: matching pattern)?)/.test(line),
							)
					: displayEntries.map(entry => entry.line);
		if (scenario.replay.toolKind === "bash" && scenario.slug.includes("log")) {
			const bytes = Buffer.from(source, "utf-8");
			const baselineBytes = bytes.byteLength;
			const exact = buildExactLogPreview(bytes, { baselineBytes });
			const lossy = buildLossyLogPreview(bytes, { baselineBytes, readPath: `${scenario.slug}.log` });
			console.log(
				`HELD-OUT PREVIEW ${scenario.slug}: exact=${exact.ok ? "ok" : exact.reason} lossy=${lossy.ok ? "ok" : lossy.reason}`,
			);
			if (!exact.ok && !lossy.ok) previewFailures.push(`preview ${scenario.slug}`);
		}
		const pageableRequired = scenario.slug.endsWith("-paged");
		const isCappedNoticeLine = (line: string): boolean => {
			if (line.startsWith("[") && line.endsWith("]")) {
				const inner = line.slice(1, -1);
				return /(?:^|\. )(?:Showing (?:files|lines|\d+ of|last|head|tail|first)|Some lines truncated to \d+ chars|\d+ (?:matches|results) limit reached\.|Truncated|Result limit reached)/.test(
					inner,
				);
			}
			return (
				/^Showing files \d+-\d+ of \d+(?:\.|$)/.test(line) ||
				/^Showing lines \d+-\d+ of \d+/.test(line) ||
				/^Result limit reached; narrow paths or increase limit\.$/.test(line) ||
				/^find timed out after /i.test(line) ||
				/^\[Truncated/.test(line)
			);
		};
		const cappedNotice =
			(scenario.replay.toolKind === "search" ||
				scenario.replay.toolKind === "ast_grep" ||
				scenario.replay.toolKind === "find") && raw.some(isCappedNoticeLine);
		if (cappedNotice) {
			if (pageableRequired) {
				previewFailures.push(`exhaustive paged fixture became capped ${scenario.slug}`);
			} else {
				exhaustiveSkippedCapped++;
				console.log(`HELD-OUT EXHAUSTIVE SKIP ${scenario.slug}: capped source is excluded by production truncated-source guard`);
			}
			continue;
		}
		let saved: string | undefined;
		const built = await buildExhaustiveProjection({
			sourceText: source,
			matchMode,
			saveArtifact: async original => {
				saved = original;
				return "heldout-exhaustive";
			},
		});
		exhaustiveTotal++;
		const projectionText = built.ok ? built.projection.text : "";
		const fenceValid =
			!fenced ||
			(projectionText.startsWith("<untrusted-content>\n") &&
				projectionText.endsWith("\n</untrusted-content>") &&
				(projectionText.match(/<untrusted-content>/g) ?? []).length === 1 &&
				(projectionText.match(/<\/untrusted-content>/g) ?? []).length === 1);
		const projectionLines = projectionText.split("\n");
		const pageLines = fenced ? projectionLines.slice(1, -1) : projectionLines;
		const pageHeader = pageLines[0];
		const pageFooter = pageLines[pageLines.length - 1];
		const pageBody = pageLines.slice(1, -1);
		const countLabel = matchMode === "all-lines" ? "non-empty output lines" : "matching lines";
		const completeHeader = `[exhaustive: ${expected.length} ${countLabel}; complete list]`;
		const completeBody = pageLines.slice(1);
		const completeMatches =
			pageHeader === completeHeader &&
			completeBody.length === displayEntries.length &&
			completeBody.every((line, index) => displayEntries[index]?.line === line) &&
			expected.every(line => completeBody.includes(line));
		const pageableHeader = `[exhaustive: ${expected.length} ${countLabel}; pageable original artifact://heldout-exhaustive]`;
		const prefixMatches = pageBody.every((line, index) => displayEntries[index]?.line === line);
		const pageSpan = pageFooter?.match(/original output lines (\d+)-(\d+)/);
		const footerCounts = pageFooter?.match(new RegExp(`\\((\\d+) of (\\d+) ${countLabel}\\)`));
		const isMatchRow = (line: string): boolean =>
			matchMode === "formatted-search"
				? /^\*\d+\|/.test(line)
				: matchMode === "find-paths"
					? !/^(?:Skipped missing paths:|find timed out after |No files found(?: matching pattern)?)/.test(line)
					: true;
		const shownMatchCount = displayEntries.slice(0, pageBody.length).filter(entry => isMatchRow(entry.line)).length;
		const footerCountsMatch =
			footerCounts !== undefined &&
			footerCounts !== null &&
			Number(footerCounts[1]) === shownMatchCount &&
			Number(footerCounts[2]) === expected.length;
		const pageSpanMatches =
			pageHeader === pageableHeader &&
			pageFooter !== undefined &&
			pageFooter.startsWith("[Page 1 shows") &&
			pageBody.length > 0 &&
			prefixMatches &&
			footerCountsMatch &&
			pageSpan !== undefined &&
			pageSpan !== null &&
			pageSpan[1] === String(displayEntries[0]?.physicalLine) &&
			pageSpan[2] === String(displayEntries[pageBody.length - 1]?.physicalLine);
		const ok =
			built.ok &&
			built.projection.matchedLines === expected.length &&
			fenceValid &&
			(!pageableRequired || (!built.projection.completeInOutput && built.projection.pageable)) &&
			(built.projection.completeInOutput
				? completeMatches
				: saved === source &&
					pageSpanMatches &&
					built.projection.text.includes(`artifact://heldout-exhaustive:1-${raw.length}`));
		if (ok) {
			exhaustivePassed++;
			if (pageableRequired) pagedVerified++;
		} else previewFailures.push(`exhaustive ${scenario.slug}`);
	}
	if (pagedVerified === 0) previewFailures.push("exhaustive no paged fixture verified");
	console.log(
		`HELD-OUT EXHAUSTIVE/VERIFIED: ${exhaustivePassed}/${exhaustiveTotal} (capped fixtures skipped: ${exhaustiveSkippedCapped}; paged verified: ${pagedVerified})`,
	);
	return { exhaustivePassed, exhaustiveTotal, previewFailures };
}

async function main(): Promise<void> {
	const fixed = await loadScenarios();
	if (fixed.length !== 12) throw new Error(`expected 12 fixed scenarios, found ${fixed.length}`);
	const heldOut = await loadScenarios(HELD_OUT_DIR);
	if (heldOut.length === 0) throw new Error("expected held-out captured samples");
	const fixedResults: ScenarioResult[] = [];
	for (const scenario of fixed) fixedResults.push(await replayScenario(scenario));
	const heldOutResults: ScenarioResult[] = [];
	for (const scenario of heldOut) heldOutResults.push(await replayScenario(scenario));

	printTable("fixed", fixedResults);
	printTable("held-out", heldOutResults);
	const newStageChecks = await verifyHeldOutNewStages(heldOut);
	if (newStageChecks.previewFailures.length > 0) {
		console.log(`HELD-OUT NEW-STAGE ISSUES: ${newStageChecks.previewFailures.join(", ")}`);
	}
	const fixedOneToEleven = fixedResults.filter(result => result.scenario.id <= 11);
	console.log(`fixed 1-11 ${summarize(fixedOneToEleven, "intent-only")}`);
	console.log(`fixed 1-11 ${summarize(fixedOneToEleven, "search-terms")}`);
	const oneToEleven = totalsFor(fixedOneToEleven, "search-terms");
	const oneToElevenReduction =
		oneToEleven.todayTokens === 0 ? 0 : (oneToEleven.todayTokens - oneToEleven.afterTokens) / oneToEleven.todayTokens;
	console.log(
		`REPLAY GATE fixed-1-11 token reduction >=10%: ${oneToElevenReduction >= 0.1 ? "PASS" : "FAIL"} (${(oneToElevenReduction * 100).toFixed(2)}%)`,
	);
	const relevantByArm = (["intent-only", "search-terms"] as const).map(arm => ({ arm, totals: totalsFor(fixedResults, arm) }));
	const relevantGatePass = relevantByArm.every(
		entry => entry.totals.relevantAfter >= entry.totals.relevantToday,
	);
	console.log(
		`REPLAY GATE fixed relevant lines kept total >= today: ${relevantGatePass ? "PASS" : "FAIL"} (${relevantByArm.map(entry => `${entry.arm} today ${entry.totals.relevantToday}, after ${entry.totals.relevantAfter}`).join("; ")})`,
	);
	const errorLostByArm = ["intent-only", "search-terms"].map(arm => {
		const lost = [...fixedResults, ...heldOutResults].reduce(
			(sum, result) => sum + result.arms.find(candidate => candidate.arm === arm)!.errorLinesLost,
			0,
		);
		return { arm, lost };
	});
	const allErrorLost = errorLostByArm.reduce((sum, entry) => sum + entry.lost, 0);
	console.log(
		`REPLAY GATE no error line kept today lost: ${allErrorLost === 0 ? "PASS" : "FAIL"} (${errorLostByArm.map(entry => `${entry.arm} ${entry.lost}`).join(", ")})`,
	);
	const commandChecks = await runCommandChecks(fixed);
	if (commandChecks.total > 0) {
		console.log(
			`command-checks on untouched starting state: ${commandChecks.passed}/${commandChecks.total} passed; final-state checks require agent edits, so baseline failures are expected (${commandChecks.failures.join("; ") || "none"}); the live runner evaluates them after each run`,
		);
	}
	const performanceResult = await benchmarkShaping();
	console.log(
		`5000-line shaping: lines=${performanceResult.lines} p50=${performanceResult.p50.toFixed(2)}ms p95=${performanceResult.p95.toFixed(2)}ms`,
	);
	console.log(
		`REPLAY GATE 5000-line shaping p95 <200ms: ${performanceResult.p95 < 200 ? "PASS" : "FAIL"} (${performanceResult.p95.toFixed(2)}ms)`,
	);
}

await main();
