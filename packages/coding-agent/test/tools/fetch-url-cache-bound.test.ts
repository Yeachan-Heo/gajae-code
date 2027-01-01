import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import {
	executeReadUrl,
	loadReadUrlCacheEntry,
	READ_URL_CACHE_MAX_KEYS,
	readUrlCacheTestHooks,
} from "@gajae-code/coding-agent/tools/fetch";
import * as scrapers from "@gajae-code/coding-agent/web/scrapers/types";
import { Snowflake } from "@gajae-code/utils";
import * as urlGuard from "../../src/web/insane/url-guard";

describe("read-URL cache bound", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = path.join(os.tmpdir(), `fetch-url-cache-bound-${Snowflake.next()}`);
		await fs.mkdir(testDir, { recursive: true });
		readUrlCacheTestHooks.reset();
		// The fixture domain is not resolved here; keep DNS off the ownership paths
		// under test while http loading remains real or explicitly spied.
		vi.spyOn(urlGuard, "validatePublicHttpUrl").mockImplementation(async rawUrl => {
			const url = new URL(rawUrl);
			return { ok: true, url, addresses: ["93.184.216.34"] };
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		readUrlCacheTestHooks.reset();
		await fs.rm(testDir, { recursive: true, force: true });
	});

	const createSession = (options: { id?: string; persisted?: boolean } = {}): ToolSession => {
		const sessionFile = options.persisted === false ? null : path.join(testDir, `${options.id ?? "session"}.jsonl`);
		const artifactScope = sessionFile ?? path.join(testDir, options.id ?? "session");
		const artifactsDir = artifactScope.endsWith(".jsonl") ? artifactScope.slice(0, -6) : artifactScope;
		let nextArtifactId = 0;
		return {
			cwd: testDir,
			hasUI: false,
			getSessionFile: () => sessionFile,
			getSessionId: () => options.id ?? null,
			getArtifactsDir: () => artifactsDir,
			getSessionSpawns: () => null,
			allocateOutputArtifact: async toolType => {
				const id = String(nextArtifactId++);
				return {
					id,
					path: path.join(artifactsDir, `${id}.${toolType}.log`),
				};
			},
			settings: Settings.isolated({
				"fetch.enabled": true,
			}),
		};
	};

	it("evicts oldest entries past the key cap instead of growing without limit", async () => {
		const session = createSession();
		const firstUrl = "https://example.com/first";
		const loadPageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: `content for ${requestedUrl}`,
		}));

		await loadReadUrlCacheEntry(session, { path: firstUrl }, undefined, { preferCached: true });
		expect(loadPageSpy).toHaveBeenCalledTimes(1);

		// Each fetch caches up to two keys, so filling the cap with distinct URLs
		// guarantees the first entry's keys are the oldest and get evicted.
		for (let i = 0; i < READ_URL_CACHE_MAX_KEYS; i++) {
			await loadReadUrlCacheEntry(session, { path: `https://example.com/fill-${i}` }, undefined, {
				preferCached: true,
			});
			expect(readUrlCacheTestHooks.size).toBeLessThanOrEqual(READ_URL_CACHE_MAX_KEYS);
		}
		expect(loadPageSpy).toHaveBeenCalledTimes(1 + READ_URL_CACHE_MAX_KEYS);

		// Evicted entry is served by refetching, not by a stale cache hit.
		const refetched = await loadReadUrlCacheEntry(session, { path: firstUrl }, undefined, {
			preferCached: true,
		});
		expect(refetched.details.url).toBe(firstUrl);
		expect(loadPageSpy).toHaveBeenCalledTimes(2 + READ_URL_CACHE_MAX_KEYS);

		// Entries still under the cap keep being served without a refetch.
		await loadReadUrlCacheEntry(
			session,
			{ path: `https://example.com/fill-${READ_URL_CACHE_MAX_KEYS - 1}` },
			undefined,
			{
				preferCached: true,
			},
		);
		expect(loadPageSpy).toHaveBeenCalledTimes(2 + READ_URL_CACHE_MAX_KEYS);
	});

	it("bounds retained synthetic page payloads at the key cap", async () => {
		const session = createSession();
		const fixture = "x".repeat(128 * 1024);
		vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: `${requestedUrl}\n${fixture}`,
		}));

		for (let i = 0; i < READ_URL_CACHE_MAX_KEYS * 3; i++) {
			await loadReadUrlCacheEntry(session, { path: `https://example.com/large-${i}` }, undefined, {
				preferCached: true,
			});
		}

		expect(readUrlCacheTestHooks.size).toBe(READ_URL_CACHE_MAX_KEYS);
		expect(readUrlCacheTestHooks.retainedOutputChars).toBeLessThanOrEqual(
			READ_URL_CACHE_MAX_KEYS * (fixture.length + 1024),
		);
	});

	it("isolates unpersisted sessions that share a working directory", async () => {
		const firstSession = createSession({ id: "first", persisted: false });
		const secondSession = createSession({ id: "second", persisted: false });
		const url = "https://example.com/shared";
		const loadPageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: `response ${String(loadPageSpy.mock.calls.length)}`,
		}));

		const first = await loadReadUrlCacheEntry(firstSession, { path: url }, undefined, { preferCached: true });
		const second = await loadReadUrlCacheEntry(secondSession, { path: url }, undefined, { preferCached: true });

		expect(loadPageSpy).toHaveBeenCalledTimes(2);
		expect(first.output).not.toBe(second.output);
	});

	it("does not allocate or cache a response that resolves after the session owner changes", async () => {
		const session = createSession();
		let sessionFile = path.join(testDir, "original.jsonl");
		let identityGeneration = 0;
		session.getSessionFile = () => sessionFile;
		session.getSessionId = () => "original";
		session.getSessionIdentityGeneration = () => identityGeneration;
		const allocations: string[] = [];
		session.allocateOutputArtifact = async toolType => {
			allocations.push(sessionFile);
			return { id: "0", path: path.join(testDir, `0.${toolType}.log`) };
		};

		const responseStarted = Promise.withResolvers<void>();
		const releaseResponse = Promise.withResolvers<void>();
		vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => {
			responseStarted.resolve();
			await releaseResponse.promise;
			return {
				ok: true,
				status: 200,
				contentType: "text/plain",
				finalUrl: requestedUrl,
				content: `content for ${requestedUrl}`,
			};
		});

		const pending = loadReadUrlCacheEntry(session, { path: "https://example.com/owner-fence" }, undefined, {
			preferCached: true,
			ensureArtifact: true,
		});
		await responseStarted.promise;
		sessionFile = path.join(testDir, "successor.jsonl");
		identityGeneration += 1;
		releaseResponse.resolve();
		await expect(pending).rejects.toThrow(/Tool session owner changed/);
		expect(allocations).toEqual([]);
		expect(readUrlCacheTestHooks.size).toBe(0);
	});

	it("does not publish or cache a URL artifact when the session generation changes before publication", async () => {
		const artifactsDir = path.join(testDir, "url-artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const artifactPath = path.join(artifactsDir, "0.read.log");
		let identityGeneration = 0;
		const session = createSession();
		session.getSessionFile = () => path.join(testDir, "original.jsonl");
		session.getSessionId = () => "original";
		session.getArtifactsDir = () => artifactsDir;
		session.getSessionIdentityGeneration = () => identityGeneration;
		session.allocateOutputArtifact = async () => ({ id: "0", path: artifactPath });

		vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: "content for publication fence",
		}));

		const publicationBoundary = Promise.withResolvers<void>();
		const releasePublication = Promise.withResolvers<void>();
		const originalLstat = fs.lstat.bind(fs);
		let paused = false;
		vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
			if (!paused && String(args[0]) === artifactPath) {
				paused = true;
				publicationBoundary.resolve();
				await releasePublication.promise;
			}
			return originalLstat(...args);
		}) as typeof fs.lstat);

		const pending = loadReadUrlCacheEntry(session, { path: "https://example.com/publication-fence" }, undefined, {
			preferCached: true,
			ensureArtifact: true,
		});
		await publicationBoundary.promise;
		identityGeneration += 1;
		releasePublication.resolve();

		await expect(pending).rejects.toThrow(/Tool session owner changed/);
		expect(paused).toBe(true);
		// A failed post-staging owner check must not rename into the retired path
		// or leave its staging file behind, so no stale artifact URL can be cited.
		await expect(fs.lstat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await fs.readdir(artifactsDir)).toEqual([]);
		expect(readUrlCacheTestHooks.size).toBe(0);
	});

	it("refetches a cached truncated URL result when the artifact owner token changes on the same transcript", async () => {
		const oldArtifactsDir = path.join(testDir, "old-artifacts");
		const newArtifactsDir = path.join(testDir, "new-artifacts");
		await fs.mkdir(oldArtifactsDir, { recursive: true });
		await fs.mkdir(newArtifactsDir, { recursive: true });
		let ownerToken = Symbol("old-artifact-store");
		let artifactsDir = oldArtifactsDir;
		let cwdGeneration = 1;
		let nextArtifactId = 0;
		const allocations: Array<{ id: string; path: string }> = [];
		const session = createSession({ id: "same-transcript" });
		session.getSessionIdentityGeneration = () => 7;
		session.getCwdGeneration = () => cwdGeneration;
		session.getArtifactOwnerToken = () => ownerToken;
		session.getArtifactsDir = () => artifactsDir;
		session.allocateOutputArtifact = async toolType => {
			const store = artifactsDir === oldArtifactsDir ? "old" : "new";
			const id = `${store}-${nextArtifactId++}`;
			const artifactPath = path.join(artifactsDir, `${id}.${toolType}.log`);
			allocations.push({ id, path: artifactPath });
			return { id, path: artifactPath };
		};
		const url = "https://example.com/truncated-owner-cache";
		const body = Array.from({ length: 400 }, (_, index) => `line-${index}`).join("\n");
		const loadPageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: body,
		}));

		const first = await executeReadUrl(session, { path: url });
		const firstArtifactId = first.details?.meta?.truncation?.artifactId;
		expect(firstArtifactId).toBe(allocations[0]?.id);
		expect(allocations[0]?.path.startsWith(oldArtifactsDir)).toBe(true);
		expect(await Bun.file(allocations[0]!.path).text()).toContain("line-399");

		// A cwd move keeps the artifact owner token, so the cached result still hits.
		cwdGeneration += 1;
		const cached = await executeReadUrl(session, { path: url });
		expect(loadPageSpy).toHaveBeenCalledTimes(1);
		expect(cached.details?.meta?.truncation?.artifactId).toBe(firstArtifactId);
		expect(allocations).toHaveLength(1);

		// Replacing the artifact store rotates only the owner token for this transcript.
		ownerToken = Symbol("new-artifact-store");
		artifactsDir = newArtifactsDir;
		const refetched = await executeReadUrl(session, { path: url });
		expect(loadPageSpy).toHaveBeenCalledTimes(2);
		expect(allocations).toHaveLength(2);
		const refetchedArtifactId = refetched.details?.meta?.truncation?.artifactId;
		expect(refetchedArtifactId).toBe(allocations[1]?.id);
		expect(refetchedArtifactId).not.toBe(firstArtifactId);
		expect(allocations[1]?.path.startsWith(newArtifactsDir)).toBe(true);
		expect(await Bun.file(allocations[1]!.path).text()).toContain("line-399");
		expect(await fs.readdir(newArtifactsDir)).toEqual([path.basename(allocations[1]!.path)]);

		// The new owner gets its own cache hit without another fetch or allocation.
		const repeated = await executeReadUrl(session, { path: url });
		expect(loadPageSpy).toHaveBeenCalledTimes(2);
		expect(repeated.details?.meta?.truncation?.artifactId).toBe(refetchedArtifactId);
		expect(allocations).toHaveLength(2);
	});
});
