/**
 * Deterministic exhaustive-request projection.
 *
 * When a request explicitly asks for every match or an exact count, Spotlight
 * bypasses ranking and returns an exact count plus a complete compact list. If
 * the complete list would exceed the inline budget, the untouched original is
 * saved as an artifact and the body carries a bounded first page plus the
 * exact artifact line range for every remaining match.
 */

export const SPOTLIGHT_EXHAUSTIVE_MAX_INLINE_BYTES = 10 * 1024;

export interface ExhaustiveProjection {
	readonly text: string;
	readonly matchedLines: number;
	readonly completeInOutput: boolean;
	readonly pageable: boolean;
	readonly pages?: number;
	readonly artifactId?: string;
}

export type ExhaustiveProjectionResult =
	| { readonly ok: true; readonly projection: ExhaustiveProjection }
	| { readonly ok: false; readonly reason: string };

export type ExhaustiveMatchMode = "all-lines" | "formatted-search";

export interface BuildExhaustiveProjectionInput {
	readonly sourceText: string;
	readonly maxInlineBytes?: number;
	readonly saveArtifact?: (original: string) => Promise<string | undefined>;
	readonly signal?: AbortSignal;
	/** How to identify result lines; grouped Search/AST output uses formatted match rows. */
	readonly matchMode?: ExhaustiveMatchMode;
}

interface SourceEntry {
	readonly line: string;
	readonly physicalLine: number;
}

interface ParsedSource {
	readonly entries: SourceEntry[];
	readonly fenced: boolean;
	readonly totalPhysicalLines: number;
}

function parseSource(sourceText: string, matchMode: ExhaustiveMatchMode): ParsedSource {
	const raw = sourceText.split("\n");
	// A trailing newline is a terminator, not an extra empty output line.
	if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
	const first = raw[0];
	const last = raw[raw.length - 1];
	const fenced = raw.length >= 2 && first === "<untrusted-content>" && last === "</untrusted-content>";
	const start = fenced ? 1 : 0;
	const end = fenced ? raw.length - 1 : raw.length;
	const formattedPattern = /^\*\d+\|/;
	const entries: SourceEntry[] = [];
	for (let i = start; i < end; i++) {
		const line = raw[i]!;
		if (line.trim().length === 0) continue;
		if (matchMode === "formatted-search" && !formattedPattern.test(line)) continue;
		entries.push({ line, physicalLine: i + 1 });
	}
	return { entries, fenced, totalPhysicalLines: raw.length };
}

function wrapFence(text: string, fenced: boolean): string {
	return fenced ? `<untrusted-content>\n${text}\n</untrusted-content>` : text;
}

function formatLineRanges(lines: readonly number[]): string {
	if (lines.length === 0) return "none";
	const ranges: string[] = [];
	let start = lines[0]!;
	let previous = start;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!;
		if (line === previous + 1) {
			previous = line;
			continue;
		}
		ranges.push(start === previous ? String(start) : `${start}-${previous}`);
		start = line;
		previous = line;
	}
	ranges.push(start === previous ? String(start) : `${start}-${previous}`);
	return ranges.join(",");
}

export async function buildExhaustiveProjection(
	input: BuildExhaustiveProjectionInput,
): Promise<ExhaustiveProjectionResult> {
	if (input.signal?.aborted) return { ok: false, reason: "aborted" };
	const maxInlineBytes = Math.max(512, input.maxInlineBytes ?? SPOTLIGHT_EXHAUSTIVE_MAX_INLINE_BYTES);
	const parsed = parseSource(input.sourceText, input.matchMode ?? "all-lines");
	const entries = parsed.entries;
	const matchedLines = entries.length;
	if (matchedLines === 0) {
		const text = wrapFence("[exhaustive: 0 matching lines; complete list]", parsed.fenced);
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

	const completeHeader = `[exhaustive: ${matchedLines} matching lines; complete list]`;
	const completeText = wrapFence([completeHeader, ...entries.map(entry => entry.line)].join("\n"), parsed.fenced);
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

	const header = `[exhaustive: ${matchedLines} matching lines; pageable original artifact://${artifactId}]`;
	const buildPage = (shownCount: number): string => {
		const shown = entries.slice(0, shownCount);
		const remaining = entries.slice(shownCount);
		const shownRanges = formatLineRanges(shown.map(entry => entry.physicalLine));
		const remainingNotice =
			remaining.length === 0
				? ""
				: ` Remaining matching lines ${shownCount + 1}-${matchedLines} are at original lines ${formatLineRanges(remaining.map(entry => entry.physicalLine))}.`;
		const footer = `[Page 1 shows matching lines 1-${shownCount} of ${matchedLines} at original lines ${shownRanges}. Read artifact://${artifactId}:1-${parsed.totalPhysicalLines} for the complete original; page by original line range.${remainingNotice}]`;
		return wrapFence([header, ...shown.map(entry => entry.line), footer].join("\n"), parsed.fenced);
	};
	let shown = 0;
	for (let count = 1; count <= entries.length; count++) {
		if (Buffer.byteLength(buildPage(count), "utf-8") > maxInlineBytes) break;
		shown = count;
	}
	if (shown === 0) {
		return {
			ok: true,
			projection: {
				text: buildPage(0),
				matchedLines,
				completeInOutput: false,
				pageable: true,
				artifactId,
			},
		};
	}
	return {
		ok: true,
		projection: {
			text: buildPage(shown),
			matchedLines,
			completeInOutput: shown === matchedLines,
			pageable: true,
			artifactId,
		},
	};
}
