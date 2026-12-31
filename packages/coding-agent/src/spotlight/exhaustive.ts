/**
 * Deterministic exhaustive-request projection.
 *
 * When a request explicitly asks for every match, an exact count, or a complete
 * list, Spotlight bypasses ranking and returns an exact count plus a complete
 * compact list. If the complete list would exceed the inline budget, the
 * untouched original is saved as an artifact and the body carries a bounded
 * first page plus a pointer to the complete original.
 *
 * Formatted Search/AST output retains its group headers and attached structure
 * while counting only `*N|` match rows. Find output counts path rows and ignores
 * skipped-missing/timeout notices. Bash output counts non-empty result lines.
 */

export const SPOTLIGHT_EXHAUSTIVE_MAX_INLINE_BYTES = 10 * 1024;

export interface ExhaustiveProjection {
	readonly text: string;
	readonly matchedLines: number;
	readonly completeInOutput: boolean;
	readonly pageable: boolean;
	readonly pages?: number;
	readonly artifactId?: string;
	/** First original physical source line shown in a pageable projection. */
	readonly shownStartLine?: number;
	/** Last original physical source line shown in a pageable projection. */
	readonly shownEndLine?: number;
}

export type ExhaustiveProjectionResult =
	| { readonly ok: true; readonly projection: ExhaustiveProjection }
	| { readonly ok: false; readonly reason: string };

export type ExhaustiveMatchMode = "all-lines" | "formatted-search" | "find-paths";

export interface BuildExhaustiveProjectionInput {
	readonly sourceText: string;
	readonly maxInlineBytes?: number;
	readonly saveArtifact?: (original: string) => Promise<string | undefined>;
	readonly signal?: AbortSignal;
	readonly matchMode?: ExhaustiveMatchMode;
}

interface SourceEntry {
	readonly line: string;
	readonly physicalLine: number;
}

interface ParsedSource {
	readonly displayEntries: SourceEntry[];
	readonly matchEntries: SourceEntry[];
	readonly fenced: boolean;
	readonly totalPhysicalLines: number;
}

const FORMATTED_MATCH_PATTERN = /^\*\d+\|/;
const FIND_NOTICE_PATTERN = /^(?:Skipped missing paths:|find timed out after |No files found(?: matching pattern)?)/;

function parseSource(sourceText: string, matchMode: ExhaustiveMatchMode): ParsedSource {
	const raw = sourceText.split("\n");
	// A trailing newline is a terminator, not an extra empty output line.
	if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
	const first = raw[0];
	const last = raw[raw.length - 1];
	const fenced =
		matchMode === "formatted-search" &&
		raw.length >= 2 &&
		first === "<untrusted-content>" &&
		last === "</untrusted-content>";
	const start = fenced ? 1 : 0;
	const end = fenced ? raw.length - 1 : raw.length;
	const displayEntries: SourceEntry[] = [];
	const matchEntries: SourceEntry[] = [];
	for (let i = start; i < end; i++) {
		const line = raw[i]!;
		if (line.trim().length === 0) continue;
		const entry = { line, physicalLine: i + 1 };
		displayEntries.push(entry);
		if (matchMode === "formatted-search") {
			if (FORMATTED_MATCH_PATTERN.test(line)) matchEntries.push(entry);
		} else if (matchMode === "find-paths") {
			if (!FIND_NOTICE_PATTERN.test(line)) matchEntries.push(entry);
		} else {
			matchEntries.push(entry);
		}
	}
	return { displayEntries, matchEntries, fenced, totalPhysicalLines: raw.length };
}

function wrapFence(text: string, fenced: boolean): string {
	return fenced ? `<untrusted-content>\n${text}\n</untrusted-content>` : text;
}

function pageableFooter(
	artifactId: string,
	firstPhysicalLine: number | undefined,
	lastPhysicalLine: number | undefined,
	shownMatches: number,
	totalMatches: number,
	totalPhysicalLines: number,
	countLabel: string,
): string {
	const shown =
		firstPhysicalLine === undefined || lastPhysicalLine === undefined
			? "no output lines"
			: `original output lines ${firstPhysicalLine}-${lastPhysicalLine}`;
	return `[Page 1 shows ${shown} (${shownMatches} of ${totalMatches} ${countLabel}). Read artifact://${artifactId}:1-${totalPhysicalLines} for the complete original and page by original line range.]`;
}

export async function buildExhaustiveProjection(
	input: BuildExhaustiveProjectionInput,
): Promise<ExhaustiveProjectionResult> {
	if (input.signal?.aborted) return { ok: false, reason: "aborted" };
	const maxInlineBytes = input.maxInlineBytes ?? SPOTLIGHT_EXHAUSTIVE_MAX_INLINE_BYTES;
	if (!Number.isFinite(maxInlineBytes) || maxInlineBytes <= 0) return { ok: false, reason: "inline-budget" };
	const matchMode = input.matchMode ?? "all-lines";
	const countLabel = matchMode === "all-lines" ? "non-empty output lines" : "matching lines";
	const parsed = parseSource(input.sourceText, matchMode);
	const displayEntries = parsed.displayEntries;
	const matchedLines = parsed.matchEntries.length;
	if (matchedLines === 0 && displayEntries.length === 0) {
		const text = wrapFence(`[exhaustive: 0 ${countLabel}; complete list]`, parsed.fenced);
		if (Buffer.byteLength(text, "utf-8") > maxInlineBytes) return { ok: false, reason: "inline-budget" };
		return {
			ok: true,
			projection: {
				text,
				matchedLines: 0,
				completeInOutput: true,
				pageable: false,
			},
		};
	}

	const completeHeader = `[exhaustive: ${matchedLines} ${countLabel}; complete list]`;
	const completeText = wrapFence(
		[completeHeader, ...displayEntries.map(entry => entry.line)].join("\n"),
		parsed.fenced,
	);
	if (Buffer.byteLength(completeText, "utf-8") <= maxInlineBytes) {
		if (input.signal?.aborted) return { ok: false, reason: "aborted" };
		return {
			ok: true,
			projection: {
				text: completeText,
				matchedLines,
				completeInOutput: true,
				pageable: false,
			},
		};
	}

	if (!input.saveArtifact) return { ok: false, reason: "artifact-unavailable" };
	const artifactId = await input.saveArtifact(input.sourceText);
	if (input.signal?.aborted) return { ok: false, reason: "aborted" };
	if (!artifactId) return { ok: false, reason: "artifact-failure" };

	const header = `[exhaustive: ${matchedLines} ${countLabel}; pageable original artifact://${artifactId}]`;
	const fenceOverhead = parsed.fenced ? Buffer.byteLength("<untrusted-content>\n\n</untrusted-content>", "utf-8") : 0;
	const matchLineSet = new Set(parsed.matchEntries.map(entry => entry.physicalLine));
	// Build monotonically: body bytes only grow and the footer only grows with digit
	// counts, so the first overflow ends the scan. Sparse ranges never enlarge the
	// footer because it points at the pageable original rather than enumerating them.
	let shown = 0;
	let shownMatches = 0;
	let bodyBytes = Buffer.byteLength(header, "utf-8");
	const firstPhysicalLine = displayEntries[0]?.physicalLine;
	for (let count = 1; count <= displayEntries.length; count++) {
		const entry = displayEntries[count - 1]!;
		if (matchLineSet.has(entry.physicalLine)) shownMatches++;
		bodyBytes += Buffer.byteLength(entry.line, "utf-8") + 1;
		const footer = pageableFooter(
			artifactId,
			firstPhysicalLine,
			entry.physicalLine,
			shownMatches,
			matchedLines,
			parsed.totalPhysicalLines,
			countLabel,
		);
		const totalBytes = fenceOverhead + bodyBytes + 1 + Buffer.byteLength(footer, "utf-8");
		if (totalBytes <= maxInlineBytes) shown = count;
		else break;
	}
	const buildPage = (count: number): string => {
		const body = displayEntries.slice(0, count).map(entry => entry.line);
		let matches = 0;
		for (let i = 0; i < count; i++) {
			if (matchLineSet.has(displayEntries[i]!.physicalLine)) matches++;
		}
		const footer = pageableFooter(
			artifactId,
			count === 0 ? undefined : firstPhysicalLine,
			count === 0 ? undefined : displayEntries[count - 1]?.physicalLine,
			matches,
			matchedLines,
			parsed.totalPhysicalLines,
			countLabel,
		);
		return wrapFence([header, ...body, footer].join("\n"), parsed.fenced);
	};
	if (shown === 0) {
		const fallback = buildPage(0);
		if (Buffer.byteLength(fallback, "utf-8") > maxInlineBytes) {
			return { ok: false, reason: "inline-budget" };
		}
		return {
			ok: true,
			projection: {
				text: fallback,
				matchedLines,
				completeInOutput: false,
				pageable: true,
				artifactId,
			},
		};
	}
	const text = buildPage(shown);
	if (Buffer.byteLength(text, "utf-8") > maxInlineBytes) return { ok: false, reason: "inline-budget" };
	return {
		ok: true,
		projection: {
			text,
			matchedLines,
			completeInOutput: shown === displayEntries.length,
			pageable: true,
			artifactId,
			...(firstPhysicalLine === undefined ? {} : { shownStartLine: firstPhysicalLine }),
			...(displayEntries[shown - 1] === undefined ? {} : { shownEndLine: displayEntries[shown - 1]!.physicalLine }),
		},
	};
}
