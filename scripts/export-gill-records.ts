/**
 * Export local Gill records from GJC session JSONL files.
 *
 * Reads local files only and sends nothing anywhere. Each record includes the
 * pipeline stage, reason, tokens before/after, follow-up reads, model request
 * counts and the session's actual assistant-message cost when available.
 *
 * Run:
 *   bun scripts/export-gill-records.ts <session.jsonl-or-dir ...> [--out records.json]
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

interface ToolCallInfo {
	readonly toolName?: string;
	readonly argsText: string;
	readonly entryIndex: number;
}

interface PendingRecord {
	readonly record: ExportRecord;
	readonly entryIndex: number;
	readonly ordinaryTargets: readonly string[];
	readonly artifactTargets: readonly string[];
}

export interface ExportRecord {
	readonly scenario?: number;
	readonly arm?: string;
	readonly runIndex?: number;
	readonly toolName: string;
	readonly stage: string;
	readonly reason: string;
	readonly outcome: string;
	readonly tokensBefore: number | null;
	readonly tokensAfter: number | null;
	readonly followUpReads: number;
	readonly artifactReopens: number;
	readonly decisionModelRequests: number;
	readonly mainModelRequests: number;
	readonly modelRequests: number;
	readonly actualCostUsd: number | null;
	readonly costAvailable: boolean;
}

export interface SessionExport {
	readonly session: string;
	readonly mainModelRequests: number;
	readonly decisionModelRequests: number;
	readonly modelRequests: number;
	readonly actualCostUsd: number | null;
	readonly costAvailable: boolean;
	readonly records: ExportRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function textOfArguments(block: Record<string, unknown>): string {
	const value = block.arguments;
	if (typeof value === "string") return value;
	if (value === undefined) return "";
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function pathFromArguments(argsText: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(argsText);
		if (!isRecord(parsed)) return undefined;
		for (const key of ["path", "file_path", "filePath"]) {
			if (typeof parsed[key] === "string" && parsed[key].length > 0) return parsed[key];
		}
	} catch {
		// Non-JSON arguments are still searchable as text.
	}
	const match = /\b(?:path|file_path)=([^\s]+)/.exec(argsText);
	return match?.[1];
}

function targetsFor(
	message: Record<string, unknown>,
	meta: Record<string, unknown>,
	argsText: string,
): { ordinaryTargets: string[]; artifactTargets: string[] } {
	const ordinaryTargets = new Set<string>();
	const artifactTargets = new Set<string>();
	const details = isRecord(message.details) ? message.details : undefined;
	const detailsMeta = details && isRecord(details.meta) ? details.meta : undefined;
	const messageMeta = isRecord(message.meta) ? message.meta : undefined;
	const shaping = isRecord(detailsMeta?.shaping)
		? detailsMeta.shaping
		: isRecord(messageMeta?.shaping)
			? messageMeta.shaping
			: undefined;
	const artifacts = [
		meta.artifactId,
		shaping?.artifactId,
		isRecord(meta.exhaustive) ? meta.exhaustive.artifactId : undefined,
	];
	for (const artifact of artifacts) {
		if (typeof artifact === "string" && artifact.length > 0) artifactTargets.add(`artifact://${artifact}`);
	}
	const addOrdinary = (target: unknown) => {
		if (typeof target !== "string" || target.length === 0) return;
		if (target.startsWith("artifact://")) artifactTargets.add(target);
		else ordinaryTargets.add(target);
	};
	if (details) {
		addOrdinary(details.resolvedPath);
		const source = details.source;
		if (isRecord(source)) addOrdinary(source.value);
	}
	addOrdinary(pathFromArguments(argsText));
	return { ordinaryTargets: [...ordinaryTargets], artifactTargets: [...artifactTargets] };
}

export function extractSessionRecords(
	lines: readonly string[],
	options: { readonly session?: string; readonly scenario?: number; readonly arm?: string; readonly runIndex?: number } = {},
): SessionExport {
	const pendingCalls = new Map<string, ToolCallInfo>();
	const readCalls: ToolCallInfo[] = [];
	const pendingRecords: PendingRecord[] = [];
	let mainModelRequests = 0;
	let costedAssistantMessages = 0;
	let costTotal = 0;
	let entryIndex = 0;

	for (const raw of lines) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		entryIndex++;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isRecord(parsed) || parsed.type !== "message" || !isRecord(parsed.message)) continue;
		const message = parsed.message;
		const role = message.role;
		if (role === "assistant") {
			mainModelRequests++;
			const usage = isRecord(message.usage) ? message.usage : undefined;
			const cost = isRecord(usage?.cost) ? usage.cost : undefined;
			const total = finiteOrNull(cost?.total);
			if (total !== null) {
				costTotal += total;
				costedAssistantMessages++;
			}
			const content = Array.isArray(message.content) ? message.content : [];
			for (const block of content) {
				if (!isRecord(block) || block.type !== "toolCall") continue;
				const argsText = textOfArguments(block);
				const info: ToolCallInfo = {
					...(typeof block.name === "string" ? { toolName: block.name } : {}),
					argsText,
					entryIndex,
				};
				if (typeof block.id === "string") pendingCalls.set(block.id, info);
				if (info.toolName === "read") readCalls.push(info);
			}
			continue;
		}
		if (role !== "toolResult" && role !== "bashExecution") continue;
		const details = isRecord(message.details) ? message.details : undefined;
		const detailsMeta = details && isRecord(details.meta) ? details.meta : undefined;
		const messageMeta = isRecord(message.meta) ? message.meta : undefined;
		const gill = isRecord(detailsMeta?.gill)
			? detailsMeta.gill
			: isRecord(detailsMeta?.spotlight)
				? detailsMeta.spotlight
				: isRecord(messageMeta?.gill)
					? messageMeta.gill
					: isRecord(messageMeta?.spotlight)
						? messageMeta.spotlight
						: undefined;
		if (!gill) continue;
		const callId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		const call = callId ? pendingCalls.get(callId) : undefined;
		const toolName =
			(typeof message.toolName === "string" && message.toolName.length > 0 ? message.toolName : undefined) ??
			call?.toolName ??
			"tool";
		const fallback = isRecord(gill.decisionFallback) ? gill.decisionFallback : undefined;
		const decisionRequests = positiveNumber(fallback?.requests);
		const stage =
			typeof gill.stage === "string"
				? gill.stage
				: gill.enabled === false
					? "disabled"
					: isRecord(gill.preview)
						? "preview"
						: isRecord(gill.exhaustive)
							? "exhaustive"
							: "shaping";
		const reason =
			typeof gill.reason === "string"
				? gill.reason
				: typeof gill.outcome === "string"
					? gill.outcome
					: "unknown";
		const record: ExportRecord = {
			...(options.scenario === undefined ? {} : { scenario: options.scenario }),
			...(options.arm === undefined ? {} : { arm: options.arm }),
			...(options.runIndex === undefined ? {} : { runIndex: options.runIndex }),
			toolName,
			stage,
			reason,
			outcome: typeof gill.outcome === "string" ? gill.outcome : "unknown",
			tokensBefore: finiteOrNull(gill.tokensBefore),
			tokensAfter: finiteOrNull(gill.tokensAfter),
			followUpReads: 0,
			artifactReopens: 0,
			decisionModelRequests: decisionRequests,
			mainModelRequests: 0,
			modelRequests: 0,
			actualCostUsd: null,
			costAvailable: false,
		};
		pendingRecords.push({
			record,
			entryIndex,
			...targetsFor(message, gill, call?.argsText ?? ""),
		});
	}

	let decisionModelRequests = 0;
	const costAvailable = mainModelRequests > 0 && costedAssistantMessages === mainModelRequests;
	const records: ExportRecord[] = [];
	for (const pending of pendingRecords) {
		let followUpReads = 0;
		let artifactReopens = 0;
		for (const call of readCalls) {
			if (call.entryIndex <= pending.entryIndex) continue;
			if (pending.artifactTargets.some(target => call.argsText.includes(target))) {
				artifactReopens++;
				continue;
			}
			if (pending.ordinaryTargets.length === 0) continue;
			if (pending.ordinaryTargets.some(target => call.argsText.includes(target))) followUpReads++;
		}
		decisionModelRequests += pending.record.decisionModelRequests;
		records.push({
			...pending.record,
			followUpReads,
			artifactReopens,
			mainModelRequests,
			modelRequests: mainModelRequests + decisionModelRequests,
			actualCostUsd: costAvailable ? costTotal : null,
			costAvailable,
		});
	}
	// Fill modelRequests after the decision count is fully known.
	const finalRecords = records.map(record => ({
		...record,
		modelRequests: mainModelRequests + decisionModelRequests,
	}));
	return {
		session: options.session ?? "session-1",
		mainModelRequests,
		decisionModelRequests,
		modelRequests: mainModelRequests + decisionModelRequests,
		actualCostUsd: costAvailable ? costTotal : null,
		costAvailable,
		records: finalRecords,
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
		for (const entry of entries) await visit(path.join(target, entry.name));
	};
	for (const target of targets) await visit(target);
	return files.sort();
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	let outPath: string | undefined;
	const targets: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--out") {
			const value = args[++i];
			if (!value) throw new Error("--out requires a path");
			outPath = value;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			console.log("Usage: bun scripts/export-gill-records.ts <session.jsonl-or-dir ...> [--out records.json]");
			return;
		}
		targets.push(arg);
	}
	if (targets.length === 0) throw new Error("Provide at least one session JSONL file or directory");
	const files = await collectJsonlFiles(targets);
	const sessions: SessionExport[] = [];
	for (let index = 0; index < files.length; index++) {
		const text = await Bun.file(files[index]!).text();
		sessions.push(extractSessionRecords(text.split("\n"), { session: `session-${index + 1}` }));
	}
	const output = `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`;
	if (outPath) await Bun.write(outPath, output);
	else process.stdout.write(output);
}

if (import.meta.main) await main();
