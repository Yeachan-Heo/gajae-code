/**
 * SQLite-backed cache for rendered `github` issue/PR view output, plus a
 * generic cache-aware wrapper that the tool ops and the `issue://`/`pr://`
 * protocol handlers share.
 *
 * Storage:
 *   One process-wide connection opens lazily on first hit and stays open. All
 *   helpers swallow open/IO failures and degrade to "no cache" so a corrupt or
 *   unreadable DB never blocks a `gh` call.
 *
 * TTL:
 *   Soft TTL → return cached row directly.
 *   Past soft TTL but within hard TTL → return cached row AND schedule a
 *     background refresh (errors logged, never thrown).
 *   Past hard TTL → treat as miss and fetch fresh.
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getGithubCacheDbPath, logger } from "@gajae-code/utils";
import type { Settings } from "../config/settings";
import { isCredentialShapedPathComponent, scrubUnifiedDiff } from "./github-diff-parser";

// ────────────────────────────────────────────────────────────────────────────
// Storage layer
// ────────────────────────────────────────────────────────────────────────────

export type CacheKind = "issue" | "pr" | "pr-diff";

const DEFAULT_CACHE_AUTH_KEY = "default";

export interface CachedView<T = unknown> {
	authKey: string;
	repo: string;
	kind: CacheKind;
	number: number;
	includeComments: boolean;
	fetchedAt: number;
	payload: T;
	rendered: string;
	sourceUrl: string | undefined;
}

interface Row {
	auth_key: string;
	repo: string;
	kind: CacheKind;
	number: number;
	include_comments: number;
	fetched_at: number;
	payload: string;
	rendered: string;
	source_url: string | null;
}

const DEFAULT_SOFT_TTL_SEC = 300; // 5 minutes
const DEFAULT_HARD_TTL_SEC = 60 * 60 * 24 * 7; // 7 days

let cachedDb: Database | null = null;
let openAttempted = false;

function ensureParentDir(filePath: string): void {
	try {
		const dir = path.dirname(filePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch (err) {
		logger.debug("github cache: failed to create private parent dir", { err: String(err) });
	}
}

function chmodIfExists(filePath: string, mode: number): void {
	try {
		fs.chmodSync(filePath, mode);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			logger.debug("github cache: chmod failed", { err: String(err), path: filePath });
		}
	}
}

function protectDbFiles(dbPath: string): void {
	chmodIfExists(dbPath, 0o600);
	chmodIfExists(`${dbPath}-wal`, 0o600);
	chmodIfExists(`${dbPath}-shm`, 0o600);
}

/** Derives the v5 cache path; always distinct from `basePath`, whatever extension the override uses. */
export function versionedCachePath(basePath: string): string {
	const ext = path.extname(basePath);
	return ext ? `${basePath.slice(0, -ext.length)}-v5${ext}` : `${basePath}-v5`;
}

export function openDb(): Database | null {
	if (cachedDb) return cachedDb;
	if (openAttempted) return null;
	openAttempted = true;
	try {
		// Use versioned namespace for v5+ cache to isolate from legacy writers.
		// This prevents pre-v5 processes from repopulating the cache with unscrubbed data.
		const basePath = getGithubCacheDbPath();
		const dbPath = versionedCachePath(basePath);
		const legacyDbPath = basePath; // Old path without -v5 suffix

		// The legacy cache may hold unscrubbed diffs, and an older process can recreate it at any time,
		// so remove it on every open. If removal fails, disable the cache rather than run alongside it.
		const legacyPaths = [legacyDbPath, `${legacyDbPath}-wal`, `${legacyDbPath}-shm`];
		if (legacyPaths.some(p => fs.existsSync(p))) {
			try {
				for (const p of legacyPaths) fs.rmSync(p, { force: true });
			} catch (err) {
				logger.warn("github cache: failed to remove legacy unscrubbed cache; cache disabled", {
					path: legacyDbPath,
					err: String(err),
				});
				return null;
			}
			if (legacyPaths.some(p => fs.existsSync(p))) {
				logger.warn("github cache: legacy unscrubbed cache still present; cache disabled", { path: legacyDbPath });
				return null;
			}
		}

		ensureParentDir(dbPath);
		const db = new Database(dbPath);
		db.run(`
			PRAGMA journal_mode=WAL;
			PRAGMA synchronous=NORMAL;
			PRAGMA busy_timeout=5000;
		`);
		// Schema v5: Structural diff scrubbing with quote-aware bracket tracking.
		// Uses versioned database file (github-cache-v5.db) to isolate from pre-v5 writers.
		// This ensures legacy processes cannot repopulate the cache with unscrubbed data.
		const userVersion = (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)
			?.user_version;
		// If a version mismatch occurs within this v5+ database (e.g., across v5 subversions),
		// refuse to continue to prevent schema mismatches
		const currentVersion = 50; // Update this when cache schema changes
		if (userVersion !== undefined && userVersion > currentVersion) {
			throw new Error(
				`GitHub cache schema v${userVersion} is not supported by this version of gjc. ` +
					"Please update gjc to work with the cache schema.",
			);
		}
		db.run(`
			CREATE TABLE IF NOT EXISTS github_view_cache_v50 (
				auth_key        TEXT    NOT NULL,
				repo             TEXT    NOT NULL,
				kind             TEXT    NOT NULL CHECK (kind IN ('issue','pr','pr-diff')),
				number           INTEGER NOT NULL,
				include_comments INTEGER NOT NULL,
				fetched_at       INTEGER NOT NULL,
				payload          TEXT    NOT NULL,
				rendered         TEXT    NOT NULL,
				source_url       TEXT,
				PRIMARY KEY (auth_key, repo, kind, number, include_comments)
			);
			CREATE INDEX IF NOT EXISTS idx_github_view_cache_v50_fetched ON github_view_cache_v50(fetched_at);
			PRAGMA user_version = 50;
		`);
		protectDbFiles(dbPath);
		cachedDb = db;
		// No eviction on open: the default `DEFAULT_HARD_TTL_SEC` is a coarse
		// backstop that runs before user settings load, so applying it here
		// would nuke rows still valid under a stricter-or-laxer configured
		// `github.cache.hardTtlSec`. The per-lookup `sweepIfDue()` in
		// `getOrFetchView()` enforces the *configured* retention instead.
		return db;
	} catch (err) {
		logger.warn("github cache: failed to open DB; cache disabled", { err: String(err) });
		return null;
	}
}

function evictExpired(db: Database, hardTtlMs: number): void {
	try {
		const cutoff = Date.now() - hardTtlMs;
		db.prepare("DELETE FROM github_view_cache_v50 WHERE fetched_at < ?").run(cutoff);
	} catch (err) {
		logger.debug("github cache: eviction failed", { err: String(err) });
	}
}

/**
 * Throttle for the per-lookup configured-TTL sweep. We don't want every
 * cached read to issue a DELETE; once per `SWEEP_INTERVAL_MS` is enough to
 * cap the on-disk exposure window at roughly `hardTtlMs + SWEEP_INTERVAL_MS`.
 */
const SWEEP_INTERVAL_MS = 60_000;
let lastSweepAt = 0;
const backgroundRefreshes = new Map<string, { generation: number; controller: AbortController }>();
let backgroundRefreshGeneration = 0;
const BACKGROUND_REFRESH_TIMEOUT_MS = 30_000;

function cacheIdentityKey(
	authKey: string,
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
): string {
	return JSON.stringify([authKey, normalizeRepo(repo), kind, number, includeComments]);
}

function retireBackgroundRefresh(key: string): void {
	const entry = backgroundRefreshes.get(key);
	if (!entry) return;
	entry.controller.abort();
	backgroundRefreshes.delete(key);
}

function sweepIfDue(hardTtlMs: number): void {
	const now = Date.now();
	if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
	const db = openDb();
	if (!db) return;
	lastSweepAt = now;
	evictExpired(db, hardTtlMs);
}

function getGhConfigDir(): string {
	const override = process.env.GH_CONFIG_DIR;
	if (override) return override;
	const xdg = process.env.XDG_CONFIG_HOME;
	if (xdg) return path.join(xdg, "gh");
	return path.join(os.homedir(), ".config", "gh");
}

function hashCacheIdentity(parts: string[]): string {
	return Bun.hash(parts.map(part => `${part.length}:${part}`).join("|")).toString(36);
}

/**
 * Best-effort local fingerprint for the active GitHub CLI credentials.
 *
 * Cache hits must not cross account/token boundaries, but doing a `gh api user`
 * probe before every cached read would defeat the soft-TTL contract that cache
 * hits avoid a gh round-trip. Instead, key rows by credential material that the
 * GitHub CLI itself consumes: token environment variables and/or hosts.yml.
 * The DB stores only a hash, never the token or hosts.yml contents. If no
 * credential source is visible, callers should pass `null` to bypass caching.
 */
export function resolveGithubCacheAuthKey(host: string = process.env.GH_HOST || "github.com"): string | undefined {
	const parts: string[] = [`host:${host}`];
	let hasCredentialMaterial = false;
	for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
		const value = process.env[name];
		if (!value) continue;
		hasCredentialMaterial = true;
		parts.push(`${name}:${value}`);
	}
	try {
		const hostsPath = path.join(getGhConfigDir(), "hosts.yml");
		const hosts = fs.readFileSync(hostsPath, "utf8");
		hasCredentialMaterial = true;
		parts.push(`hosts:${hosts}`);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			logger.debug("github cache: failed to read gh hosts config for cache identity", { err: String(err) });
		}
	}
	if (!hasCredentialMaterial) return undefined;
	return `${host}:${hashCacheIdentity(parts)}`;
}

function normalizeRepo(repo: string): string {
	return repo.toLowerCase();
}

export function getCached<T = unknown>(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
): CachedView<T> | null {
	const db = openDb();
	if (!db) return null;
	try {
		const row = db
			.prepare(
				"SELECT auth_key, repo, kind, number, include_comments, fetched_at, payload, rendered, source_url FROM github_view_cache_v50 WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ?",
			)
			.get(authKey, normalizeRepo(repo), kind, number, includeComments ? 1 : 0) as Row | undefined;
		if (!row) return null;
		let payload: T;
		try {
			payload = JSON.parse(row.payload) as T;
		} catch (err) {
			logger.debug("github cache: corrupt payload row, ignoring", { err: String(err), repo, kind, number });
			return null;
		}
		return {
			authKey: row.auth_key,
			repo: row.repo,
			kind: row.kind,
			number: row.number,
			includeComments: row.include_comments === 1,
			fetchedAt: row.fetched_at,
			payload,
			rendered: row.rendered,
			sourceUrl: row.source_url ?? undefined,
		};
	} catch (err) {
		logger.debug("github cache: read failed", { err: String(err) });
		return null;
	}
}

export interface PutCachedInput<T = unknown> {
	authKey?: string;
	repo: string;
	kind: CacheKind;
	number: number;
	includeComments: boolean;
	payload: T;
	rendered: string;
	sourceUrl?: string;
	fetchedAt?: number;
}

/**
 * Recompute file offsets after scrubbing a unified diff.
 * Scrubbing can change the diff's byte length, invalidating cached offsets.
 * This function rescans the scrubbed diff to find each file's new byte range.
 */
function recomputeFileOffsetsAfterScrubbing(
	unifiedDiff: string,
	files: Record<string, unknown>[],
): Record<string, unknown>[] {
	if (files.length === 0) return files;

	// Find all "diff --git" line positions in the scrubbed diff
	const sectionStarts: number[] = [];
	const re = /^diff --git /gm;
	let m: RegExpExecArray | null = re.exec(unifiedDiff);
	while (m !== null) {
		sectionStarts.push(m.index);
		if (re.lastIndex === m.index) re.lastIndex += 1;
		m = re.exec(unifiedDiff);
	}

	// If we found a different number of sections, return unchanged
	// (indicates parsing issue; don't corrupt the files array)
	if (sectionStarts.length !== files.length) {
		return files;
	}

	// Update each file's offset
	const updated: Record<string, unknown>[] = [];
	for (let i = 0; i < files.length; i += 1) {
		const file = files[i];
		const startOffset = sectionStarts[i] ?? 0;
		const endOffset = sectionStarts[i + 1] ?? unifiedDiff.length;
		updated.push({
			...file,
			startOffset,
			endOffset,
		});
	}

	return updated;
}

/**
 * Scrub path fields in file metadata objects.
 * Filenames from diffs are untrusted and may contain credential-like strings.
 * Since paths are secondary metadata used only for rendering/labeling, we
 * redact them by replacing with generic labels when they clearly indicate credentials.
 *
 * We only redact path COMPONENTS that clearly indicate credentials,
 * avoiding false positives like passport.js, keyboard.ts, authorization-service.ts
 */
function scrubFileMetadata(files: Record<string, unknown>[]): Record<string, unknown>[] {
	return files.map((file, index) => {
		const scrubbedFile = { ...file };

		const redactIfCredential = (pathStr: string | undefined): string | undefined => {
			if (typeof pathStr !== "string") return pathStr;

			// Split path into components and check each one using the shared credential detector
			const components = pathStr.split("/");
			for (const component of components) {
				if (isCredentialShapedPathComponent(component)) {
					return undefined; // Mark for redaction
				}
			}

			return pathStr;
		};

		if (typeof scrubbedFile.path === "string") {
			const redacted = redactIfCredential(scrubbedFile.path);
			if (redacted === undefined) {
				scrubbedFile.path = `file-${index}`;
			}
		}
		if (typeof scrubbedFile.oldPath === "string") {
			const redacted = redactIfCredential(scrubbedFile.oldPath);
			if (redacted === undefined) {
				scrubbedFile.oldPath = `file-${index}.old`;
			}
		}
		return scrubbedFile;
	});
}

/**
 * Scrub sensitive material from cache inputs before storage.
 * For pr-diff, scrubs the unified diff in both payload and rendered.
 * For other kinds, scrubs the rendered text using the shared redactor.
 * After scrubbing, recomputes file offsets to account for byte length changes.
 */
function scrubCacheInput<T>(kind: CacheKind, payload: T, rendered: string): { payload: T; rendered: string } {
	let scrubbedPayload = payload;
	let scrubbedRendered = rendered;

	if (kind === "pr-diff") {
		// For diffs, scrub the unified diff text using the structural parser.
		scrubbedRendered = scrubUnifiedDiff(rendered);

		// Also scrub the payload's unified field if present.
		const payloadObj = payload as Record<string, unknown>;
		if (typeof payloadObj.unified === "string") {
			const scrubbedUnified = scrubUnifiedDiff(payloadObj.unified);
			let scrubbedFiles = payloadObj.files as Record<string, unknown>[] | undefined;

			// Scrub path metadata and recompute offsets after scrubbing
			if (Array.isArray(scrubbedFiles) && scrubbedFiles.length > 0) {
				// First scrub path fields which may contain credentials
				scrubbedFiles = scrubFileMetadata(scrubbedFiles);
				// Then recompute offsets, as redaction can change byte positions
				scrubbedFiles = recomputeFileOffsetsAfterScrubbing(scrubbedUnified, scrubbedFiles);
			}

			scrubbedPayload = {
				...payloadObj,
				unified: scrubbedUnified,
				files: scrubbedFiles,
			} as unknown as T;
		}
	}

	return { payload: scrubbedPayload, rendered: scrubbedRendered };
}

/**
 * Upper bound on PR diff text the structural scrubber will process before caching.
 * `gh pr diff` output is PR-controlled and unbounded; larger diffs are served live and never cached.
 */
export const MAX_CACHED_PR_DIFF_CHARS = 16 * 1024 * 1024;

function exceedsPrDiffBound(kind: CacheKind, payload: unknown, rendered: string): boolean {
	if (kind !== "pr-diff") return false;
	if (rendered.length > MAX_CACHED_PR_DIFF_CHARS) return true;
	const unified = (payload as { unified?: unknown } | null)?.unified;
	return typeof unified === "string" && unified.length > MAX_CACHED_PR_DIFF_CHARS;
}

export function putCached<T = unknown>(input: PutCachedInput<T>): void {
	if (exceedsPrDiffBound(input.kind, input.payload, input.rendered)) {
		// Drop any older row so a stale diff is not served in place of the oversized one.
		invalidate(
			input.repo,
			input.kind,
			input.number,
			input.includeComments ?? false,
			input.authKey ?? DEFAULT_CACHE_AUTH_KEY,
		);
		return;
	}
	const db = openDb();
	if (!db) return;
	try {
		const fetchedAt = input.fetchedAt ?? Date.now();

		// Scrub sensitive material before storage.
		const { payload: scrubbedPayload, rendered: scrubbedRendered } = scrubCacheInput(
			input.kind,
			input.payload as Record<string, unknown>,
			input.rendered,
		);

		const payloadJson = JSON.stringify(scrubbedPayload);
		db.prepare(
			"INSERT OR REPLACE INTO github_view_cache_v50 (auth_key, repo, kind, number, include_comments, fetched_at, payload, rendered, source_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			input.authKey ?? DEFAULT_CACHE_AUTH_KEY,
			normalizeRepo(input.repo),
			input.kind,
			input.number,
			input.includeComments ? 1 : 0,
			fetchedAt,
			payloadJson,
			scrubbedRendered,
			input.sourceUrl ?? null,
		);
		protectDbFiles(versionedCachePath(getGithubCacheDbPath()));
	} catch (err) {
		logger.debug("github cache: write failed", { err: String(err) });
	}
}

/** Drop a specific cache entry. */
export function invalidate(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments?: boolean,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
): void {
	if (includeComments === undefined) {
		retireBackgroundRefresh(cacheIdentityKey(authKey, repo, kind, number, false));
		retireBackgroundRefresh(cacheIdentityKey(authKey, repo, kind, number, true));
	} else {
		retireBackgroundRefresh(cacheIdentityKey(authKey, repo, kind, number, includeComments));
	}
	const db = openDb();
	if (!db) return;
	try {
		if (includeComments === undefined) {
			db.prepare(
				"DELETE FROM github_view_cache_v50 WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ?",
			).run(authKey, normalizeRepo(repo), kind, number);
		} else {
			db.prepare(
				"DELETE FROM github_view_cache_v50 WHERE auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ?",
			).run(authKey, normalizeRepo(repo), kind, number, includeComments ? 1 : 0);
		}
	} catch (err) {
		logger.debug("github cache: invalidate failed", { err: String(err) });
	}
}

/** Drop every cached row. Test helper. */
export function clearAll(): void {
	const db = openDb();
	if (!db) return;
	try {
		db.prepare("DELETE FROM github_view_cache_v50").run();
	} catch (err) {
		logger.debug("github cache: clear failed", { err: String(err) });
	}
}

/**
 * Test/maintenance helper. Closes and forgets the cached connection so the
 * next access reopens against (possibly) a different DB path.
 */
export function resetForTests(): void {
	if (cachedDb) {
		try {
			cachedDb.close();
		} catch {
			// Closing failures are non-fatal.
		}
	}
	cachedDb = null;
	openAttempted = false;
	lastSweepAt = 0;
	for (const { controller } of backgroundRefreshes.values()) controller.abort();
	backgroundRefreshes.clear();
	backgroundRefreshGeneration += 1;
}

// ────────────────────────────────────────────────────────────────────────────
// Cache-aware lookup wrapper
// ────────────────────────────────────────────────────────────────────────────

export interface FreshResult<T> {
	rendered: string;
	sourceUrl: string | undefined;
	payload: T;
}

export interface CacheLookupOptions<T> {
	repo: string;
	kind: CacheKind;
	number: number;
	includeComments: boolean;
	/**
	 * Auth/credential namespace for cache rows. Omit only in storage-layer
	 * tests; pass `null` when production code cannot determine an identity and
	 * must bypass persistent cache reads/writes.
	 */
	authKey?: string | null;
	fetchFresh: (signal?: AbortSignal) => Promise<FreshResult<T>>;
	settings?: Settings | undefined;
	now?: number;
	signal?: AbortSignal;
}

export type CacheStatus = "miss" | "fresh" | "stale" | "disabled";

export interface CacheLookupResult<T> {
	rendered: string;
	sourceUrl: string | undefined;
	payload: T;
	status: CacheStatus;
	fetchedAt: number;
}

function readNumberSetting(settings: Settings | undefined, key: string, fallback: number): number {
	if (!settings) return fallback;
	try {
		const value = (settings as unknown as { get(k: string): unknown }).get(key);
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
	} catch {
		// Unknown setting paths fall through to default; settings may be a
		// stripped test stub that doesn't expose every key.
	}
	return fallback;
}

function readBooleanSetting(settings: Settings | undefined, key: string, fallback: boolean): boolean {
	if (!settings) return fallback;
	try {
		const value = (settings as unknown as { get(k: string): unknown }).get(key);
		if (typeof value === "boolean") return value;
	} catch {
		// Same fallback rationale as readNumberSetting.
	}
	return fallback;
}

export interface CacheTtl {
	softMs: number;
	hardMs: number;
	enabled: boolean;
}

export function resolveCacheTtl(settings?: Settings): CacheTtl {
	const softSec = readNumberSetting(settings, "github.cache.softTtlSec", DEFAULT_SOFT_TTL_SEC);
	const hardSec = readNumberSetting(settings, "github.cache.hardTtlSec", DEFAULT_HARD_TTL_SEC);
	const enabled = readBooleanSetting(settings, "github.cache.enabled", true);
	return {
		softMs: Math.max(0, softSec) * 1000,
		hardMs: Math.max(0, hardSec) * 1000,
		enabled,
	};
}

function storeResult<T>(
	authKey: string,
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	result: FreshResult<T>,
	fetchedAt: number,
): void {
	putCached<T>({
		authKey,
		repo,
		kind,
		number,
		includeComments,
		payload: result.payload,
		rendered: result.rendered,
		sourceUrl: result.sourceUrl,
		fetchedAt,
	});
}

function scheduleBackgroundRefresh<T>(
	authKey: string,
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	fetchFresh: (signal?: AbortSignal) => Promise<FreshResult<T>>,
): void {
	const key = cacheIdentityKey(authKey, repo, kind, number, includeComments);
	if (backgroundRefreshes.has(key)) return;
	const generation = backgroundRefreshGeneration;
	const controller = new AbortController();
	const entry = { generation, controller };
	backgroundRefreshes.set(key, entry);
	queueMicrotask(async () => {
		const timeoutHandle = setTimeout(() => {
			controller.abort(new Error("GitHub background refresh timed out"));
			if (backgroundRefreshes.get(key) === entry) backgroundRefreshes.delete(key);
			logger.debug("github cache: background refresh timed out", { repo, kind, number });
		}, BACKGROUND_REFRESH_TIMEOUT_MS);
		try {
			const fresh = await fetchFresh(controller.signal);
			if (
				!controller.signal.aborted &&
				backgroundRefreshes.get(key) === entry &&
				backgroundRefreshGeneration === generation
			) {
				storeResult(authKey, repo, kind, number, includeComments, fresh, Date.now());
			}
		} catch (err) {
			controller.abort();
			logger.debug("github cache: background refresh failed", {
				err: String(err),
				repo,
				kind,
				number,
			});
		} finally {
			clearTimeout(timeoutHandle);
			if (backgroundRefreshes.get(key) === entry) backgroundRefreshes.delete(key);
		}
	});
}

export async function getOrFetchView<T>(options: CacheLookupOptions<T>): Promise<CacheLookupResult<T>> {
	const ttl = resolveCacheTtl(options.settings);
	const now = options.now ?? Date.now();
	const authKey = options.authKey === undefined ? DEFAULT_CACHE_AUTH_KEY : options.authKey;

	if (!ttl.enabled || authKey === null) {
		const fresh = await options.fetchFresh(options.signal);
		return { ...fresh, status: "disabled", fetchedAt: now };
	}
	const cacheKey = cacheIdentityKey(authKey, options.repo, options.kind, options.number, options.includeComments);

	// Enforce the *configured* hard TTL against on-disk rows. This is what
	// makes `github.cache.hardTtlSec` a real retention cap rather than a soft
	// suggestion the next `openDb()` call eventually honors.
	sweepIfDue(ttl.hardMs);

	const cached: CachedView<T> | null = getCached<T>(
		options.repo,
		options.kind,
		options.number,
		options.includeComments,
		authKey,
	);

	if (cached) {
		const age = now - cached.fetchedAt;
		if (age > ttl.hardMs) {
			// Past hard TTL: drop the row eagerly so the on-disk exposure window
			// is bounded even if `fetchFresh()` then fails (network down, gh
			// auth lapse, etc.) and we never get to overwrite it.
			retireBackgroundRefresh(cacheKey);
			invalidate(options.repo, options.kind, options.number, options.includeComments, authKey);
		} else if (age <= ttl.softMs) {
			return {
				rendered: cached.rendered,
				sourceUrl: cached.sourceUrl,
				payload: cached.payload,
				status: "fresh",
				fetchedAt: cached.fetchedAt,
			};
		} else {
			scheduleBackgroundRefresh(
				authKey,
				options.repo,
				options.kind,
				options.number,
				options.includeComments,
				options.fetchFresh,
			);
			return {
				rendered: cached.rendered,
				sourceUrl: cached.sourceUrl,
				payload: cached.payload,
				status: "stale",
				fetchedAt: cached.fetchedAt,
			};
		}
	}

	const fresh = await options.fetchFresh(options.signal);
	const fetchedAt = Date.now();
	retireBackgroundRefresh(cacheKey);
	storeResult(authKey, options.repo, options.kind, options.number, options.includeComments, fresh, fetchedAt);
	return { ...fresh, status: "miss", fetchedAt };
}

/**
 * Human-friendly freshness note for protocol-handler `notes[]` rendering.
 */
export function formatFreshnessNote(status: CacheStatus, fetchedAtMs: number, now: number = Date.now()): string {
	if (status === "miss") return "Fetched live";
	if (status === "disabled") return "Cache disabled; fetched live";
	const ageSec = Math.max(0, Math.round((now - fetchedAtMs) / 1000));
	const human =
		ageSec < 60
			? `${ageSec}s ago`
			: ageSec < 3600
				? `${Math.round(ageSec / 60)}m ago`
				: `${Math.round(ageSec / 3600)}h ago`;
	if (status === "stale") return `Cached: ${human} (refreshing in background)`;
	return `Cached: ${human}`;
}
