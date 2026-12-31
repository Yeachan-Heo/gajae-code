/**
 * Deterministic exhaustive-request projection.
 *
 * When a request explicitly asks for every match or an exact count, Spotlight
 * bypasses ranking and returns an exact count plus a complete compact list. If
 * the complete list would exceed the inline budget, the untouched original is
 * saved as an artifact and the body carries a bounded first page plus the
 * exact artifact line range for the remaining pages.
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

export interface BuildExhaustiveProjectionInput {
	readonly sourceText: string;
	readonly maxInlineBytes?: number;
	readonly saveArtifact?: (original: string) => Promise<string | undefined>;
	readonly signal?: AbortSignal;
}

function contentLines(sourceText: string): string[] {
	let text = sourceText;
	if (text.startsWith("<untrusted-content>\n")) text = text.slice("<untrusted-content>\n".length);
	if (text.endsWith("\n</untrusted-content>")) text = text.slice(0, -"\n</untrusted-content>".length);
	const raw = text.split("\n");
	// A trailing newline is a terminator, not an extra empty output line.
	if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
	return raw.filter(line => line.trim().length > 0);
}

export async function buildExhaustiveProjection(
	input: BuildExhaustiveProjectionInput,
): Promise<ExhaustiveProjectionResult> {
	if (input.signal?.aborted) return { ok: false, reason: "aborted" };
	const maxInlineBytes = Math.max(512, input.maxInlineBytes ?? SPOTLIGHT_EXHAUSTIVE_MAX_INLINE_BYTES);
	const lines = contentLines(input.sourceText);
	const matchedLines = lines.length;
	if (matchedLines === 0) {
		const text = "[exhaustive: 0 matching lines; complete list]";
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
	const completeText = [completeHeader, ...lines].join("\n");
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
	const footer = `[Page 1 shows matching lines 1-__SHOWN__ of ${matchedLines}. Read artifact://${artifactId}:1-${matchedLines} for every match, or use artifact://${artifactId}:<start>-<end> for another page.]`;
	const buildPage = (shownCount: number): string => {
		const footerWithCount = footer.replace("__SHOWN__", String(shownCount));
		const body = lines.slice(0, shownCount);
		return [header, ...body, footerWithCount].join("\n");
	};
	let shown = 0;
	for (let count = 1; count <= lines.length; count++) {
		if (Buffer.byteLength(buildPage(count), "utf-8") > maxInlineBytes) break;
		shown = count;
	}
	if (shown === 0) {
		const fallback = [header, footer.replace("__SHOWN__", "0")].join("\n");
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
