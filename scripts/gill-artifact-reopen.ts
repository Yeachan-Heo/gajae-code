/**
 * Count how often the model reopens a full artifact after Gill shaped a
 * tool result, using existing local session JSONL logs.
 *
 * Reads local files only; sends nothing anywhere. Defaults to
 * ~/.gjc/agent/sessions when no path arguments are given.
 *
 * Run: bun scripts/gill-artifact-reopen.ts [sessions-dir-or-file ...]
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

interface ShapedResult {
	line: number;
	reopenCalls: number;
}

interface SessionStats {
	shaped: number;
	reopenedResults: number;
	reopenCalls: number;
}

interface SessionAnalysis extends SessionStats {
	file: string;
}

function shapedArtifactIds(entry: Record<string, unknown>): string[] {
	const ids: string[] = [];
	const message = entry.message as Record<string, unknown> | undefined;
	if (!message) return ids;
	const details = message.details as { meta?: { shaping?: { kind?: unknown; artifactId?: unknown } } } | undefined;
	const shapingFromDetails = details?.meta?.shaping;
	const meta = message.meta as { shaping?: { kind?: unknown; artifactId?: unknown } } | undefined;
	for (const shaping of [shapingFromDetails, meta?.shaping]) {
		if (
			(shaping?.kind === "gill" || shaping?.kind === "spotlight") &&
			typeof shaping.artifactId === "string" &&
			shaping.artifactId.length > 0
		) {
			ids.push(shaping.artifactId);
		}
	}
	return ids;
}

function toolCallArguments(entry: Record<string, unknown>): string[] {
	const message = entry.message as { content?: unknown } | undefined;
	if (!message || !Array.isArray(message.content)) return [];
	const args: string[] = [];
	for (const block of message.content) {
		if (!block || typeof block !== "object") continue;
		const record = block as { type?: unknown; arguments?: unknown };
		if (record.type !== "toolCall") continue;
		try {
			args.push(typeof record.arguments === "string" ? record.arguments : JSON.stringify(record.arguments));
		} catch {
			args.push(String(record.arguments));
		}
	}
	return args;
}

/** Analyze one session's JSONL lines; pure so it can be tested without files. */
export function analyzeSessionLines(lines: readonly string[], file = "<memory>"): SessionAnalysis {
	const shaped = new Map<string, ShapedResult>();
	for (let index = 0; index < lines.length; index++) {
		const raw = lines[index]!.trim();
		if (!raw) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (entry.type !== "message") continue;
		for (const id of shapedArtifactIds(entry)) {
			if (!shaped.has(id)) shaped.set(id, { line: index, reopenCalls: 0 });
		}
		for (const args of toolCallArguments(entry)) {
			for (const [id, info] of shaped) {
				if (index <= info.line) continue;
				if (!args.includes(`artifact://${id}`)) continue;
				info.reopenCalls++;
			}
		}
	}
	let reopenedResults = 0;
	let reopenCalls = 0;
	for (const info of shaped.values()) {
		if (info.reopenCalls > 0) reopenedResults++;
		reopenCalls += info.reopenCalls;
	}
	return {
		file,
		shaped: shaped.size,
		reopenedResults,
		reopenCalls,
	};
}

async function collectJsonlFiles(targets: readonly string[]): Promise<string[]> {
	const files: string[] = [];
	const visit = async (target: string): Promise<void> => {
		let stat;
		try {
			stat = await fs.stat(target);
		} catch {
			return;
		}
		if (stat.isFile()) {
			if (target.endsWith(".jsonl")) files.push(target);
			return;
		}
		if (!stat.isDirectory()) return;
		let entries;
		try {
			entries = await fs.readdir(target, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			await visit(path.join(target, entry.name));
		}
	};
	for (const target of targets) await visit(target);
	return files.sort();
}

async function readLines(file: string): Promise<string[]> {
	const text = await Bun.file(file).text();
	return text.split("\n");
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const targets = args.length > 0 ? args : [path.join(os.homedir(), ".gjc", "agent", "sessions")];
	const files = await collectJsonlFiles(targets);
	const analyses: SessionAnalysis[] = [];
	for (const file of files) {
		analyses.push(analyzeSessionLines(await readLines(file), file));
	}
	let shaped = 0;
	let reopenedResults = 0;
	let reopenCalls = 0;
	for (const analysis of analyses) {
		shaped += analysis.shaped;
		reopenedResults += analysis.reopenedResults;
		reopenCalls += analysis.reopenCalls;
		if (analysis.shaped > 0) {
			console.log(
				`${analysis.file}: shaped=${analysis.shaped} reopened=${analysis.reopenedResults} reopenCalls=${analysis.reopenCalls}`,
			);
		}
	}
	const rate = shaped === 0 ? 0 : (reopenedResults / shaped) * 100;
	console.log(
		`TOTAL files=${files.length} shaped=${shaped} reopened=${reopenedResults} reopenCalls=${reopenCalls} reopenRate=${rate.toFixed(1)}%`,
	);
}

if (import.meta.main) await main();
