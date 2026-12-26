import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import type { Component } from "@gajae-code/tui";
import { isEnoent, isRecord, pathIsWithin, prompt, sanitizeText, untilAborted } from "@gajae-code/utils";
import * as z from "zod/v4";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { InternalUrlRouter } from "../internal-urls";
import type { LocalProtocolOptions } from "../internal-urls/local-protocol";
import { parseInternalUrl } from "../internal-urls/parse";
import {
	createLspWritethrough,
	createNoopWritethrough,
	type FileDiagnosticsResult,
	type WritethroughCallback,
} from "../lsp";
import { getLanguageFromPath, highlightCode, type Theme } from "../modes/theme/theme";
import writeDescription from "../prompts/tools/write.md" with { type: "text" };
import type { ToolSession } from "../sdk";
import { Ellipsis, Hasher, type RenderCache, renderStatusLine, sanitizeStatusLineText, truncateToWidth } from "../tui";
import { sanitizeWithOptionalSixelPassthrough } from "../utils/sixel";
import { parseArchivePathCandidates } from "./archive-reader";
import { formatFileWriteError, writeFileAtomically } from "./atomic-file-write";
import { assertEditableFile } from "./auto-generated-guard";
import {
	type ConflictEntry,
	expandContentTokens,
	getConflictHistory,
	parseConflictUri,
	spliceConflict,
} from "./conflict-detect";
import { invalidateFsScanAfterWrite } from "./fs-cache-invalidation";
import { type OutputMeta, outputMeta } from "./output-meta";
import {
	assertRealpathInsideActiveWorkspace,
	assertWritableInsideActiveWorkspace,
	existsInsideActiveWorkspace,
	formatPathRelativeToCwd,
	getActiveWorkspaceConfinement,
	readFileBytesInsideActiveWorkspace,
	readFileTextInsideActiveWorkspace,
	statInsideActiveWorkspace,
} from "./path-utils";
import { enforcePlanModeWrite, resolvePlanPath } from "./plan-mode-guard";
import {
	formatDiagnostics,
	formatExpandHint,
	formatMoreItems,
	formatStatusIcon,
	formatTitle,
	getLspBatchRequest,
	replaceTabs,
	shortenPath,
} from "./render-utils";
import {
	assertSqliteAvailableInActiveWorkspace,
	deleteRowByKey,
	deleteRowByRowId,
	insertRow,
	isSqliteFile,
	parseSqlitePathCandidates,
	resolveTableRowLookup,
	updateRowByKey,
	updateRowByRowId,
} from "./sqlite-reader";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

let fflateModulePromise: Promise<typeof import("fflate")> | undefined;
async function loadFflate(): Promise<typeof import("fflate")> {
	if (!fflateModulePromise) fflateModulePromise = import("fflate");
	return fflateModulePromise;
}

const writeSchema = z.object({
	path: z.string().describe("file path"),
	content: z.string().describe("file content"),
});

export type WriteToolInput = z.infer<typeof writeSchema>;

/** Details returned by the write tool for TUI rendering */
export interface WriteToolDetails {
	diagnostics?: FileDiagnosticsResult;
	meta?: OutputMeta;
}

/**
 * Append a trailing note line to the first text block of a tool result.
 * Mutates `result` in place (the result object is owned by this call).
 */
function appendNoteToResult(result: AgentToolResult<WriteToolDetails>, note: string): void {
	const firstText = result.content.find(
		(block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string",
	);
	if (firstText) {
		firstText.text = firstText.text.length > 0 ? `${firstText.text}\n${note}` : note;
	} else {
		result.content.push({ type: "text", text: note });
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Tool Class
// ═══════════════════════════════════════════════════════════════════════════

type WriteParams = WriteToolInput;

interface ResolvedArchiveWritePath {
	absolutePath: string;
	archivePath: string;
	archiveSubPath: string;
	exists: boolean;
}

interface ResolvedSqliteWritePath {
	absolutePath: string;
	sqlitePath: string;
	table: string;
	key?: string;
	exists: boolean;
}

function isArchivePathNotFound(error: unknown): boolean {
	if (isEnoent(error)) return true;
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOTDIR";
}

function normalizeArchiveWriteSubPath(rawPath: string): string {
	const normalized = rawPath.replace(/\\/g, "/");
	if (normalized.length === 0) {
		throw new ToolError("Archive write path must target a file inside the archive");
	}
	if (normalized.endsWith("/")) {
		throw new ToolError("Archive write path must target a file, not a directory");
	}

	const parts = normalized.split("/");
	const normalizedParts: string[] = [];
	for (const part of parts) {
		if (!part || part === ".") continue;
		if (part === "..") {
			throw new ToolError("Archive path cannot contain '..'");
		}
		normalizedParts.push(part);
	}

	if (normalizedParts.length === 0) {
		throw new ToolError("Archive write path must target a file inside the archive");
	}

	return normalizedParts.join("/");
}

function parseSqliteWriteTarget(subPath: string, queryString: string): { table: string; key?: string } {
	if (queryString.trim().length > 0) {
		throw new ToolError("SQLite write paths do not support query parameters");
	}

	const normalized = subPath.replace(/^:+/, "").trim();
	if (!normalized) {
		throw new ToolError("SQLite write path must target a table");
	}

	const separatorIndex = normalized.indexOf(":");
	const table = separatorIndex === -1 ? normalized : normalized.slice(0, separatorIndex);
	const key = separatorIndex === -1 ? undefined : normalized.slice(separatorIndex + 1);
	if (!table) {
		throw new ToolError("SQLite write path must target a table");
	}
	if (key !== undefined && key.length === 0) {
		throw new ToolError("SQLite row writes require a non-empty row key");
	}

	return { table, key };
}

/**
 * Publish a rewritten archive. A confined session writes through the pinned walk, so a
 * path a shell swapped for an outside symlink after the check fails instead of being
 * followed; the pathname-based atomic writer would follow it.
 */
async function publishArchiveBytes(
	absolutePath: string,
	bytes: Uint8Array,
	localProtocolOptions?: LocalProtocolOptions,
): Promise<void> {
	const confinement = getActiveWorkspaceConfinement();
	if (confinement) await confinement.writeFile(absolutePath, bytes);
	else await writeFileAtomically(absolutePath, bytes, { localProtocolOptions });
}

/**
 * `new Database` follows symlinks. A lexical path inside the workspace can
 * still name a file outside it, so open only the real path that stays inside
 * the same session workspace an ordinary write resolves against.
 */
async function realSqliteDatabaseInWorkspace(
	workspaceRoot: string,
	absolutePath: string,
	signal?: AbortSignal,
): Promise<string> {
	signal?.throwIfAborted();
	let realPath: string;
	try {
		realPath = await fs.realpath(absolutePath);
	} catch (error) {
		if (isEnoent(error)) throw error;
		throw new ToolError(error instanceof Error ? error.message : String(error));
	}
	signal?.throwIfAborted();
	if (!pathIsWithin(workspaceRoot, realPath)) {
		throw new ToolError(`SQLite write target resolves outside the workspace: ${absolutePath}`);
	}
	return realPath;
}

/**
 * Write tool implementation.
 *
 * Creates or overwrites files with optional LSP formatting and diagnostics.
 */
export class WriteTool implements AgentTool<typeof writeSchema, WriteToolDetails> {
	readonly name = "write";
	readonly label = "Write";
	readonly description: string;
	readonly parameters = writeSchema;
	readonly nonAbortable = true;
	readonly strict = true;
	readonly concurrency = "exclusive";
	readonly loadMode = "discoverable";
	readonly summary = "Write content to a file (creates or overwrites)";

	/** Stream matchers should see the real file content, not its JSON-escaped argument encoding. */
	matcherDigest(args: unknown): string | undefined {
		if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
		const content = (args as Partial<WriteParams>).content;
		return typeof content === "string" ? content : undefined;
	}

	readonly #writethrough: WritethroughCallback;

	constructor(private readonly session: ToolSession) {
		const enableLsp = session.enableLsp ?? true;
		const enableFormat = enableLsp && session.settings.get("lsp.formatOnWrite");
		const enableDiagnostics = enableLsp && session.settings.get("lsp.diagnosticsOnWrite");
		const localProtocolOptions = session.getLocalProtocolOptions?.();
		this.#writethrough = enableLsp
			? createLspWritethrough(session.cwd, { enableFormat, enableDiagnostics, localProtocolOptions })
			: createNoopWritethrough(localProtocolOptions);
		this.description = prompt.render(writeDescription);
	}

	async #resolveArchiveWritePath(writePath: string): Promise<ResolvedArchiveWritePath | null> {
		const candidates = parseArchivePathCandidates(writePath).filter(candidate => candidate.archivePath !== writePath);
		if (candidates.length === 0) {
			return null;
		}

		const fallbackCandidate = candidates[candidates.length - 1]!;
		const fallback: ResolvedArchiveWritePath = {
			absolutePath: resolvePlanPath(this.session, fallbackCandidate.archivePath),
			archivePath: fallbackCandidate.archivePath,
			archiveSubPath: normalizeArchiveWriteSubPath(fallbackCandidate.subPath),
			exists: false,
		};
		await assertRealpathInsideActiveWorkspace(fallback.absolutePath);

		for (const candidate of candidates) {
			const absolutePath = resolvePlanPath(this.session, candidate.archivePath);
			await assertRealpathInsideActiveWorkspace(absolutePath);
			let stat: { isDirectory: boolean; size: number; specialKind: string | undefined };
			try {
				stat = await statInsideActiveWorkspace(absolutePath);
			} catch (error) {
				if (isArchivePathNotFound(error)) continue;
				throw error;
			}
			if (stat.isDirectory) continue;
			if (stat.specialKind) {
				throw new ToolError(
					`Cannot open '${candidate.archivePath}': it is a ${stat.specialKind}, not a regular file or directory.`,
				);
			}
			return {
				absolutePath,
				archivePath: candidate.archivePath,
				archiveSubPath: normalizeArchiveWriteSubPath(candidate.subPath),
				exists: true,
			};
		}

		return fallback;
	}

	async #writeArchiveEntry(
		content: string,
		resolvedArchivePath: ResolvedArchiveWritePath,
	): Promise<AgentToolResult<WriteToolDetails>> {
		const isZip = resolvedArchivePath.absolutePath.toLowerCase().endsWith(".zip");

		if (isZip) {
			const zipEntries: Record<string, Uint8Array> = {};

			if (resolvedArchivePath.exists) {
				try {
					const bytes = await readFileBytesInsideActiveWorkspace(resolvedArchivePath.absolutePath);
					const { unzipSync } = await loadFflate();
					const existing = unzipSync(new Uint8Array(bytes));
					for (const [entryPath, data] of Object.entries(existing)) {
						zipEntries[entryPath.replace(/\\/g, "/")] = data;
					}
				} catch (error) {
					throw new ToolError(error instanceof Error ? error.message : String(error));
				}
			}

			zipEntries[resolvedArchivePath.archiveSubPath] = new TextEncoder().encode(content);

			try {
				const { zipSync } = await loadFflate();
				const zipBuffer = zipSync(zipEntries);
				await publishArchiveBytes(
					resolvedArchivePath.absolutePath,
					zipBuffer,
					this.session.getLocalProtocolOptions?.(),
				);
			} catch (error) {
				throw new ToolError(formatFileWriteError(error, resolvedArchivePath.absolutePath, { destUnchanged: true }));
			}
		} else {
			const archiveEntries: Record<string, string | File> = {};
			if (resolvedArchivePath.exists) {
				let archive: Bun.Archive;
				try {
					archive = new Bun.Archive(await readFileBytesInsideActiveWorkspace(resolvedArchivePath.absolutePath));
				} catch (error) {
					throw new ToolError(error instanceof Error ? error.message : String(error));
				}

				let files: Map<string, File>;
				try {
					files = await archive.files();
				} catch (error) {
					throw new ToolError(error instanceof Error ? error.message : String(error));
				}

				for (const [entryPath, file] of files) {
					archiveEntries[entryPath.replace(/\\/g, "/")] = file;
				}
			}

			archiveEntries[resolvedArchivePath.archiveSubPath] = content;

			try {
				const archive = new Bun.Archive(archiveEntries);
				const archiveBytes = await archive.bytes();
				await publishArchiveBytes(
					resolvedArchivePath.absolutePath,
					archiveBytes,
					this.session.getLocalProtocolOptions?.(),
				);
			} catch (error) {
				throw new ToolError(formatFileWriteError(error, resolvedArchivePath.absolutePath, { destUnchanged: true }));
			}
		}

		invalidateFsScanAfterWrite(resolvedArchivePath.absolutePath);
		const outputPath = `${formatPathRelativeToCwd(resolvedArchivePath.absolutePath, this.session.cwd)}:${
			resolvedArchivePath.archiveSubPath
		}`;
		return {
			content: [{ type: "text", text: `Successfully wrote ${content.length} bytes to ${outputPath}` }],
			details: {},
		};
	}

	async #resolveSqliteWritePath(writePath: string): Promise<ResolvedSqliteWritePath | null> {
		const candidates = parseSqlitePathCandidates(writePath).filter(candidate => candidate.sqlitePath !== writePath);
		if (candidates.length === 0) {
			return null;
		}

		const fallbackCandidate = candidates[candidates.length - 1]!;
		const fallbackTarget = parseSqliteWriteTarget(fallbackCandidate.subPath, fallbackCandidate.queryString);
		const fallback: ResolvedSqliteWritePath = {
			absolutePath: resolvePlanPath(this.session, fallbackCandidate.sqlitePath),
			sqlitePath: fallbackCandidate.sqlitePath,
			table: fallbackTarget.table,
			key: fallbackTarget.key,
			exists: false,
		};
		await assertRealpathInsideActiveWorkspace(fallback.absolutePath);

		let sawExistingNonSqlite = false;
		for (const candidate of candidates) {
			const target = parseSqliteWriteTarget(candidate.subPath, candidate.queryString);
			const absolutePath = resolvePlanPath(this.session, candidate.sqlitePath);
			await assertRealpathInsideActiveWorkspace(absolutePath);
			let stat: { isDirectory: boolean; size: number; specialKind: string | undefined };
			try {
				stat = await statInsideActiveWorkspace(absolutePath);
			} catch (error) {
				if (isArchivePathNotFound(error)) continue;
				throw error;
			}
			if (stat.isDirectory) continue;
			if (stat.specialKind) {
				throw new ToolError(
					`Cannot open '${candidate.sqlitePath}': it is a ${stat.specialKind}, not a regular file or directory.`,
				);
			}
			if (!(await isSqliteFile(absolutePath))) {
				sawExistingNonSqlite = true;
				continue;
			}

			return {
				absolutePath,
				sqlitePath: candidate.sqlitePath,
				table: target.table,
				key: target.key,
				exists: true,
			};
		}

		if (sawExistingNonSqlite) {
			return null;
		}

		return fallback;
	}

	async #writeSqliteRow(
		displayPath: string,
		content: string,
		resolvedSqlitePath: ResolvedSqliteWritePath,
		signal?: AbortSignal,
	): Promise<AgentToolResult<WriteToolDetails>> {
		let db: Database | null = null;
		try {
			assertSqliteAvailableInActiveWorkspace();
			if (!resolvedSqlitePath.exists) {
				throw new ToolError(`SQLite database '${displayPath}' not found`);
			}

			const realDatabasePath = await realSqliteDatabaseInWorkspace(
				this.session.cwd,
				resolvedSqlitePath.absolutePath,
				signal,
			);
			signal?.throwIfAborted();
			db = new Database(realDatabasePath, { create: false, strict: true });
			db.run("PRAGMA busy_timeout = 3000");

			const trimmedContent = content.trim();
			let resultText: string;
			if (trimmedContent.length === 0) {
				if (!resolvedSqlitePath.key) {
					throw new ToolError("SQLite deletes require a row key in the path");
				}

				const lookup = resolveTableRowLookup(db, resolvedSqlitePath.table);
				const deleted =
					lookup.kind === "pk"
						? deleteRowByKey(db, resolvedSqlitePath.table, lookup, resolvedSqlitePath.key)
						: deleteRowByRowId(db, resolvedSqlitePath.table, resolvedSqlitePath.key);
				resultText =
					deleted > 0
						? `Deleted row '${resolvedSqlitePath.key}' from ${resolvedSqlitePath.table}`
						: `No row deleted from ${resolvedSqlitePath.table} for key '${resolvedSqlitePath.key}'`;
			} else {
				let parsedContent: unknown;
				try {
					parsedContent = Bun.JSON5.parse(content);
				} catch (error) {
					throw new ToolError(
						`SQLite write content must be valid JSON5: ${error instanceof Error ? error.message : String(error)}`,
					);
				}

				if (!isRecord(parsedContent)) {
					throw new ToolError("SQLite write content must be a JSON object");
				}

				if (resolvedSqlitePath.key) {
					const lookup = resolveTableRowLookup(db, resolvedSqlitePath.table);
					const updated =
						lookup.kind === "pk"
							? updateRowByKey(db, resolvedSqlitePath.table, lookup, resolvedSqlitePath.key, parsedContent)
							: updateRowByRowId(db, resolvedSqlitePath.table, resolvedSqlitePath.key, parsedContent);
					resultText =
						updated > 0
							? `Updated row '${resolvedSqlitePath.key}' in ${resolvedSqlitePath.table}`
							: `No row updated in ${resolvedSqlitePath.table} for key '${resolvedSqlitePath.key}'`;
				} else {
					insertRow(db, resolvedSqlitePath.table, parsedContent);
					resultText = `Inserted row into ${resolvedSqlitePath.table}`;
				}
			}

			invalidateFsScanAfterWrite(resolvedSqlitePath.absolutePath);
			return toolResult<WriteToolDetails>({}).text(resultText).sourcePath(resolvedSqlitePath.absolutePath).done();
		} catch (error) {
			if (isEnoent(error)) {
				throw new ToolError(`SQLite database '${displayPath}' not found`);
			}
			if (error instanceof ToolError) {
				throw error;
			}
			throw new ToolError(error instanceof Error ? error.message : String(error));
		} finally {
			db?.close();
		}
	}

	/**
	 * Resolve a single `conflict://<N>` write by splicing the recorded
	 * marker region in the registered file with `replacementContent`,
	 * then routing the new file content through the normal writethrough
	 * pipeline so LSP format/diagnostics still run.
	 *
	 * Entry ids are session-stable: they keep working even after later
	 * writes resolve other blocks in the same file. The recorded range
	 * is re-validated on disk before splicing so an out-of-band edit
	 * surfaces as a clear error instead of corrupting the file.
	 */
	async #resolveConflict(
		entry: ConflictEntry,
		replacementContent: string,
		signal: AbortSignal | undefined,
		context: AgentToolContext | undefined,
	): Promise<AgentToolResult<WriteToolDetails>> {
		const absolutePath = entry.absolutePath;
		enforcePlanModeWrite(this.session, absolutePath, { op: "update" });
		// The conflict was registered by an earlier call; the path may have been
		// swapped since. Re-check it before the existence check, so an outside target
		// fails the same way whether or not it exists, and read through the confined
		// helper, whose writethrough counterpart publishes through the same pinned walk.
		await assertRealpathInsideActiveWorkspace(absolutePath);
		if (!(await existsInsideActiveWorkspace(absolutePath, fs.exists))) {
			throw new ToolError(`Conflict #${entry.id} target '${entry.displayPath}' no longer exists.`);
		}
		const expanded = expandContentTokens(replacementContent, entry);
		const originalText = await readFileTextInsideActiveWorkspace(absolutePath);
		const newContent = spliceConflict(originalText, entry, expanded);

		const batchRequest = getLspBatchRequest(context?.toolCall);
		const diagnostics = await this.#writethrough(absolutePath, newContent, signal, undefined, batchRequest);
		invalidateFsScanAfterWrite(absolutePath);
		this.session.conflictHistory?.invalidate(entry.id);

		const range =
			entry.startLine === entry.endLine
				? `line ${entry.startLine}`
				: `lines ${entry.startLine}\u2013${entry.endLine}`;
		const resultText = `Resolved conflict #${entry.id} at ${range} in ${entry.displayPath}.`;

		if (!diagnostics) {
			return {
				content: [{ type: "text", text: resultText }],
				details: {},
			};
		}
		return {
			content: [{ type: "text", text: resultText }],
			details: {
				diagnostics,
				meta: outputMeta()
					.diagnostics(diagnostics.summary, diagnostics.messages ?? [])
					.get(),
			},
		};
	}

	/**
	 * Look up a single conflict entry by id and dispatch to {@link #resolveConflict}.
	 * Throws a clear `not found` error when the id has been invalidated.
	 */
	async #resolveSingleConflictById(
		id: number,
		replacementContent: string,
		signal: AbortSignal | undefined,
		context: AgentToolContext | undefined,
	): Promise<AgentToolResult<WriteToolDetails>> {
		const entry = getConflictHistory(this.session).get(id);
		if (!entry) {
			throw new ToolError(
				`Conflict #${id} not found. Conflict ids are registered when \`read\` surfaces a marker block; re-read the file to get a current id.`,
			);
		}
		return this.#resolveConflict(entry, replacementContent, signal, context);
	}

	/**
	 * Bulk-resolve every registered conflict via `conflict://*`.
	 *
	 * Entries are grouped by file and applied bottom-up by recorded start
	 * line so each splice keeps later anchors valid. `content` tokens are
	 * expanded *per entry*, so `content: "@ours"` keeps each block's own
	 * ours side rather than collapsing every conflict to the first
	 * block's ours.
	 *
	 * All-or-nothing semantics within a file: if any splice for a file
	 * fails (stale anchors, missing base for `@base`, etc.), that file is
	 * left untouched and the error is surfaced. Files that succeed are
	 * still written. The result text reports per-file counts so the agent
	 * can re-read the failed files and retry.
	 */
	async #resolveAllConflicts(
		replacementContent: string,
		signal: AbortSignal | undefined,
		context: AgentToolContext | undefined,
	): Promise<AgentToolResult<WriteToolDetails>> {
		const history = getConflictHistory(this.session);
		const allEntries = history.entries();
		if (allEntries.length === 0) {
			throw new ToolError(
				"`conflict://*` has nothing to resolve — no conflicts are currently registered. Re-read the file(s) with conflicts first.",
			);
		}

		const byFile = new Map<string, ConflictEntry[]>();
		for (const entry of allEntries) {
			const bucket = byFile.get(entry.absolutePath) ?? [];
			bucket.push(entry);
			byFile.set(entry.absolutePath, bucket);
		}

		const batchRequest = getLspBatchRequest(context?.toolCall);
		const allDiagnostics: FileDiagnosticsResult[] = [];
		const succeededFiles: { displayPath: string; count: number }[] = [];
		const failedFiles: { displayPath: string; count: number; error: string }[] = [];
		let totalResolvedIds = 0;

		for (const [absolutePath, fileEntries] of byFile) {
			const sample = fileEntries[0]!;
			fileEntries.sort((a, b) => b.startLine - a.startLine);

			let text: string;
			try {
				// The path check runs first, so a target swapped for an outside symlink fails with
				// the same message whether or not the outside path exists.
				await assertRealpathInsideActiveWorkspace(absolutePath);
				if (!(await existsInsideActiveWorkspace(absolutePath, fs.exists))) {
					failedFiles.push({
						displayPath: sample.displayPath,
						count: fileEntries.length,
						error: "file no longer exists",
					});
					continue;
				}
				text = await readFileTextInsideActiveWorkspace(absolutePath);
				for (const entry of fileEntries) {
					const expanded = expandContentTokens(replacementContent, entry);
					text = spliceConflict(text, entry, expanded);
				}
			} catch (error) {
				failedFiles.push({
					displayPath: sample.displayPath,
					count: fileEntries.length,
					error: error instanceof Error ? error.message : String(error),
				});
				continue;
			}

			const diagnostics = await this.#writethrough(absolutePath, text, signal, undefined, batchRequest);
			invalidateFsScanAfterWrite(absolutePath);
			for (const entry of fileEntries) history.invalidate(entry.id);
			succeededFiles.push({ displayPath: sample.displayPath, count: fileEntries.length });
			totalResolvedIds += fileEntries.length;
			if (diagnostics) allDiagnostics.push(diagnostics);
		}

		const summaryLines: string[] = [];
		const fileWord = (n: number) => (n === 1 ? "file" : "files");
		const conflictWord = (n: number) => (n === 1 ? "conflict" : "conflicts");
		if (succeededFiles.length > 0) {
			summaryLines.push(
				`Resolved ${totalResolvedIds} ${conflictWord(totalResolvedIds)} across ${succeededFiles.length} ${fileWord(succeededFiles.length)}:`,
			);
			for (const file of succeededFiles) {
				summaryLines.push(`  ${file.displayPath}: ${file.count} ${conflictWord(file.count)}`);
			}
		}
		if (failedFiles.length > 0) {
			summaryLines.push(
				`Failed to resolve ${failedFiles.length} ${fileWord(failedFiles.length)} — registered entries left intact for retry:`,
			);
			for (const file of failedFiles) {
				summaryLines.push(`  ${file.displayPath}: ${file.count} ${conflictWord(file.count)} (${file.error})`);
			}
		}
		const resultText = summaryLines.join("\n");

		if (allDiagnostics.length === 0) {
			if (failedFiles.length > 0 && succeededFiles.length === 0) {
				throw new ToolError(resultText);
			}
			return { content: [{ type: "text", text: resultText }], details: {} };
		}
		const mergedSummary = allDiagnostics.map(d => d.summary).join("\n");
		const mergedMessages = allDiagnostics.flatMap(d => d.messages ?? []);
		return {
			content: [{ type: "text", text: resultText }],
			details: {
				meta: outputMeta().diagnostics(mergedSummary, mergedMessages).get(),
			},
		};
	}

	#routeWriteThroughBridge(absolutePath: string, content: string): Promise<void> | undefined {
		// The bridge host is not sandboxed and would skip the pinned walk and the .gjc check;
		// a confined write stays on WorkspaceConfinement.
		if (this.session.filesystemRoot !== undefined) return undefined;
		const bridge = this.session.getClientBridge?.();
		if (!bridge?.capabilities.writeTextFile || !bridge.writeTextFile) return undefined;
		return bridge.writeTextFile({ path: absolutePath, content });
	}
	async execute(
		_toolCallId: string,
		{ path, content }: WriteParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<WriteToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<WriteToolDetails>> {
		return untilAborted(signal, async () => {
			const internalRouter = InternalUrlRouter.instance();
			if (internalRouter.canHandle(path)) {
				const parsed = parseInternalUrl(path);
				const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
				const handler = internalRouter.getHandler(scheme);
				if (handler?.write) {
					await handler.write(parsed, content, { cwd: this.session.cwd, signal });
					const resultText = `Successfully wrote ${content.length} bytes to ${path}`;
					return { content: [{ type: "text", text: resultText }], details: {} };
				}
				// Schemes without a `write` hook fall through to existing logic
				// (local:// resolves to a backing file via plan-mode-guard) or are
				// rejected downstream when no backing file exists.
			}

			const conflictUri = parseConflictUri(path);
			if (conflictUri) {
				if (conflictUri.scope) {
					throw new ToolError(
						`Conflict URI scope '/${conflictUri.scope}' is read-only — read \`conflict://${conflictUri.id}/${conflictUri.scope}\` to inspect that side. To write, drop the scope (\`conflict://${conflictUri.id}\`) and put the chosen content (or shorthand like \`@${conflictUri.scope}\`) in \`content\`.`,
					);
				}
				const result =
					conflictUri.id === "*"
						? await this.#resolveAllConflicts(content, signal, context)
						: await this.#resolveSingleConflictById(conflictUri.id, content, signal, context);
				if (conflictUri.recoveredPrefix !== undefined) {
					appendNoteToResult(
						result,
						`Note: stripped erroneous '${conflictUri.recoveredPrefix}:' prefix from path; conflict URIs are global (use \`conflict://${conflictUri.id}\`, not \`<file>:conflict://${conflictUri.id}\`).`,
					);
				}
				return result;
			}
			const resolvedArchivePath = await this.#resolveArchiveWritePath(path);
			if (resolvedArchivePath) {
				enforcePlanModeWrite(this.session, resolvedArchivePath.archivePath, {
					op: resolvedArchivePath.exists ? "update" : "create",
				});

				return this.#writeArchiveEntry(content, resolvedArchivePath);
			}

			const resolvedSqlitePath = await this.#resolveSqliteWritePath(path);
			if (resolvedSqlitePath) {
				enforcePlanModeWrite(this.session, resolvedSqlitePath.sqlitePath, { op: "update" });

				return this.#writeSqliteRow(path, content, resolvedSqlitePath, signal);
			}

			enforcePlanModeWrite(this.session, path, { op: "create" });
			const absolutePath = resolvePlanPath(this.session, path);
			await assertRealpathInsideActiveWorkspace(absolutePath);
			// A confined write the root forbids (under `.gjc`, a `bunfig.toml`) is refused as a
			// write before the generated-file check below reads the existing file.
			await assertWritableInsideActiveWorkspace(absolutePath, true);
			const batchRequest = getLspBatchRequest(context?.toolCall);

			// Check if file exists and is auto-generated before overwriting
			if (await existsInsideActiveWorkspace(absolutePath, fs.exists)) {
				await assertEditableFile(absolutePath, path, this.session.settings);
			}

			// Try ACP bridge first — no disk write when client handles it
			const bridgePromise = this.#routeWriteThroughBridge(absolutePath, content);
			if (bridgePromise !== undefined) {
				try {
					await bridgePromise;
				} catch (error) {
					throw new ToolError(formatFileWriteError(error, absolutePath));
				}
				invalidateFsScanAfterWrite(absolutePath);
				const displayPath = formatPathRelativeToCwd(absolutePath, this.session.cwd);
				const resultText = `Successfully wrote ${content.length} bytes to ${displayPath}`;
				return { content: [{ type: "text", text: resultText }], details: {} };
			}

			let diagnostics: FileDiagnosticsResult | undefined;
			try {
				diagnostics = await this.#writethrough(absolutePath, content, signal, undefined, batchRequest);
			} catch (error) {
				throw new ToolError(formatFileWriteError(error, absolutePath));
			}
			invalidateFsScanAfterWrite(absolutePath);

			const displayPath = formatPathRelativeToCwd(absolutePath, this.session.cwd);
			const resultText = `Successfully wrote ${content.length} bytes to ${displayPath}`;
			if (!diagnostics) {
				return {
					content: [{ type: "text", text: resultText }],
					details: {},
				};
			}

			return {
				content: [{ type: "text", text: resultText }],
				details: {
					diagnostics,
					meta: outputMeta()
						.diagnostics(diagnostics.summary, diagnostics.messages ?? [])
						.get(),
				},
			};
		});
	}
}

// =============================================================================
// TUI Renderer
// =============================================================================

interface WriteRenderArgs {
	path?: string;
	file_path?: string;
	content?: string;
}

// Streaming and final previews share one row budget: the streaming footer only
// appears when the content is truncated, matching the settled hidden-line hint.
const WRITE_PREVIEW_LINES = 6;

function countLines(text: string): number {
	if (!text) return 0;
	return text.split("\n").length;
}

function formatLineCountSuffix(lineCount: number, uiTheme: Theme): string {
	if (lineCount <= 0) return "";
	return uiTheme.fg("dim", ` · ${lineCount} line${lineCount === 1 ? "" : "s"}`);
}

function normalizeDisplayText(text: string): string {
	return text.replace(/\r/g, "");
}

/** Preview text only. The bytes written to disk stay the caller's content. */
function displayWriteContent(content: string): string {
	return normalizeDisplayText(sanitizeWithOptionalSixelPassthrough(content, sanitizeText));
}

function formatStreamingContent(content: string, language: string | undefined, uiTheme: Theme): string {
	if (!content) return "";
	const lines = displayWriteContent(content).split("\n");
	const totalLines = lines.length;
	const startIndex = Math.max(0, totalLines - WRITE_PREVIEW_LINES);
	const visibleLines = lines.slice(startIndex);
	const hidden = startIndex;
	const highlighted = highlightCode(visibleLines.join("\n"), language);
	const lineNumberWidth = String(totalLines).length;

	let text = "\n\n";
	for (let i = 0; i < highlighted.length; i++) {
		const lineNum = startIndex + i + 1;
		const gutter = uiTheme.fg("dim", `${String(lineNum).padStart(lineNumberWidth, " ")}│`);
		const body = replaceTabs(highlighted[i] ?? "");
		text += ` ${gutter}${body}\n`;
	}
	if (hidden > 0) {
		const earlier = `${hidden} earlier line${hidden === 1 ? "" : "s"}, `;
		text += uiTheme.fg("dim", `… (${earlier}streaming)`);
	}
	return text.trimEnd();
}

function renderContentPreview(
	content: string,
	expanded: boolean,
	language: string | undefined,
	uiTheme: Theme,
): string {
	if (!content) return "";
	const rawLines = displayWriteContent(content).split("\n");
	const totalLines = rawLines.length;
	const maxLines = expanded ? totalLines : Math.min(totalLines, WRITE_PREVIEW_LINES);
	const visibleLines = rawLines.slice(0, maxLines);
	const highlighted = highlightCode(visibleLines.join("\n"), language);
	const lineNumberWidth = String(maxLines).length;
	const hidden = totalLines - maxLines;

	let text = "\n\n";
	for (let i = 0; i < highlighted.length; i++) {
		const lineNum = i + 1;
		const gutter = uiTheme.fg("dim", `${String(lineNum).padStart(lineNumberWidth, " ")}│`);
		const body = replaceTabs(highlighted[i] ?? "");
		text += ` ${gutter}${body}\n`;
	}
	if (!expanded && hidden > 0) {
		const hint = formatExpandHint(uiTheme, expanded, hidden > 0);
		const moreLine = `${formatMoreItems(hidden, "line")}${hint ? ` ${hint}` : ""}`;
		text += uiTheme.fg("dim", moreLine);
	}
	return text.trimEnd();
}

export const writeToolRenderer = {
	renderCall(args: WriteRenderArgs, options: RenderResultOptions, uiTheme: Theme): Component {
		const rawPath = args.file_path || args.path || "";
		const filePath = sanitizeStatusLineText(shortenPath(rawPath));
		const lang = getLanguageFromPath(rawPath) ?? "text";
		const langIcon = uiTheme.fg("muted", uiTheme.getLangIcon(lang));
		const pathDisplay = filePath ? uiTheme.fg("accent", filePath) : uiTheme.fg("toolOutput", "…");
		const content = typeof args.content === "string" ? args.content : "";
		let cachedPreviewKey: string | undefined;
		let cachedPreview = "";

		return {
			render(width: number): string[] {
				const spinner =
					options?.spinnerFrame !== undefined ? formatStatusIcon("running", uiTheme, options.spinnerFrame) : "";
				let text = `${formatTitle("Write", uiTheme)} ${spinner ? `${spinner} ` : ""}${langIcon} ${pathDisplay}`;
				if (content) {
					const previewKey = `${options.isPartial ? 1 : 0}|${options.expanded ? 1 : 0}|${content}`;
					if (previewKey !== cachedPreviewKey) {
						// Live streaming shows the tail; a settled call (e.g. a loop-failure
						// envelope) shows the normal collapsed preview instead of a
						// pending-only "(streaming)" footer.
						cachedPreview = options.isPartial
							? formatStreamingContent(content, lang, uiTheme)
							: renderContentPreview(content, options.expanded, lang, uiTheme);
						cachedPreviewKey = previewKey;
					}
					text += cachedPreview;
				}
				return text.split("\n").map(line => truncateToWidth(line, width, Ellipsis.Omit));
			},
			invalidate(): void {
				cachedPreviewKey = undefined;
				cachedPreview = "";
			},
		};
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: WriteToolDetails },
		options: RenderResultOptions,
		uiTheme: Theme,
		args?: WriteRenderArgs,
	): Component {
		const rawPath = args?.file_path || args?.path || "";
		const filePath = shortenPath(rawPath);
		const fileContent = args?.content || "";
		const lang = getLanguageFromPath(rawPath);
		const langIcon = uiTheme.fg("muted", uiTheme.getLangIcon(lang));
		const pathDisplay = filePath ? uiTheme.fg("accent", filePath) : uiTheme.fg("toolOutput", "…");
		const lineCount = countLines(fileContent);
		const lineSuffix = formatLineCountSuffix(lineCount, uiTheme);

		// Build header with status icon
		const header = renderStatusLine(
			{
				icon: "success",
				title: "Write",
				description: `${langIcon} ${pathDisplay}${lineSuffix}`,
			},
			uiTheme,
		);
		const diagnostics = result.details?.diagnostics;

		let cached: RenderCache | undefined;

		return {
			render(width: number) {
				const { expanded } = options;
				const key = new Hasher().bool(expanded).u32(width).digest();
				if (cached?.key === key) return cached.lines;

				let text = header;
				text += renderContentPreview(fileContent, expanded, lang, uiTheme);

				if (diagnostics) {
					const diagText = formatDiagnostics(diagnostics, expanded, uiTheme, fp =>
						uiTheme.getLangIcon(getLanguageFromPath(fp)),
					);
					if (diagText.trim()) {
						const diagLines = diagText.split("\n");
						const firstNonEmpty = diagLines.findIndex(line => line.trim());
						if (firstNonEmpty >= 0) {
							text += `\n${diagLines.slice(firstNonEmpty).join("\n")}`;
						}
					}
				}

				const lines = text.split("\n").map(l => truncateToWidth(l, width, Ellipsis.Omit));
				cached = { key, lines };
				return lines;
			},
			invalidate() {
				cached = undefined;
			},
		};
	},
	mergeCallAndResult: true,
};
