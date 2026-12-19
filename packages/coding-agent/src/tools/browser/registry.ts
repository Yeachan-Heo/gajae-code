import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Process } from "@gajae-code/natives";
import { logger } from "@gajae-code/utils";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import type { Subprocess } from "bun";
import type { Browser, CDPSession } from "puppeteer-core";
import { ToolAbortError, ToolError } from "../tool-errors";
import {
	findFreeCdpPort,
	findReusableCdp,
	findRunningChromeProfile,
	gracefulKillTreeOnce,
	killExistingByPath,
	waitForCdp,
} from "./attach";
import { deferredProfileDirSnapshot, forgetDeferredProfileDir } from "./deferred-profile-cleanup";
import {
	BROWSER_PROTOCOL_TIMEOUT_MS,
	canDecryptProfileCookies,
	cleanupProfileDirWithRetry,
	headlessExecutableForProfileReuse,
	launchHeadlessBrowser,
	loadPuppeteer,
	type UserAgentOverride,
} from "./launch";
import { defaultDiscoveryEnv } from "./profile-discovery";
import type { ProfileReusePosture } from "./profile-posture";
import { resolveProfileReuse } from "./profile-reuse";

export type BrowserKind =
	| { kind: "headless"; headless: boolean }
	| { kind: "spawned"; path: string }
	| {
			kind: "chrome-profile";
			path: string;
			userDataDir: string;
			profileDirectory: string;
			background: boolean;
			noFocus: boolean;
			cdpPort?: number;
	  }
	| { kind: "connected"; cdpUrl: string };

export type BrowserKindTag = BrowserKind["kind"];

export interface BrowserGeo {
	readonly timezone?: string;
	readonly locale?: string;
}

export interface BrowserHandle {
	key: string;
	kind: BrowserKind;
	readonly geo?: BrowserGeo;
	browser: Browser;
	cdpUrl?: string;
	pid?: number;
	subprocess?: Subprocess;
	refCount: number;
	stealth: { browserSession: CDPSession | null; override: UserAgentOverride | null };
}

type SpawnedChromeProfileKind = Extract<BrowserKind, { kind: "chrome-profile" }>;

const browsers = new Map<string, BrowserHandle>();
interface OpeningWaiter {
	ownerId?: string;
	signal?: AbortSignal;
	expired: boolean;
}

function activeWaiter(waiter: OpeningWaiter): boolean {
	return !waiter.expired && !waiter.signal?.aborted;
}

interface BrowserOpening {
	key: string;
	promise: Promise<BrowserHandle>;
	waiters: OpeningWaiter[];
	handle?: BrowserHandle;
	deadline: PromiseWithResolvers<void>;
}

const browserOpenPromises = new Map<string, BrowserOpening>();
// An abandoned launch remains deadline-visible while closing, but cannot accept new waiters.
const pendingLaunches = new Set<BrowserOpening>();

function abandonOpening(opening: BrowserOpening): void {
	if (opening.waiters.some(activeWaiter)) return;
	if (browserOpenPromises.get(opening.key) === opening) browserOpenPromises.delete(opening.key);
	if (opening.handle) terminateReleasedHeadlessBrowser(opening.handle);
	opening.deadline.resolve();
}

export function expireBrowserOpeningsForOwner(ownerId: string): void {
	for (const opening of pendingLaunches) {
		if (!opening.waiters.some(waiter => waiter.ownerId === ownerId)) continue;
		for (const waiter of opening.waiters) {
			if (waiter.ownerId === ownerId) waiter.expired = true;
		}
		abandonOpening(opening);
	}
}
const deadlineTerminatedBrowsers = new WeakSet<BrowserHandle>();
const launchedProcesses = new WeakMap<BrowserHandle, Process>();
const launchingChildren = new WeakMap<BrowserHandle, ChildProcess>();

/** Pin the launch incarnation once, never reopen its PID during deadline cleanup. */
async function captureLaunchedProcess(handle: BrowserHandle, opening: BrowserOpening): Promise<void> {
	const child = handle.browser.process();
	if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
	if (process.platform === "win32") launchingChildren.set(handle, child);
	if (!opening.waiters.some(activeWaiter)) return;
	try {
		const owned = nativeProcessBindings().Process.fromPid(child.pid);
		if (!owned || child.exitCode != null) throw new Error("Launch process identity unavailable");
		// A fresh request on the launch connection proves Chrome was still alive AFTER
		// capture. Otherwise even launch-time fromPid could bind a recycled PID before
		// ChildProcess delivers its exit event. Puppeteer's protocol timeout bounds this.
		if ((await Promise.race([handle.browser.version(), opening.deadline.promise])) === undefined) return;
		if (child.exitCode != null || child.signalCode != null)
			throw new Error("Launch process exited during identity verification");
		child.once("exit", () => launchedProcesses.delete(handle));
		launchedProcesses.set(handle, owned);
	} catch (error) {
		logger.warn("Cannot pin headless browser process tree", { error: String(error) });
	}
}

/**
 * Chrome profile warm-up dirs this module created, keyed by the handle that owns one.
 *
 * Ownership is a registry-internal fact, not a property of the handle: `BrowserHandle`
 * is exported and mutable, so a field would let any caller point recursive deletion at
 * an arbitrary path. Recording the dir here — only on the launch path that created it —
 * means disposal can delete exactly what this module made and nothing else. A path
 * prefix check would not prove ownership; an entry in this map does.
 */
const ownedWarmupDirs = new WeakMap<BrowserHandle, string>();

/**
 * Upper bound on the CDP `browser.close()` round-trip during a forced (signal-path)
 * teardown before we fall back to killing the Chrome process tree. Only applies when
 * `kill` is set; graceful release still awaits close() unbounded.
 */
const HEADLESS_FORCE_CLOSE_GRACE_MS = 1_500;

function browserKey(kind: BrowserKind, geo?: BrowserGeo, profileReuse?: ProfileReusePosture): string {
	switch (kind.kind) {
		case "headless":
			return `headless:${kind.headless ? "1" : "0"}:${profileReuse ?? "synthetic"}:${geo?.timezone ?? ""}:${geo?.locale ?? ""}`;
		case "spawned":
			return `spawned:${kind.path}`;
		case "chrome-profile":
			return `chrome-profile:${kind.path}:${kind.userDataDir}:${kind.profileDirectory}:${kind.cdpPort ?? 0}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
	}
}

export interface AcquireBrowserOptions {
	cwd: string;
	ownerId?: string;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	appArgs?: string[];
	signal?: AbortSignal;
	/**
	 * Profile-reuse posture for the default headless path (from settings
	 * `browser.profileReuse`, resolved by the settings-aware caller). When set,
	 * the headless browser may warm up from an isolated copy of the user's real
	 * Chrome profile (see profile-reuse.ts). Omitted = synthetic session.
	 */
	profileReuse?: ProfileReusePosture;
	/**
	 * Opt-in geo alignment for the default headless path (from settings
	 * `browser.geo.*`). Default unset = no-op (real timezone/locale preserved).
	 */
	geo?: BrowserGeo;
}

function normalizeGeo(geo: AcquireBrowserOptions["geo"]): BrowserGeo | undefined {
	const timezone = geo?.timezone
		? new Intl.DateTimeFormat(undefined, { timeZone: geo.timezone }).resolvedOptions().timeZone
		: undefined;
	const locale = geo?.locale ? Intl.getCanonicalLocales(geo.locale)[0] : undefined;
	return timezone || locale ? Object.freeze({ timezone, locale }) : undefined;
}

export function browserKeyForTest(
	kind: BrowserKind,
	opts: Pick<AcquireBrowserOptions, "geo" | "profileReuse">,
): string {
	const geo = kind.kind === "headless" ? normalizeGeo(opts.geo) : undefined;
	return browserKey(kind, geo, opts.profileReuse);
}

/**
 * Create and register a warm-up dir as registry-owned for `handle`.
 *
 * Exists so tests can exercise disposal without spawning Chrome. The caller cannot
 * supply the deletion target: this module creates the directory itself before recording
 * ownership, preserving the same invariant as the production launch path.
 */
export function createOwnedWarmupDirForTest(handle: BrowserHandle): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-profile-warmup-"));
	ownedWarmupDirs.set(handle, dir);
	return dir;
}

/**
 * Attempt to clean up deferred dirs that may no longer be held by Chrome processes.
 * Best-effort: logs failures but does not throw.
 *
 * @internal Called opportunistically during acquire and disposal
 */
async function processDeferredCleanup(): Promise<void> {
	const dirs = deferredProfileDirSnapshot();
	for (const dir of dirs) {
		try {
			const result = await cleanupProfileDirWithRetry(dir);
			if (result.removed) {
				forgetDeferredProfileDir(dir);
			}
		} catch (err) {
			logger.debug("Failed to clean up deferred profile dir (EBUSY after retries)", {
				dir,
				error: (err as Error).message,
			});
		}
	}
}

export async function acquireBrowser(kind: BrowserKind, opts: AcquireBrowserOptions): Promise<BrowserHandle> {
	if (opts.signal?.aborted) throw new ToolAbortError();
	const geo = kind.kind === "headless" ? normalizeGeo(opts.geo) : undefined;
	const key = browserKey(kind, geo, opts.profileReuse);
	const existing = browsers.get(key);
	if (existing) {
		if (existing.browser.connected) return existing;
		browsers.delete(key);
		await disposeBrowserHandle(existing, { kill: false });
	}
	const waiter = { ownerId: opts.ownerId, signal: opts.signal, expired: false };
	let pending = browserOpenPromises.get(key);
	if (!pending) {
		const waiters: OpeningWaiter[] = [];
		const deadline = Promise.withResolvers<void>();
		const promise: Promise<BrowserHandle> = Promise.resolve().then(async () => {
			// Register the shared opening before yielding, including deferred cleanup.
			await processDeferredCleanup();
			if (!waiters.some(activeWaiter)) throw new ToolAbortError();
			const handle = await openBrowserHandle(kind, opts, geo, key);
			if (kind.kind === "headless") {
				opening.handle = handle;
				await captureLaunchedProcess(handle, opening);
			}
			if (!waiters.some(activeWaiter)) {
				// The callers may already have returned via untilAborted. No tab lease
				// will be installed for them, so the opening itself must release Chrome.
				if (browserOpenPromises.get(key)?.waiters === waiters) browserOpenPromises.delete(key);
				await disposeBrowserHandle(handle, { kill: false, abandoned: deadline.promise });
				throw new ToolAbortError();
			}
			// Retain the launch ChildProcess if pinning failed so deadline cleanup still
			// has an identity-safe signal without reopening an unverified PID.
			if (launchedProcesses.has(handle)) launchingChildren.delete(handle);
			browsers.set(key, handle);
			return handle;
		});
		const opening: BrowserOpening = { key, promise, waiters, deadline };
		pending = opening;
		if (kind.kind === "headless") pendingLaunches.add(opening);
		browserOpenPromises.set(key, pending);
	}
	const activeOpening = pending;
	activeOpening.waiters.push(waiter);
	const onAbort = (): void => abandonOpening(activeOpening);
	waiter.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const handle = await activeOpening.promise;
		if (!activeWaiter(waiter)) throw new ToolAbortError();
		return handle;
	} finally {
		waiter.signal?.removeEventListener("abort", onAbort);
		pendingLaunches.delete(activeOpening);
		if (browserOpenPromises.get(key) === activeOpening) browserOpenPromises.delete(key);
	}
}

async function openBrowserHandle(
	kind: BrowserKind,
	opts: AcquireBrowserOptions,
	geo: BrowserGeo | undefined,
	key: string,
): Promise<BrowserHandle> {
	if (kind.kind === "headless") {
		let profileWarmupDir: string | undefined;
		if (opts.profileReuse) {
			const reuse = resolveProfileReuse({
				posture: opts.profileReuse,
				discoveryEnv: defaultDiscoveryEnv(fs.existsSync),
			});
			if (reuse.warning) logger.warn(reuse.warning);
			if (reuse.mode === "real" && reuse.warmupDir && reuse.discovered) {
				const executablePath = headlessExecutableForProfileReuse();
				if (!canDecryptProfileCookies(executablePath, reuse.discovered.userDataDir)) {
					try {
						fs.rmSync(reuse.warmupDir, { recursive: true, force: true });
					} catch {}
					const hint = executablePath
						? `Real Chrome profile at ${reuse.discovered.userDataDir} cannot be decrypted by ${executablePath} on macOS (Chrome Safe Storage vs Chromium Safe Storage Keychain mismatch). Using synthetic browser state instead. Set PUPPETEER_EXECUTABLE_PATH to the matching Chrome/Chromium binary.`
						: `Real Chrome profile at ${reuse.discovered.userDataDir} found but no compatible browser executable is available on macOS (bundled Chromium cannot decrypt Chrome's cookies — Chrome Safe Storage vs Chromium Safe Storage). Using synthetic browser state instead. Set PUPPETEER_EXECUTABLE_PATH to /Applications/Google Chrome.app/Contents/MacOS/Google Chrome or install Chrome.`;
					logger.warn(hint);
				} else {
					profileWarmupDir = reuse.warmupDir;
				}
			} else if (reuse.mode === "real" && reuse.warmupDir) {
				profileWarmupDir = reuse.warmupDir;
			}
		}
		let browser: Browser;
		let createdUserDataDir: string | undefined;
		try {
			const launchResult = await launchHeadlessBrowser({
				headless: kind.headless,
				viewport: opts.viewport,
				profileWarmupDir,
				...(geo ? { geo } : {}),
			});
			browser = launchResult.browser;
			createdUserDataDir = launchResult.createdUserDataDir;
		} catch (error) {
			// Launch failed: drop the warm-up copy or created temp dir here,
			// because no handle will exist to carry them into releaseBrowser().
			// Use retry cleanup in case Chrome is still holding files from startup.
			if (profileWarmupDir) {
				try {
					const cleanupResult = await cleanupProfileDirWithRetry(profileWarmupDir);
					if (!cleanupResult.removed) {
						logger.debug("Failed to clean up profile warmup dir after launch failure", {
							dir: profileWarmupDir,
							error: cleanupResult.error.message,
						});
					}
				} catch (cleanupErr) {
					// EBUSY after retries: log but don't mask original error
					logger.debug("Failed to clean up profile warmup dir (EBUSY after retries)", {
						dir: profileWarmupDir,
						error: (cleanupErr as Error).message,
					});
				}
			}
			throw error;
		}
		const handle: BrowserHandle = {
			key,

			kind,
			geo,

			browser,
			refCount: 0,
			stealth: { browserSession: null, override: null },
		};
		// Record ownership only here, where this module created the dir. Disposal
		// deletes solely what this map holds, so a caller-supplied path is never
		// a deletion target. Track both profileWarmupDir (caller-supplied) and
		// createdUserDataDir (gjc-created) under the same ownership key.
		const ownedDir = createdUserDataDir || profileWarmupDir;
		if (ownedDir) ownedWarmupDirs.set(handle, ownedDir);
		return handle;
	}
	if (kind.kind === "connected") {
		const cdpUrl = kind.cdpUrl.replace(/\/+$/, "");
		await waitForCdp(cdpUrl, 5_000, opts.signal);
		const puppeteer = await loadPuppeteer();
		const browser = await puppeteer.connect({
			browserURL: cdpUrl,
			defaultViewport: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
		return {
			key,

			kind,
			browser,
			cdpUrl,
			refCount: 0,
			stealth: { browserSession: null, override: null },
		};
	}
	if (kind.kind === "chrome-profile") {
		return await openChromeProfileHandle(kind, opts);
	}

	return await openSpawnedBrowserHandle(kind, opts);
}

const CHROME_PROFILE_LOCK_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;

async function hasChromeProfileLock(userDataDir: string): Promise<boolean> {
	for (const lockFile of CHROME_PROFILE_LOCK_FILES) {
		if (await Bun.file(path.join(userDataDir, lockFile)).exists()) return true;
	}
	return false;
}

const CHROME_PROFILE_MANAGED_FLAGS = new Set([
	"--user-data-dir",
	"--profile-directory",
	"--remote-debugging-address",
	"--remote-debugging-port",
]);

function filterChromeProfileAppArgs(appArgs: readonly string[] | undefined): string[] {
	if (!appArgs?.length) return [];
	const filtered: string[] = [];
	for (let i = 0; i < appArgs.length; i++) {
		const arg = appArgs[i]!;
		const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
		if (CHROME_PROFILE_MANAGED_FLAGS.has(flagName)) {
			if (!arg.includes("=") && i < appArgs.length - 1) i++;
			continue;
		}
		filtered.push(arg);
	}
	return filtered;
}

export function buildChromeProfileLaunchArgs(
	kind: SpawnedChromeProfileKind,
	appArgs: readonly string[] | undefined,
	port: number,
): string[] {
	const args = [
		...filterChromeProfileAppArgs(appArgs),
		`--user-data-dir=${kind.userDataDir}`,
		`--profile-directory=${kind.profileDirectory}`,
		`--remote-debugging-port=${port}`,
		"--remote-debugging-address=127.0.0.1",
	];
	if (kind.background || kind.noFocus) args.push("--no-startup-window");
	return args;
}

export function buildChromeProfileLaunchArgsForTest(
	kind: SpawnedChromeProfileKind,
	appArgs: readonly string[] | undefined,
	port: number,
): string[] {
	return buildChromeProfileLaunchArgs(kind, appArgs, port);
}

export async function openChromeProfileHandle(
	kind: SpawnedChromeProfileKind,
	opts: AcquireBrowserOptions,
): Promise<BrowserHandle> {
	const exe = kind.path;
	if (!path.isAbsolute(exe)) {
		throw new ToolError(
			`app.path must be absolute for app.browser="chrome" (got ${JSON.stringify(exe)}). Pass the Chrome binary path, not the .app bundle.`,
		);
	}

	const running = await findRunningChromeProfile(
		exe,
		{ userDataDir: kind.userDataDir, profileDirectory: kind.profileDirectory },
		opts.signal,
	);
	let cdpUrl: string;
	let pid: number | undefined;
	let subprocess: Subprocess | undefined;
	if (running?.cdpUrl) {
		logger.debug("Reusing existing Chrome profile CDP endpoint", {
			exe,
			pid: running.pid,
			cdpUrl: running.cdpUrl,
			profileDirectory: kind.profileDirectory,
		});
		cdpUrl = running.cdpUrl;
		pid = running.pid;
	} else if (running) {
		throw new ToolError(
			running.unsafeCdpReason ??
				`Chrome profile ${JSON.stringify(kind.profileDirectory)} under ${kind.userDataDir} is already running without an attachable localhost CDP endpoint. ` +
					"GJC will not kill or relaunch an existing Chrome profile. Close that Chrome profile first, or restart Chrome yourself with --remote-debugging-address=127.0.0.1 and --remote-debugging-port=<port> then use app.cdp_url.",
		);
	} else {
		if (await hasChromeProfileLock(kind.userDataDir)) {
			throw new ToolError(
				`Chrome user data directory ${kind.userDataDir} appears to be locked by an existing Chrome process without an attachable localhost CDP endpoint. ` +
					"GJC will not kill or relaunch an existing Chrome profile. Close that Chrome profile first, or restart Chrome yourself with --remote-debugging-address=127.0.0.1 and --remote-debugging-port=<port> then use app.cdp_url.",
			);
		}
		const port = kind.cdpPort ?? (await findFreeCdpPort());
		const launchArgs = buildChromeProfileLaunchArgs(kind, opts.appArgs, port);
		const child = Bun.spawn([exe, ...launchArgs], {
			// Bun otherwise hands the browser the autoloaded environment, project `.env` included.
			env: projectSafeSpawnEnv(),
			stdout: "ignore",
			stderr: "ignore",
			stdin: "ignore",
		});
		child.unref();
		subprocess = child;
		pid = child.pid;
		cdpUrl = `http://127.0.0.1:${port}`;
		try {
			await waitForCdp(cdpUrl, 30_000, opts.signal);
		} catch (err) {
			await gracefulKillTreeOnce(child.pid).catch(() => undefined);
			if (err instanceof ToolAbortError) throw err;
			if (err instanceof Error && err.name === "AbortError") throw err;
			throw new ToolError(
				`Failed to attach to Chrome profile ${JSON.stringify(kind.profileDirectory)} on ${cdpUrl}: ${(err as Error).message}`,
			);
		}
	}

	const puppeteer = await loadPuppeteer();
	let browser: Browser;
	try {
		browser = await puppeteer.connect({
			browserURL: cdpUrl,
			defaultViewport: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
	} catch (err) {
		if (subprocess) await gracefulKillTreeOnce(subprocess.pid);
		throw new ToolError(`Connected to ${cdpUrl} but puppeteer.connect failed: ${(err as Error).message}`);
	}
	return {
		key: browserKey(kind),

		kind,
		browser,
		cdpUrl,
		pid,
		subprocess,
		refCount: 0,
		stealth: { browserSession: null, override: null },
	};
}

async function openSpawnedBrowserHandle(
	kind: Extract<BrowserKind, { kind: "spawned" }>,
	opts: AcquireBrowserOptions,
): Promise<BrowserHandle> {
	const exe = kind.path;
	if (!path.isAbsolute(exe)) {
		throw new ToolError(
			`app.path must be absolute (got ${JSON.stringify(exe)}). Pass the binary inside Foo.app/Contents/MacOS/, not the .app bundle.`,
		);
	}
	const reused = await findReusableCdp(exe, opts.signal);
	let cdpUrl: string;
	let pid: number;
	let subprocess: Subprocess | undefined;
	if (reused) {
		logger.debug("Reusing existing CDP endpoint for attach", { exe, pid: reused.pid, cdpUrl: reused.cdpUrl });
		cdpUrl = reused.cdpUrl;
		pid = reused.pid;
	} else {
		const killed = await killExistingByPath(exe, opts.signal);
		if (killed > 0) logger.debug("Killed existing instances before attach", { exe, killed });
		const port = await findFreeCdpPort();
		const launchArgs = [...(opts.appArgs ?? []), `--remote-debugging-port=${port}`];
		const child = Bun.spawn([exe, ...launchArgs], {
			// Bun otherwise hands the browser the autoloaded environment, project `.env` included.
			env: projectSafeSpawnEnv(),
			stdout: "ignore",
			stderr: "ignore",
			stdin: "ignore",
		});
		child.unref();
		subprocess = child;
		pid = child.pid;
		cdpUrl = `http://127.0.0.1:${port}`;
		try {
			await waitForCdp(cdpUrl, 30_000, opts.signal);
		} catch (err) {
			await gracefulKillTreeOnce(child.pid).catch(() => undefined);
			if (err instanceof ToolAbortError) throw err;
			if (err instanceof Error && err.name === "AbortError") throw err;
			throw new ToolError(`Failed to attach to ${path.basename(exe)} on ${cdpUrl}: ${(err as Error).message}`);
		}
	}

	const puppeteer = await loadPuppeteer();
	let browser: Browser;
	try {
		browser = await puppeteer.connect({
			browserURL: cdpUrl,
			defaultViewport: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
	} catch (err) {
		if (subprocess) await gracefulKillTreeOnce(subprocess.pid);
		throw new ToolError(`Connected to ${cdpUrl} but puppeteer.connect failed: ${(err as Error).message}`);
	}
	return {
		key: browserKey(kind),

		kind,
		browser,
		cdpUrl,
		pid,
		subprocess,
		refCount: 0,
		stealth: { browserSession: null, override: null },
	};
}

export function holdBrowser(handle: BrowserHandle): void {
	handle.refCount++;
}

export async function releaseBrowser(handle: BrowserHandle, opts: { kill: boolean }): Promise<void> {
	handle.refCount = Math.max(0, handle.refCount - 1);
	if (handle.refCount === 0) {
		if (browsers.get(handle.key) === handle) browsers.delete(handle.key);
		await disposeBrowserHandle(handle, opts);
	}
}

/** Deadline fallback: signal only the final-reference Chrome process Puppeteer launched. */
export function terminateReleasedHeadlessBrowser(handle: BrowserHandle): void {
	if (handle.kind.kind !== "headless" || handle.refCount !== 0 || deadlineTerminatedBrowsers.has(handle)) return;
	const launchingChild = launchingChildren.get(handle);
	const proc = launchingChild ?? handle.browser.process();
	const pid = proc?.pid;
	if (
		!proc ||
		pid === undefined ||
		!Number.isInteger(pid) ||
		pid <= 0 ||
		proc.exitCode != null ||
		proc.signalCode != null
	)
		return;
	try {
		const ownedProcess = launchedProcesses.get(handle);
		if (process.platform === "win32") {
			// The launch-time native handle remains bound to Chrome even if its PID is reused.
			if (ownedProcess) {
				if (ownedProcess.killTree(9) === 0) return;
			} else {
				// Until the native tree is pinned (verification pending or pinning failed),
				// only the original launch ChildProcess is safe to signal. Never use an
				// unverified PID-derived tree handle.
				if (!launchingChild?.kill("SIGKILL")) return;
			}
		} else {
			// A reaped POSIX child can have its numeric PID/PGID recycled before Bun
			// observes the exit. Fail closed unless the launch-time native reference
			// still binds this exact process incarnation.
			if (!ownedProcess) return;
			if (ownedProcess.killTree(9) === 0) return;
		}
		deadlineTerminatedBrowsers.add(handle);
	} catch (error) {
		logger.warn("Failed to terminate owned headless browser at disposal deadline", { error: String(error) });
	}
}

/**
 * Delete the warm-up dir this module created for `handle`, if any.
 *
 * The path comes from `ownedWarmupDirs`, never from the caller, so recursive deletion
 * can only ever target a dir this registry made. The entry is consumed only after
 * removal succeeds, ensuring a failed removal can be retried.
 *
 * Best-effort: a leftover temp dir is preferable to a teardown that throws.
 * Uses bounded retry on transient EBUSY errors to handle Chrome still holding files.
 */
async function removeOwnedWarmupDir(handle: BrowserHandle): Promise<void> {
	const dir = ownedWarmupDirs.get(handle);
	if (dir === undefined) return;
	// Use retry cleanup in case Chrome is still holding files after close().
	// Only delete the entry after successful removal. If removal fails even with retry,
	// log and move on (best-effort cleanup to avoid propagating errors during teardown).
	try {
		const cleanupResult = await cleanupProfileDirWithRetry(dir);
		if (cleanupResult.removed) {
			ownedWarmupDirs.delete(handle);
		}
	} catch (err) {
		// EBUSY after retries: log but don't mask other cleanup/teardown operations
		logger.debug("Failed to remove owned warmup dir (EBUSY after retries)", {
			dir,
			error: (err as Error).message,
		});
	}
}

async function disposeBrowserHandle(
	handle: BrowserHandle,
	opts: { kill: boolean; abandoned?: Promise<void> },
): Promise<void> {
	if (handle.kind.kind === "headless") {
		// Capture the launched Chrome process before close() so a forced (signal-path)
		// teardown can SIGTERM/SIGKILL the tree even if the CDP close hangs on a wedged
		// renderer. Otherwise the headless Chrome reparents to PID 1 (#698).
		const proc = handle.browser.process();
		let closed = false;
		if (handle.browser.connected) {
			try {
				const closing = handle.browser.close();
				// Graceful release waits for close() to finish (it also removes the
				// puppeteer_dev_chrome_profile-* temp dir). Forced release bounds it so
				// the kill fallback below still runs within the signal handler's budget.
				if (opts.abandoned) {
					closed =
						(await Promise.race([
							closing.then(() => true),
							opts.abandoned,
							Bun.sleep(HEADLESS_FORCE_CLOSE_GRACE_MS),
						])) === true;
				} else {
					await (opts.kill ? Promise.race([closing, Bun.sleep(HEADLESS_FORCE_CLOSE_GRACE_MS)]) : closing);
				}
			} catch (err) {
				logger.debug("Failed to close headless browser", { error: (err as Error).message });
			}
		}
		if (opts.abandoned && !closed) terminateReleasedHeadlessBrowser(handle);
		if (opts.kill && proc?.pid !== undefined) await gracefulKillTreeOnce(proc.pid);
		// Chrome owns files under the warm-up dir until the process is gone, so this
		// runs after close()/kill rather than alongside them.
		// Use bounded retry on transient EBUSY to ensure cleanup completes.
		await removeOwnedWarmupDir(handle);
		launchingChildren.delete(handle);
		launchedProcesses.delete(handle);
		return;
	}
	if (handle.kind.kind === "connected") {
		if (handle.browser.connected) {
			try {
				handle.browser.disconnect();
			} catch (err) {
				logger.debug("Failed to disconnect from remote browser", { error: (err as Error).message });
			}
		}
		return;
	}
	if (handle.browser.connected) {
		try {
			handle.browser.disconnect();
		} catch (err) {
			logger.debug(`Failed to disconnect from ${handle.kind.kind} browser`, { error: (err as Error).message });
		}
	}
	if (handle.kind.kind === "chrome-profile" && !handle.subprocess) return;
	if (opts.kill && handle.pid !== undefined) await gracefulKillTreeOnce(handle.pid);
}
