/**
 * Reproducible local Spotlight comparison on fixed sample logs.
 *
 * For each sample log and query it compares today's visible output with
 * BM25 using intent only and BM25 using explicit search terms. It reports
 * model-visible token counts and whether known relevant lines were kept.
 * The sample includes a Korean query over an English log and a relevant line
 * that shares no words with the query so failures stay visible.
 *
 * Run: bun scripts/spotlight-bench.ts
 * Local only: no network access and no telemetry.
 */
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import { Settings } from "../packages/coding-agent/src/config/settings";
import { SessionManager, createReadonlySessionManager } from "../packages/coding-agent/src/session/session-manager";
import { OutputSink } from "../packages/coding-agent/src/session/streaming-output";
import { Bm25SpotlightScorer } from "../packages/coding-agent/src/spotlight/bm25";
import { shapeSpotlightResult } from "../packages/coding-agent/src/spotlight/shape";
import type { SpotlightCallContext } from "../packages/coding-agent/src/spotlight/types";
import {
	formatOutputNotice,
	OutputMetaBuilder,
	resolveBashOutputSinkHeadBytes,
	resolveBashOutputSinkTailBytes,
	wrapToolWithMetaNotice,
} from "../packages/coding-agent/src/tools/output-meta";

interface QueryArm {
	readonly label: string;
	readonly intent: string;
	readonly searchTerms: string;
}

interface Row {
	readonly sample: string;
	readonly arm: string;
	readonly lines: number;
	readonly todayTokens: number;
	readonly afterTokens: number;
	readonly relevantKept: number;
	readonly relevantTotal: number;
	readonly shaped: boolean;
}

function textOf(result: AgentToolResult): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function makeContext(arm: QueryArm): SpotlightCallContext {
	return {
		task: "",
		recentTask: "",
		said: "",
		intent: arm.intent,
		searchTerms: arm.searchTerms,
		commands: [],
		source: "",
	};
}

function searchLines(): string[] {
	return Array.from({ length: 420 }, (_, i) => {
		if (i % 128 === 0) return `# src/file-${i / 128}.ts`;
		if (i === 60) return "*61|src/auth/session.ts:42: JWT token expired (401) during login";
		if (i === 200) return "*201|src/auth/token.ts:88: auth middleware rejected expired JWT";
		if (i === 300) return "*301|credential lapsed; user must re-authenticate after grace period";
		return ` ${String(i + 1).padStart(3, "0")}|result row noise padding padding padding padding ${i}`;
	});
}

function bashLines(): string[] {
	return Array.from({ length: 260 }, (_, i) => {
		if (i === 80) return "error: authentication token expired (401)";
		if (i === 130) return "login failed after JWT expired";
		if (i === 200) return "credential lapsed; user must re-authenticate after grace period";
		return `noise row ${i} padding padding padding padding padding`;
	});
}

async function searchTodayVisible(sourceText: string): Promise<string> {
	const settings = Settings.isolated();
	const manager = SessionManager.inMemory();
	const tool = {
		name: "search",
		description: "",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: sourceText }] }),
	} as unknown as AgentTool;
	const context = {
		settings,
		sessionManager: createReadonlySessionManager(manager),
	} as unknown as AgentToolContext;
	const result = await wrapToolWithMetaNotice(tool).execute("bench", {}, undefined, undefined, context);
	return textOf(result);
}

async function bashTodayVisible(sourceText: string): Promise<{ text: string; truncated: boolean }> {
	const settings = Settings.isolated();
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

async function measure(
	sample: string,
	lines: readonly string[],
	sourceText: string,
	baselineText: string,
	baselineTruncated: boolean,
	toolKind: "bash" | "search",
	arm: QueryArm,
	relevantLines: readonly string[],
): Promise<Row> {
	const scorer = new Bm25SpotlightScorer();
	const shaped = await shapeSpotlightResult({
		text: sourceText,
		baselineText,
		baselineTruncated,
		toolKind,
		context: makeContext(arm),
		scorer,
		minBytes: toolKind === "search" ? 2_600 : 3_900,
		artifact: { save: async () => `bench-${toolKind}-artifact` },
	});
	const visible = shaped ? shaped.text : baselineText;
	const afterTokens = shaped ? shaped.meta.tokensAfter : estimateTextTokensHeuristic(baselineText);
	return {
		sample,
		arm: arm.label,
		lines: lines.length,
		todayTokens: estimateTextTokensHeuristic(baselineText),
		afterTokens,
		relevantKept: relevantLines.filter(line => visible.includes(line)).length,
		relevantTotal: relevantLines.length,
		shaped: shaped !== null,
	};
}

async function main(): Promise<void> {
	const search = searchLines();
	const bash = bashLines();
	const searchSource = `<untrusted-content>\n${search.join("\n")}\n</untrusted-content>`;
	const bashSource = `${bash.join("\n")}\n`;
	const searchToday = await searchTodayVisible(searchSource);
	const bashBaseline = await bashTodayVisible(bashSource);

	const authLines = [
		`*61|src/auth/session.ts:42: JWT token expired (401) during login`,
		`*201|src/auth/token.ts:88: auth middleware rejected expired JWT`,
	];
	const noOverlapSearch = [`*301|credential lapsed; user must re-authenticate after grace period`];
	const bashRelevant = ["error: authentication token expired (401)", "login failed after JWT expired"];
	const bashNoOverlap = ["credential lapsed; user must re-authenticate after grace period"];

	const rows: Row[] = [];
	for (const arm of [
		{ label: "intent only (Korean)", intent: "로그인 실패 원인", searchTerms: "" },
		{ label: "intent + search terms (Korean intent)", intent: "로그인 실패 원인", searchTerms: "login auth JWT expired 401" },
		{ label: "intent only (English)", intent: "Find why login fails", searchTerms: "" },
	]) {
		rows.push(
			await measure("search auth log", search, searchSource, searchToday, searchToday !== searchSource, "search", arm, authLines),
		);
		rows.push(
			await measure("bash auth log", bash, bashSource, bashBaseline.text, bashBaseline.truncated, "bash", arm, bashRelevant),
		);
	}
	const searchTermsArm = { label: "intent + search terms (Korean intent)", intent: "로그인 실패 원인", searchTerms: "login auth JWT expired 401" };
	rows.push(
		await measure(
			"search auth log",
			search,
			searchSource,
			searchToday,
			searchToday !== searchSource,
			"search",
			searchTermsArm,
			noOverlapSearch,
		),
	);
	rows.push(
		await measure(
			"bash auth log",
			bash,
			bashSource,
			bashBaseline.text,
			bashBaseline.truncated,
			"bash",
			searchTermsArm,
			bashNoOverlap,
		),
	);

	console.log("| Sample | Query | Lines | Today tokens | After tokens | Delta % | Relevant kept (after) | Shaped |");
	console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |");
	for (const row of rows) {
		const delta = row.todayTokens === 0 ? 0 : ((row.afterTokens - row.todayTokens) / row.todayTokens) * 100;
		console.log(
			`| ${row.sample} | ${row.arm} | ${row.lines} | ${row.todayTokens} | ${row.afterTokens} | ${delta.toFixed(1)}% | ${row.relevantKept}/${row.relevantTotal} | ${row.shaped ? "yes" : "no"} |`,
		);
	}
}

await main();
