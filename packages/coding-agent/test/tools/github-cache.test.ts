/**
 * Cache-layer tests for `github-cache` (storage + TTL semantics) and for the
 * `getOrFetchIssue` / `getOrFetchPr` wrappers wired into `gh.ts`.
 *
 * Each test isolates `GJC_GITHUB_CACHE_DB` to a temp file and clears
 * `git.github.json` / `git.github.text` mocks between cases.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { getOrFetchIssue, getOrFetchPr, getOrFetchPrDiff } from "@gajae-code/coding-agent/tools/gh";
import {
	clearAll,
	getCached,
	getOrFetchView,
	MAX_CACHED_PR_DIFF_CHARS,
	openDb,
	putCached,
	resetForTests as resetCacheForTests,
	resetForTests,
	versionedCachePath,
} from "@gajae-code/coding-agent/tools/github-cache";
import * as git from "@gajae-code/coding-agent/utils/git";

const TEST_REPO = "owner/example";
const TEST_AUTH_KEY = "test-auth";

let tempDir: string;
let originalEnv: string | undefined;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-cache-"));
	originalEnv = process.env.GJC_GITHUB_CACHE_DB;
	process.env.GJC_GITHUB_CACHE_DB = path.join(tempDir, "github-cache.db");
	resetCacheForTests();
});

afterEach(async () => {
	resetCacheForTests();
	vi.useRealTimers();
	if (originalEnv === undefined) {
		delete process.env.GJC_GITHUB_CACHE_DB;
	} else {
		process.env.GJC_GITHUB_CACHE_DB = originalEnv;
	}
	vi.restoreAllMocks();
	await fs.rm(tempDir, { recursive: true, force: true });
});

it("does not scrub or cache a PR diff above the size bound and drops the stale row", () => {
	const row = { repo: TEST_REPO, kind: "pr-diff" as const, number: 91, includeComments: false };
	const small = ["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -0,0 +1 @@", "+ok", ""].join("\n");
	putCached({ ...row, payload: { unified: small, files: [] }, rendered: small });
	expect(getCached(row.repo, row.kind, row.number, false)?.rendered).toBe(small);

	const oversized = `${small}+${"x".repeat(MAX_CACHED_PR_DIFF_CHARS)}\n`;
	putCached({ ...row, payload: { unified: oversized, files: [] }, rendered: oversized });
	expect(getCached(row.repo, row.kind, row.number, false)).toBeNull();
});

it("coalesces stale background refreshes per row and releases failed refreshes", async () => {
	const now = Date.now();
	const row = { repo: TEST_REPO, kind: "issue" as const, number: 77, includeComments: true };
	putCached({ ...row, payload: "old", rendered: "old", sourceUrl: "url", fetchedAt: now - 2_000 });
	const settings = Settings.isolated({ "github.cache.softTtlSec": 1, "github.cache.hardTtlSec": 60 });
	const gate = Promise.withResolvers<{ payload: string; rendered: string; sourceUrl: string }>();
	const fetchFresh = vi.fn(() => gate.promise);
	const hits = await Promise.all(
		Array.from({ length: 20 }, (_, index) =>
			getOrFetchView({ ...row, repo: index % 2 ? TEST_REPO.toUpperCase() : TEST_REPO, settings, now, fetchFresh }),
		),
	);
	expect(hits.map(hit => hit.status)).toEqual(Array(20).fill("stale"));
	expect(hits.every(hit => hit.rendered === "old")).toBe(true);
	expect(fetchFresh).toHaveBeenCalledTimes(1);
	gate.reject(new Error("offline"));
	await Bun.sleep(0);
	const retry = vi.fn(async () => ({ payload: "new", rendered: "new", sourceUrl: "url" }));
	await getOrFetchView({ ...row, settings, now, fetchFresh: retry });
	await Bun.sleep(0);
	expect(retry).toHaveBeenCalledTimes(1);
	expect(getCached(row.repo, row.kind, row.number, row.includeComments)?.rendered).toBe("new");
	putCached({ ...row, payload: "old", rendered: "old", fetchedAt: now - 2_000 });
	await getOrFetchView({ ...row, settings, now, fetchFresh: retry });
	await Bun.sleep(0);
	expect(retry).toHaveBeenCalledTimes(2);
});

it("refreshes distinct cache identities independently", async () => {
	const now = Date.now();
	const settings = Settings.isolated({ "github.cache.softTtlSec": 1, "github.cache.hardTtlSec": 60 });
	const base = { authKey: "a", repo: TEST_REPO, kind: "issue" as const, number: 78, includeComments: true };
	const rows = [
		base,
		{ ...base, authKey: "b" },
		{ ...base, repo: "owner/another" },
		{ ...base, kind: "pr" as const },
		{ ...base, number: 79 },
		{ ...base, includeComments: false },
	];
	const gate = Promise.withResolvers<void>();
	const fetchFresh = vi.fn(async () => {
		await gate.promise;
		return { payload: "new", rendered: "new", sourceUrl: "url" };
	});
	for (const row of rows) {
		putCached({ ...row, payload: "old", rendered: "old", fetchedAt: now - 2_000 });
	}
	try {
		await Promise.all(
			rows.flatMap(row => [
				getOrFetchView({ ...row, settings, now, fetchFresh }),
				getOrFetchView({ ...row, settings, now, fetchFresh }),
			]),
		);
		expect(fetchFresh).toHaveBeenCalledTimes(rows.length);
	} finally {
		gate.resolve();
		await Bun.sleep(0);
	}
});

for (const outcome of ["never", "resolve", "reject", "cooperative abort"] as const) {
	it(`releases timed-out refreshes (${outcome})`, async () => {
		vi.useFakeTimers();
		const now = Date.now();
		const row = { repo: TEST_REPO, kind: "issue" as const, number: 80, includeComments: true };
		putCached({ ...row, payload: "old", rendered: "old", fetchedAt: now - 2_000 });
		const settings = Settings.isolated({ "github.cache.softTtlSec": 1, "github.cache.hardTtlSec": 60 });
		const gate = Promise.withResolvers<{ payload: string; rendered: string; sourceUrl: string }>();
		let refreshSignal: AbortSignal | undefined;
		const fetchFresh = vi.fn((signal?: AbortSignal) => {
			refreshSignal = signal;
			if (outcome === "cooperative abort") {
				signal?.addEventListener("abort", () => gate.reject(signal.reason), { once: true });
			}
			return gate.promise;
		});
		await getOrFetchView({ ...row, settings, now, fetchFresh });
		await getOrFetchView({ ...row, settings, now, fetchFresh });
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(30_001);
		for (let index = 0; index < 6; index += 1) await Promise.resolve();
		expect(refreshSignal?.aborted).toBe(true);
		expect(refreshSignal?.reason).toBeInstanceOf(Error);
		expect(refreshSignal?.reason.message).toBe("GitHub background refresh timed out");
		expect(getCached(row.repo, row.kind, row.number, row.includeComments)?.rendered).toBe("old");
		const retry = vi.fn(async () => ({ payload: "retry", rendered: "retry", sourceUrl: "url" }));
		await getOrFetchView({ ...row, settings, now, fetchFresh: retry });
		for (let index = 0; index < 6; index += 1) await Promise.resolve();
		expect(retry).toHaveBeenCalledTimes(1);
		if (outcome === "resolve") gate.resolve({ payload: "late", rendered: "late", sourceUrl: "url" });
		if (outcome === "reject") gate.reject(new Error("late failure after timeout"));
		for (let index = 0; index < 6; index += 1) await Promise.resolve();
		expect(getCached(row.repo, row.kind, row.number, row.includeComments)?.rendered).toBe("retry");
		// Bun's test runner also fails this case on any unhandled rejection.
	});
}

it("clears the deadline timer after a successful fast refresh", async () => {
	vi.useFakeTimers();
	const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
	const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
	const now = Date.now();
	const row = { repo: TEST_REPO, kind: "issue" as const, number: 85, includeComments: true };
	putCached({ ...row, payload: "old", rendered: "old", fetchedAt: now - 2_000 });
	const settings = Settings.isolated({ "github.cache.softTtlSec": 1, "github.cache.hardTtlSec": 60 });
	let refreshSignal: AbortSignal | undefined;
	await getOrFetchView({
		...row,
		settings,
		now,
		fetchFresh: async signal => {
			refreshSignal = signal;
			return { payload: "new", rendered: "new", sourceUrl: "url" };
		},
	});
	for (let index = 0; index < 6; index += 1) await Promise.resolve();
	expect(getCached(row.repo, row.kind, row.number, row.includeComments)?.rendered).toBe("new");
	expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
	expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
	expect(clearTimeoutSpy).toHaveBeenCalledWith(setTimeoutSpy.mock.results[0].value);
	vi.advanceTimersByTime(30_001);
	expect(refreshSignal?.aborted).toBe(false);
});

it("releases the refresh marker after a synchronous fetch throw", async () => {
	const now = Date.now();
	const row = { repo: TEST_REPO, kind: "issue" as const, number: 82, includeComments: true };
	putCached({ ...row, payload: "old", rendered: "old", fetchedAt: now - 2_000 });
	const settings = Settings.isolated({ "github.cache.softTtlSec": 1, "github.cache.hardTtlSec": 60 });
	const fetchFresh = vi.fn(() => {
		throw new Error("synchronous failure");
	});
	await getOrFetchView({ ...row, settings, now, fetchFresh });
	await getOrFetchView({ ...row, settings, now, fetchFresh });
	expect(fetchFresh).toHaveBeenCalledTimes(2);
});

it("keeps the new generation's marker when a retired refresh settles", async () => {
	const now = Date.now();
	const row = { repo: TEST_REPO, kind: "issue" as const, number: 84, includeComments: true };
	const settings = Settings.isolated({ "github.cache.softTtlSec": 1, "github.cache.hardTtlSec": 60 });
	const retired = Promise.withResolvers<{ payload: string; rendered: string; sourceUrl: undefined }>();
	const current = Promise.withResolvers<{ payload: string; rendered: string; sourceUrl: undefined }>();
	putCached({ ...row, payload: "old", rendered: "old", fetchedAt: now - 2_000 });
	await getOrFetchView({ ...row, settings, now, fetchFresh: () => retired.promise });
	resetCacheForTests();
	const fetchFresh = vi.fn(() => current.promise);
	try {
		await getOrFetchView({ ...row, settings, now, fetchFresh });
		retired.resolve({ payload: "retired", rendered: "retired", sourceUrl: undefined });
		for (let index = 0; index < 6; index += 1) await Promise.resolve();
		expect(getCached(row.repo, row.kind, row.number, row.includeComments)?.rendered).toBe("old");
		await getOrFetchView({ ...row, settings, now, fetchFresh });
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	} finally {
		current.resolve({ payload: "current", rendered: "current", sourceUrl: undefined });
		await Bun.sleep(0);
	}
	expect(getCached(row.repo, row.kind, row.number, row.includeComments)?.rendered).toBe("current");
});

for (const kind of ["issue", "pr", "pr-diff"] as const) {
	it(`preserves caller cancellation in the ${kind} background refresh`, async () => {
		const controller = new AbortController();
		const gate = Promise.withResolvers<never>();
		let refreshSignal: AbortSignal | undefined;
		const capture = (_cwd: string, _args: string[], signal?: AbortSignal) => {
			refreshSignal = signal;
			return gate.promise;
		};
		vi.spyOn(git.github, "json").mockImplementation(capture);
		vi.spyOn(git.github, "text").mockImplementation(capture);
		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind,
			number: 83,
			includeComments: false,
			payload: {},
			rendered: "old",
			fetchedAt: Date.now() - 2_000,
		});
		const options = {
			cwd: tempDir,
			repo: TEST_REPO,
			number: 83,
			issue: "83",
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
			signal: controller.signal,
			settings: Settings.isolated({ "github.cache.softTtlSec": 1, "github.cache.hardTtlSec": 60 }),
		};
		const lookup = kind === "issue" ? getOrFetchIssue : kind === "pr" ? getOrFetchPr : getOrFetchPrDiff;
		try {
			expect((await lookup(options)).status).toBe("stale");
			expect(refreshSignal).toBeDefined();
			expect(refreshSignal).not.toBe(controller.signal);
			expect(refreshSignal?.aborted).toBe(false);
			controller.abort(new Error("caller cancelled"));
			expect(refreshSignal?.aborted).toBe(true);
			expect(refreshSignal?.reason).toBe(controller.signal.reason);
		} finally {
			gate.reject(new Error("cleanup"));
			await Bun.sleep(0);
		}
	});
}

it("does not let a late stale refresh overwrite a newer hard-expiry fetch", async () => {
	const now = Date.now();
	const row = { repo: TEST_REPO, kind: "issue" as const, number: 81, includeComments: true };
	putCached({ ...row, payload: "old", rendered: "old", sourceUrl: "url", fetchedAt: now - 2_000 });
	const settings = Settings.isolated({ "github.cache.softTtlSec": 1, "github.cache.hardTtlSec": 60 });
	const stale = Promise.withResolvers<{ payload: string; rendered: string; sourceUrl: string }>();
	await getOrFetchView({ ...row, settings, now, fetchFresh: () => stale.promise });
	await Promise.resolve();
	const fresh = vi.fn(async () => ({ payload: "new", rendered: "new", sourceUrl: "url" }));
	await getOrFetchView({ ...row, settings, now: now + 70_000, fetchFresh: fresh });
	stale.resolve({ payload: "late", rendered: "late", sourceUrl: "url" });
	for (let index = 0; index < 6; index += 1) await Promise.resolve();
	expect(fresh).toHaveBeenCalledTimes(1);
	expect(getCached(row.repo, row.kind, row.number, row.includeComments)?.rendered).toBe("new");
});

function issuePayload(number: number, body: string) {
	return {
		number,
		title: `Issue #${number}`,
		state: "OPEN",
		stateReason: null,
		author: { login: "octocat" },
		body,
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/${TEST_REPO}/issues/${number}`,
		labels: [],
		comments: [],
	};
}

function prPayload(number: number, body: string) {
	return {
		number,
		title: `PR #${number}`,
		state: "OPEN",
		isDraft: false,
		baseRefName: "main",
		headRefName: "feature/x",
		author: { login: "octocat" },
		body,
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/${TEST_REPO}/pull/${number}`,
		labels: [],
		files: [],
		reviews: [],
		comments: [],
	};
}

describe("github-cache db layer", () => {
	it("INSERT OR REPLACE overwrites the row instead of creating duplicates", () => {
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 7,
			includeComments: true,
			payload: issuePayload(7, "first"),
			rendered: "rendered-v1",
			sourceUrl: `https://github.com/${TEST_REPO}/issues/7`,
			fetchedAt: 1000,
		});
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 7,
			includeComments: true,
			payload: issuePayload(7, "second"),
			rendered: "rendered-v2",
			sourceUrl: `https://github.com/${TEST_REPO}/issues/7`,
			fetchedAt: 2000,
		});
		const got = getCached(TEST_REPO, "issue", 7, true);
		expect(got).not.toBeNull();
		expect(got?.rendered).toBe("rendered-v2");
		expect(got?.fetchedAt).toBe(2000);

		const db = openDb();
		const rows = db?.prepare("SELECT COUNT(*) AS c FROM github_view_cache_v50").all() as Array<{ c: number }>;
		expect(rows[0].c).toBe(1);
	});

	it("keys comments-on and comments-off as separate rows", () => {
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 9,
			includeComments: true,
			payload: issuePayload(9, "with-comments"),
			rendered: "with-comments-rendering",
			fetchedAt: 1000,
		});
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 9,
			includeComments: false,
			payload: issuePayload(9, "no-comments"),
			rendered: "no-comments-rendering",
			fetchedAt: 1000,
		});
		const withComments = getCached(TEST_REPO, "issue", 9, true);
		const noComments = getCached(TEST_REPO, "issue", 9, false);
		expect(withComments?.rendered).toBe("with-comments-rendering");
		expect(noComments?.rendered).toBe("no-comments-rendering");
	});

	it("keys rows by GitHub auth identity", () => {
		putCached({
			authKey: "identity-a",
			repo: TEST_REPO,
			kind: "issue",
			number: 12,
			includeComments: true,
			payload: issuePayload(12, "a"),
			rendered: "from-a",
			fetchedAt: 1000,
		});
		putCached({
			authKey: "identity-b",
			repo: TEST_REPO,
			kind: "issue",
			number: 12,
			includeComments: true,
			payload: issuePayload(12, "b"),
			rendered: "from-b",
			fetchedAt: 1000,
		});

		expect(getCached(TEST_REPO, "issue", 12, true, "identity-a")?.rendered).toBe("from-a");
		expect(getCached(TEST_REPO, "issue", 12, true, "identity-b")?.rendered).toBe("from-b");
	});

	it("clearAll wipes every row but the schema survives", () => {
		putCached({
			repo: TEST_REPO,
			kind: "pr",
			number: 1,
			includeComments: true,
			payload: prPayload(1, "x"),
			rendered: "x",
			fetchedAt: 1000,
		});
		clearAll();
		expect(getCached(TEST_REPO, "pr", 1, true)).toBeNull();
		const db = openDb();
		expect(db).not.toBeNull();
	});

	it("does not chmod an existing cache parent directory", async () => {
		const parent = path.join(tempDir, "caller-owned-parent");
		await fs.mkdir(parent, { recursive: true, mode: 0o755 });
		await fs.chmod(parent, 0o755);
		process.env.GJC_GITHUB_CACHE_DB = path.join(parent, "github-cache.db");
		resetCacheForTests();

		const db = openDb();

		expect(db).not.toBeNull();
		const stat = await fs.stat(parent);
		expect(stat.mode & 0o777).toBe(0o755);
	});

	it("preserves rows across openDb() and honors the configured hard TTL via per-lookup sweep", async () => {
		const DAY_MS = 86_400_000;
		const fourteenDaysAgo = Date.now() - 14 * DAY_MS;
		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "issue",
			number: 314,
			includeComments: true,
			payload: issuePayload(314, "old-body"),
			rendered: "fourteen-days-old",
			fetchedAt: fourteenDaysAgo,
		});

		// Reopen the DB. Pre-fix, openDb() called evictExpired() with the 7-day
		// default and would nuke this row. Post-fix, the row must survive.
		resetCacheForTests();
		const reopened = openDb();
		expect(reopened).not.toBeNull();
		expect(getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY)?.rendered).toBe("fourteen-days-old");

		// Configured retention of 30 days: row is well within hard TTL. Use a
		// soft TTL >= 14d so the lookup returns "fresh" and does NOT schedule a
		// background refresh that would clobber `fetched_at`.
		const generousSettings = Settings.isolated({
			"github.cache.softTtlSec": 30 * 86_400,
			"github.cache.hardTtlSec": 30 * 86_400,
		});
		const noopFetch = vi.fn(async () => ({
			rendered: "should-not-run",
			sourceUrl: undefined,
			payload: issuePayload(314, "should-not-run"),
		}));
		const lenient = await getOrFetchView({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "issue",
			number: 314,
			includeComments: true,
			fetchFresh: noopFetch,
			settings: generousSettings,
		});
		expect(lenient.status).toBe("fresh");
		expect(noopFetch).not.toHaveBeenCalled();
		expect(getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY)?.fetchedAt).toBe(fourteenDaysAgo);

		// Reset so the throttled `sweepIfDue` is allowed to run again under
		// the stricter configuration.
		resetCacheForTests();
		const strictSettings = Settings.isolated({
			"github.cache.softTtlSec": 86_400,
			"github.cache.hardTtlSec": 86_400,
		});
		const refreshFetch = vi.fn(async () => ({
			rendered: "refreshed-content",
			sourceUrl: undefined,
			payload: issuePayload(314, "refreshed"),
		}));
		const strict = await getOrFetchView({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "issue",
			number: 314,
			includeComments: true,
			fetchFresh: refreshFetch,
			settings: strictSettings,
		});
		expect(strict.status).toBe("miss");
		expect(refreshFetch).toHaveBeenCalledTimes(1);
		const after = getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY);
		// The 14-day-old row is gone; only the fresh write from this call
		// remains.
		expect(after?.rendered).toBe("refreshed-content");
		expect(after?.fetchedAt).not.toBe(fourteenDaysAgo);
	});
});

describe("getOrFetchView (TTL semantics)", () => {
	it("returns cached row directly within the soft TTL window", async () => {
		const fetchFresh = vi.fn(async () => ({
			rendered: "fresh",
			sourceUrl: undefined,
			payload: { number: 42 },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 42,
			includeComments: true,
			payload: { number: 42 },
			rendered: "cached",
			fetchedAt: Date.now() - 60_000, // 1 minute ago
		});
		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 42,
			includeComments: true,
			fetchFresh,
		});
		expect(result.status).toBe("fresh");
		expect(result.rendered).toBe("cached");
		expect(fetchFresh).not.toHaveBeenCalled();
	});

	it("returns cached row AND schedules a background refresh past soft TTL", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 86400,
		});
		const fetchFresh = vi.fn(async () => ({
			rendered: "refreshed",
			sourceUrl: undefined,
			payload: { number: 50, refreshed: true },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 50,
			includeComments: true,
			payload: { number: 50, refreshed: false },
			rendered: "old",
			fetchedAt: Date.now() - 5 * 60_000, // 5 minutes ago — past soft, before hard
		});
		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 50,
			includeComments: true,
			fetchFresh,
			settings,
		});
		expect(result.status).toBe("stale");
		expect(result.rendered).toBe("old");

		// Background refresh runs on a microtask; flush + give the write a tick
		// to land before asserting.
		await Promise.resolve();
		// Wait for the chained .then() (writes) to settle.
		await new Promise<void>(resolve => setTimeout(resolve, 5));

		expect(fetchFresh).toHaveBeenCalledTimes(1);
		const updated = getCached<{ refreshed: boolean }>(TEST_REPO, "issue", 50, true);
		expect(updated?.rendered).toBe("refreshed");
		expect(updated?.payload.refreshed).toBe(true);
	});

	it("treats past-hard-TTL rows as cache misses (fetcher runs)", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 120,
		});
		const fetchFresh = vi.fn(async () => ({
			rendered: "fresh-content",
			sourceUrl: undefined,
			payload: { number: 99 },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 99,
			includeComments: true,
			payload: { number: 99 },
			rendered: "ancient",
			fetchedAt: Date.now() - 1_000_000, // way past hard TTL
		});
		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 99,
			includeComments: true,
			fetchFresh,
			settings,
		});
		expect(result.status).toBe("miss");
		expect(result.rendered).toBe("fresh-content");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("does not return soft-fresh rows past a shorter hard TTL", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 300,
			"github.cache.hardTtlSec": 10,
		});
		const fetchFresh = vi.fn(async () => ({
			rendered: "fresh-after-hard-expiry",
			sourceUrl: undefined,
			payload: { number: 88 },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 88,
			includeComments: true,
			payload: { number: 88 },
			rendered: "hard-expired",
			fetchedAt: Date.now() - 20_000,
		});

		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 88,
			includeComments: true,
			fetchFresh,
			settings,
		});

		expect(result.status).toBe("miss");
		expect(result.rendered).toBe("fresh-after-hard-expiry");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("bypasses the cache entirely when github.cache.enabled = false", async () => {
		const settings = Settings.isolated({ "github.cache.enabled": false });
		const fetchFresh = vi.fn(async () => ({
			rendered: "always-fresh",
			sourceUrl: undefined,
			payload: { number: 11 },
		}));
		// Pre-populate the cache; with the kill switch the wrapper must ignore it.
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 11,
			includeComments: true,
			payload: { number: 11 },
			rendered: "cached-but-ignored",
			fetchedAt: Date.now(),
		});
		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 11,
			includeComments: true,
			fetchFresh,
			settings,
		});
		expect(result.status).toBe("disabled");
		expect(result.rendered).toBe("always-fresh");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});
});

describe("getOrFetchIssue (gh-wired wrapper)", () => {
	it("second call within the soft TTL window does not invoke gh", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue(issuePayload(123, "body") as never);

		const first = await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "123",
			includeComments: true,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(first.status).toBe("miss");
		expect(spy).toHaveBeenCalledTimes(1);

		const second = await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "123",
			includeComments: true,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(second.status).toBe("fresh");
		expect(second.rendered).toBe(first.rendered);
		expect(spy).toHaveBeenCalledTimes(1); // unchanged — cache hit
	});

	it("derives (repo, number) from a full GitHub issue URL identifier", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue(issuePayload(7, "from-url") as never);
		const url = `https://github.com/${TEST_REPO}/issues/7`;

		await getOrFetchIssue({ cwd: "/tmp/test", issue: url, cacheAuthKey: TEST_AUTH_KEY });
		// Second hit by plain number + explicit repo must read the same row.
		await getOrFetchIssue({ cwd: "/tmp/test", repo: TEST_REPO, issue: "7", cacheAuthKey: TEST_AUTH_KEY });
		expect(spy).toHaveBeenCalledTimes(1);

		const cached = getCached(TEST_REPO, "issue", 7, true, TEST_AUTH_KEY);
		expect(cached).not.toBeNull();
		expect(cached?.rendered).toContain("Issue #7");
	});

	it("caches comments-on and comments-off separately", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue(issuePayload(5, "no-comments-body") as never);

		await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "5",
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "5",
			includeComments: true,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		// Different keys → two underlying fetches.
		expect(spy).toHaveBeenCalledTimes(2);

		// Each subsequent same-key call hits the cache.
		await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "5",
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "5",
			includeComments: true,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(spy).toHaveBeenCalledTimes(2);
	});
});

describe("getOrFetchPr (gh-wired wrapper)", () => {
	it("caches PR view by (repo, number) and re-uses on the second call", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue(prPayload(77, "pr-body") as never);

		const first = await getOrFetchPr({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			number: 77,
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(first.status).toBe("miss");
		expect(spy).toHaveBeenCalledTimes(1);

		const second = await getOrFetchPr({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			number: 77,
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(second.status).toBe("fresh");
		expect(second.rendered).toBe(first.rendered);
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe("Credential scrubbing in cached data", () => {
	for (const [lines, secret] of [
		[['+token: "prefix', "+  continuation-cache-canary", '+end"'], "continuation-cache-canary"],
		[["+Authorization:", '+  return "GHIJKLMNOPQRSTUVWXYZGHIJKLMNOPGH";'], "GHIJKLMNOPQRSTUVWXYZGHIJKLMNOPGH"],
	] as const) {
		it(`scrubs complete-hunk ${secret} before storing either field`, () => {
			const diff = ["diff --git a/a b/a", "--- a/a", "+++ b/a", `@@ -0,0 +1,${lines.length} @@`, ...lines].join(
				"\n",
			);
			putCached({
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 7878,
				includeComments: false,
				payload: { unified: diff, files: [] },
				rendered: diff,
			});
			const cached = getCached(TEST_REPO, "pr-diff", 7878, false);
			expect(cached).not.toBeNull();
			expect(cached?.rendered).not.toContain(secret);
			expect(JSON.stringify(cached?.payload)).not.toContain(secret);
		});
	}

	for (const [name, lines, secret] of [
		[
			"F1 shared context",
			["-Authorization:", "+X-Note:", "   opaque-context-secret", "+token=other-secret"],
			"opaque-context-secret",
		],
		["F2 omitted close", [" token: [", "   opaque-container-secret", "+other: safe"], "opaque-container-secret"],
		[
			"F2 omitted opener",
			["   opaque-credential-value-123456789", "+other: safe"],
			"opaque-credential-value-123456789",
		],
		["F3 physical Cookie", ["+Cookie:", "+opaque-session-secret", "+X-Other: safe"], "opaque-session-secret"],
	] as const) {
		it(`${name}: removes credentials from both persisted fields`, () => {
			const oldCount = lines.filter(line => !line.startsWith("+")).length;
			const newCount = lines.filter(line => !line.startsWith("-")).length;
			const diff = [
				"diff --git a/a b/a",
				"--- a/a",
				"+++ b/a",
				`@@ -20,${oldCount} +20,${newCount} @@`,
				...lines,
				"",
			].join("\n");
			putCached({
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 78,
				includeComments: false,
				payload: { unified: diff, files: [] },
				rendered: diff,
			});
			const cached = getCached(TEST_REPO, "pr-diff", 78, false);
			expect(cached).not.toBeNull();
			expect(JSON.stringify(cached?.payload)).not.toContain(secret);
			expect(cached?.rendered).not.toContain(secret);
		});
	}

	it("F5 preserves ordinary long filenames in cache metadata and headers", () => {
		const filename = "VeryLongGeneratedClassNameForMyAwesomeProject.ts";
		const diff = `diff --git a/${filename} b/${filename}\n--- a/${filename}\n+++ b/${filename}\n@@ -1 +1 @@\n-old\n+new\n`;
		putCached({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 79,
			includeComments: false,
			payload: { unified: diff, files: [{ path: filename, oldPath: filename }] },
			rendered: diff,
		});
		const cached = getCached(TEST_REPO, "pr-diff", 79, false);
		expect(cached?.rendered).toContain(filename);
		expect(cached?.payload).toMatchObject({ files: [{ path: filename, oldPath: filename }] });
	});

	it("[P2] asymmetric closure canary is absent from persisted payload and rendered cache fields", () => {
		const diff = [
			"diff --git a/a b/a",
			"--- a/a",
			"+++ b/a",
			"@@ -1,4 +1,4 @@",
			' {"secrets": [',
			"-  ],",
			'+  "asymmetry-cache-canary-secret"],',
			" }",
			"",
		].join("\n");
		putCached({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 81,
			includeComments: false,
			payload: { unified: diff, files: [] },
			rendered: diff,
		});
		const cached = getCached(TEST_REPO, "pr-diff", 81, false);
		expect(cached).not.toBeNull();
		expect(JSON.stringify(cached?.payload)).not.toContain("asymmetry-cache-canary-secret");
		expect(cached?.rendered).not.toContain("asymmetry-cache-canary-secret");
		expect(cached?.rendered).toContain("«redacted»");
	});

	it("[P2] C-quoted rename and copy canaries are absent from persisted payload and rendered cache fields", () => {
		const canary = "ghp_quotedrenamecanary0123456789";
		const diff = [
			`diff --git "a/${canary} file.txt" "b/${canary} file.txt"`,
			"similarity index 100%",
			`rename from "${canary} file.txt"`,
			`rename to "${canary} file.txt"`,
			`diff --git "a/dir/${canary} copy.txt" "b/dir/${canary} copy.txt"`,
			"similarity index 100%",
			`copy from "dir/${canary} copy.txt"`,
			`copy to "dir/${canary} copy.txt"`,
			"",
		].join("\n");
		putCached({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 82,
			includeComments: false,
			payload: { unified: diff, files: [] },
			rendered: diff,
		});
		const cached = getCached(TEST_REPO, "pr-diff", 82, false);
		expect(cached).not.toBeNull();
		expect(JSON.stringify(cached?.payload)).not.toContain(canary);
		expect(cached?.rendered).not.toContain(canary);
		expect(cached?.rendered).toContain('"file-redacted"');
	});

	it("replaces a stale row when refreshing with a large under-cap hunk", () => {
		const row = { repo: TEST_REPO, kind: "pr-diff" as const, number: 83, includeComments: false };
		const small = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+ok\n";
		putCached({ ...row, payload: { unified: small, files: [] }, rendered: small });

		const lineCount = 1_048_577;
		const large = [
			"diff --git a/empty.txt b/empty.txt",
			"--- a/empty.txt",
			"+++ b/empty.txt",
			`@@ -0,0 +1,${lineCount} @@`,
			`${"+\n".repeat(lineCount)}`,
		].join("\n");
		putCached({ ...row, payload: { unified: large, files: [] }, rendered: large });

		const cached = getCached(row.repo, row.kind, row.number, row.includeComments);
		expect(cached).not.toBeNull();
		expect(cached?.rendered).toContain("diff --git a/empty.txt b/empty.txt");
		expect(cached?.rendered).not.toBe(small);
	});

	it("F6 cache miss and hit preserve Authorization source labels and ordinary partial-hunk code", async () => {
		const diff =
			"diff --git a/source.ts b/source.ts\n--- a/source.ts\n+++ b/source.ts\n@@ -20,0 +20,6 @@\n+Authorization:\n+  doSomething();\n+  return result;\n+  short\n+  12345\n+  // ordinary comment\n";
		const fetchFresh = vi.fn(async () => ({
			payload: { unified: diff, files: [] },
			rendered: diff,
			sourceUrl: "url",
		}));
		const options = {
			repo: TEST_REPO,
			kind: "pr-diff" as const,
			number: 80,
			includeComments: false,
			settings: Settings.isolated({}),
			fetchFresh,
		};
		const miss = await getOrFetchView(options);
		const hit = await getOrFetchView(options);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(miss.rendered).toBe(diff);
		expect(hit.rendered).toBe(diff);
		expect(hit.payload).toEqual(miss.payload);
	});

	it("[P2] scrubs path fields in cached diff metadata", () => {
		// Sensitive filenames should be scrubbed from cached file metadata
		const credentialPath = "src/secret-api-key.json";
		const normalPath = "src/main.ts";

		const diffPayload = {
			unified: `diff --git a/${credentialPath} b/${credentialPath}\nindex 1111111..2222222 100644\n--- a/${credentialPath}\n+++ b/${credentialPath}\n@@ -1 @@\n-secret\n+newsecret\n`,
			files: [
				{
					path: credentialPath,
					oldPath: credentialPath,
					startOffset: 0,
					endOffset: 100,
				},
				{
					path: normalPath,
					startOffset: 100,
					endOffset: 200,
				},
			],
		};

		putCached({
			repo: TEST_REPO,
			kind: "pr-diff" as const,
			number: 77,
			includeComments: false,
			payload: diffPayload,
			rendered: diffPayload.unified,
			authKey: TEST_AUTH_KEY,
		});

		const cached = getCached(TEST_REPO, "pr-diff", 77, false, TEST_AUTH_KEY);
		expect(cached).not.toBeNull();
		if (!cached) return;

		// Sensitive filename should NOT appear in cached payload
		const payloadJson = JSON.stringify(cached.payload);
		expect(payloadJson).not.toContain("secret-api-key");
		// The filename pattern should be redacted/replaced
		expect(payloadJson).not.toContain("/src/secret");
		// But normal paths should be visible
		expect(payloadJson).toContain(normalPath);
	});

	describe("pr-diff cache path scrubbing - false positive prevention", () => {
		it("does not redact legitimate files in cache", async () => {
			const diffPayload: Record<string, unknown> = {
				unified:
					"diff --git a/src/passport.js b/src/passport.js\nindex 1..2 100644\n--- a/src/passport.js\n+++ b/src/passport.js\n@@ -1,1 +1,1 @@\n const strategy = new LocalStrategy();",
				files: [
					{
						path: "src/passport.js",
						oldPath: "src/passport.js",
						changes: 1,
					},
				],
			};

			putCached({
				repo: TEST_REPO,
				kind: "pr-diff" as const,
				number: 100,
				includeComments: false,
				payload: diffPayload,
				rendered: diffPayload.unified as string,
				authKey: TEST_AUTH_KEY,
			});

			const cached = getCached(TEST_REPO, "pr-diff", 100, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();
			if (!cached) return;

			// passport.js should NOT be redacted (it's a legitimate library)
			const payloadJson = JSON.stringify(cached.payload);
			expect(payloadJson).toContain("passport.js");
			expect(payloadJson).not.toContain("file-redacted");
		});

		it("does not redact authorization-service.ts in cache", async () => {
			const diffPayload: Record<string, unknown> = {
				unified:
					"diff --git a/src/authorization-service.ts b/src/authorization-service.ts\nindex 1..2 100644\n--- a/src/authorization-service.ts\n+++ b/src/authorization-service.ts\n@@ -1,1 +1,1 @@\n export class AuthorizationService {}",
				files: [
					{
						path: "src/authorization-service.ts",
						oldPath: "src/authorization-service.ts",
						changes: 1,
					},
				],
			};

			putCached({
				repo: TEST_REPO,
				kind: "pr-diff" as const,
				number: 101,
				includeComments: false,
				payload: diffPayload,
				rendered: diffPayload.unified as string,
				authKey: TEST_AUTH_KEY,
			});

			const cached = getCached(TEST_REPO, "pr-diff", 101, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();
			if (!cached) return;

			// authorization-service.ts should NOT be redacted
			const payloadJson = JSON.stringify(cached.payload);
			expect(payloadJson).toContain("authorization-service.ts");
			expect(payloadJson).not.toContain("file-redacted");
		});

		it("DOES redact actual credential files in cache", async () => {
			const diffPayload: Record<string, unknown> = {
				unified:
					'diff --git a/config/secret-api-key.json b/config/secret-api-key.json\nindex 1..2 100644\n--- a/config/secret-api-key.json\n+++ b/config/secret-api-key.json\n@@ -1,1 +1,1 @@\n {"api": "sensitive"}',
				files: [
					{
						path: "config/secret-api-key.json",
						oldPath: "config/secret-api-key.json",
						changes: 1,
					},
				],
			};

			putCached({
				repo: TEST_REPO,
				kind: "pr-diff" as const,
				number: 102,
				includeComments: false,
				payload: diffPayload,
				rendered: diffPayload.unified as string,
				authKey: TEST_AUTH_KEY,
			});

			const cached = getCached(TEST_REPO, "pr-diff", 102, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();
			if (!cached) return;

			// secret-api-key.json SHOULD be redacted
			const payloadJson = JSON.stringify(cached.payload);
			expect(payloadJson).not.toContain("secret-api-key");
			expect(payloadJson).toContain("file-redacted");
		});

		it("[P2] redacts token-shaped paths in cached file metadata", async () => {
			// GitHub token patterns in filenames should be redacted from both unified diff and file metadata
			const tokenPath = "src/ghp_abcdefghijklmnopqrstuvwxyz123456789_config.json";
			const normalPath = "src/main.ts";

			const diffPayload: Record<string, unknown> = {
				unified: `diff --git a/${tokenPath} b/${tokenPath}\nindex 1111111..2222222 100644\n--- a/${tokenPath}\n+++ b/${tokenPath}\n@@ -1 @@\n-secret\n+newsecret\n`,
				files: [
					{
						path: tokenPath,
						oldPath: tokenPath,
						startOffset: 0,
						endOffset: 100,
					},
					{
						path: normalPath,
						startOffset: 100,
						endOffset: 200,
					},
				],
			};

			putCached({
				repo: TEST_REPO,
				kind: "pr-diff" as const,
				number: 103,
				includeComments: false,
				payload: diffPayload,
				rendered: diffPayload.unified as string,
				authKey: TEST_AUTH_KEY,
			});

			const cached = getCached(TEST_REPO, "pr-diff", 103, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();
			if (!cached) return;

			// Token-shaped path should NOT appear in cached payload (not in diff header or file metadata)
			const payloadJson = JSON.stringify(cached.payload);
			expect(payloadJson).not.toContain("ghp_");
			expect(payloadJson).not.toContain("abcdefghijklmnopqrstuvwxyz123456789");
			expect(cached.rendered).not.toContain("ghp_");
			expect(cached.rendered).not.toContain("abcdefghijklmnopqrstuvwxyz123456789");
			// Normal paths should be visible
			expect(payloadJson).toContain(normalPath);
		});

		it("[P2] redacts fine-grained GitHub PAT-shaped paths in metadata and rendered output", () => {
			const fineGrained = "github_pat_11ABCDEFG0hijklmnopq_RSTUVWXYZ0123456789abcdefghijklmnopqr";
			const tokenPath = `src/${fineGrained}_config.json`;
			const normalPath = "src/main.ts";

			const diffPayload: Record<string, unknown> = {
				unified: `diff --git a/${tokenPath} b/${tokenPath}\nindex 1111111..2222222 100644\n--- a/${tokenPath}\n+++ b/${tokenPath}\n@@ -1 @@\n-secret\n+newsecret\n`,
				files: [
					{
						path: tokenPath,
						oldPath: tokenPath,
						startOffset: 0,
						endOffset: 100,
					},
					{
						path: normalPath,
						startOffset: 100,
						endOffset: 200,
					},
				],
			};

			putCached({
				repo: TEST_REPO,
				kind: "pr-diff" as const,
				number: 105,
				includeComments: false,
				payload: diffPayload,
				rendered: diffPayload.unified as string,
				authKey: TEST_AUTH_KEY,
			});

			const cached = getCached(TEST_REPO, "pr-diff", 105, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();
			if (!cached) return;

			const payloadJson = JSON.stringify(cached.payload);
			expect(payloadJson).not.toContain(fineGrained);
			expect(cached.rendered).not.toContain(fineGrained);
			expect(payloadJson).toContain(normalPath);
		});

		it("[P2] redacts AWS and generic token-shaped paths in metadata and rendered output", () => {
			const awsPath = "src/AKIAABCDEFGHIJKLMNOP.ts";
			const hexPath = "src/deadbeef0123456789abcdef00.ts";
			const base64Path = "src/AbCdEf0123456789+=xyz.ts";
			const normalPath = "src/main.ts";

			const diffPayload: Record<string, unknown> = {
				unified: [
					`diff --git a/${awsPath} b/${awsPath}`,
					`diff --git a/${hexPath} b/${hexPath}`,
					`diff --git a/${base64Path} b/${base64Path}`,
					`diff --git a/${normalPath} b/${normalPath}`,
				].join("\n"),
				files: [awsPath, hexPath, base64Path, normalPath].map((filePath, index) => ({
					path: filePath,
					oldPath: filePath,
					startOffset: index * 100,
					endOffset: (index + 1) * 100,
				})),
			};

			putCached({
				repo: TEST_REPO,
				kind: "pr-diff" as const,
				number: 104,
				includeComments: false,
				payload: diffPayload,
				rendered: diffPayload.unified as string,
				authKey: TEST_AUTH_KEY,
			});

			const cached = getCached(TEST_REPO, "pr-diff", 104, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();
			if (!cached) return;

			const persisted = JSON.stringify(cached.payload);
			for (const secret of ["AKIAABCDEFGHIJKLMNOP", "deadbeef0123456789abcdef00", "AbCdEf0123456789+=xyz"]) {
				expect(persisted).not.toContain(secret);
				expect(cached.rendered).not.toContain(secret);
			}
			expect(persisted).toContain(normalPath);
			expect(cached.rendered).toContain(normalPath);
		});

		it("[P2] finding #1: legacy writers cannot contaminate new scrubbed cache table", async () => {
			// Issue: When upgrading from legacy (v<5) to scrubbed (v50), the same table name
			// is reused, allowing legacy processes to write unscrubbed rows.
			// Solution: Use a NEW table name for the scrubbed version (github_view_cache_v50)
			// Legacy code that knows only about github_view_cache cannot write to the new table.

			const db = openDb();
			if (!db) {
				throw new Error("Failed to open cache database");
			}

			// Verify that the versioned table name is used
			const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'github%'").all();
			const tableNames = (tables as Array<{ name: string }>).map(t => t.name);

			// Should have github_view_cache_v50 (the new versioned table)
			expect(tableNames).toContain("github_view_cache_v50");

			// Should NOT have github_view_cache (the old table that legacy code uses)
			// This prevents legacy writers from accidentally writing to our new scrubbed table
			expect(tableNames).not.toContain("github_view_cache");

			// Verify schema version is 50
			const version = db.query("PRAGMA user_version").get() as { user_version: number };
			expect(version.user_version).toBe(50);

			// Verify that caching works with the new table
			const row = {
				repo: TEST_REPO,
				kind: "issue" as const,
				number: 999,
				includeComments: false,
				payload: { title: "test" },
				rendered: "test rendered",
				authKey: TEST_AUTH_KEY,
			};

			putCached(row);
			const cached = getCached(TEST_REPO, "issue", 999, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();
			expect(cached?.rendered).toBe("test rendered");
		});

		it("[P2] finding #2: metadata redaction uses shared credential detector (space-separated)", async () => {
			// Issue: Metadata scrubber had different rules than diff-header scrubber.
			// Diff headers accept space-separated keywords (e.g., 'api secret token')
			// but metadata scrubber only accepted [-_.] boundaries.
			// Solution: Use shared isCredentialShapedPathComponent in both places.

			// Use C-quoted path as git does for paths with spaces
			const spaceSeparatedPath = "src/api secret token.js";
			const cQuotedPath = `"a/${spaceSeparatedPath}" "b/${spaceSeparatedPath}"`;
			const diffPayload: Record<string, unknown> = {
				unified: `diff --git ${cQuotedPath}\nindex 1..2 100644\n--- "a/${spaceSeparatedPath}"\n+++ "b/${spaceSeparatedPath}"\n@@ -1,1 +1,1 @@\n- secret\n+ newsecret`,
				files: [
					{
						path: spaceSeparatedPath,
						startOffset: 0,
						endOffset: 100,
					},
				],
			};

			await putCached({
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 777,
				includeComments: false,
				payload: diffPayload as unknown,
				rendered: "",
				authKey: TEST_AUTH_KEY,
			});

			const cached = getCached(TEST_REPO, "pr-diff", 777, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();

			// Both in unified diff AND in file metadata, the space-separated path should be redacted
			const payloadJson = JSON.stringify(cached?.payload);
			expect(payloadJson).not.toContain("api secret token");
			expect(payloadJson).toContain("file-redacted");
		});

		it("[P2] finding #3: versioned cache file isolates v5 from legacy writers", async () => {
			// Issue: Pre-v5 processes could write to the shared database after v5 migration,
			// contaminating the cache with unscrubbed data.
			// Solution: Use versioned database file (github-cache-v5.db) so old processes
			// cannot access the new cache namespace.

			// Check that the versioned database file is used
			const baseDbPath = process.env.GJC_GITHUB_CACHE_DB!;
			const expectedVersionedPath = baseDbPath.replace(/\.db$/, "-v5.db");

			const db = openDb();
			expect(db).not.toBeNull();

			// Verify that the file at the versioned path exists
			const versionedFileExists = await fs.stat(expectedVersionedPath).catch(() => null);
			expect(versionedFileExists).not.toBeNull();

			// Old file may not exist since v5 uses a separate namespace
			// This is the desired behavior: v5 readers/writers are isolated
		});

		it("[P2] legacy cache is removed on first v5 open (migration safety)", async () => {
			// Issue: When v5 first opens, it should remove the legacy cache to ensure
			// that no pre-v5 process can repopulate it with unscrubbed data.

			const baseDbPath = process.env.GJC_GITHUB_CACHE_DB!;
			const legacyPath = baseDbPath;
			const v5Path = baseDbPath.replace(/\.db$/, "-v5.db");

			// Reset so we can test the cleanup logic
			resetForTests();

			// Delete the v5 database to simulate a fresh upgrade
			await fs.rm(v5Path, { force: true });
			await fs.rm(`${v5Path}-wal`, { force: true });
			await fs.rm(`${v5Path}-shm`, { force: true });

			// Create a legacy database with some data to simulate a pre-v5 state
			const legacyDb = new Database(legacyPath);
			legacyDb.run(`
				CREATE TABLE IF NOT EXISTS github_view_cache (
					auth_key TEXT,
					repo TEXT,
					kind TEXT,
					number INTEGER,
					fetched_at INTEGER,
					payload TEXT
				)
			`);
			legacyDb
				.prepare("INSERT INTO github_view_cache VALUES (?, ?, ?, ?, ?, ?)")
				.run(TEST_AUTH_KEY, TEST_REPO, "issue", 999, Date.now(), '{"title":"unscrubbed-legacy-data"}');
			legacyDb.close();

			// Verify legacy file exists before upgrade
			const legacyExistsBefore = await fs.stat(legacyPath).catch(() => null);
			expect(legacyExistsBefore).not.toBeNull();

			// Now open the v5 cache - it should remove the legacy file
			const v5Db = openDb();
			expect(v5Db).not.toBeNull();

			// Verify that the legacy file was removed
			const legacyExistsAfter = await fs.stat(legacyPath).catch(() => null);
			expect(legacyExistsAfter).toBeNull();

			// Verify that v5 database exists and has the new schema
			const v5Exists = await fs.stat(v5Path).catch(() => null);
			expect(v5Exists).not.toBeNull();

			// Verify the new table exists
			if (v5Db) {
				const tables = v5Db.query("SELECT name FROM sqlite_master WHERE type='table'").all();
				const tableNames = (tables as Array<{ name: string }>).map(t => t.name);
				expect(tableNames).toContain("github_view_cache_v50");
			}
		});

		it("removes a legacy cache recreated after the v5 cache exists", async () => {
			const legacyPath = process.env.GJC_GITHUB_CACHE_DB!;
			resetForTests();
			expect(openDb()).not.toBeNull();

			// An older process recreates the legacy file after v5 is already in place.
			resetForTests();
			await fs.writeFile(legacyPath, "unscrubbed-legacy-data");
			await fs.writeFile(`${legacyPath}-wal`, "");

			expect(openDb()).not.toBeNull();
			expect(await fs.stat(legacyPath).catch(() => null)).toBeNull();
			expect(await fs.stat(`${legacyPath}-wal`).catch(() => null)).toBeNull();
		});

		it("v5 reader persists across a legacy database write after migration", async () => {
			const legacyPath = process.env.GJC_GITHUB_CACHE_DB!;
			resetForTests();
			expect(openDb()).not.toBeNull();
			putCached({
				repo: TEST_REPO,
				kind: "issue",
				number: 501,
				includeComments: false,
				payload: { title: "v5-safe" },
				rendered: "v5-safe rendered",
				authKey: TEST_AUTH_KEY,
			});

			// A legacy writer recreates the old database path after v5 migration and writes
			// an unscrubbed row there.
			const legacyDb = new Database(legacyPath);
			legacyDb.run(`CREATE TABLE IF NOT EXISTS github_view_cache (
				auth_key TEXT, repo TEXT, kind TEXT, number INTEGER, fetched_at INTEGER, payload TEXT
			)`);
			legacyDb
				.prepare("INSERT INTO github_view_cache VALUES (?, ?, ?, ?, ?, ?)")
				.run(TEST_AUTH_KEY, TEST_REPO, "issue", 501, Date.now(), '{"title":"legacy-canary"}');
			legacyDb.close();

			resetForTests();
			const cached = getCached(TEST_REPO, "issue", 501, false, TEST_AUTH_KEY);
			expect(cached).not.toBeNull();
			expect(cached?.rendered).toBe("v5-safe rendered");
			expect(JSON.stringify(cached?.payload)).not.toContain("legacy-canary");
			expect(await fs.stat(legacyPath).catch(() => null)).toBeNull();
		});

		it("derives a distinct v5 path for every override extension", () => {
			expect(versionedCachePath("/c/github-cache.db")).toBe("/c/github-cache-v5.db");
			expect(versionedCachePath("/c/cache.sqlite")).toBe("/c/cache-v5.sqlite");
			expect(versionedCachePath("/c/cache")).toBe("/c/cache-v5");
		});

		it("keeps the active cache when the override does not end in .db", async () => {
			const override = path.join(tempDir, "cache.sqlite");
			process.env.GJC_GITHUB_CACHE_DB = override;
			resetForTests();
			putCached({
				repo: TEST_REPO,
				kind: "issue",
				number: 5,
				includeComments: false,
				payload: "p",
				rendered: "r",
				sourceUrl: "u",
				fetchedAt: Date.now(),
			});
			resetForTests();
			expect(openDb()).not.toBeNull();
			expect(await fs.stat(versionedCachePath(override)).catch(() => null)).not.toBeNull();
			expect(getCached(TEST_REPO, "issue", 5, false)).not.toBeNull();
		});

		it("disables the cache when the legacy cache cannot be removed", async () => {
			const legacyPath = process.env.GJC_GITHUB_CACHE_DB!;
			resetForTests();
			// A directory at the legacy path cannot be removed without `recursive`, so cleanup fails.
			await fs.rm(legacyPath, { force: true });
			await fs.mkdir(legacyPath);
			await fs.writeFile(`${legacyPath}/keep`, "x");
			try {
				expect(openDb()).toBeNull();
			} finally {
				await fs.rm(legacyPath, { recursive: true, force: true });
				resetForTests();
			}
		});
	});
});
