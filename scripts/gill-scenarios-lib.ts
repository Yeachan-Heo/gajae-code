/**
 * Shared loader/materializer for the fixed Gill verification scenarios in
 * scripts/gill-scenarios/. Used by replay and live comparison runners so
 * both read the same starting state, prompts, checks, and replay samples.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface LineMarkSpec {
	start: number;
	step: number;
	count: number;
	template: string;
}

export interface LineSpec {
	kind: "lines";
	count: number;
	template: string;
	overrides?: Record<string, string>;
	marks?: LineMarkSpec[];
}

export type FileContentSpec = string | LineSpec;

export interface GeneratedFileSpec {
	directoryPattern: string;
	filename: string;
	start: number;
	count: number;
	contentTemplate: string;
}

export interface ScenarioCheck {
	kind:
		| "command"
		| "answerContainsAllGroups"
		| "answerNotContains"
		| "answerContainsOrderedRecords"
		| "fileContains";
	command?: string;
	groups?: string[][];
	values?: string[];
	caseInsensitive?: boolean;
	path?: string;
	text?: string;
	/** Substring used to select ordered records from `path` (blank selects every non-empty line). */
	contains?: string;
	/** Explicit ordered records; when absent, records are selected from `path` by `contains`. */
	records?: string[];
}

export interface ScenarioReplay {
	toolKind: "bash" | "search" | "find" | "ast_grep";
	output: { kind: "file"; path: string } | { kind: "rawText"; text: string } | LineSpec;
	intent: string;
	searchTerms: string;
	task?: string;
	recentTask?: string;
	knownRelevantLines?: string[];
	relevantPatterns?: string[];
	knownErrorLines: string[];
}

export interface Scenario {
	id: number;
	slug: string;
	title: string;
	startingState: {
		files: Record<string, FileContentSpec>;
		generatedFiles?: GeneratedFileSpec[];
	};
	prompts: string[];
	checks: ScenarioCheck[];
	replay: ScenarioReplay;
}

const SCENARIO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "gill-scenarios");

export async function loadScenarios(dir = SCENARIO_DIR): Promise<Scenario[]> {
	const entries = await fs.readdir(dir);
	const scenarios: Scenario[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const text = await Bun.file(path.join(dir, entry)).text();
		scenarios.push(JSON.parse(text) as Scenario);
	}
	return scenarios.sort((a, b) => a.id - b.id);
}

function renderTemplate(template: string, values: Record<string, string | number>): string {
	let result = template;
	for (const [key, value] of Object.entries(values)) result = result.replaceAll(`{{${key}}}`, String(value));
	return result;
}

export function materializeLines(spec: LineSpec): string[] {
	const lines = Array.from({ length: spec.count }, (_, index) =>
		renderTemplate(spec.template, { n: index + 1, index }),
	);
	for (const mark of spec.marks ?? []) {
		for (let k = 0; k < mark.count; k++) {
			const lineNumber = mark.start + k * mark.step;
			if (lineNumber < 1 || lineNumber > spec.count) continue;
			lines[lineNumber - 1] = renderTemplate(mark.template, {
				n: lineNumber,
				index: lineNumber - 1,
				k,
			});
		}
	}
	for (const [key, value] of Object.entries(spec.overrides ?? {})) {
		const lineNumber = Number(key);
		if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > spec.count) continue;
		lines[lineNumber - 1] = renderTemplate(value, { n: lineNumber, index: lineNumber - 1 });
	}
	return lines;
}

export function materializeFileLines(content: FileContentSpec): string[] {
	if (typeof content === "string") {
		const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
		return trimmed.length === 0 ? [] : trimmed.split("\n");
	}
	return materializeLines(content);
}

export function materializeFileText(content: FileContentSpec): string {
	if (typeof content === "string") return content;
	const lines = materializeLines(content);
	return `${lines.join("\n")}\n`;
}

export function replayOutputLines(scenario: Scenario): string[] {
	const output = scenario.replay.output;
	if (output.kind === "file") {
		const content = scenario.startingState.files[output.path];
		if (content === undefined) throw new Error(`${scenario.slug}: missing replay output file ${output.path}`);
		return materializeFileLines(content);
	}
	if (output.kind === "rawText") {
		const trimmed = output.text.endsWith("\n") ? output.text.slice(0, -1) : output.text;
		return trimmed.length === 0 ? [] : trimmed.split("\n");
	}
	return materializeLines(output);
}

export async function materializeStartingState(scenario: Scenario, rootDir: string): Promise<void> {
	for (const [relativePath, content] of Object.entries(scenario.startingState.files)) {
		const target = path.join(rootDir, relativePath);
		await fs.mkdir(path.dirname(target), { recursive: true });
		await Bun.write(target, materializeFileText(content));
	}
	for (const generated of scenario.startingState.generatedFiles ?? []) {
		for (let i = 0; i < generated.count; i++) {
			const n = generated.start + i;
			const directory = path.join(rootDir, renderTemplate(generated.directoryPattern, { n, index: i }));
			await fs.mkdir(directory, { recursive: true });
			await Bun.write(
				path.join(directory, generated.filename),
				renderTemplate(generated.contentTemplate, { n, index: i }),
			);
		}
	}
}
