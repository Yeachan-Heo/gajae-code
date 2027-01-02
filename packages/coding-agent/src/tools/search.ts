import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import type { GrepMatch, GrepResult, grep as grepFn } from "@gajae-code/natives";
import type { Component } from "@gajae-code/tui";
import { Text } from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import * as z from "zod/v4";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { ArtifactProtocolHandler } from "../internal-urls/artifact-protocol";
import { parseInternalUrl } from "../internal-urls/parse";
import { InternalUrlRouter } from "../internal-urls/router";
import type { Theme } from "../modes/theme/theme";
import { searchAcceptedArtifacts } from "../session/internal/accepted-artifact-search";
import { retainDiscoverySecretPolicy, revokeArtifactDiscovery } from "../session/internal/artifact-discovery";
import {
	artifactDiscoveryFor,
	guardDiscoveryDelivery,
	takeDiscoveryDeliveryCheck,
} from "../session/internal/artifact-discovery-grants";
import {
	activeOutputRedactor,
	DEFAULT_MAX_COLUMN,
	type TruncationResult,
	truncateHead,
} from "../session/streaming-output";
import { loadOutboundSecretSnapshot } from "../spotlight/config";
import { Ellipsis, renderStatusLine, renderTreeList, truncateToWidth } from "../tui";
import type { ToolSession } from ".";
import {
	type ArchiveReader,
	type ExtractedArchiveFile,
	openArchive,
	parseArchivePathCandidates,
} from "./archive-reader";
import { grepArtifactContent } from "./artifact-grep";
import { captureArtifactUrlOwner, guardArtifactDirectories } from "./artifact-owner";
import { artifactReadContext } from "./artifact-read-context";
import { confinedGrep } from "./confine-walk";
import { wrapUntrustedContent } from "./fetch";
import { createFileRecorder, formatResultPath } from "./file-recorder";
import { formatGroupedFiles } from "./grouped-file-output";
import { renderGroupedFileTree } from "./grouped-file-tree";
import { formatMatchLine } from "./match-line-format";
import { formatFullOutputReference, hasTruncatedOutput, type OutputMeta } from "./output-meta";
import {
	assertLocalOnlyReadPaths,
	assertLocalOnlyReadPathsResolved,
	assertRealpathInsideActiveWorkspace,
	getActiveCredentialBoundary,
	getActiveWorkspaceConfinement,
	resolveReadPath,
	resolveToolSearchScope,
	runWithCredentialBoundary,
} from "./path-utils";
import {
	createCachedComponent,
	formatCodeFrameLine,
	formatCount,
	formatEmptyMessage,
	formatErrorMessage,
	PREVIEW_LIMITS,
	splitGroupsByBlankLine,
} from "./render-utils";
import { searchToolDescriptionForSession } from "./session-descriptions";
import { ToolAbortError, ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

// Match native grep's oversized-file prefix, not read's rendered truncation notice.
const ARTIFACT_GREP_BYTES = 4 * 1024 * 1024;

interface CapturedSearchArtifact {
	read(): Uint8Array;
	validate(): void;
}

let searchNativesLoad:
	| Promise<{ GrepOutputMode: typeof import("@gajae-code/natives")["GrepOutputMode"]; grep: typeof grepFn }>
	| undefined;

async function searchNatives(): Promise<{
	GrepOutputMode: typeof import("@gajae-code/natives")["GrepOutputMode"];
	grep: typeof grepFn;
}> {
	searchNativesLoad ??= Promise.resolve(
		require("@gajae-code/natives") as {
			GrepOutputMode: typeof import("@gajae-code/natives")["GrepOutputMode"];
			grep: typeof grepFn;
		},
	);
	return await searchNativesLoad;
}

const searchSchema = z
	.object({
		pattern: z.string().describe("regex pattern"),
		paths: z
			.array(z.string().describe("file, directory, glob, or internal URL to search"))
			.min(1)
			.optional()
			.describe(
				"files, directories, globs, or internal URLs to search (defaults to the working directory when omitted)",
			),
		i: z.boolean().optional().describe("case-insensitive search"),
		gitignore: z.boolean().optional().describe("respect gitignore"),
		skip: z
			.number()
			.optional()
			.describe("files to skip before collecting results — use to paginate when the prior call hit the file limit"),
		timeout: z.number().min(0.5).max(60).default(5).describe("timeout in seconds (0.5–60)").optional(),
	})
	.strict();

/**
 * Search formats every match/context line with a line-number gutter, which splits
 * a multiline secret before outbound redaction can match it. Redact each contiguous
 * run of undecorated lines before formatting so the secret stays contiguous.
 */
function redactContiguousSearchLines(
	lines: Array<{ lineNumber: number; line: string }>,
	redact: ((text: string) => string) | undefined,
): void {
	if (!redact || lines.length === 0) return;
	const byNumber = new Map<number, { lineNumber: number; line: string }>();
	for (const line of lines) {
		if (!byNumber.has(line.lineNumber)) byNumber.set(line.lineNumber, line);
	}
	const unique = [...byNumber.values()].sort((a, b) => a.lineNumber - b.lineNumber);
	const redactedByNumber = new Map<number, string>();
	const apply = (start: number, end: number): void => {
		const text = unique
			.slice(start, end)
			.map(line => line.line)
			.join("\n");
		const redacted = redact(text);
		if (redacted === text) return;
		const parts = redacted.split("\n");
		if (parts.length !== end - start) {
			for (let i = start; i < end; i++) redactedByNumber.set(unique[i]!.lineNumber, "[REDACTED]");
			return;
		}
		for (let i = start; i < end; i++) redactedByNumber.set(unique[i]!.lineNumber, parts[i - start]!);
	};
	let start = 0;
	for (let i = 1; i < unique.length; i++) {
		if (unique[i]!.lineNumber !== unique[i - 1]!.lineNumber + 1) {
			apply(start, i);
			start = i;
		}
	}
	apply(start, unique.length);
	for (const line of lines) {
		const redacted = redactedByNumber.get(line.lineNumber);
		if (redacted !== undefined) line.line = redacted;
	}
}

export type SearchToolInput = z.infer<typeof searchSchema>;

/** Maximum number of distinct files surfaced in a single response. The
 * agent paginates further pages via `skip`. */
export const DEFAULT_FILE_LIMIT = 20;
/** Per-file match cap for multi-file searches — keeps a single hot file
 * from crowding out diverse hits. Applied in JS after grep returns. */
export const MULTI_FILE_PER_FILE_MATCHES = 20;
/** Per-file match cap for single-file searches — there's no diversity
 * concern when the scope is one file. */
export const SINGLE_FILE_MATCHES = 200;
/** Hard safety ceiling on how many matches we fetch from native grep
 * before JS-side grouping. Sized to comfortably cover the file window
 * (DEFAULT_FILE_LIMIT files × MULTI_FILE_PER_FILE_MATCHES matches) plus
 * pagination headroom so the caller can see total file count. */
const INTERNAL_TOTAL_CAP = 2000;
const DEFAULT_SEARCH_TIMEOUT_MS = 5000;
const MIN_SEARCH_TIMEOUT_MS = 500;
const MAX_SEARCH_TIMEOUT_MS = 60_000;

/**
 * Detect a `,` that is not inside a `{…}` brace expansion. Used to catch
 * `paths: ["a,b"]` mistakes where the caller flattened multiple entries
 * into a single string instead of passing a JSON array of strings.
 */
function containsTopLevelComma(entry: string): boolean {
	let depth = 0;
	for (let i = 0; i < entry.length; i++) {
		const ch = entry[i];
		if (ch === "\\" && i + 1 < entry.length) {
			i++;
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			if (depth > 0) depth--;
		} else if (ch === "," && depth === 0) {
			return true;
		}
	}
	return false;
}

/**
 * Pre-resolve any `paths` entries that point at a member inside an archive
 * (e.g. `bundle.zip:src/foo.ts`, `release.tar.gz:notes.md`). Native grep
 * cannot read archive members, so we materialize each text member to a
 * temp scratch file and substitute that path into the search inputs. After
 * grep returns, callers remap `match.path` back to the original
 * `archive:member` selector so it round-trips through the `read` tool.
 *
 * Returns the rewritten paths array (same length/order as input), a map
 * from absolute scratch path → original selector, a list of entries we
 * could not materialize (binary member, missing archive, etc.), and a
 * cleanup hook the caller MUST invoke in a `finally`.
 */
async function resolveArchiveSearchPaths(
	paths: string[],
	cwd: string,
	fetchEnabled: boolean,
	signal?: AbortSignal,
): Promise<{
	resolvedPaths: string[];
	displayMap: Map<string, string>;
	displaySet: Set<string>;
	unreadable: string[];
	cleanup: () => Promise<void>;
}> {
	const resolvedPaths = paths.slice();
	const displayMap = new Map<string, string>();
	const displaySet = new Set<string>();
	const unreadable: string[] = [];
	let tempDir: string | undefined;
	const archiveCache = new Map<string, ArchiveReader>();
	const cleanup = async () => {
		const directory = tempDir;
		tempDir = undefined;
		if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
	};

	try {
		for (let idx = 0; idx < paths.length; idx++) {
			signal?.throwIfAborted();
			const entry = paths[idx];
			const candidates = parseArchivePathCandidates(entry);
			// Longest archive prefix first; we want the one whose member portion is non-empty.
			const member = candidates.find(c => c.subPath !== "" && c.archivePath !== entry);
			if (!member) continue;

			await assertLocalOnlyReadPathsResolved([member.archivePath], cwd, fetchEnabled);
			const archiveAbs = resolveReadPath(member.archivePath, cwd);
			let archive = archiveCache.get(archiveAbs);
			if (!archive) {
				try {
					archive = await openArchive(archiveAbs);
				} catch (err) {
					unreadable.push(`${entry} (cannot open archive: ${(err as Error).message})`);
					continue;
				}
				archiveCache.set(archiveAbs, archive);
			}

			let extracted: ExtractedArchiveFile;
			try {
				extracted = await archive.readFile(member.subPath);
			} catch (err) {
				unreadable.push(`${entry} (${(err as Error).message})`);
				continue;
			}
			signal?.throwIfAborted();
			// UTF-8 only — binary members would just produce noise through ripgrep.
			if (extracted.bytes.some(byte => byte === 0)) {
				unreadable.push(`${entry} (binary archive entry)`);
				continue;
			}
			let text: string;
			try {
				text = new TextDecoder("utf-8", { fatal: true }).decode(extracted.bytes);
			} catch {
				unreadable.push(`${entry} (non-UTF-8 archive entry)`);
				continue;
			}

			if (!tempDir) {
				tempDir = await mkdtemp(path.join(tmpdir(), "gjc-search-archive-"));
			}
			// Per-entry filename keeps the scratch path unique even when two selectors
			// resolve to members with the same basename.
			const safeBase = path.basename(member.subPath).replace(/[^\w.-]+/g, "_") || "entry";
			const tempPath = path.join(tempDir, `${idx}-${safeBase}`);
			await writeFile(tempPath, text);
			resolvedPaths[idx] = tempPath;
			displayMap.set(tempPath, entry);
			displaySet.add(entry);
		}
	} catch (error) {
		await cleanup();
		throw error;
	}

	return { resolvedPaths, displayMap, displaySet, unreadable, cleanup };
}

export interface SearchToolDetails {
	truncation?: TruncationResult;
	fileLimitReached?: number;
	perFileLimitReached?: number;
	linesTruncated?: boolean;
	meta?: OutputMeta;
	scopePath?: string;
	matchCount?: number;
	fileCount?: number;
	files?: string[];
	fileMatches?: Array<{ path: string; count: number }>;
	truncated?: boolean;
	error?: string;
	/** Pre-formatted text for the user-visible TUI render. Mirrors the model-facing
	 * `result.text` lines but uses a `│` gutter and `*` to mark match lines (vs space for
	 * context). The TUI uses this directly so it never parses model-facing text. */
	displayContent?: string;
	/** Absolute base directory used during search. Used by the renderer to resolve
	 * display-relative paths to absolute paths for OSC 8 hyperlinks. */
	searchPath?: string;
	/** User-supplied paths whose base directory was missing on disk. The tool
	 * skipped these and continued with the surviving entries; surfaced as a
	 * non-fatal warning in the renderer and in the model-facing text. */
	missingPaths?: string[];
}

export interface SearchToolOptions {
	/** Per-call symmetric context width used by Cursor's native Pi grep frame. */
	context?: number;
	/** Per-call total match cap used by Cursor's native Pi grep frame. */
	totalMatchLimit?: number;
	/** Test or remote override for the native grep implementation. */
	grep?: typeof grepFn;
}

type SearchParams = z.infer<typeof searchSchema>;

export class SearchTool implements AgentTool<typeof searchSchema, SearchToolDetails> {
	readonly name = "search";
	readonly label = "Search";
	readonly loadMode = "discoverable";
	readonly summary = "Search file contents using ripgrep (fast text search)";
	get description(): string {
		return searchToolDescriptionForSession(this.session);
	}
	readonly parameters = searchSchema;
	readonly strict = true;

	constructor(
		private readonly session: ToolSession,
		private readonly options: SearchToolOptions = {},
	) {}

	async execute(
		_toolCallId: string,
		params: SearchParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SearchToolDetails>,
		_toolContext?: AgentToolContext,
	): Promise<AgentToolResult<SearchToolDetails>> {
		const boundary = this.session.credentialBoundary;
		if (!boundary || getActiveCredentialBoundary()) {
			return this.#execute(_toolCallId, params, signal, _onUpdate, _toolContext);
		}
		return runWithCredentialBoundary(boundary, () =>
			this.#execute(_toolCallId, params, signal, _onUpdate, _toolContext),
		);
	}

	async #execute(
		_toolCallId: string,
		params: SearchParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SearchToolDetails>,
		_toolContext?: AgentToolContext,
	): Promise<AgentToolResult<SearchToolDetails>> {
		const { pattern, i, gitignore, skip, timeout } = params;
		// Recurring real-world failure mode: models omit `paths` for repo-wide
		// searches. Default to the working directory instead of failing the call.
		const paths = params.paths ?? ["."];
		const discovery = paths.includes("artifact://approved");
		const grant = discovery ? artifactDiscoveryFor(this.session) : undefined;
		if (
			discovery &&
			(!grant ||
				_toolContext !== undefined ||
				paths.length !== 1 ||
				i != null ||
				gitignore != null ||
				skip != null ||
				getActiveWorkspaceConfinement() ||
				getActiveCredentialBoundary())
		) {
			throw new ToolError(
				"Use artifact discovery only in an approved session with a single selector, pattern and optional timeout",
			);
		}
		const artifactOwner = discovery
			? undefined
			: captureArtifactUrlOwner(this.session, paths, {
					denial: "Session artifact read is not authorized",
				});
		const assertArtifactOwner = artifactOwner?.assert;
		const fetchEnabled = this.session.settings.get("fetch.enabled");
		assertLocalOnlyReadPaths(paths, fetchEnabled);
		await assertLocalOnlyReadPathsResolved(paths, this.session.cwd, fetchEnabled);
		const requestedTimeoutMs = timeout != null ? Math.round(timeout * 1000) : DEFAULT_SEARCH_TIMEOUT_MS;
		const timeoutMs = Math.min(MAX_SEARCH_TIMEOUT_MS, Math.max(MIN_SEARCH_TIMEOUT_MS, requestedTimeoutMs));
		const deadlineAt = Date.now() + timeoutMs;
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		let targetTimedOut = false;
		const throwIfSearchCancelled = (): void => {
			signal?.throwIfAborted();
			if (Date.now() >= deadlineAt) throw new Error("Aborted: Timeout");
			combinedSignal.throwIfAborted();
		};

		try {
			throwIfSearchCancelled();
			const normalizedPattern = pattern.trim();
			if (!normalizedPattern) {
				throw new ToolError("Pattern must not be empty");
			}

			if (grant) {
				// This is a search selector, never an artifact URL or filesystem path.
				let policyLoaded = false;
				try {
					const secretSnapshot = await loadOutboundSecretSnapshot(this.session.settings);
					policyLoaded = true;
					const secretEntries = secretSnapshot?.entries ?? [];
					throwIfSearchCancelled();
					retainDiscoverySecretPolicy(this.session, secretEntries);
					const result = await searchAcceptedArtifacts(
						grant.scope,
						pattern,
						AbortSignal.any([combinedSignal, grant.signal]),
						secretEntries,
					);
					const lines = result.hits.map(({ id, snippet }) => {
						const line = sanitizeDisplayLine(snippet.replace(/[\t\u2028\u2029]+/gu, " "));
						return `ID ${id}: ${line}`;
					});
					const text = lines.join("\n") || "No approved artifact matches";
					// Both the model-facing and display text come from this redacted text.
					const output = toolResult<SearchToolDetails>({ displayContent: text })
						.text(wrapUntrustedContent(text))
						.done();
					const check = "owner" in grant.scope.target ? takeDiscoveryDeliveryCheck(result) : grant.scope.isCurrent;
					if (!check?.()) throw new Error("artifact_search_scope_revoked");
					throwIfSearchCancelled();
					guardDiscoveryDelivery(output, check);
					return output;
				} catch {
					if (!policyLoaded) revokeArtifactDiscovery(this.session);
					throwIfSearchCancelled();
					throw new ToolError("Approved artifact discovery is unavailable for this query");
				}
			}

			const normalizedSkip = skip === undefined ? 0 : Number.isFinite(skip) ? Math.floor(skip) : Number.NaN;
			if (normalizedSkip < 0 || !Number.isFinite(normalizedSkip)) {
				throw new ToolError("Skip must be a non-negative number");
			}
			for (const entry of paths) {
				if (containsTopLevelComma(entry)) {
					throw new ToolError('paths is an array — pass ["a", "b"] not ["a,b"]');
				}
			}
			const {
				resolvedPaths,
				displayMap: archiveDisplayMap,
				displaySet: archiveDisplaySet,
				unreadable: archiveUnreadable,
				cleanup: cleanupArchiveScratch,
			} = await resolveArchiveSearchPaths(paths, this.session.cwd, fetchEnabled, combinedSignal);
			const artifacts = new Map<string, CapturedSearchArtifact>();
			let completedResult: AgentToolResult<SearchToolDetails> | undefined;
			try {
				throwIfSearchCancelled();
				if (archiveUnreadable.length > 0 && resolvedPaths.length === archiveUnreadable.length) {
					// All inputs were archive selectors we couldn't materialize; surface the
					// reason instead of a downstream "path not found" from the scope resolver.
					throw new ToolError(
						`Cannot search archive member(s): ${archiveUnreadable.join(", ")}. ` +
							`Read the file directly with \`read <archive>:<member>\` and grep the returned content, ` +
							`or pass a UTF-8 text member.`,
					);
				}
				const normalizedContextBefore = this.options.context ?? this.session.settings.get("search.contextBefore");
				const normalizedContextAfter = this.options.context ?? this.session.settings.get("search.contextAfter");
				const nativeMatchCap =
					this.options.totalMatchLimit === undefined
						? INTERNAL_TOTAL_CAP
						: Math.min(INTERNAL_TOTAL_CAP, this.options.totalMatchLimit + 1);
				const ignoreCase = i ?? false;
				const useGitignore = this.session.skipIgnoreFiles === true ? false : (gitignore ?? true);
				const patternHasNewline = normalizedPattern.includes("\n") || normalizedPattern.includes("\\n");
				const effectiveMultiline = patternHasNewline;

				const scope = await resolveToolSearchScope({
					rawPaths: resolvedPaths,
					cwd: this.session.cwd,
					settings: this.session.settings,
					getArtifactsDir: artifactOwner?.getArtifactsDir ?? this.session.getArtifactsDir,
					mcpManager: this.session.getMcpManager?.(),
					getAuthorizedArtifactsDirs:
						artifactOwner?.getAuthorizedArtifactsDirs ?? this.session.getAuthorizedArtifactsDirs,
					internalUrlAction: "search",
					captureArtifactPath: async url => {
						if (!assertArtifactOwner) throw new ToolError("Session artifact read is not authorized");
						assertArtifactOwner();
						const handler = InternalUrlRouter.instance().getHandler("artifact");
						if (!(handler instanceof ArtifactProtocolHandler))
							throw new ToolError("Artifact capture unavailable");
						const authority = artifactReadContext(this.session);
						const artifact = await handler.capture(parseInternalUrl(url), {
							...authority.context,
							...guardArtifactDirectories(authority.context, assertArtifactOwner),
						});
						assertArtifactOwner();
						const file = path.resolve(artifact.sourcePath);
						authority.validate(file);
						// Retain proofs, not all input bodies, across a multi-target search.
						if (!artifacts.has(file))
							artifacts.set(file, {
								read() {
									assertArtifactOwner();
									authority.validate(file);
									return artifact.readBytes(0, Math.min(ARTIFACT_GREP_BYTES, artifact.size));
								},
								validate() {
									assertArtifactOwner();
									authority.validate(file);
									artifact.validate();
								},
							});
						return file;
					},
					surfaceExactFilePaths: true,
					multipathStatHint: " (`paths` entries must each exist relative to cwd)",
					signal: combinedSignal,
				});
				throwIfSearchCancelled();
				const confinedTargets = [
					scope.searchPath,
					...(scope.multiTargets?.map(target => target.basePath) ?? []),
					...(scope.exactFilePaths ?? []),
				];
				for (const target of confinedTargets) await assertRealpathInsideActiveWorkspace(target);
				const { searchPath, isDirectory, multiTargets, exactFilePaths, missingPaths } = scope;
				// When the only input was an archive selector, surface that selector instead
				// of the temp scratch path the resolver substituted in.
				const scopePath =
					resolvedPaths.length === 1 && archiveDisplayMap.get(searchPath)
						? (archiveDisplayMap.get(searchPath) as string)
						: scope.scopePath;
				if (missingPaths.length > 0 && missingPaths.length === resolvedPaths.length) {
					const archiveHint =
						archiveUnreadable.length > 0
							? ` (archive members were not searchable: ${archiveUnreadable.join(", ")})`
							: "";
					throw new ToolError(
						`Path not found: ${missingPaths.join(", ")}; pass each path as its own array element${archiveHint}`,
					);
				}
				const { globFilter } = scope;

				const { GrepOutputMode, grep: nativeGrep } = await searchNatives();
				// A confined walk runs in a worker sandboxed to the root, so a target swapped
				// for an outside symlink after the check above cannot be followed.
				const confinedRoot = getActiveWorkspaceConfinement()?.root;
				const diskGrep = confinedRoot ? confinedGrep(confinedRoot) : (this.options.grep ?? nativeGrep);
				const grep: typeof grepFn = (options, onMatch) => {
					const artifact = artifacts.get(options.path);
					if (!artifact) return diskGrep(options, onMatch);
					return grepArtifactContent(artifact.read(), options, combinedSignal);
				};
				const effectiveOutputMode = GrepOutputMode.Content;
				// Multi-scope = more than one file may match. We fetch up to
				// INTERNAL_TOTAL_CAP matches from native grep, then in JS group by
				// file, apply a per-file cap (so one hot file doesn't crowd the
				// window), and round-robin emit from up to DEFAULT_FILE_LIMIT files.
				const isMultiScope = isDirectory || Boolean(exactFilePaths) || Boolean(multiTargets);
				const perFileMatchCap = isMultiScope ? MULTI_FILE_PER_FILE_MATCHES : SINGLE_FILE_MATCHES;

				// Run grep
				let result: GrepResult;
				try {
					if (exactFilePaths || multiTargets) {
						const matches: GrepMatch[] = [];
						let limitReached = false;
						let totalMatches = 0;
						let filesSearched = 0;
						const targets = exactFilePaths
							? exactFilePaths.map(filePath => ({
									basePath: filePath,
									glob: undefined as string | undefined,
								}))
							: (multiTargets ?? []);
						// A disk glob can overlap the captured file or another glob. Keep one
						// source per file, even if the captured source has no matches.
						const owners = artifacts.size ? new Map<string, (typeof targets)[number]>() : undefined;
						for (const target of targets) {
							throwIfSearchCancelled();
							// Calculate remaining timeout for this target and create a fresh signal
							// to avoid reusing the original combinedSignal across multiple grep calls.
							// issue #7892: multi-path grep hangs in SDK session host when signals are
							// reused across multiple native grep calls.
							const remainingMs = Math.max(0, deadlineAt - Date.now());
							if (remainingMs <= 0) throw new Error("Aborted: Timeout");
							// Create a fresh signal for each target to prevent signal reuse issues.
							// This avoids potential deadlocks when the same signal is shared across
							// multiple native grep invocations in SDK session host mode.
							const targetTimeoutSignal = AbortSignal.timeout(remainingMs);
							targetTimeoutSignal.addEventListener(
								"abort",
								() => {
									targetTimedOut = true;
								},
								{ once: true },
							);
							const targetSignal = signal ? AbortSignal.any([signal, targetTimeoutSignal]) : targetTimeoutSignal;
							const targetResult = await grep(
								{
									pattern: normalizedPattern,
									path: target.basePath,
									glob: target.glob,
									ignoreCase,
									multiline: effectiveMultiline,
									hidden: true,
									gitignore: useGitignore,
									cache: false,
									maxCount: nativeMatchCap,
									contextBefore: normalizedContextBefore,
									contextAfter: normalizedContextAfter,
									maxColumns: DEFAULT_MAX_COLUMN,
									mode: effectiveOutputMode,
									signal: targetSignal,
									timeoutMs: remainingMs,
								},
								undefined,
							);
							throwIfSearchCancelled();
							limitReached = limitReached || Boolean(targetResult.limitReached);
							totalMatches += targetResult.totalMatches;
							filesSearched += targetResult.filesSearched;
							for (const match of targetResult.matches) {
								const absolute = path.resolve(target.basePath, match.path);
								if (owners) {
									if (artifacts.has(absolute) && target.basePath !== absolute) continue;
									const owner = owners.get(absolute);
									if (owner && owner !== target) continue;
									owners.set(absolute, target);
								}
								const rebased = path.relative(searchPath, absolute).replace(/\\/g, "/");
								matches.push({ ...match, path: rebased });
							}
						}
						result = {
							matches,
							totalMatches: exactFilePaths || owners ? matches.length : totalMatches,
							filesWithMatches: new Set(matches.map(match => match.path)).size,
							filesSearched: exactFilePaths ? exactFilePaths.length : filesSearched,
							limitReached,
						};
					} else {
						result = await grep(
							{
								pattern: normalizedPattern,
								path: searchPath,
								glob: globFilter,
								ignoreCase,
								multiline: effectiveMultiline,
								hidden: true,
								gitignore: useGitignore,
								cache: false,
								maxCount: nativeMatchCap,
								contextBefore: normalizedContextBefore,
								contextAfter: normalizedContextAfter,
								maxColumns: DEFAULT_MAX_COLUMN,
								mode: effectiveOutputMode,
								signal: combinedSignal,
								timeoutMs,
							},
							undefined,
						);
						throwIfSearchCancelled();
					}
				} catch (err) {
					if (err instanceof Error && err.message.startsWith("regex parse error")) {
						throw new ToolError(err.message);
					}
					throw err;
				}
				const credentialBoundary = getActiveCredentialBoundary();
				if (credentialBoundary) {
					const allowedMatches: GrepMatch[] = [];
					for (const match of result.matches) {
						const absolute =
							match.path === ""
								? searchPath
								: path.isAbsolute(match.path)
									? match.path
									: path.resolve(searchPath, match.path);
						if (await credentialBoundary.isProtected(absolute)) continue;
						allowedMatches.push(match);
					}
					if (allowedMatches.length !== result.matches.length) {
						result = {
							...result,
							matches: allowedMatches,
							totalMatches: allowedMatches.length,
							filesWithMatches: new Set(allowedMatches.map(match => match.path)).size,
						};
					}
				}
				if (archiveDisplayMap.size > 0) {
					for (const match of result.matches) {
						let abs: string;
						if (match.path === "") abs = searchPath;
						else if (path.isAbsolute(match.path)) abs = match.path;
						else abs = path.resolve(searchPath, match.path);
						const display = archiveDisplayMap.get(abs);
						if (display) match.path = display;
					}
				}

				const formatPath = (filePath: string): string =>
					archiveDisplaySet.has(filePath)
						? filePath
						: formatResultPath(filePath, isDirectory, searchPath, this.session.cwd);

				// Group matches by file in encounter order. Detect per-file overflow
				// BEFORE truncation so the renderer can surface that a hot file was
				// trimmed for diversity.
				const fileOrder: string[] = [];
				const matchesByPath = new Map<string, GrepMatch[]>();
				for (const match of result.matches) {
					if (!matchesByPath.has(match.path)) {
						fileOrder.push(match.path);
						matchesByPath.set(match.path, []);
					}
					matchesByPath.get(match.path)!.push(match);
				}
				let perFileLimitReached = false;
				for (const file of fileOrder) {
					const list = matchesByPath.get(file)!;
					if (list.length > perFileMatchCap) {
						perFileLimitReached = true;
						list.length = perFileMatchCap;
					}
				}
				const totalFiles = fileOrder.length;
				// Single-file scopes can't paginate — there is one file by definition.
				const canPaginate = isMultiScope;
				const skipFiles = canPaginate ? Math.min(normalizedSkip, totalFiles) : 0;
				const windowFiles = canPaginate ? fileOrder.slice(skipFiles, skipFiles + DEFAULT_FILE_LIMIT) : fileOrder;
				const fileLimitReached = canPaginate && totalFiles > skipFiles + DEFAULT_FILE_LIMIT;
				const selectedMatches: GrepMatch[] = [];
				if (windowFiles.length > 0) {
					const lists = windowFiles.map(file => matchesByPath.get(file) ?? []);
					const cursors = new Array<number>(lists.length).fill(0);
					let anyAdded = true;
					while (anyAdded) {
						anyAdded = false;
						for (let i = 0; i < lists.length; i++) {
							if (cursors[i] < lists[i].length) {
								selectedMatches.push(lists[i][cursors[i]++]);
								anyAdded = true;
							}
						}
					}
				}
				const explicitMatchLimitReached =
					this.options.totalMatchLimit !== undefined &&
					(selectedMatches.length > this.options.totalMatchLimit || result.limitReached);
				if (this.options.totalMatchLimit !== undefined && selectedMatches.length > this.options.totalMatchLimit) {
					selectedMatches.length = this.options.totalMatchLimit;
				}
				const nextSkip = skipFiles + windowFiles.length;
				const limitMessage = fileLimitReached
					? `Showing files ${skipFiles + 1}-${nextSkip} of ${totalFiles}. Use skip=${nextSkip} for the next page, or narrow paths/pattern.`
					: "";
				const { record: recordFile, list: fileList } = createFileRecorder();
				const fileMatchCounts = new Map<string, number>();
				const archiveNote =
					archiveUnreadable.length > 0
						? `Skipped archive entries (search supports text members only): ${archiveUnreadable.join(", ")}`
						: undefined;
				// Suppress entries we already explained via archiveNote — they would otherwise
				// double up (the unreadable selector also failed the scope's existence check).
				const archiveUnreadablePaths = new Set(archiveUnreadable.map(s => s.replace(/ \(.*\)$/, "")));
				const missingPathsForNote = missingPaths.filter(p => !archiveUnreadablePaths.has(p));
				const missingPathsNote =
					missingPathsForNote.length > 0 ? `Skipped missing paths: ${missingPathsForNote.join(", ")}` : undefined;
				const warningNote =
					[missingPathsNote, archiveNote].filter((s): s is string => Boolean(s)).join("\n") || undefined;
				if (selectedMatches.length === 0) {
					const details: SearchToolDetails = {
						scopePath,
						searchPath,
						matchCount: 0,
						fileCount: 0,
						files: [],
						truncated: false,
						missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
					};
					const text = warningNote ? `No matches found\n${warningNote}` : "No matches found";
					completedResult = toolResult(details).text(wrapUntrustedContent(text)).done();
					return completedResult;
				}
				const outputLines: string[] = [];
				let linesTruncated = false;
				const matchesByFile = new Map<string, GrepMatch[]>();
				for (const match of selectedMatches) {
					const relativePath = formatPath(match.path);
					recordFile(relativePath);
					if (!matchesByFile.has(relativePath)) {
						matchesByFile.set(relativePath, []);
					}
					matchesByFile.get(relativePath)!.push(match);
				}
				const displayLines: string[] = [];
				const renderMatchesForFile = (relativePath: string): { model: string[]; display: string[] } => {
					const modelOut: string[] = [];
					const displayOut: string[] = [];
					const fileMatches = matchesByFile.get(relativePath) ?? [];
					const lineNumberWidth = fileMatches.reduce((width, match) => {
						let nextWidth = Math.max(width, String(match.lineNumber).length);
						for (const ctx of match.contextBefore ?? []) {
							nextWidth = Math.max(nextWidth, String(ctx.lineNumber).length);
						}
						for (const ctx of match.contextAfter ?? []) {
							nextWidth = Math.max(nextWidth, String(ctx.lineNumber).length);
						}
						return nextWidth;
					}, 0);
					const redactor = activeOutputRedactor();
					if (redactor) {
						const emittedLines: Array<{ lineNumber: number; line: string }> = [];
						for (const match of fileMatches) {
							if (match.contextBefore) emittedLines.push(...match.contextBefore);
							emittedLines.push(match);
							if (match.contextAfter) emittedLines.push(...match.contextAfter);
						}
						redactContiguousSearchLines(emittedLines, redactor);
					}
					let lastEmittedLine: number | undefined;
					const gutterPad = " ".repeat(lineNumberWidth + 1);
					for (const match of fileMatches) {
						const pushLine = (lineNumber: number, line: string, isMatch: boolean, _recordable: boolean) => {
							if (lastEmittedLine !== undefined && lineNumber > lastEmittedLine + 1) {
								modelOut.push("...");
								displayOut.push(`${gutterPad}│...`);
							}
							modelOut.push(formatMatchLine(lineNumber, line, isMatch));
							displayOut.push(formatCodeFrameLine(isMatch ? "*" : " ", lineNumber, line, lineNumberWidth));
							lastEmittedLine = lineNumber;
						};
						if (match.contextBefore) {
							for (const ctx of match.contextBefore) {
								pushLine(ctx.lineNumber, ctx.line, false, true);
							}
						}
						pushLine(match.lineNumber, match.line, true, !match.truncated);
						if (match.truncated) {
							linesTruncated = true;
						}
						if (match.contextAfter) {
							for (const ctx of match.contextAfter) {
								pushLine(ctx.lineNumber, ctx.line, false, true);
							}
						}
						fileMatchCounts.set(relativePath, (fileMatchCounts.get(relativePath) ?? 0) + 1);
					}
					return { model: modelOut, display: displayOut };
				};
				if (isDirectory) {
					const grouped = formatGroupedFiles(fileList, relativePath => {
						const rendered = renderMatchesForFile(relativePath);
						return {
							modelLines: rendered.model,
							displayLines: rendered.display,
							skip: rendered.model.length === 0,
						};
					});
					outputLines.push(...grouped.model);
					displayLines.push(...grouped.display);
				} else {
					for (const relativePath of fileList) {
						const rendered = renderMatchesForFile(relativePath);
						outputLines.push(...rendered.model);
						displayLines.push(...rendered.display);
					}
				}
				if (limitMessage) {
					outputLines.push("", limitMessage);
				}
				if (warningNote) {
					outputLines.push("", warningNote);
				}
				const rawOutput = outputLines.join("\n");
				const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
				const output = truncation.content;
				const displayText = displayLines.join("\n");
				const truncated = Boolean(
					fileLimitReached || perFileLimitReached || result.limitReached || truncation.truncated || linesTruncated,
				);
				const details: SearchToolDetails = {
					scopePath,
					searchPath,
					matchCount: selectedMatches.length,
					fileCount: fileList.length,
					files: fileList,
					fileMatches: fileList.map(path => ({
						path,
						count: fileMatchCounts.get(path) ?? 0,
					})),
					truncated,
					fileLimitReached: fileLimitReached ? DEFAULT_FILE_LIMIT : undefined,
					perFileLimitReached: explicitMatchLimitReached
						? this.options.totalMatchLimit
						: perFileLimitReached
							? perFileMatchCap
							: undefined,
					displayContent: displayText,
					missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
				};
				if (truncation.truncated) details.truncation = truncation;
				if (linesTruncated) details.linesTruncated = true;
				const resultBuilder = toolResult(details)
					.text(wrapUntrustedContent(output))
					.limits({ columnMax: linesTruncated ? DEFAULT_MAX_COLUMN : undefined });
				if (truncation.truncated) {
					resultBuilder.truncation(truncation, { direction: "head" });
				}
				throwIfSearchCancelled();
				completedResult = resultBuilder.done();
				return completedResult;
			} finally {
				await cleanupArchiveScratch();
				if (completedResult) {
					throwIfSearchCancelled();
					for (const artifact of artifacts.values()) artifact.validate();
					assertArtifactOwner?.();
					throwIfSearchCancelled();
				}
			}
		} catch (error) {
			const nativeTimedOut = error instanceof Error && error.message === "Aborted: Timeout";
			if ((timeoutSignal.aborted || targetTimedOut || nativeTimedOut) && !signal?.aborted) {
				const seconds = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}` : (timeoutMs / 1000).toFixed(1);
				throw new ToolError(`Search timed out after ${seconds}s; increase timeout or narrow paths/pattern`);
			}
			if (combinedSignal.aborted || (error instanceof Error && error.name === "AbortError")) {
				throw new ToolAbortError();
			}
			throw error;
		}
	}
}

// =============================================================================
// TUI Renderer
// =============================================================================

interface SearchRenderArgs {
	pattern: string;
	paths?: string[];
	i?: boolean;
	gitignore?: boolean;
	skip?: number;
	timeout?: number;
}

const COLLAPSED_TEXT_LIMIT = PREVIEW_LIMITS.COLLAPSED_LINES * 2;

export const searchToolRenderer = {
	inline: true,
	renderCall(args: SearchRenderArgs, _options: RenderResultOptions, uiTheme: Theme): Component {
		const meta: string[] = [];
		if (args.paths?.length) meta.push(`in ${args.paths.join(", ")}`);
		if (args.i) meta.push("case:insensitive");
		if (args.gitignore === false) meta.push("gitignore:false");
		if (args.skip !== undefined && args.skip > 0) meta.push(`skip:${args.skip}`);
		if (args.timeout !== undefined && args.timeout !== 5) meta.push(`timeout:${args.timeout}s`);

		const text = renderStatusLine(
			{ icon: "pending", title: "Search", description: args.pattern || "?", meta },
			uiTheme,
		);
		return new Text(text, 0, 0);
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: SearchToolDetails; isError?: boolean },
		options: RenderResultOptions,
		uiTheme: Theme,
		args?: SearchRenderArgs,
	): Component {
		const details = result.details;

		if (result.isError || details?.error) {
			const errorText = details?.error || result.content?.find(c => c.type === "text")?.text || "Unknown error";
			return new Text(formatErrorMessage(errorText, uiTheme), 0, 0);
		}

		const hasDetailedData = details?.matchCount !== undefined || details?.fileCount !== undefined;

		if (!hasDetailedData) {
			const textContent = result.details?.displayContent ?? result.content?.find(c => c.type === "text")?.text;
			if (!textContent || textContent === "No matches found") {
				return new Text(formatEmptyMessage("No matches found", uiTheme), 0, 0);
			}
			const lines = textContent.split("\n").filter(line => line.trim() !== "");
			const description = args?.pattern ?? undefined;
			const header = renderStatusLine(
				{ icon: "success", title: "Search", description, meta: [formatCount("item", lines.length)] },
				uiTheme,
			);
			return createCachedComponent(
				() => options.expanded,
				width => {
					const listLines = renderTreeList(
						{
							items: lines,
							expanded: options.expanded,
							maxCollapsed: COLLAPSED_TEXT_LIMIT,
							maxCollapsedLines: COLLAPSED_TEXT_LIMIT,
							itemType: "item",
							renderItem: line => uiTheme.fg("toolOutput", line),
						},
						uiTheme,
					);
					return [header, ...listLines].map(l => truncateToWidth(l, width, Ellipsis.Omit));
				},
			);
		}

		const matchCount = details?.matchCount ?? 0;
		const fileCount = details?.fileCount ?? 0;
		const metaTruncation = details?.meta?.truncation;
		const truncation = hasTruncatedOutput(metaTruncation) ? metaTruncation : undefined;
		const limits = details?.meta?.limits;
		const truncated = Boolean(details?.truncated || truncation || limits?.columnTruncated);

		const missingPathsList = details?.missingPaths ?? [];
		const missingNote =
			missingPathsList.length > 0
				? uiTheme.fg("warning", `skipped missing: ${missingPathsList.join(", ")}`)
				: undefined;

		if (matchCount === 0) {
			const header = renderStatusLine(
				{ icon: "warning", title: "Search", description: args?.pattern, meta: ["0 matches"] },
				uiTheme,
			);
			const lines = [header, formatEmptyMessage("No matches found", uiTheme)];
			if (missingNote) lines.push(missingNote);
			return new Text(lines.join("\n"), 0, 0);
		}

		const summaryParts = [formatCount("match", matchCount), formatCount("file", fileCount)];
		const meta = [...summaryParts];
		if (details?.scopePath) meta.push(`in ${details.scopePath}`);
		if (truncated) meta.push(uiTheme.fg("warning", "truncated"));
		const description = args?.pattern ?? undefined;
		const header = renderStatusLine(
			{ icon: truncated ? "warning" : "success", title: "Search", description, meta },
			uiTheme,
		);

		const textContent = result.details?.displayContent ?? result.content?.find(c => c.type === "text")?.text ?? "";
		const matchGroups = splitGroupsByBlankLine(textContent.split("\n"));

		const renderedFileLimit = details?.fileLimitReached;
		const renderedPerFileLimit = details?.perFileLimitReached;
		const truncationReasons: string[] = [];
		if (renderedFileLimit) truncationReasons.push(`first ${renderedFileLimit} files (skip to paginate)`);
		if (renderedPerFileLimit) truncationReasons.push(`first ${renderedPerFileLimit} matches per file`);
		if (truncation) truncationReasons.push(truncation.truncatedBy === "lines" ? "line limit" : "size limit");
		if (limits?.columnTruncated) truncationReasons.push(`line length ${limits.columnTruncated.maxColumn}`);
		if (truncation?.artifactId) truncationReasons.push(formatFullOutputReference(truncation.artifactId));

		const extraLines: string[] = [];
		if (truncationReasons.length > 0) {
			extraLines.push(uiTheme.fg("warning", `truncated: ${truncationReasons.join(", ")}`));
		}
		if (missingNote) extraLines.push(missingNote);

		return createCachedComponent(
			() => options.expanded,
			width => {
				const collapsedMatchLineBudget = Math.max(COLLAPSED_TEXT_LIMIT - extraLines.length, 0);
				const matchLines = renderGroupedFileTree({
					groups: matchGroups,
					expanded: options.expanded,
					maxCollapsedLines: collapsedMatchLineBudget,
					itemType: "match",
					uiTheme,
					searchPath: details?.searchPath,
				});
				return [header, ...matchLines, ...extraLines].map(l => truncateToWidth(l, width, Ellipsis.Omit));
			},
		);
	},
	mergeCallAndResult: true,
};
