/**
 * Bounded log previews for the read tool's first plain `.log` read.
 *
 * The exact preview collapses runs of >=8 identical lines or templates whose
 * changing decimal equals the 1-based line number. Its representation is
 * decoded and compared byte-for-byte with the already-authorized/masked source
 * bytes before the caller may use it. The experimental lossy preview is
 * separate and never decodes to the original bytes.
 */

export const GILL_LOG_PREVIEW_MAX_BYTES = 512 * 1024;
export const GILL_LOG_PREVIEW_MAX_LINES = 10_000;
export const GILL_LOG_PREVIEW_MAX_RECORDS = 120;
export const GILL_LOG_PREVIEW_MIN_RUN = 8;
export const GILL_LOSSY_PREVIEW_MAX_SELECTED_LINES = 48;
export const GILL_EXACT_PREVIEW_NOTICE =
	"[Gill exact preview] All source lines are represented. Exception rows are verbatim. Use a range only for evidence not recoverable here.";

const UTF8 = new TextDecoder("utf-8", { fatal: true });

export interface ExactLogPreview {
	readonly kind: "exact";
	readonly text: string;
	readonly inputBytes: number;
	readonly outputBytes: number;
	readonly inputLines: number;
	readonly outputRecords: number;
	readonly collapsedRuns: number;
}

export interface LossyLogPreview {
	readonly kind: "lossy";
	readonly text: string;
	readonly inputBytes: number;
	readonly outputBytes: number;
	readonly inputLines: number;
	readonly outputRecords: number;
	readonly selectedLines: number;
	readonly collapsedRuns: 0;
}

export type LogPreview = ExactLogPreview | LossyLogPreview;

export type ExactLogPreviewFailureReason =
	| "empty"
	| "bytes-limit"
	| "invalid-utf8"
	| "lines-limit"
	| "records-limit"
	| "decode-mismatch"
	| "not-shorter";
export type LossyLogPreviewFailureReason = Exclude<ExactLogPreviewFailureReason, "decode-mismatch">;
export type LogPreviewFailureReason = ExactLogPreviewFailureReason | LossyLogPreviewFailureReason;

export type ExactLogPreviewBuildResult =
	| { readonly ok: true; readonly preview: LogPreview }
	| { readonly ok: false; readonly reason: ExactLogPreviewFailureReason };
export type LossyLogPreviewBuildResult =
	| { readonly ok: true; readonly preview: LogPreview }
	| { readonly ok: false; readonly reason: LossyLogPreviewFailureReason };
export type LogPreviewBuildResult = ExactLogPreviewBuildResult | LossyLogPreviewBuildResult;

export interface BuildExactLogPreviewOptions {
	readonly numbered?: boolean;
	/** Today's visible model output bytes; preview must be strictly shorter. */
	readonly baselineBytes?: number;
	readonly maxBytes?: number;
	readonly maxLines?: number;
	readonly maxRecords?: number;
}

export interface BuildLossyLogPreviewOptions extends BuildExactLogPreviewOptions {
	readonly readPath: string;
}

function splitLinesPreservingTrailing(text: string): { lines: string[]; trailingNewline: boolean } {
	if (text.length === 0) return { lines: [], trailingNewline: false };
	const trailingNewline = text.endsWith("\n");
	const raw = text.split("\n");
	if (trailingNewline) raw.pop();
	return { lines: raw, trailingNewline };
}

function chooseMarkerPrefix(lines: readonly string[]): string {
	for (let i = 0; i < 1_000; i++) {
		const prefix = `[log-preview ~${i}]`;
		if (!lines.some(line => line.startsWith(prefix))) return prefix;
	}
	// Extremely defensive: choose a prefix longer than any source line prefix.
	const base = "[log-preview ~long]";
	let prefix = base;
	for (let i = 0; lines.some(line => line.startsWith(prefix)); i++) prefix = `${base}${i}`;
	return prefix;
}

function chooseLineToken(text: string): string {
	let token = "{{line}}";
	let suffix = 0;
	while (text.includes(token)) {
		suffix++;
		token = `{{line~${suffix}}}`;
	}
	return token;
}

interface LineNumberedRun {
	readonly end: number;
	readonly template: string;
}

function splitNumericParts(line: string): string[] {
	return line.split(/(\d+)/);
}

/**
 * Find a consecutive run whose changing decimal slots equal the 1-based line
 * number. Constant digits stay literal even when one line happens to equal
 * that constant (for example status=200 on line 200).
 */
function findLineNumberedRun(lines: readonly string[], start: number, token: string): LineNumberedRun | null {
	if (start + 1 >= lines.length) return null;
	const first = splitNumericParts(lines[start]!);
	const second = splitNumericParts(lines[start + 1]!);
	if (first.length !== second.length || first.length < 3) return null;
	const slotCount = (first.length - 1) / 2;
	const placeholder = Array.from<boolean>({ length: slotCount }).fill(false);
	const literal = Array.from<string>({ length: slotCount }).fill("");
	let hasPlaceholder = false;
	for (let slot = 0; slot < slotCount; slot++) {
		const firstValue = first[slot * 2 + 1]!;
		const secondValue = second[slot * 2 + 1]!;
		if (firstValue === secondValue) {
			literal[slot] = firstValue;
			continue;
		}
		if (firstValue !== String(start + 1) || secondValue !== String(start + 2)) return null;
		placeholder[slot] = true;
		hasPlaceholder = true;
	}
	if (!hasPlaceholder) return null;
	let end = start + 2;
	while (end < lines.length) {
		const parts = splitNumericParts(lines[end]!);
		if (parts.length !== first.length) break;
		let ok = true;
		for (let skeletonIndex = 0; skeletonIndex < first.length; skeletonIndex += 2) {
			if (parts[skeletonIndex] !== first[skeletonIndex]) {
				ok = false;
				break;
			}
		}
		if (!ok) break;
		const lineNumber = String(end + 1);
		for (let slot = 0; slot < slotCount; slot++) {
			const value = parts[slot * 2 + 1]!;
			if (placeholder[slot] ? value !== lineNumber : value !== literal[slot]!) {
				ok = false;
				break;
			}
		}
		if (!ok) break;
		end++;
	}
	if (end - start < GILL_LOG_PREVIEW_MIN_RUN) return null;
	const templateParts: string[] = [];
	for (let index = 0; index < first.length; index++) {
		if (index % 2 === 0) templateParts.push(first[index]!);
		else templateParts.push(placeholder[(index - 1) / 2] ? token : literal[(index - 1) / 2]!);
	}
	return { end, template: templateParts.join("") };
}

function encodeLogLine(line: string, numbered: boolean, lineNumber: number): string {
	return numbered ? `${lineNumber}|${line}` : line;
}

function markerFor(
	prefix: string,
	kind: "identical" | "line-numbered",
	start: number,
	end: number,
	count: number,
	template: string,
	token?: string,
): string {
	if (kind === "identical") {
		return `${prefix} identical start=${start} end=${end} count=${count} template=${JSON.stringify(template)}`;
	}
	return `${prefix} line-numbered start=${start} end=${end} count=${count} token=${JSON.stringify(token ?? "")} template=${JSON.stringify(template)}`;
}

/** Decode an exact preview back to bytes; returns null when the representation is malformed. */
export function decodeExactLogPreview(text: string): Buffer | null {
	const lines = text.split("\n");
	const header = lines[0];
	if (!header) return null;
	const headerMatch =
		/^\[log-preview v1 lines=(\d+) records=(\d+) trailing_newline=(yes|no) numbered=(yes|no) marker=("(?:\\.|[^"\\])*")\]$/.exec(
			header,
		);
	if (!headerMatch) return null;
	const expectedTotal = Number.parseInt(headerMatch[1]!, 10);
	const expectedRecords = Number.parseInt(headerMatch[2]!, 10);
	const trailingNewline = headerMatch[3] === "yes";
	const numbered = headerMatch[4] === "yes";
	let marker: string;
	try {
		const parsed: unknown = JSON.parse(headerMatch[5]!);
		if (typeof parsed !== "string" || parsed.length === 0) return null;
		marker = parsed;
	} catch {
		return null;
	}
	const reconstructed: string[] = [];
	let expectedLine = 1;
	let bodyRecords = 0;
	for (let index = 1; index < lines.length; index++) {
		const line = lines[index]!;
		if (line.startsWith(`${marker} `)) {
			const body = line.slice(marker.length + 1);
			const identical = /^identical start=(\d+) end=(\d+) count=(\d+) template=(.*)$/s.exec(body);
			const numberedMatch = identical
				? null
				: /^line-numbered start=(\d+) end=(\d+) count=(\d+) token=("(?:\\.|[^"\\])*") template=(.*)$/s.exec(body);
			if (!identical && !numberedMatch) return null;
			const start = Number.parseInt((identical ?? numberedMatch)![1]!, 10);
			const end = Number.parseInt((identical ?? numberedMatch)![2]!, 10);
			const count = Number.parseInt((identical ?? numberedMatch)![3]!, 10);
			if (start !== expectedLine || count !== end - start + 1 || count < 1) return null;
			if (identical) {
				let template: string;
				try {
					const parsed: unknown = JSON.parse(identical[4]!);
					if (typeof parsed !== "string") return null;
					template = parsed;
				} catch {
					return null;
				}
				for (let i = 0; i < count; i++) reconstructed.push(template);
			} else {
				let token: string;
				let template: string;
				try {
					const parsedToken: unknown = JSON.parse(numberedMatch![4]!);
					const parsedTemplate: unknown = JSON.parse(numberedMatch![5]!);
					if (typeof parsedToken !== "string" || typeof parsedTemplate !== "string") return null;
					token = parsedToken;
					template = parsedTemplate;
				} catch {
					return null;
				}
				for (let i = 0; i < count; i++) {
					reconstructed.push(template.replaceAll(token, String(start + i)));
				}
			}
			expectedLine = end + 1;
			bodyRecords++;
			continue;
		}
		if (numbered) {
			const numberedLine = /^(\d+)\|(.*)$/s.exec(line);
			if (!numberedLine) return null;
			const number = Number.parseInt(numberedLine[1]!, 10);
			if (number !== expectedLine) return null;
			reconstructed.push(numberedLine[2]!);
		} else {
			reconstructed.push(line);
		}
		expectedLine++;
		bodyRecords++;
	}
	if (expectedLine - 1 !== expectedTotal || bodyRecords !== expectedRecords) return null;
	const joined = reconstructed.join("\n") + (trailingNewline ? "\n" : "");
	return Buffer.from(joined, "utf-8");
}

export function buildExactLogPreview(
	source: Uint8Array,
	options: BuildExactLogPreviewOptions = {},
): ExactLogPreviewBuildResult {
	const maxBytes = options.maxBytes ?? GILL_LOG_PREVIEW_MAX_BYTES;
	const maxLines = options.maxLines ?? GILL_LOG_PREVIEW_MAX_LINES;
	const maxRecords = options.maxRecords ?? GILL_LOG_PREVIEW_MAX_RECORDS;
	if (source.byteLength === 0) return { ok: false, reason: "empty" };
	if (source.byteLength > maxBytes) return { ok: false, reason: "bytes-limit" };

	let text: string;
	try {
		text = UTF8.decode(source);
	} catch {
		return { ok: false, reason: "invalid-utf8" };
	}
	const { lines, trailingNewline } = splitLinesPreservingTrailing(text);
	if (lines.length === 0) return { ok: false, reason: "empty" };
	if (lines.length > maxLines) return { ok: false, reason: "lines-limit" };

	const numbered = options.numbered === true;
	const marker = chooseMarkerPrefix(lines);
	const token = chooseLineToken(text);
	const records: string[] = [];
	let collapsedRuns = 0;

	const emitIdentical = (start: number, count: number): void => {
		const line = lines[start]!;
		records.push(markerFor(marker, "identical", start + 1, start + count, count, line));
		collapsedRuns++;
	};
	const emitLineNumbered = (start: number, count: number, template: string): void => {
		records.push(markerFor(marker, "line-numbered", start + 1, start + count, count, template, token));
		collapsedRuns++;
	};

	let i = 0;
	while (i < lines.length) {
		let identicalEnd = i + 1;
		while (identicalEnd < lines.length && lines[identicalEnd] === lines[i]) identicalEnd++;
		const identicalCount = identicalEnd - i;
		if (identicalCount >= GILL_LOG_PREVIEW_MIN_RUN) {
			emitIdentical(i, identicalCount);
			i = identicalEnd;
			continue;
		}

		const numberedRun = findLineNumberedRun(lines, i, token);
		if (numberedRun) {
			emitLineNumbered(i, numberedRun.end - i, numberedRun.template);
			i = numberedRun.end;
			continue;
		}

		records.push(encodeLogLine(lines[i]!, numbered, i + 1));
		i++;
	}

	if (records.length > maxRecords) return { ok: false, reason: "records-limit" };
	const header = `[log-preview v1 lines=${lines.length} records=${records.length} trailing_newline=${trailingNewline ? "yes" : "no"} numbered=${numbered ? "yes" : "no"} marker=${JSON.stringify(marker)}]`;
	const previewText = [header, ...records].join("\n");
	const decoded = decodeExactLogPreview(previewText);
	if (!decoded?.equals(Buffer.from(source))) return { ok: false, reason: "decode-mismatch" };
	const outputBytes = Buffer.byteLength(previewText, "utf-8");
	if (options.baselineBytes !== undefined && outputBytes >= options.baselineBytes) {
		return { ok: false, reason: "not-shorter" };
	}
	return {
		ok: true,
		preview: {
			kind: "exact",
			text: previewText,
			inputBytes: source.byteLength,
			outputBytes,
			inputLines: lines.length,
			outputRecords: records.length,
			collapsedRuns,
		},
	};
}

const LOSSY_ALERT_PATTERN =
	/\b(?:error|warn(?:ing)?|fatal|exception|panic|timeout|denied|refused|fail(?:ed|ure)?|traceback|assert(?:ion)?\s+failed)\b|status\s*[:=]\s*[45]\d\d|exit\s+(?:code|status)\s*[:=]\s*-?[1-9]\d*/i;

/** Digit/hex/UUID-normalized template used by log previews and exception detection. */
export function normalizedLogTemplate(line: string): string {
	return line
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "{{uuid}}")
		.replace(/\b[0-9a-f]{12,}\b/gi, "{{hex}}")
		.replace(/\d+(?:\.\d+)?/g, "{{n}}");
}

function latencyValue(line: string): number | undefined {
	const match = /(?:latency|duration|elapsed|took)[=: ](\d+(?:\.\d+)?)(ms|s)?/i.exec(line);
	if (!match) return undefined;
	const value = Number.parseFloat(match[1]!);
	if (!Number.isFinite(value)) return undefined;
	return match[2] === "s" ? value * 1000 : value;
}

export function buildLossyLogPreview(
	source: Uint8Array,
	options: BuildLossyLogPreviewOptions,
): LossyLogPreviewBuildResult {
	const maxBytes = options.maxBytes ?? GILL_LOG_PREVIEW_MAX_BYTES;
	const maxLines = options.maxLines ?? GILL_LOG_PREVIEW_MAX_LINES;
	const maxRecords = options.maxRecords ?? GILL_LOG_PREVIEW_MAX_RECORDS;
	if (source.byteLength === 0) return { ok: false, reason: "empty" };
	if (source.byteLength > maxBytes) return { ok: false, reason: "bytes-limit" };
	let text: string;
	try {
		text = UTF8.decode(source);
	} catch {
		return { ok: false, reason: "invalid-utf8" };
	}
	const { lines } = splitLinesPreservingTrailing(text);
	if (lines.length === 0) return { ok: false, reason: "empty" };
	if (lines.length > maxLines) return { ok: false, reason: "lines-limit" };

	const templates = lines.map(normalizedLogTemplate);
	const templateCounts = new Map<string, number>();
	const firstByTemplate = new Map<string, number>();
	const minLatency = new Map<string, { index: number; value: number }>();
	const maxLatency = new Map<string, { index: number; value: number }>();
	for (let i = 0; i < lines.length; i++) {
		const template = templates[i]!;
		templateCounts.set(template, (templateCounts.get(template) ?? 0) + 1);
		if (!firstByTemplate.has(template)) firstByTemplate.set(template, i);
		const latency = latencyValue(lines[i]!);
		if (latency === undefined) continue;
		const currentMin = minLatency.get(template);
		if (!currentMin || latency < currentMin.value) minLatency.set(template, { index: i, value: latency });
		const currentMax = maxLatency.get(template);
		if (!currentMax || latency > currentMax.value) maxLatency.set(template, { index: i, value: latency });
	}

	const firstLast = new Set<number>();
	for (let i = 0; i < Math.min(2, lines.length); i++) firstLast.add(i);
	for (let i = Math.max(0, lines.length - 2); i < lines.length; i++) firstLast.add(i);
	const alertCandidates = new Set<number>();
	for (let i = 0; i < lines.length; i++) {
		if (!LOSSY_ALERT_PATTERN.test(lines[i]!)) continue;
		for (const index of [i - 1, i, i + 1]) {
			if (index >= 0 && index < lines.length) alertCandidates.add(index);
		}
	}

	const rare: number[] = [];
	for (const [template, count] of templateCounts) {
		if (count <= 3) rare.push(firstByTemplate.get(template)!);
	}
	rare.sort((a, b) => a - b);
	const extremes = new Set<number>();
	for (const map of [minLatency, maxLatency]) {
		for (const { index } of map.values()) extremes.add(index);
	}

	const selected = new Set<number>();
	const priorityGroups = [
		[...firstLast].sort((a, b) => a - b),
		[...extremes].sort((a, b) => a - b),
		[...alertCandidates].sort((a, b) => a - b),
		rare,
	];
	for (const group of priorityGroups) {
		for (const index of group) {
			if (selected.size >= GILL_LOSSY_PREVIEW_MAX_SELECTED_LINES) break;
			selected.add(index);
		}
		if (selected.size >= GILL_LOSSY_PREVIEW_MAX_SELECTED_LINES) break;
	}

	const selectedIndexes = [...selected].sort((a, b) => a - b);
	const records: string[] = [];
	const pushGap = (start: number, end: number) => {
		records.push(`[lossy preview: lines ${start}-${end} omitted]`);
	};
	let cursor = 0;
	for (const index of selectedIndexes) {
		if (index > cursor) pushGap(cursor + 1, index);
		records.push(encodeLogLine(lines[index]!, options.numbered === true, index + 1));
		cursor = index + 1;
	}
	if (cursor < lines.length) pushGap(cursor + 1, lines.length);
	if (records.length > maxRecords) return { ok: false, reason: "records-limit" };
	const header = `[lossy log preview v1 lines=${lines.length} records=${records.length} selected=${selectedIndexes.length} numbered=${options.numbered ? "yes" : "no"}]`;
	const footer = `[Lossy preview: original file is unchanged; re-read ${options.readPath}:1-${lines.length} or ${options.readPath}:raw for exact bytes]`;
	const previewText = [header, ...records, footer].join("\n");
	const outputBytes = Buffer.byteLength(previewText, "utf-8");
	if (options.baselineBytes !== undefined && outputBytes >= options.baselineBytes) {
		return { ok: false, reason: "not-shorter" };
	}
	return {
		ok: true,
		preview: {
			kind: "lossy",
			text: previewText,
			inputBytes: source.byteLength,
			outputBytes,
			inputLines: lines.length,
			outputRecords: records.length,
			selectedLines: selectedIndexes.length,
			collapsedRuns: 0,
		},
	};
}
