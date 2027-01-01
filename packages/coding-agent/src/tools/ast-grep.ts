import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import type { AstFindMatch, astGrep as astGrepFn } from "@gajae-code/natives";
import type { Component } from "@gajae-code/tui";
import { Text } from "@gajae-code/tui";
import { prompt, untilAborted } from "@gajae-code/utils";
import type * as z from "zod/v4";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { createOutboundRedactor } from "../gill/config";
import type { Theme } from "../modes/theme/theme";
import astGrepDescription from "../prompts/tools/ast-grep.md" with { type: "text" };
import {
	activeOutputRedactionFailed,
	activeOutputRedactor,
	activeOutputSecretSnapshot,
} from "../session/streaming-output";
import { Ellipsis, renderStatusLine, truncateToWidth } from "../tui";
import type { ToolSession } from ".";
import { captureArtifactUrlOwner } from "./artifact-owner";
import { confinedAstGrep } from "./confine-walk";
import { wrapUntrustedContent } from "./fetch";
import { createFileRecorder, formatResultPath } from "./file-recorder";
import { type AstGrepToolSchema, type astGrepSchemaWithGill, astGrepToolSchemaForSession } from "./gill-tool-schemas";
import { formatGroupedFiles } from "./grouped-file-output";
import { renderGroupedFileTree } from "./grouped-file-tree";
import { formatMatchLine } from "./match-line-format";
import { formatFullOutputReference, type OutputMeta } from "./output-meta";
import { getActiveWorkspaceConfinement, resolveToolSearchScope } from "./path-utils";
import {
	appendParseErrorsBulletList,
	capParseErrors,
	createCachedComponent,
	formatCodeFrameLine,
	formatCount,
	formatEmptyMessage,
	formatErrorMessage,
	formatParseErrors,
	formatParseErrorsCountLabel,
	PREVIEW_LIMITS,
	splitGroupsByBlankLine,
} from "./render-utils";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

type AstGrepNativeFn = (
	options: Parameters<typeof astGrepFn>[0] & { literalPath?: boolean },
) => ReturnType<typeof astGrepFn>;

let astGrepLoad: Promise<AstGrepNativeFn> | undefined;

async function astGrepNative(): Promise<AstGrepNativeFn> {
	// A confined session walks in the sandboxed worker, so a path a shell swaps for an
	// outside symlink after the scope check cannot be read.
	const confinedRoot = getActiveWorkspaceConfinement()?.root;
	if (confinedRoot) return options => confinedAstGrep(confinedRoot, options);
	astGrepLoad ??= Promise.resolve((require("@gajae-code/natives") as { astGrep: AstGrepNativeFn }).astGrep);
	return await astGrepLoad;
}
async function runMultiTargetAstGrep(
	targets: Array<{ basePath: string; glob?: string }>,
	options: { patterns: string[]; commonBasePath: string; skip: number; limit: number; signal?: AbortSignal },
): Promise<{
	matches: AstFindMatch[];
	totalMatches: number;
	filesWithMatches: number;
	filesSearched: number;
	limitReached: boolean;
	parseErrors?: string[];
}> {
	const aggregatedMatches: AstFindMatch[] = [];
	const parseErrors: string[] = [];
	let totalMatches = 0;
	let filesSearched = 0;
	let limitReached = false;
	for (const target of targets) {
		const targetResult = await (await astGrepNative())({
			patterns: options.patterns,
			path: target.basePath,
			literalPath: true,
			glob: target.glob,
			offset: 0,
			limit: options.skip + options.limit + 1,
			includeMeta: true,
			signal: options.signal,
		});
		totalMatches += targetResult.totalMatches;
		filesSearched += targetResult.filesSearched;
		limitReached = limitReached || targetResult.limitReached;
		if (targetResult.parseErrors) parseErrors.push(...targetResult.parseErrors);
		for (const match of targetResult.matches) {
			const absolute = path.resolve(target.basePath, match.path);
			const rebased = path.relative(options.commonBasePath, absolute).replace(/\\/g, "/");
			aggregatedMatches.push({ ...match, path: rebased });
		}
	}
	aggregatedMatches.sort((left, right) => {
		const pathCmp = left.path.localeCompare(right.path);
		if (pathCmp !== 0) return pathCmp;
		if (left.startLine !== right.startLine) return left.startLine - right.startLine;
		if (left.startColumn !== right.startColumn) return left.startColumn - right.startColumn;
		if (left.byteStart !== right.byteStart) return left.byteStart - right.byteStart;
		return left.byteEnd - right.byteEnd;
	});
	const visible = aggregatedMatches.slice(options.skip);
	const paged = visible.slice(0, options.limit);
	const filesWithMatches = new Set(aggregatedMatches.map(match => match.path)).size;
	return {
		matches: paged,
		totalMatches,
		filesWithMatches,
		filesSearched,
		limitReached: limitReached || visible.length > options.limit,
		parseErrors: parseErrors.length > 0 ? parseErrors : undefined,
	};
}

export interface AstGrepToolDetails {
	matchCount: number;
	fileCount: number;
	filesSearched: number;
	limitReached: boolean;
	parseErrors?: string[];
	/** Total parse error count before {@link PARSE_ERRORS_LIMIT} capping. Omitted when no errors. */
	parseErrorsTotal?: number;
	scopePath?: string;
	files?: string[];
	fileMatches?: Array<{ path: string; count: number }>;
	meta?: OutputMeta;
	/** Pre-formatted text for the user-visible TUI render. Mirrors `result.text` lines but uses
	 * a `│` gutter and `*` to mark match lines. The TUI uses this directly so it never parses model-facing text. */
	displayContent?: string;
	/** Absolute base directory used during search. Used by the renderer to resolve
	 * display-relative paths to absolute paths for OSC 8 hyperlinks. */
	searchPath?: string;
}

const AST_PARSE_ERROR_SUFFIX = ": parse error (syntax tree contains error nodes)";
const AST_PARSE_ERROR_RE = /^.+: (.+: parse error \(syntax tree contains error nodes\))$/;

function decimalDigitCount(value: number): number {
	if (value < 10) return 1;
	if (value < 100) return 2;
	if (value < 1_000) return 3;
	if (value < 10_000) return 4;
	if (value < 100_000) return 5;
	return String(value).length;
}

function countNewlines(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) === 10) count += 1;
	}
	return count;
}

function redactPreservingLineCount(text: string, redact: (value: string) => string): string {
	const redacted = redact(text);
	if (redacted === text) return text;
	if (countNewlines(redacted) !== countNewlines(text)) {
		return text
			.split("\n")
			.map(() => "[REDACTED]")
			.join("\n");
	}
	return redacted;
}

async function resolveAstGrepRedactor(
	settings: ToolSession["settings"],
): Promise<((text: string) => string) | undefined> {
	const active = activeOutputRedactor();
	const snapshot = activeOutputSecretSnapshot();
	const secretsActive =
		activeOutputRedactionFailed() ||
		active !== undefined ||
		settings.get("secrets.enabled") === true ||
		(snapshot?.entries.length ?? 0) > 0;
	if (!secretsActive) return undefined;
	if (activeOutputRedactionFailed()) {
		throw new ToolError("[output withheld: secret redaction failed]");
	}
	try {
		const completion = await createOutboundRedactor(settings, snapshot);
		return completion?.redact ?? active;
	} catch {
		throw new ToolError("[output withheld: secret redaction failed]");
	}
}

export class AstGrepTool implements AgentTool<AstGrepToolSchema, AstGrepToolDetails> {
	readonly name = "ast_grep";
	readonly label = "AST Grep";
	readonly summary = "Search code with AST patterns (structural grep)";
	readonly description: string;
	readonly strict = true;
	readonly loadMode = "discoverable";

	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(astGrepDescription);
	}

	get parameters(): AstGrepToolSchema {
		return astGrepToolSchemaForSession(this.session);
	}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof astGrepSchemaWithGill>,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<AstGrepToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<AstGrepToolDetails>> {
		return untilAborted(signal, async () => {
			const pattern = params.pat.trim();
			if (pattern.length === 0) {
				throw new ToolError("`pat` must be a non-empty pattern");
			}
			const patterns = [pattern];
			const skip = params.skip === undefined ? 0 : Math.floor(params.skip);
			if (!Number.isFinite(skip) || skip < 0) {
				throw new ToolError("skip must be a non-negative number");
			}
			const ownerGuard = captureArtifactUrlOwner(this.session, params.paths, {
				denial: "Session artifact read is not authorized",
			});
			const scope = await resolveToolSearchScope({
				rawPaths: params.paths,
				cwd: this.session.cwd,
				settings: this.session.settings,
				getArtifactsDir: ownerGuard?.getArtifactsDir ?? this.session.getArtifactsDir,
				mcpManager: this.session.getMcpManager?.(),
				getAuthorizedArtifactsDirs:
					ownerGuard?.getAuthorizedArtifactsDirs ?? this.session.getAuthorizedArtifactsDirs,
				internalUrlAction: "search",
			});
			ownerGuard?.assert();
			const { searchPath: resolvedSearchPath, scopePath, isDirectory, multiTargets, globFilter } = scope;

			const DEFAULT_AST_LIMIT = 50;
			const result = multiTargets
				? await runMultiTargetAstGrep(multiTargets, {
						patterns,
						commonBasePath: resolvedSearchPath,
						skip,
						limit: DEFAULT_AST_LIMIT,
						signal,
					})
				: await (await astGrepNative())({
						patterns,
						path: resolvedSearchPath,
						literalPath: true,
						glob: globFilter,
						offset: skip,
						includeMeta: true,
						signal,
					});

			const rawParseErrors = result.parseErrors;
			const normalizedParseErrors =
				rawParseErrors && rawParseErrors.length > 0
					? rawParseErrors.map(error => {
							if (!error.endsWith(AST_PARSE_ERROR_SUFFIX)) return error;
							const parseError = AST_PARSE_ERROR_RE.exec(error);
							return parseError?.[1] ?? error;
						})
					: [];
			const { errors: cappedParseErrors, total: parseErrorsTotal } = capParseErrors(normalizedParseErrors);
			const formattedPaths = new Map<string, string>();
			const formatPath = (filePath: string): string => {
				let formatted = formattedPaths.get(filePath);
				if (formatted === undefined) {
					formatted = formatResultPath(filePath, isDirectory, resolvedSearchPath, this.session.cwd);
					formattedPaths.set(filePath, formatted);
				}
				return formatted;
			};

			const { record: recordFile, list: fileList } = createFileRecorder();
			const fileMatchCounts = new Map<string, number>();
			const matchesByFile = new Map<string, AstFindMatch[]>();
			let lastRawPath: string | undefined;
			let lastBucket: AstFindMatch[] | undefined;
			for (const match of result.matches) {
				if (match.path === lastRawPath && lastBucket !== undefined) {
					lastBucket.push(match);
					continue;
				}
				const relativePath = formatPath(match.path);
				let bucket = matchesByFile.get(relativePath);
				if (bucket === undefined) {
					recordFile(relativePath);
					bucket = [];
					matchesByFile.set(relativePath, bucket);
				}
				bucket.push(match);
				lastRawPath = match.path;
				lastBucket = bucket;
			}

			const baseDetails: AstGrepToolDetails = {
				matchCount: result.totalMatches,
				fileCount: result.filesWithMatches,
				filesSearched: result.filesSearched,
				limitReached: result.limitReached,
				...(cappedParseErrors.length > 0 ? { parseErrors: cappedParseErrors, parseErrorsTotal } : {}),
				scopePath,
				searchPath: resolvedSearchPath,
				files: fileList,
				fileMatches: [],
			};

			if (result.matches.length === 0) {
				const noMatchMessage = cappedParseErrors.length
					? "No matches found. Parse issues mean the query may be mis-scoped; narrow `paths` before concluding absence."
					: "No matches found";
				const parseMessage = cappedParseErrors.length
					? `\n${formatParseErrors(cappedParseErrors, parseErrorsTotal).join("\n")}`
					: "";
				ownerGuard?.assert();
				return toolResult(baseDetails)
					.text(wrapUntrustedContent(`${noMatchMessage}${parseMessage}`))
					.done();
			}

			const redactor = await resolveAstGrepRedactor(this.session.settings);
			let outputLines: string[];
			let displayLines: string[];
			const renderMatchesForFile = (relativePath: string): { model: string[]; display: string[] } => {
				const modelOut: string[] = [];
				const displayOut: string[] = [];
				const fileMatches = (matchesByFile.get(relativePath) ?? []).map(match => {
					if (!redactor) return match;
					const text = redactPreservingLineCount(match.text, redactor);
					const metaVariables = match.metaVariables
						? Object.fromEntries(
								Object.entries(match.metaVariables).map(([key, value]) => [
									key,
									redactPreservingLineCount(value, redactor),
								]),
							)
						: undefined;
					return { ...match, text, ...(metaVariables === undefined ? {} : { metaVariables }) };
				});
				const count = fileMatches.length;
				const splitLines: Array<string[] | undefined> = new Array(count);
				let maxLineNumber = 0;
				for (let i = 0; i < count; i++) {
					const match = fileMatches[i]!;
					const startLine = match.startLine;
					if (match.text.includes("\n")) {
						const lines = match.text.split("\n");
						splitLines[i] = lines;
						const endLine = startLine + lines.length - 1;
						if (endLine > maxLineNumber) maxLineNumber = endLine;
					} else if (startLine > maxLineNumber) {
						maxLineNumber = startLine;
					}
				}
				const lineNumberWidth = maxLineNumber > 0 ? decimalDigitCount(maxLineNumber) : 0;
				for (let i = 0; i < count; i++) {
					const match = fileMatches[i]!;
					const matchLines = splitLines[i];
					if (matchLines === undefined) {
						modelOut.push(formatMatchLine(match.startLine, match.text, true));
						displayOut.push(formatCodeFrameLine("*", match.startLine, match.text, lineNumberWidth));
					} else {
						for (let index = 0; index < matchLines.length; index++) {
							const lineNumber = match.startLine + index;
							const isMatch = index === 0;
							const line = matchLines[index] ?? "";
							modelOut.push(formatMatchLine(lineNumber, line, isMatch));
							displayOut.push(formatCodeFrameLine(isMatch ? "*" : " ", lineNumber, line, lineNumberWidth));
						}
					}
					if (match.metaVariables) {
						const metaEntries = Object.entries(match.metaVariables);
						if (metaEntries.length > 0) {
							const serializedMeta = metaEntries
								.sort(([left], [right]) => left.localeCompare(right))
								.map(([key, value]) => `${key}=${value}`)
								.join(", ");
							modelOut.push(`  meta: ${serializedMeta}`);
							displayOut.push(`  meta: ${serializedMeta}`);
						}
					}
				}
				fileMatchCounts.set(relativePath, (fileMatchCounts.get(relativePath) ?? 0) + count);
				return { model: modelOut, display: displayOut };
			};

			if (isDirectory) {
				const grouped = formatGroupedFiles(fileList, relativePath => {
					const rendered = renderMatchesForFile(relativePath);
					return { modelLines: rendered.model, displayLines: rendered.display };
				});
				outputLines = grouped.model;
				displayLines = grouped.display;
			} else {
				outputLines = [];
				displayLines = [];
				for (const relativePath of fileList) {
					const rendered = renderMatchesForFile(relativePath);
					for (let i = 0; i < rendered.model.length; i++) outputLines.push(rendered.model[i]!);
					for (let i = 0; i < rendered.display.length; i++) displayLines.push(rendered.display[i]!);
				}
			}

			const details: AstGrepToolDetails = {
				...baseDetails,
				fileMatches: fileList.map(filePath => ({
					path: filePath,
					count: fileMatchCounts.get(filePath) ?? 0,
				})),
				displayContent: displayLines.join("\n"),
			};
			if (result.limitReached) {
				outputLines.push("", "Result limit reached; narrow paths or increase limit.");
			}
			if (cappedParseErrors.length) {
				outputLines.push("", ...formatParseErrors(cappedParseErrors, parseErrorsTotal));
			}

			ownerGuard?.assert();
			return toolResult(details)
				.text(wrapUntrustedContent(outputLines.join("\n")))
				.done();
		});
	}
}

// =============================================================================
// TUI Renderer
// =============================================================================

interface AstGrepRenderArgs {
	pat?: string;
	paths?: string[];
	skip?: number;
}

const COLLAPSED_MATCH_LIMIT = PREVIEW_LIMITS.COLLAPSED_LINES * 2;

export const astGrepToolRenderer = {
	inline: true,
	renderCall(args: AstGrepRenderArgs, _options: RenderResultOptions, uiTheme: Theme): Component {
		const meta: string[] = [];
		if (args.paths?.length) meta.push(`in ${args.paths.join(", ")}`);
		if (args.skip !== undefined && args.skip > 0) meta.push(`skip:${args.skip}`);

		const description = args.pat ?? "?";
		const text = renderStatusLine({ icon: "pending", title: "AST Grep", description, meta }, uiTheme);
		return new Text(text, 0, 0);
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: AstGrepToolDetails; isError?: boolean },
		options: RenderResultOptions,
		uiTheme: Theme,
		args?: AstGrepRenderArgs,
	): Component {
		const details = result.details;

		if (result.isError) {
			const errorText = result.content?.find(c => c.type === "text")?.text || "Unknown error";
			return new Text(formatErrorMessage(errorText, uiTheme), 0, 0);
		}

		const matchCount = details?.matchCount ?? 0;
		const fileCount = details?.fileCount ?? 0;
		const filesSearched = details?.filesSearched ?? 0;
		const limitReached = details?.limitReached ?? false;

		if (matchCount === 0) {
			const description = args?.pat;
			const meta = ["0 matches"];
			if (details?.scopePath) meta.push(`in ${details.scopePath}`);
			if (filesSearched > 0) meta.push(`searched ${filesSearched}`);
			const header = renderStatusLine({ icon: "warning", title: "AST Grep", description, meta }, uiTheme);
			const lines = [header, formatEmptyMessage("No matches found", uiTheme)];
			if (details?.parseErrors?.length) {
				lines.push(uiTheme.fg("warning", "Query may be mis-scoped; narrow `paths` before concluding absence"));
				appendParseErrorsBulletList(lines, details.parseErrors, uiTheme, details.parseErrorsTotal);
			}
			return new Text(lines.join("\n"), 0, 0);
		}

		const truncation = details?.meta?.truncation;
		const truncated = Boolean(truncation);
		const summaryParts = [formatCount("match", matchCount), formatCount("file", fileCount)];
		const meta = [...summaryParts];
		if (details?.scopePath) meta.push(`in ${details.scopePath}`);
		meta.push(`searched ${filesSearched}`);
		if (limitReached) meta.push(uiTheme.fg("warning", "limit reached"));
		if (truncated) meta.push(uiTheme.fg("warning", "truncated"));
		const description = args?.pat;
		const header = renderStatusLine(
			{ icon: limitReached || truncated ? "warning" : "success", title: "AST Grep", description, meta },
			uiTheme,
		);

		const textContent = result.details?.displayContent ?? result.content?.find(c => c.type === "text")?.text ?? "";
		const allGroups = splitGroupsByBlankLine(textContent.split("\n"));
		const matchGroups = allGroups.filter(
			group => !group[0]?.startsWith("Result limit reached") && !group[0]?.startsWith("Parse issues:"),
		);

		const extraLines: string[] = [];
		if (limitReached) {
			extraLines.push(uiTheme.fg("warning", "limit reached; narrow paths or increase limit"));
		}
		if (truncation) {
			const reasons = [truncation.truncatedBy === "lines" ? "line limit" : "size limit"];
			if (truncation.artifactId) reasons.push(formatFullOutputReference(truncation.artifactId));
			extraLines.push(uiTheme.fg("warning", `truncated: ${reasons.join(", ")}`));
		}
		if (details?.parseErrors?.length) {
			extraLines.push(
				uiTheme.fg("warning", formatParseErrorsCountLabel(details.parseErrors, details.parseErrorsTotal)),
			);
		}

		return createCachedComponent(
			() => options.expanded,
			width => {
				const matchLines = renderGroupedFileTree({
					groups: matchGroups,
					expanded: options.expanded,
					maxCollapsedLines: COLLAPSED_MATCH_LIMIT,
					itemType: "match",
					uiTheme,
					searchPath: details?.searchPath,
					dimMeta: true,
				});
				return [header, ...matchLines, ...extraLines].map(l => truncateToWidth(l, width, Ellipsis.Omit));
			},
		);
	},
	mergeCallAndResult: true,
};
