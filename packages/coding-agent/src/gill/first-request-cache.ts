/**
 * Shared cache and policy/version checks for the off-by-default first-request
 * exact log preview.
 *
 * The contributor stores a preview only after the normal wrapped ReadTool path
 * produced an exact, non-withheld preview. The next real bare ReadTool call may
 * consume that entry once while the file version, policy hash, and scope still
 * match. Explicit selectors, `:raw`, truncation, changed files, policy changes,
 * and denied reads bypass or invalidate the entry and use the normal read path.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { collectEnvSecrets, loadSecretsWithStatus, secretEntryKey } from "../secrets";
import type { ToolSession } from "../tools";
import {
	getActiveCredentialBoundary,
	openFileInsideActiveWorkspace,
	runWithCredentialBoundary,
} from "../tools/path-utils";
import { WorkspaceConfinement } from "../tools/workspace-confine";
import { getActiveWorkspaceConfinement, runWithWorkspaceConfine } from "../tools/workspace-confine-context";
import { resolveGillConfig } from "./config";

export interface CachedGillFirstRequestPreview {
	readonly version: string;
	readonly policyHash: string;
	readonly scope: string;
	readonly content: string;
	/** Preflight cancellation token; an aborted entry cannot be reused or deduplicated unless already delivered in the session branch. */
	readonly signal?: AbortSignal;
}

export const GILL_FIRST_REQUEST_PREVIEW_CUSTOM_TYPE = "gill-first-request-preview";

export interface ConsumeGillFirstRequestPreviewInput {
	readonly toolSession: ToolSession;
	readonly settings: ToolSession["settings"];
	readonly cwd: string;
	readonly confinementRoot: string | undefined;
	readonly sessionId: string | undefined;
	readonly absolutePath: string;
	readonly branchEntries?: readonly unknown[];
}

export interface ConsumedGillFirstRequestPreview extends CachedGillFirstRequestPreview {
	readonly sourcePath: string;
}

const MAX_FIRST_REQUEST_PREVIEW_CACHE = 64;
const firstRequestPreviewCache = new Map<string, CachedGillFirstRequestPreview>();

/** Clear the process-local first-request preview cache (diagnostics/tests). */
export function resetGillFirstRequestPreviewCache(): void {
	firstRequestPreviewCache.clear();
}

export function buildGillFirstRequestScope(
	sessionId: string | undefined,
	cwd: string,
	confinementRoot: string | undefined,
): string | undefined {
	if (!sessionId) return undefined;
	return JSON.stringify([sessionId, cwd, confinementRoot ?? null]);
}

export function firstRequestPreviewCacheKey(scope: string, absolutePath: string): string {
	return `${scope}\u0000${absolutePath}`;
}

export function getGillFirstRequestPreview(
	scope: string,
	sourcePath: string,
): CachedGillFirstRequestPreview | undefined {
	const key = firstRequestPreviewCacheKey(scope, sourcePath);
	const entry = firstRequestPreviewCache.get(key);
	if (entry?.signal?.aborted) {
		firstRequestPreviewCache.delete(key);
		return undefined;
	}
	return entry;
}

export function storeGillFirstRequestPreview(
	scope: string,
	sourcePath: string,
	entry: CachedGillFirstRequestPreview,
): void {
	if (entry.signal?.aborted) return;
	const key = firstRequestPreviewCacheKey(scope, sourcePath);
	if (firstRequestPreviewCache.has(key)) firstRequestPreviewCache.delete(key);
	if (firstRequestPreviewCache.size >= MAX_FIRST_REQUEST_PREVIEW_CACHE) {
		const oldest = firstRequestPreviewCache.keys().next().value;
		if (oldest !== undefined) firstRequestPreviewCache.delete(oldest);
	}
	firstRequestPreviewCache.set(key, entry);
}

export async function runGillFirstRequestScoped<T>(
	toolSession: ToolSession,
	confinement: WorkspaceConfinement | undefined,
	fn: () => Promise<T>,
): Promise<T> {
	const runConfined = () => (confinement ? runWithWorkspaceConfine(confinement, fn) : fn());
	const boundary = toolSession.credentialBoundary;
	if (!boundary || getActiveCredentialBoundary()) return runConfined();
	return runWithCredentialBoundary(boundary, runConfined);
}

export async function fileVersionInsideCursor(absolutePath: string): Promise<string | undefined> {
	try {
		const confinement = getActiveWorkspaceConfinement();
		const open = async () => {
			const handle = await openFileInsideActiveWorkspace(absolutePath);
			try {
				const stat = await handle.stat();
				if (!stat.isFile()) return undefined;
				return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
			} finally {
				await handle.close();
			}
		};
		return await (confinement ? runWithWorkspaceConfine(confinement, open) : open());
	} catch {
		return undefined;
	}
}

export async function computeGillFirstRequestPolicyHash(
	settings: ToolSession["settings"],
	cwd: string,
	confinementRoot: string | undefined,
	toolSession: ToolSession,
): Promise<string> {
	const config = resolveGillConfig(settings);
	const secretFileVersions: Array<{ path: string; size: number; mtimeMs: number } | null> = [];
	let secretsDigest = "disabled";
	let secretsLoadFailed = false;
	if (settings.get("secrets.enabled") === true) {
		try {
			const loaded = await loadSecretsWithStatus(cwd, settings.getAgentDir());
			secretsLoadFailed = loaded.failed;
			const entries = [...loaded.entries, ...collectEnvSecrets()];
			const keys = entries.map(entry => secretEntryKey(entry)).sort();
			secretsDigest = Bun.hash.xxHash64(JSON.stringify(keys)).toString(16);
		} catch {
			secretsLoadFailed = true;
			secretsDigest = "error";
		}
		for (const candidate of [
			path.join(cwd, ".gjc", "secrets.yml"),
			path.join(settings.getAgentDir(), "secrets.yml"),
		]) {
			try {
				const stat = await fs.stat(candidate);
				secretFileVersions.push({ path: candidate, size: stat.size, mtimeMs: stat.mtimeMs });
			} catch {
				secretFileVersions.push(null);
			}
		}
	}
	const material = JSON.stringify({
		gill: config
			? {
					url: config.url,
					timeoutMs: config.timeoutMs,
					minBytes: config.minBytes,
					previewEnabled: config.previewEnabled,
					exactPreviewNoticeEnabled: config.exactPreviewNoticeEnabled,
					firstRequestPreviewEnabled: config.firstRequestPreviewEnabled,
					lossyPreviewEnabled: config.lossyPreviewEnabled,
					guardsEnabled: config.guardsEnabled,
					exhaustiveEnabled: config.exhaustiveEnabled,
				}
			: null,
		secrets: settings.get("secrets.enabled"),
		secretsDigest,
		secretsLoadFailed,
		fetch: settings.get("fetch.enabled"),
		readLineNumbers: settings.get("readLineNumbers"),
		readDefaultLimit: settings.get("read.defaultLimit"),
		readReceiptBudgetLines: settings.get("read.receiptBudgetLines"),
		readReceiptBudgetBytes: settings.get("read.receiptBudgetBytes"),
		readTruncation: settings.get("read.truncation"),
		outputMaxColumns: settings.get("tools.outputMaxColumns"),
		maxInlineResultBytes: settings.get("tools.maxInlineResultBytes"),
		artifactSpillThreshold: settings.get("tools.readArtifactSpillThreshold"),
		artifactRetention: {
			spillThreshold: settings.get("tools.artifactSpillThreshold"),
			tailBytes: settings.get("tools.artifactTailBytes"),
			tailLines: settings.get("tools.artifactTailLines"),
			headBytes: settings.get("tools.artifactHeadBytes"),
		},
		cwd,
		confinementRoot: confinementRoot ?? null,
		filesystemRoot: toolSession.filesystemRoot ?? null,
		secretFileVersions,
	});
	return Bun.hash.xxHash64(material).toString(16);
}

/**
 * Consume the matching first-request preview entry for a real bare ReadTool
 * call, if the feature, policy, scope, and current file version still match.
 * Stale entries are dropped so the file falls back to the normal read path.
 */
function branchPreviewDetails(entry: unknown): Record<string, unknown> | undefined {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
	const record = entry as Record<string, unknown>;
	if (record.type === "custom_message" && record.customType === GILL_FIRST_REQUEST_PREVIEW_CUSTOM_TYPE) {
		return typeof record.details === "object" && record.details !== null && !Array.isArray(record.details)
			? (record.details as Record<string, unknown>)
			: undefined;
	}
	if (record.type !== "message") return undefined;
	const message = record.message;
	if (typeof message !== "object" || message === null || Array.isArray(message)) return undefined;
	const messageRecord = message as Record<string, unknown>;
	if (messageRecord.role !== "custom" || messageRecord.customType !== GILL_FIRST_REQUEST_PREVIEW_CUSTOM_TYPE)
		return undefined;
	return typeof messageRecord.details === "object" &&
		messageRecord.details !== null &&
		!Array.isArray(messageRecord.details)
		? (messageRecord.details as Record<string, unknown>)
		: undefined;
}

function branchContainsDeliveredPreview(
	branch: readonly unknown[] | undefined,
	sourcePath: string,
	cached: CachedGillFirstRequestPreview,
): boolean {
	if (!branch) return false;
	return branch.some(entry => {
		const details = branchPreviewDetails(entry);
		return (
			details?.sourcePath === sourcePath &&
			details.version === cached.version &&
			details.policyHash === cached.policyHash &&
			details.scope === cached.scope
		);
	});
}

export async function consumeGillFirstRequestPreview(
	input: ConsumeGillFirstRequestPreviewInput,
): Promise<ConsumedGillFirstRequestPreview | undefined> {
	const config = resolveGillConfig(input.settings);
	if (!config || !config.previewEnabled || !config.firstRequestPreviewEnabled) return undefined;
	const scope = buildGillFirstRequestScope(input.sessionId, input.cwd, input.confinementRoot);
	if (!scope) return undefined;
	const key = firstRequestPreviewCacheKey(scope, input.absolutePath);
	const cached = firstRequestPreviewCache.get(key);
	if (!cached) return undefined;
	firstRequestPreviewCache.delete(key);
	if (cached.signal?.aborted && !branchContainsDeliveredPreview(input.branchEntries, input.absolutePath, cached))
		return undefined;
	const policyHash = await computeGillFirstRequestPolicyHash(
		input.settings,
		input.cwd,
		input.confinementRoot,
		input.toolSession,
	);
	const activeConfinement = getActiveWorkspaceConfinement();
	const confinement =
		activeConfinement ?? (input.confinementRoot ? WorkspaceConfinement.forRoot(input.confinementRoot) : undefined);
	const version = await runGillFirstRequestScoped(input.toolSession, confinement, () =>
		fileVersionInsideCursor(input.absolutePath),
	);
	if (!version || version !== cached.version || policyHash !== cached.policyHash || cached.scope !== scope) {
		return undefined;
	}
	return {
		sourcePath: input.absolutePath,
		version: cached.version,
		policyHash: cached.policyHash,
		scope: cached.scope,
		content: cached.content,
	};
}

export function renderGillFirstRequestDedupReceipt(sourcePath: string, version: string, policyHash: string): string {
	return `[Gill first-request preview deduplicated] The exact preview of this file was already delivered earlier in this session for the same version, policy, and scope. Do not repeat it; use an explicit range or :raw if you need original lines not shown there. source=${sourcePath} version=${version} policy=${policyHash.slice(0, 12)}`;
}
