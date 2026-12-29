/**
 * Session ownership core: one session is open for writing in one live process.
 *
 * A claim is a kernel lock on `<trusted home>/.gjc/runtime/session-owners/<key>.session-owner`
 * (the native `FileLock`), so it ends when its holder exits, however it exits. A holder record
 * beside it names the holder for warnings; the lock is the truth and the record only a label.
 *
 * The session factories claim through the claim set (`internal/session-claim-set.ts`). A held
 * session is logged and counted; only under mode `enforce` does a factory refuse it, with
 * {@link SessionHeldError} (`claimRefusal`).
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	FileLock,
	FileLockAcquireResult,
	FileLockAcquireStatus as FileLockAcquireStatusEnum,
	FileLockFailure as FileLockFailureEnum,
	FileLockProbeResult,
	FileLockProbeState as FileLockProbeStateEnum,
	FileLockPruneResult,
	FileLockPruneStatus as FileLockPruneStatusEnum,
	probeFileLock as probeFileLockFn,
	pruneFileLock as pruneFileLockFn,
	tryAcquireFileLock as tryAcquireFileLockFn,
} from "@gajae-code/natives";
import { recordSessionOwnershipCounts } from "@gajae-code/stats/session-ownership";
import { getStatsDbPath, getTrustedHomeDir, isEnoent, logger, postmortem } from "@gajae-code/utils";
import { VERSION } from "@gajae-code/utils/cli-metadata";
import { observeProcess, processIncarnation } from "../sdk/broker/process-incarnation";
import {
	isSessionOwnerSurface as isSurface,
	SAFE_SESSION_HOST as SAFE_HOST,
	SAFE_SESSION_ID as SAFE_ID,
	type SessionOwnerBaseSurface,
	type SessionOwnerHolder,
	type SessionOwnerSurface,
} from "./session-owner-holder";
import {
	classifySessionOwnerEntry,
	SESSION_OWNER_RECORD_SUFFIX,
	SESSION_OWNER_SIDECAR_SUFFIX,
	SESSION_OWNERS_RELATIVE_DIR,
} from "./session-owners-layout";
import { type SessionOwnershipTestHookSlot, sessionOwnershipTestHookSlot } from "./session-ownership-mode";
import {
	assertAppendLockHomeNotSharedWritable,
	assertNoReparsePath,
	assertRuntimeLockDirectoryUnchanged,
	canonicalPathSync,
	prepareRuntimeLockDirectory,
	type RuntimeLockDirectory,
} from "./session-storage";

export {
	SESSION_OWNER_SURFACES,
	SessionHeldError,
	type SessionOwnerBaseSurface,
	type SessionOwnerHolder,
	type SessionOwnerHolderSummary,
	type SessionOwnerSurface,
	sessionHeldForkCommand,
	sessionHeldForkedNotice,
	sessionHeldWarning,
	sessionOwnerHolderMarker,
	sessionOwnerHolderPhrase,
	sessionOwnerHolderSummary,
} from "./session-owner-holder";

interface SessionOwnershipNativeBindings {
	FileLockAcquireStatus: typeof FileLockAcquireStatusEnum;
	FileLockFailure: typeof FileLockFailureEnum;
	FileLockProbeState: typeof FileLockProbeStateEnum;
	FileLockPruneStatus: typeof FileLockPruneStatusEnum;
	probeFileLock: typeof probeFileLockFn;
	pruneFileLock: typeof pruneFileLockFn;
	tryAcquireFileLock: typeof tryAcquireFileLockFn;
}

let sessionOwnershipNativeBindingsCache: SessionOwnershipNativeBindings | undefined;

function getSessionOwnershipNativeBindings(): SessionOwnershipNativeBindings {
	if (!sessionOwnershipNativeBindingsCache) {
		sessionOwnershipNativeBindingsCache = require("@gajae-code/natives") as SessionOwnershipNativeBindings;
	}
	return sessionOwnershipNativeBindingsCache;
}

const SIDECAR_SUFFIX = SESSION_OWNER_SIDECAR_SUFFIX;
const RECORD_SUFFIX = SESSION_OWNER_RECORD_SUFFIX;
const RECORD_VERSION = 1;
const RECORD_MAX_BYTES = 4096;
/** Every native call answers within this budget, or reports `timed_out`. */
const NATIVE_BUDGET_MS = 2_000;
const PROBE_CONCURRENCY = 16;
/**
 * The claim protocol this gjc speaks. 2: a claim checks after locking that the sidecar it locked is
 * still the one on disk. gjc up to 0.22.3 (protocol 1) does not.
 */
const OWNER_PROTOCOL = 2;
/**
 * A file in the owners directory naming the lowest claim protocol allowed to claim there. A later
 * gjc that changes how claims work writes it, so this one refuses to claim (and stops pruning)
 * instead of acting in a way that later gjc cannot see. Absent means protocol 1. Nothing writes it
 * yet; a writer must publish it whole (a temp file renamed into place), since a partial file reads as
 * unreadable and refuses every claim. It binds gjc from this change on, not earlier protocol 2 builds.
 */
const REQUIRED_PROTOCOL_FILE = "required-protocol";
/** A free sidecar whose transcript is gone is pruned only once no claim has touched it for this long. */
const PRUNE_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long a sidecar stays marked for removal before a sweep removes it (see `pruneFileLock`): an
 * acquirer from before the mark that opened the sidecar just before it was marked would have to stall
 * this long between its open and its lock to lock a removed file.
 */
const PRUNE_MARK_GRACE_MS = 24 * 60 * 60 * 1000;
/**
 * The `in_use` codes of a prune that cannot trust what it sees, so it neither marks nor removes: it
 * cannot see every process (a Linux container), the sidecars are not on a trusted local filesystem
 * (a network home, or one it does not know), or this host runs a file server, whose remote openers
 * it cannot see.
 */
const PRUNE_BLIND = new Set<string>([
	"nested_pid_namespace",
	"non_local_filesystem",
	// A `/proc` mount option. A failed listing (`process_list_unreadable`) and a running file server
	// (`file_server_running`, matched by process name) can pass, so the next scheduled sweep asks again.
	"proc_hides_processes",
]);
/** Sidecars one sweep prunes together. */
const PRUNE_BATCH = 16;
/** A claiming process first prunes this long after its first claim, then daily (design §2.8). */
const PRUNE_START_DELAY_MS = 60_000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Sidecars one sweep looks at, from a random place in the listing, so each is reached in time. */
const PRUNE_SWEEP_LIMIT = 64;
let pruneFailuresCache: Set<string> | undefined;

function getPruneFailures(): Set<string> {
	if (!pruneFailuresCache) {
		const { FileLockPruneStatus } = getSessionOwnershipNativeBindings();
		pruneFailuresCache = new Set<string>([
			FileLockPruneStatus.Unavailable,
			FileLockPruneStatus.TimedOut,
			FileLockPruneStatus.Failed,
		]);
	}
	return pruneFailuresCache;
}
/** Keys must not differ only in case: macOS volumes are case-insensitive by default. */
const PLAIN_KEY = /^[a-z0-9_-]{1,128}$/;
const SAFE_VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
/** A UTC instant as `Date#toISOString` writes it; anything else in a record is not shown. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export type SessionOwnerUnknownReason = "unavailable" | "timed_out" | "failed";

export type SessionOwnerProbe =
	| { readonly state: "free" }
	| { readonly state: "held"; readonly self: boolean; readonly holder?: SessionOwnerHolder }
	| { readonly state: "unknown"; readonly reason: SessionOwnerUnknownReason; readonly code?: string };

export interface SessionOwnerClaim {
	readonly sessionId: string;
	readonly surface: SessionOwnerSurface;
	/** True when this process already held the session and this claim shares it. */
	readonly shared: boolean;
	readonly released: boolean;
	/** Drop this claim. Idempotent; the last claim of a session removes the record, then unlocks. */
	release(): void;
}

export type SessionOwnerClaimResult =
	| { readonly status: "claimed"; readonly claim: SessionOwnerClaim }
	| { readonly status: "held"; readonly holder?: SessionOwnerHolder }
	/** Fail-open: no claim was taken and the caller proceeds as before (design §2.7). */
	| { readonly status: "skipped"; readonly reason: "unavailable" | "timed_out"; readonly code?: string };

/** Lock calls, replaceable by tests to reach the fail-open paths. */
export interface SessionOwnerLockBackend {
	/** `record`: the holder record, whose absence makes a held answer worth a brief retry. */
	tryAcquire(sidecar: string, timeoutMs: number, record?: string): Promise<FileLockAcquireResult>;
	probe(sidecar: string, timeoutMs: number): Promise<FileLockProbeResult>;
	/** Absent in a test backend: nothing is pruned. */
	prune?(
		sidecar: string,
		minAgeMs: number,
		record: string,
		timeoutMs: number,
		markGraceMs: number,
	): Promise<FileLockPruneResult>;
}

/**
 * Test-only seams. Code, not environment, so a project `.env` cannot reach them. One object per
 * process (see {@link sessionOwnershipTestHookSlot}), shared by every copy of this module.
 */
export const SessionOwnershipTestHooks: SessionOwnershipTestHookSlot & {
	lockBackend?: SessionOwnerLockBackend;
	/** Runs after a record's temp file is written and before it is renamed into place. */
	beforeRecordPublish?: () => void;
	/**
	 * When a claiming process first prunes. Under `homeOverride` (tests) a claim schedules no
	 * pruning unless this is set.
	 */
	pruneDelayMs?: number;
} = sessionOwnershipTestHookSlot();

const nativeBackend: SessionOwnerLockBackend = {
	tryAcquire: (sidecar, timeoutMs, record) =>
		getSessionOwnershipNativeBindings().tryAcquireFileLock(sidecar, timeoutMs, record),
	probe: (sidecar, timeoutMs) => getSessionOwnershipNativeBindings().probeFileLock(sidecar, timeoutMs),
	prune: (sidecar, minAgeMs, record, timeoutMs, markGraceMs) =>
		getSessionOwnershipNativeBindings().pruneFileLock(sidecar, minAgeMs, record, timeoutMs, markGraceMs),
};

function backend(): SessionOwnerLockBackend {
	return SessionOwnershipTestHooks.lockBackend ?? nativeBackend;
}

/**
 * A failure that refuses the session, as the append lock refuses it (design §2.7). `code` is the
 * machine code: `owners_directory_unsafe` (a safety check refused the directory),
 * `owners_directory_io` (the filesystem refused, e.g. EROFS or ENOSPC; see `errno`),
 * `owners_directory_changed`, or the lock's own failure code.
 */
export class SessionOwnershipError extends Error {
	readonly code: string;
	readonly errno: string | undefined;
	readonly operatorMessage: string;

	constructor(code: string, options?: { cause?: unknown; errno?: string }) {
		super(`session_ownership_failed: ${code}`, options);
		this.name = "SessionOwnershipError";
		this.code = code;
		this.errno = options?.errno;
		this.operatorMessage =
			code === "owners_protocol_newer"
				? "A newer version of GJC changed how it records which process has a session open, so this version did not open the session for writing. Update GJC to open it."
				: code === "owners_protocol_unreadable"
					? "GJC could not read .gjc/runtime/session-owners/required-protocol in your home directory, so the session was not opened for writing. Only a newer version of GJC writes that file: update GJC, or remove the file if no version of GJC wrote it."
					: "gjc could not check safely whether another process has this session open, so it was not opened for writing. Check that .gjc/runtime in your home directory belongs to you and is writable.";
	}
}

/** Classify a directory setup failure: a filesystem errno, or a refused safety check. */
function directoryFailure(error: unknown): SessionOwnershipError {
	const errno = (error as { code?: unknown } | undefined)?.code;
	if (typeof errno === "string" && /^E[A-Z0-9]+$/.test(errno))
		return new SessionOwnershipError("owners_directory_io", { cause: error, errno });
	return new SessionOwnershipError("owners_directory_unsafe", { cause: error });
}

// =============================================================================
// Process surface
// =============================================================================

let processSurface: SessionOwnerBaseSurface = "sdk";

/**
 * The surface this process claims sessions as when a factory is not told one (design §1): the CLI
 * sets it once at startup (`terminal`, `print`, `sdk-host`); an embedding keeps `sdk`.
 */
export function setSessionOwnerSurface(surface: SessionOwnerBaseSurface): void {
	processSurface = surface;
}

export function sessionOwnerSurface(): SessionOwnerBaseSurface {
	return processSurface;
}

// =============================================================================
// Key and directory
// =============================================================================

/**
 * The sidecar key for a session id: the id itself when it is a lower-case safe file name,
 * otherwise `h-<hash>`. Ids with upper case are hashed so two ids differing only in case never
 * share a sidecar on a case-insensitive volume; ids starting with `h-` are hashed so no id can
 * name another's sidecar.
 */
export function sessionOwnerKey(sessionId: string): string {
	if (sessionId.length === 0) throw new TypeError("session id must not be empty");
	if (PLAIN_KEY.test(sessionId) && !sessionId.startsWith("h-")) return sessionId;
	return `h-${createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 32)}`;
}

function trustedHome(): string {
	return canonicalPathSync(SessionOwnershipTestHooks.homeOverride ?? getTrustedHomeDir());
}

export function sessionOwnersDirectory(): string {
	return path.join(trustedHome(), SESSION_OWNERS_RELATIVE_DIR);
}

/** The append lock's checks without creating anything; `undefined` when no claim was ever made here. */
function inspectOwnersDirectory(): string | undefined {
	const home = trustedHome();
	assertAppendLockHomeNotSharedWritable(home);
	const owners = path.join(home, SESSION_OWNERS_RELATIVE_DIR);
	assertNoReparsePath(owners);
	try {
		if (!fs.lstatSync(owners).isDirectory()) throw new Error("session_owners_not_directory");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	return owners;
}

function assertOwnersDirectoryUnchanged(directory: RuntimeLockDirectory): void {
	try {
		assertRuntimeLockDirectoryUnchanged(directory.directories, "owners_directory_changed", directory.label);
	} catch (error) {
		throw new SessionOwnershipError("owners_directory_changed", { cause: error });
	}
}

// =============================================================================
// Holder record
// =============================================================================

interface OwnerRecord {
	readonly v: number;
	readonly sessionId: string;
	readonly claimNonce: string;
	readonly pid: number;
	readonly processIncarnation: string | null;
	readonly surface: SessionOwnerSurface;
	readonly host: string;
	readonly gjcVersion: string;
	readonly claimedAt: string;
}

function parseRecord(text: string): OwnerRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const r = value as Record<string, unknown>;
	const valid =
		r.v === RECORD_VERSION &&
		typeof r.sessionId === "string" &&
		typeof r.claimNonce === "string" &&
		typeof r.pid === "number" &&
		Number.isSafeInteger(r.pid) &&
		r.pid > 0 &&
		(r.processIncarnation === null || typeof r.processIncarnation === "string") &&
		isSurface(r.surface) &&
		typeof r.host === "string" &&
		r.host.length <= 255 &&
		typeof r.gjcVersion === "string" &&
		typeof r.claimedAt === "string" &&
		r.claimedAt.length <= 64;
	return valid ? (r as unknown as OwnerRecord) : undefined;
}

/** Read a record without following a link, bounded; any defect reads as no record. */
function readRecord(recordPath: string): OwnerRecord | undefined {
	let fd: number;
	try {
		fd = fs.openSync(recordPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
	} catch {
		return undefined;
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > RECORD_MAX_BYTES) return undefined;
		// Only this user's gjc writes records here; anything else is not a label to show.
		const uid = process.getuid?.();
		if (uid !== undefined && stat.uid !== uid) return undefined;
		const buffer = Buffer.alloc(stat.size);
		const read = fs.readSync(fd, buffer, 0, buffer.byteLength, 0);
		return parseRecord(buffer.subarray(0, read).toString("utf8"));
	} catch {
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
}

/** Publish a record atomically: an exclusive owner-only temp file, then a rename over the old one. */
function writeRecord(recordPath: string, record: OwnerRecord): void {
	const temp = `${recordPath}.${record.claimNonce}.tmp`;
	const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
	let published = false;
	try {
		const fd = fs.openSync(temp, flags, 0o600);
		try {
			fs.writeSync(fd, JSON.stringify(record));
		} finally {
			fs.closeSync(fd);
		}
		SessionOwnershipTestHooks.beforeRecordPublish?.();
		fs.renameSync(temp, recordPath);
		published = true;
	} finally {
		// The temp name carries this claim's nonce, so it is never another writer's file.
		if (!published) fs.rmSync(temp, { force: true });
	}
}

/** A record's `claimedAt`, re-serialised, or `undefined` when it is not a plain UTC instant. */
function safeInstant(value: string): string | undefined {
	if (!ISO_INSTANT.test(value)) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** The holder a record names, if it checks out; otherwise `undefined` ("another gjc process"). */
function verifiedHolder(record: OwnerRecord | undefined, sessionId: string): SessionOwnerHolder | undefined {
	if (!record || record.sessionId !== sessionId) return undefined;
	const gjcVersion = SAFE_VERSION.test(record.gjcVersion) ? record.gjcVersion : undefined;
	const base = { surface: record.surface, pid: record.pid, gjcVersion, claimedAt: safeInstant(record.claimedAt) };
	// A live pid with a matching start incarnation is this host's process even if the host name
	// changed since the record was written (macOS renames hosts with the network).
	if (observeProcess(record.pid, record.processIncarnation ?? undefined) === "alive") return base;
	if (record.host === os.hostname() || !SAFE_HOST.test(record.host)) return undefined;
	return { ...base, host: record.host };
}

// =============================================================================
// Process-global registry
// =============================================================================

interface RegistryEntry {
	readonly sessionId: string;
	readonly surface: SessionOwnerSurface;
	readonly nonce: string;
	readonly claimedAt: string;
	readonly recordPath: string;
	readonly lock: FileLock;
	holders: number;
	/**
	 * Admission claims among the holders: an open's or a switch's cover, kept only until the opener's
	 * own claim lands ({@link releaseSessionAdmissions}). Absent in a registry an older copy created.
	 */
	admissions?: Set<Claim>;
	/** The transcript path this lock's sidecar records, once written. */
	transcript?: string;
}

interface SessionOwnerRegistry {
	/** Held claims by sidecar path; the count is how many claims share one lock. */
	readonly entries: Map<string, RegistryEntry>;
	/** Acquires in flight, so a second claim in this process waits instead of contending. */
	readonly pending: Map<string, Promise<void>>;
	/**
	 * Set once a lock call reports `unavailable` (no usable lock on this platform): claims are off for
	 * this process. A timeout never sets it (design §2.7): it skips that one call.
	 */
	unavailable: string | undefined;
	/** Why the latch above was set; an older copy of this module may still latch `timed_out` here. */
	latchReason?: "unavailable" | "timed_out";
	/** In-process event counts (design §2.9); added after v1 shipped, so a v1 registry may lack it. */
	counters?: Map<SessionOwnershipCounter, number>;
	/** Counts already written to the stats database, and whether the exit write is armed. */
	persisted?: { readonly counts: Map<SessionOwnershipCounter, number>; armed: boolean };
	/** Why the process is exiting, from its shutdown cleanup (`postmortem`); the first reason wins. */
	exitReason?: string;
	/** This process's fail-open notice, once raised ({@link noteSessionOwnershipFailOpen}). */
	failOpenNotice?: { readonly message: string; readonly terminal: boolean; delivered: boolean; exitArmed?: boolean };
	/** Where the TUI shows the notice ({@link setSessionOwnershipNoticeSink}). */
	noticeSink?: (message: string) => void;
	/** The next sidecar prune ({@link schedulePrune}), once a claim scheduled it. */
	prune?: NodeJS.Timeout;
	/**
	 * Set once a prune reported it cannot trust what it sees ({@link PRUNE_BLIND}: a container, or a
	 * network or unknown filesystem): this process never prunes again, not even a mark.
	 */
	pruneBlind?: boolean;
}

/** Versioned, so two copies of this module in one realm share one registry (design §2.5). */
const REGISTRY_KEY = Symbol.for("gajae-code.session-ownership.registry.v1");

function registry(): SessionOwnerRegistry {
	const store = globalThis as unknown as Record<symbol, SessionOwnerRegistry | undefined>;
	let found = store[REGISTRY_KEY];
	if (!found) {
		found = { entries: new Map(), pending: new Map(), unavailable: undefined };
		store[REGISTRY_KEY] = found;
	}
	return found;
}

/**
 * Test-only: forget the `unavailable` latch and the counters, and drop any claim a test leaked, unlocking it, then
 * throw if one was leaked. The registry is clean either way, so one leak fails one test only.
 */
export function resetSessionOwnershipForTests(): void {
	const current = registry();
	current.unavailable = undefined;
	current.latchReason = undefined;
	current.exitReason = undefined;
	current.failOpenNotice = undefined;
	current.noticeSink = undefined;
	clearTimeout(current.prune);
	current.prune = undefined;
	current.pruneBlind = undefined;
	current.counters?.clear();
	current.persisted?.counts.clear();
	const leaked = [...current.entries.values()];
	current.entries.clear();
	for (const entry of leaked) entry.lock.release();
	if (leaked.length > 0) throw new Error(`${leaked.length} session claim(s) were never released`);
}

/**
 * Events counted for the observe phase (design §2.9). Lock-level: `claim_taken` and
 * `claim_released` count locks, not shared references, so a process ends with
 * taken - released - held_at_exit - held_at_signal_exit = 0.
 */
export const SESSION_OWNERSHIP_COUNTERS = [
	"claim_taken",
	"claim_released",
	/** A claim refused because another process holds the session. */
	"claim_conflict",
	/** A claim skipped by the narrow fail-open policy (design §2.7); each is also counted by reason below. */
	"fail_open",
	"fail_open_unsupported_platform",
	"fail_open_enolck",
	/** ENOTSUP or EOPNOTSUPP from the lock call. */
	"fail_open_enotsup",
	"fail_open_timed_out",
	/** Any other `unavailable` code (an older native build, for example). */
	"fail_open_other",
	/** A claim that would refuse the session in enforce (an owners-directory failure), only logged before then. */
	"claim_failed",
	/** Locks this process still held when it exited on its own: a missed release. */
	"held_at_exit",
	/** Locks still held when SIGINT, SIGTERM or SIGHUP ended the process: no release was due. */
	"held_at_signal_exit",
	"release_after_deferred_timeout",
	/** A write to a session whose claim found it held by another process: a refusal under enforce. */
	"write_while_held",
	/** A write with no claim and no claim outcome that explains it: a funnel bug. */
	"write_without_claim",
	/** Claims still in the claim set of a manager that was garbage-collected: a missed release. */
	"claims_abandoned",
	/** A manager's session id changed outside any transition, so no settle followed it. */
	"bind_outside_transition",
	/** A claim for a non-current id was added outside any transition: an unrelated settle could drop it. */
	"target_staged_outside_transition",
] as const;
export type SessionOwnershipCounter = (typeof SESSION_OWNERSHIP_COUNTERS)[number];

/**
 * Count an event. The first count of a process arms one write of its counts to the local stats
 * database at exit, so a process that never counts (mode `off`) writes nothing.
 */
export function countSessionOwnershipEvent(name: SessionOwnershipCounter, by = 1): void {
	const current = registry();
	current.counters ??= new Map();
	current.counters.set(name, (current.counters.get(name) ?? 0) + by);
	current.persisted ??= { counts: new Map(), armed: false };
	if (current.persisted.armed) return;
	current.persisted.armed = true;
	// A signal runs the shutdown cleanup and then exits; the cleanup names the signal before `exit`.
	postmortem.register("session-ownership-exit-reason", reason => {
		registry().exitReason ??= reason;
	});
	process.once("exit", () => persistSessionOwnershipCounters({ atExit: true }));
}

/** A snapshot of this process's counts; a name never counted reads 0. */
export function sessionOwnershipCounters(): Readonly<Record<SessionOwnershipCounter, number>> {
	const counters = registry().counters;
	const snapshot = {} as Record<SessionOwnershipCounter, number>;
	for (const name of SESSION_OWNERSHIP_COUNTERS) snapshot[name] = counters?.get(name) ?? 0;
	return snapshot;
}

const SIGNAL_EXIT_REASONS = new Set<string>([
	postmortem.Reason.SIGINT,
	postmortem.Reason.SIGTERM,
	postmortem.Reason.SIGHUP,
]);

/** Where counts go: the stats database, or under a test home only the path a test names. */
function countersDbPath(): string | undefined {
	if (SessionOwnershipTestHooks.homeOverride !== undefined) return SessionOwnershipTestHooks.statsDbPath;
	return getStatsDbPath();
}

/**
 * Write the counts not yet written to the local stats database (design §2.9). Synchronous, as it
 * runs from the `exit` handler, which also counts the locks still held as `held_at_exit`; it runs
 * after the shutdown cleanup that releases them. A signal's cleanup does not release them (the
 * kernel does, at exit), so after SIGINT, SIGTERM or SIGHUP they count as `held_at_signal_exit`
 * instead, and `held_at_exit` keeps meaning a missed release. Any failure drops the counts: they
 * are local diagnostics, and never leave the machine.
 */
export function persistSessionOwnershipCounters(options: { readonly atExit?: boolean } = {}): void {
	const current = registry();
	if (options.atExit && current.entries.size > 0)
		countSessionOwnershipEvent(
			SIGNAL_EXIT_REASONS.has(current.exitReason ?? "") ? "held_at_signal_exit" : "held_at_exit",
			current.entries.size,
		);
	const counters = current.counters;
	if (!counters) return;
	current.persisted ??= { counts: new Map(), armed: false };
	const persisted = current.persisted.counts;
	const delta: Partial<Record<SessionOwnershipCounter, number>> = {};
	for (const [name, count] of counters) {
		const unwritten = count - (persisted.get(name) ?? 0);
		if (unwritten > 0) delta[name] = unwritten;
	}
	if (Object.keys(delta).length === 0) return;
	try {
		const dbPath = countersDbPath();
		if (dbPath === undefined) return;
		recordSessionOwnershipCounts(dbPath, delta, { timestamp: Date.now(), gjcVersion: VERSION });
		for (const [name, count] of counters) persisted.set(name, count);
	} catch (error) {
		logger.debug("Session ownership counters were not recorded", { error: String(error) });
	}
}

function markUnavailable(code: string | undefined): string {
	const current = registry();
	const latched = code ?? "unavailable";
	if (current.unavailable === undefined) {
		current.unavailable = latched;
		current.latchReason = "unavailable";
		logger.warn("Session ownership is unavailable; claims are off for this process", { code: latched });
	}
	return current.unavailable;
}

/** The fail-open a latched process returns for every later claim (`timed_out` only from an older copy). */
function latchedFailOpen(current: SessionOwnerRegistry): SessionOwnerClaimResult {
	return failOpen(current.latchReason ?? "unavailable", current.unavailable);
}

class Claim implements SessionOwnerClaim {
	readonly #sidecar: string;
	readonly #entry: RegistryEntry;
	readonly shared: boolean;
	#released = false;

	constructor(sidecar: string, entry: RegistryEntry, shared: boolean, admission: boolean) {
		this.#sidecar = sidecar;
		this.#entry = entry;
		this.shared = shared;
		if (admission) {
			entry.admissions ??= new Set();
			entry.admissions.add(this);
		}
	}

	/**
	 * Record the session's transcript path in the sidecar ({@link recordSessionTranscript}), once the
	 * file there is this session's transcript (its header names the session): a path set before the
	 * session id moves, or a transcript not yet written, is left for a later call. One attempt per
	 * path: a failed write is not retried until the path changes.
	 */
	recordTranscript(transcript: string): void {
		const entry = this.#entry;
		if (this.#released || entry.transcript === transcript || registry().entries.get(this.#sidecar) !== entry) return;
		if (!transcriptNamesSession(transcript, entry.sessionId)) return;
		entry.transcript = transcript;
		try {
			writeSidecarTranscript(this.#sidecar, transcript);
		} catch (error) {
			logger.warn("Session owner sidecar did not record its transcript", { error: String(error) });
		}
	}

	/** Release every admission claim of this session except this claim, which keeps the lock. */
	releaseAdmissions(): void {
		if (this.#released) return;
		for (const admission of [...(this.#entry.admissions ?? [])]) if (admission !== this) admission.release();
	}

	get sessionId(): string {
		return this.#entry.sessionId;
	}

	get surface(): SessionOwnerSurface {
		return this.#entry.surface;
	}

	get released(): boolean {
		return this.#released;
	}

	release(): void {
		if (this.#released) return;
		this.#released = true;
		const entry = this.#entry;
		entry.admissions?.delete(this);
		entry.holders -= 1;
		if (entry.holders > 0) return;
		const entries = registry().entries;
		// A test reset dropped and unlocked this entry; the sidecar may now name a newer claim.
		if (entries.get(this.#sidecar) !== entry) return;
		// Synchronous from here to the unlock, so no claim in this process can meet its own lock.
		entries.delete(this.#sidecar);
		countSessionOwnershipEvent("claim_released");
		// Remove the record before the lock, so a successor's record is never removed; leave a
		// record whose nonce is not ours.
		if (readRecord(entry.recordPath)?.claimNonce === entry.nonce) {
			try {
				fs.unlinkSync(entry.recordPath);
			} catch (error) {
				if (!isEnoent(error)) logger.warn("Session owner record removal failed", { error: String(error) });
			}
		}
		entry.lock.release();
	}
}

/**
 * `claim`, an opener's own claim of its session, has landed: release the admission claims that
 * covered the open. `claim` is held, so the lock never lapses between them (design §2.5).
 */
export function releaseSessionAdmissions(claim: SessionOwnerClaim): void {
	if (claim instanceof Claim) claim.releaseAdmissions();
}

function selfHolder(entry: RegistryEntry): SessionOwnerHolder {
	return { surface: entry.surface, pid: process.pid, gjcVersion: VERSION, claimedAt: entry.claimedAt };
}

// =============================================================================
// Claim and probe
// =============================================================================

/** The by-reason counter of a fail-open claim. */
function failOpenCounter(reason: "unavailable" | "timed_out", code: string | undefined): SessionOwnershipCounter {
	if (reason === "timed_out") return "fail_open_timed_out";
	if (code === "unsupported_platform") return "fail_open_unsupported_platform";
	if (code === "ENOLCK") return "fail_open_enolck";
	if (code === "ENOTSUP" || code === "EOPNOTSUPP") return "fail_open_enotsup";
	return "fail_open_other";
}

function failOpen(
	reason: "unavailable" | "timed_out",
	code: string | undefined,
	counted = true,
): SessionOwnerClaimResult {
	if (counted) {
		countSessionOwnershipEvent("fail_open");
		countSessionOwnershipEvent(failOpenCounter(reason, code));
	}
	return { status: "skipped", reason, code };
}

/** The fail-open notice of design §3.3, naming why the claim could not lock. */
export function sessionOwnershipFailOpenNotice(reason: "unavailable" | "timed_out", code: string | undefined): string {
	const why =
		reason === "timed_out"
			? "the lock timed out"
			: code === "unsupported_platform"
				? `session locks are not supported on ${process.platform}`
				: `the filesystem offers no usable lock${code ? `: ${code}` : ""}`;
	return `GJC can't check whether other processes have sessions open on this system (${why}). Sessions open as before.`;
}

/**
 * A claim failed open: under `enforce` (`enforced`, read only until the notice is raised), say so
 * once per process (design §2.7). The TUI shows it as a warning through its sink; every other
 * surface writes it to stderr, never stdout, which ACP and `-p --mode json` use for data. A claim
 * made as `terminal` (the TUI, and its `--resume` picker before the process surface is set) is held
 * until the TUI registers its sink, or goes to stderr at exit if none ever does. An unsupported
 * platform (Windows) never changes, so its notice is shown once per install, not per process.
 */
export function noteSessionOwnershipFailOpen(
	reason: "unavailable" | "timed_out",
	code: string | undefined,
	surface: SessionOwnerSurface,
	enforced: () => boolean,
): void {
	const current = registry();
	if (current.failOpenNotice || !enforced()) return;
	const message = sessionOwnershipFailOpenNotice(reason, code);
	const shown = code === "unsupported_platform" && !firstUnsupportedPlatformNotice();
	current.failOpenNotice = { message, terminal: surface === "terminal", delivered: shown };
	deliverFailOpenNotice(current);
}

/**
 * Whether this install has not shown the unsupported-platform notice yet, claiming it if so: an empty
 * marker, created exclusively and without following a link, beside the owners directory the claim
 * just prepared. A marker that cannot be created lets the notice show (once per process).
 */
function firstUnsupportedPlatformNotice(): boolean {
	const marker = path.join(path.dirname(sessionOwnersDirectory()), "session-ownership-unsupported.notice");
	const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
	try {
		fs.closeSync(fs.openSync(marker, flags, 0o600));
		return true;
	} catch (error) {
		return (error as { code?: unknown }).code !== "EEXIST";
	}
}

/**
 * Where the TUI shows the fail-open notice; a notice raised before this is shown now.
 *
 * The sink is best-effort and non-blocking: the call returns without waiting for it, and a synchronous
 * exception or a returned promise rejection is neither propagated nor logged. A `void` callback,
 * including an `async` function, keeps working.
 */
export function setSessionOwnershipNoticeSink(sink: ((message: string) => void) | undefined): void {
	const current = registry();
	current.noticeSink = sink;
	deliverFailOpenNotice(current);
}

function deliverFailOpenNotice(current: SessionOwnerRegistry): void {
	const notice = current.failOpenNotice;
	if (!notice || notice.delivered) return;
	if (current.noticeSink) {
		// Spend the notice before calling the sink, so a throwing sink cannot retry it or refuse the
		// claim it belongs to. The error is swallowed: its text may carry sensitive details.
		notice.delivered = true;
		try {
			// A void callback may still be implemented by an async function.
			void Promise.resolve(current.noticeSink(notice.message)).catch(() => {});
		} catch {
			// A notice is best effort; never fail a claim because its sink failed.
		}
	} else if (!notice.terminal) {
		notice.delivered = true;
		try {
			process.stderr.write(`warning: ${notice.message}\n`);
		} catch {
			// A closed or broken stderr must not fail a claim.
		}
	} else if (!notice.exitArmed) {
		// A terminal claim whose TUI never started (a cancelled picker, an early failure).
		notice.exitArmed = true;
		process.once("exit", () => {
			if (notice.delivered) return;
			notice.delivered = true;
			try {
				process.stderr.write(`warning: ${notice.message}\n`);
			} catch {
				// Nothing left to report to at exit.
			}
		});
	}
}

/**
 * Claim `sessionId` for this process. A session this process already holds is shared (design D10).
 * Throws `SessionOwnershipError` when the owners directory or the lock fails in a way that must
 * refuse the session; only `unavailable` and `timed_out` fail open (design §2.7).
 *
 * `repeat` names the outcome the caller's previous attempt of this id had (a turn-start
 * re-attempt): the same outcome again is neither counted nor logged again, so the counters count
 * episodes, not turns.
 *
 * `admission` marks a cover an open or a switch takes before it reads the session: the opener's own
 * claim releases it when it lands ({@link releaseSessionAdmissions}), so it is never a second holder
 * once the session is open.
 */
export async function claimSessionOwner(
	sessionId: string,
	request: {
		readonly surface: SessionOwnerSurface;
		readonly repeat?: "held" | "timed_out";
		readonly admission?: boolean;
	},
): Promise<SessionOwnerClaimResult> {
	const admission = request.admission === true;
	const key = sessionOwnerKey(sessionId);
	const current = registry();
	if (current.unavailable !== undefined) return latchedFailOpen(current);
	const home = trustedHome();
	const derivedSidecar = path.join(home, SESSION_OWNERS_RELATIVE_DIR, `${key}${SIDECAR_SUFFIX}`);
	const heldImmediately = current.entries.get(derivedSidecar);
	if (heldImmediately) {
		heldImmediately.holders += 1;
		return { status: "claimed", claim: new Claim(derivedSidecar, heldImmediately, true, admission) };
	}
	let directory: RuntimeLockDirectory;
	try {
		directory = prepareRuntimeLockDirectory("session-owners", home);
	} catch (error) {
		throw directoryFailure(error);
	}
	const owners = directory.path;
	const sidecar = path.join(owners, `${key}${SIDECAR_SUFFIX}`);
	for (;;) {
		const held = current.entries.get(sidecar);
		if (held) {
			held.holders += 1;
			return { status: "claimed", claim: new Claim(sidecar, held, true, admission) };
		}
		const pending = current.pending.get(sidecar);
		if (!pending) break;
		await pending;
	}
	// The acquire waited on may have found the platform unavailable.
	if (current.unavailable !== undefined) return latchedFailOpen(current);
	const { promise, resolve } = Promise.withResolvers<void>();
	current.pending.set(sidecar, promise);
	try {
		assertOwnersDirectoryUnchanged(directory);
		assertOwnerProtocolAllowed(owners);
		const recordPath = path.join(owners, `${key}${RECORD_SUFFIX}`);
		const result = await backend().tryAcquire(sidecar, NATIVE_BUDGET_MS, recordPath);
		const { FileLockAcquireStatus } = getSessionOwnershipNativeBindings();
		switch (result.status) {
			case FileLockAcquireStatus.Acquired: {
				if (!result.lock) throw new SessionOwnershipError("acquired_without_lock");
				// A swap during the acquire would leave this lock in a directory other processes no
				// longer see; release it and refuse, as the append lock does. The protocol is read
				// again under the lock: a later gjc that requires a newer one writes the file before it
				// looks at held locks, so a lock taken after the file appeared refuses here, and one
				// taken before it is one that later gjc sees.
				try {
					assertOwnersDirectoryUnchanged(directory);
					assertOwnerProtocolAllowed(owners);
				} catch (error) {
					result.lock.release();
					throw error;
				}
				const entry: RegistryEntry = {
					sessionId,
					surface: request.surface,
					nonce: randomUUID(),
					claimedAt: new Date().toISOString(),
					recordPath,
					lock: result.lock,
					holders: 1,
				};
				try {
					writeRecord(entry.recordPath, {
						v: RECORD_VERSION,
						sessionId,
						claimNonce: entry.nonce,
						pid: process.pid,
						processIncarnation: processIncarnation(process.pid) ?? null,
						surface: entry.surface,
						host: os.hostname(),
						gjcVersion: VERSION,
						claimedAt: entry.claimedAt,
					});
				} catch (error) {
					// The lock is the truth; without a record the holder reads as "another gjc process".
					// A record left by an earlier holder must not name that holder instead: this claim
					// holds the lock, so no live process owns it.
					logger.warn("Session owner record write failed", { error: String(error) });
					try {
						fs.unlinkSync(entry.recordPath);
					} catch (unlinkError) {
						if (!isEnoent(unlinkError))
							logger.warn("Stale session owner record removal failed", { error: String(unlinkError) });
					}
				}
				current.entries.set(sidecar, entry);
				countSessionOwnershipEvent("claim_taken");
				schedulePrune();
				return { status: "claimed", claim: new Claim(sidecar, entry, false, admission) };
			}
			case FileLockAcquireStatus.Held:
				if (request.repeat !== "held") countSessionOwnershipEvent("claim_conflict");
				return {
					status: "held",
					holder: verifiedHolder(readRecord(recordPath), sessionId),
				};
			case FileLockAcquireStatus.Unavailable:
				return failOpen("unavailable", markUnavailable(result.code));
			case FileLockAcquireStatus.TimedOut:
				// A stall skips this call only (design §2.7): latching it would leave a long-lived writer
				// unclaimed, and so invisible to other processes, for the rest of its life. Turn start
				// re-attempts the current session, with backoff (`SessionClaimSet.reclaimCurrent`).
				if (request.repeat !== "timed_out")
					logger.warn("Session ownership claim timed out; this claim was skipped", { code: result.code });
				return failOpen("timed_out", result.code ?? "timed_out", request.repeat !== "timed_out");
			default:
				throw new SessionOwnershipError(result.code ?? "lock_failed");
		}
	} finally {
		current.pending.delete(sidecar);
		resolve();
	}
}

/**
 * Refuse a claim in `owners` when a later gjc that changed how claims work requires a newer protocol
 * there ({@link REQUIRED_PROTOCOL_FILE}): a claim made the old way would be invisible to it. A file
 * that does not hold a protocol number is refused too, as any unsafe directory is.
 */
function assertOwnerProtocolAllowed(owners: string): void {
	const required = requiredOwnerProtocol(owners);
	if (required === undefined) throw new SessionOwnershipError("owners_protocol_unreadable");
	if (required > OWNER_PROTOCOL) throw new SessionOwnershipError("owners_protocol_newer");
}

/**
 * The lowest claim protocol `owners` allows ({@link REQUIRED_PROTOCOL_FILE}): 1 when the file is
 * absent, `undefined` when it cannot be read as a protocol number.
 */
function requiredOwnerProtocol(owners: string): number | undefined {
	let fd: number;
	try {
		fd = fs.openSync(
			path.join(owners, REQUIRED_PROTOCOL_FILE),
			fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0),
		);
	} catch (error) {
		return isEnoent(error) ? 1 : undefined;
	}
	try {
		if (!fs.fstatSync(fd).isFile()) return undefined;
		// At most 16 bytes: one more is read so that anything past them makes the file unreadable.
		const buffer = Buffer.alloc(17);
		const read = fs.readSync(fd, buffer, 0, buffer.byteLength, 0);
		if (read > 16) return undefined;
		const text = buffer.subarray(0, read).toString("utf8");
		return /^[1-9][0-9]{0,8}\s*$/.test(text) ? Number.parseInt(text, 10) : undefined;
	} catch {
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
}

/** `present`, `missing`, or the code of the failure that refused the directory. */
type OwnersDirectoryState = "present" | "missing" | { readonly failed: string };

async function probeOne(owners: string, state: OwnersDirectoryState, sessionId: string): Promise<SessionOwnerProbe> {
	const current = registry();
	const sidecar = path.join(owners, `${sessionOwnerKey(sessionId)}${SIDECAR_SUFFIX}`);
	// This process's own claims come first: the registry knows them whatever the directory says.
	for (let pending = current.pending.get(sidecar); pending; pending = current.pending.get(sidecar)) await pending;
	const own = current.entries.get(sidecar);
	if (own) return { state: "held", self: true, holder: selfHolder(own) };
	if (state === "missing") return { state: "free" };
	if (typeof state === "object") return { state: "unknown", reason: "failed", code: state.failed };
	if (current.unavailable !== undefined) return { state: "unknown", reason: "unavailable", code: current.unavailable };
	const result = await backend().probe(sidecar, NATIVE_BUDGET_MS);
	const { FileLockFailure, FileLockProbeState } = getSessionOwnershipNativeBindings();
	switch (result.state) {
		case FileLockProbeState.Free:
			return { state: "free" };
		case FileLockProbeState.Held: {
			const recordPath = sidecar.slice(0, -SIDECAR_SUFFIX.length) + RECORD_SUFFIX;
			return { state: "held", self: false, holder: verifiedHolder(readRecord(recordPath), sessionId) };
		}
		default: {
			const reason = result.reason ?? FileLockFailure.Failed;
			// Only an unsupported platform proves a claim would fail too: on macOS the probe is an
			// F_GETLK query while a claim is flock(2), so a probe's ENOTSUP says nothing about claims.
			if (reason === FileLockFailure.Unavailable && result.code === "unsupported_platform")
				markUnavailable(result.code);
			return { state: "unknown", reason, code: result.code };
		}
	}
}

/**
 * Report, for each id, whether a live process holds it, without taking anything. Three-valued:
 * destructive operations need `free`. Throws only for an empty id, and never creates the directory.
 */
export async function probeSessionOwners(sessionIds: readonly string[]): Promise<Map<string, SessionOwnerProbe>> {
	const ids = [...new Set(sessionIds)];
	for (const id of ids) sessionOwnerKey(id);
	const results = new Map<string, SessionOwnerProbe>();
	const owners = sessionOwnersDirectory();
	let state: OwnersDirectoryState;
	try {
		state = inspectOwnersDirectory() === undefined ? "missing" : "present";
	} catch (error) {
		logger.warn("Session owners directory failed its checks", { error: String(error) });
		state = { failed: directoryFailure(error).code };
	}
	for (let start = 0; start < ids.length; start += PROBE_CONCURRENCY) {
		const batch = ids.slice(start, start + PROBE_CONCURRENCY);
		const probes = await Promise.all(batch.map(id => probeOne(owners, state, id)));
		for (const [index, id] of batch.entries()) results.set(id, probes[index]);
	}
	return results;
}

export async function probeSessionOwner(sessionId: string): Promise<SessionOwnerProbe> {
	const probe = (await probeSessionOwners([sessionId])).get(sessionId);
	if (!probe) throw new Error("probe returned no result");
	return probe;
}

// =============================================================================
// Sidecar pruning (design §2.8)
// =============================================================================

/**
 * Record `transcript`, the session's transcript path, in the sidecar `claim` holds, so a sweep can
 * tell when the transcript is gone. Only a holder writes it, and only while it holds the lock.
 * Best effort: a sidecar without the record is never pruned.
 */
export function recordSessionTranscript(claim: SessionOwnerClaim, transcript: string): void {
	if (claim instanceof Claim) claim.recordTranscript(transcript);
}

/**
 * Whether `file`'s first line is a session header naming `sessionId`; any failure reads as no. A
 * symlink at `file` is not followed (ELOOP), so only the transcript itself is ever recorded.
 */
function transcriptNamesSession(file: string, sessionId: string): boolean {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
	} catch {
		return false;
	}
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const text = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.byteLength, 0)).toString("utf8");
		const header = JSON.parse(text.slice(0, text.indexOf("\n") >>> 0)) as { type?: unknown; id?: unknown };
		return header.type === "session" && header.id === sessionId;
	} catch {
		return false;
	} finally {
		fs.closeSync(fd);
	}
}

function writeSidecarTranscript(sidecar: string, transcript: string): void {
	const bytes = Buffer.from(transcript, "utf8");
	if (!path.isAbsolute(transcript) || bytes.byteLength > RECORD_MAX_BYTES || bytes.includes(0)) return;
	const fd = fs.openSync(sidecar, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const stat = fs.fstatSync(fd);
		const uid = process.getuid?.();
		if (!stat.isFile() || (uid !== undefined && stat.uid !== uid)) return;
		fs.ftruncateSync(fd, 0);
		fs.writeSync(fd, bytes, 0, bytes.byteLength, 0);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Remove the sidecars, with their records, of sessions whose transcript is gone (design §2.8), at
 * most `limit` from a random place in the listing. Only a sidecar that records its transcript's path
 * ({@link recordSessionTranscript}) can qualify; the native prune checks the path is gone and no
 * claim came within `minAgeMs`, before locking and again under the lock. This process's own claims
 * are skipped, and a claim of a sidecar being pruned here waits for it. Returns how many went.
 *
 * Removal takes two sweeps. The first marks a qualifying sidecar on disk; a later one removes it once
 * the mark is `markGraceMs` old (a day), unless a claim cleared it in between; a sweep that finds a
 * marked sidecar no longer qualifying (its transcript is back) clears the mark. A gjc from before the
 * mark (up to 0.22.3, and dev builds before this change) refuses a marked sidecar before it locks, so
 * none of them can lock it once marked, whatever happens to this process. One that opened it before
 * the mark still holds that descriptor, so the removal also waits while any other process of this
 * user holds the sidecar open (`in_use`). `marked`, `recent` and `in_use` answers are progress, not
 * failures, except an `in_use` code in {@link PRUNE_BLIND}: a prune that cannot see every process (a
 * Linux container), whose sidecars are not on a trusted local filesystem (a network home), or under
 * a `/proc` that hides processes neither marks nor removes, and this process stops pruning for good.
 * A running file server and a process list that failed to read refuse only that sweep.
 * A claiming process runs this on its own ({@link schedulePrune}).
 */
export async function pruneSessionOwnerSidecars(
	options: { readonly minAgeMs?: number; readonly limit?: number; readonly markGraceMs?: number } = {},
): Promise<number> {
	const current = registry();
	const prune = backend().prune;
	if (!prune || current.unavailable !== undefined || current.pruneBlind) return 0;
	let owners: string | undefined;
	let keys: string[];
	try {
		owners = inspectOwnersDirectory();
		if (!owners) return 0;
		keys = [];
		for (const entry of await fs.promises.readdir(owners, { withFileTypes: true })) {
			const kind = classifySessionOwnerEntry(entry.name, entry.isFile());
			if (kind.kind === "sidecar") keys.push(kind.key);
		}
	} catch (error) {
		logger.debug("Session owner sidecars were not pruned", { error: String(error) });
		return 0;
	}
	const count = Math.min(options.limit ?? PRUNE_SWEEP_LIMIT, keys.length);
	const start = Math.floor(Math.random() * keys.length);
	const minAgeMs = options.minAgeMs ?? PRUNE_MIN_AGE_MS;
	const markGraceMs = options.markGraceMs ?? PRUNE_MARK_GRACE_MS;
	// A later gjc that requires a newer protocol may not allow pruning this way: once it says so (or
	// the file cannot be read), start no new pass over a sidecar (a mark or a removal). The file is read
	// before each native call, not under the sidecar's lock, so a pass already started still finishes;
	// whoever writes the file must allow for such in-flight passes.
	const allowed = (): boolean => {
		const required = requiredOwnerProtocol(owners);
		return required !== undefined && required <= OWNER_PROTOCOL;
	};
	if (!allowed()) return 0;
	const pruneOne = async (key: string): Promise<FileLockPruneResult | undefined> => {
		const sidecar = path.join(owners, `${key}${SIDECAR_SUFFIX}`);
		if (current.entries.has(sidecar) || current.pending.has(sidecar) || !allowed()) return undefined;
		const { promise, resolve } = Promise.withResolvers<void>();
		current.pending.set(sidecar, promise);
		try {
			const record = path.join(owners, `${key}${RECORD_SUFFIX}`);
			return await prune(sidecar, minAgeMs, record, NATIVE_BUDGET_MS, markGraceMs);
		} finally {
			current.pending.delete(sidecar);
			resolve();
		}
	};
	let removed = 0;
	for (let first = 0; first < count; first += PRUNE_BATCH) {
		const batch: string[] = [];
		for (let index = first; index < Math.min(count, first + PRUNE_BATCH); index++)
			batch.push(keys[(start + index) % keys.length]);
		const results = await Promise.all(batch.map(pruneOne));
		const { FileLockPruneStatus } = getSessionOwnershipNativeBindings();
		const pruneFailures = getPruneFailures();
		removed += results.filter(result => result?.status === FileLockPruneStatus.Removed).length;
		const inUse = results.find(result => result?.status === FileLockPruneStatus.InUse);
		if (inUse) logger.debug("Session owner sidecar kept while it may be open", { code: inUse.code });
		const blind = results.find(result => result?.code && PRUNE_BLIND.has(result.code));
		if (blind) {
			// A container, a network home or a file server: nothing here can be pruned, and a mark could never
			// be finished.
			logger.debug("Session owner sidecars are not pruned here", { code: blind.code });
			current.pruneBlind = true;
			break;
		}
		const failure = results.find(result => result !== undefined && pruneFailures.has(result.status));
		if (failure) {
			logger.debug("Session owner sidecar sweep stopped", { status: failure.status, code: failure.code });
			break;
		}
	}
	return removed;
}

/**
 * Arm this process's sidecar pruning, once: {@link PRUNE_START_DELAY_MS} after its first claim, then
 * every {@link PRUNE_INTERVAL_MS}. The timer never keeps a process alive, so a short run exits before
 * it fires and only a process that stays up prunes.
 */
function schedulePrune(): void {
	const current = registry();
	if (current.prune !== undefined) return;
	const delay =
		SessionOwnershipTestHooks.pruneDelayMs ??
		(SessionOwnershipTestHooks.homeOverride === undefined ? PRUNE_START_DELAY_MS : undefined);
	if (delay === undefined) return;
	const arm = (ms: number): void => {
		const timer = setTimeout(() => {
			void pruneSessionOwnerSidecars()
				.catch(error => logger.debug("Session owner sidecars were not pruned", { error: String(error) }))
				.finally(() => {
					// A test reset cleared it: stop.
					if (registry().prune === timer) arm(PRUNE_INTERVAL_MS);
				});
		}, ms);
		timer.unref();
		current.prune = timer;
	};
	arm(delay);
}

// =============================================================================
// Inventory (read-only; design §2.9)
// =============================================================================

/**
 * What the record beside a held sidecar says: `verified` (its holder checks out), `holder_gone` (a
 * process on this host that no longer exists, impossible under a kernel lock and so a bug signal),
 * `unverified` (alive but unprovable), `absent`, or `invalid` (unreadable, or naming another key).
 */
export type SessionOwnerRecordState = "verified" | "holder_gone" | "unverified" | "absent" | "invalid";

/** A held (or unprobeable) sidecar. Every field is checked: records are untrusted input. */
export interface SessionOwnerSidecar {
	readonly key: string;
	readonly state: "held" | "unknown";
	/** This process holds it. */
	readonly self: boolean;
	readonly record: SessionOwnerRecordState;
	/** The id the record names, only when it maps to this key and is a safe id. */
	readonly sessionId?: string;
	readonly holder?: SessionOwnerHolder;
	/** The pid of a `holder_gone` record. */
	readonly gonePid?: number;
}

export interface SessionOwnersInventory {
	readonly directory: "missing" | "present";
	readonly sidecars: number;
	readonly records: number;
	/** Entries that are neither a sidecar nor a record with a well-formed key. */
	readonly unrecognized: number;
	/** Allocated size of the directory and its entries (apparent size where blocks are not reported). */
	readonly diskBytes: number;
	readonly held: readonly SessionOwnerSidecar[];
}

function describeRecord(
	record: OwnerRecord | undefined,
	key: string,
): Omit<SessionOwnerSidecar, "key" | "state" | "self"> {
	if (!record) return { record: "absent" };
	if (record.sessionId.length === 0 || sessionOwnerKey(record.sessionId) !== key) return { record: "invalid" };
	const sessionId = SAFE_ID.test(record.sessionId) ? record.sessionId : undefined;
	const holder = verifiedHolder(record, record.sessionId);
	if (holder) return { record: "verified", sessionId, holder };
	const gone =
		record.host === os.hostname() && observeProcess(record.pid, record.processIncarnation ?? undefined) === "exited";
	return gone ? { record: "holder_gone", sessionId, gonePid: record.pid } : { record: "unverified", sessionId };
}

/**
 * Every held sidecar under the owners directory, with its checked holder, plus the directory's
 * counts. Read-only: it probes and reads, never claims, writes, unlinks or creates the directory.
 * `keys` limits the probes (and the counts) to those sidecars, for a second look at suspects; this
 * process's own claims, read from the registry, are always included.
 * Throws `SessionOwnershipError` when the directory fails the append lock's safety checks.
 */
export async function inspectSessionOwners(
	options: { readonly keys?: readonly string[] } = {},
): Promise<SessionOwnersInventory> {
	const current = registry();
	let owners: string | undefined;
	try {
		owners = inspectOwnersDirectory();
	} catch (error) {
		throw directoryFailure(error);
	}
	const self = new Map<string, RegistryEntry>();
	for (const [sidecar, entry] of current.entries) self.set(path.basename(sidecar, SIDECAR_SUFFIX), entry);
	const held: SessionOwnerSidecar[] = [...self].map(([key, entry]) => ({
		key,
		state: "held",
		self: true,
		record: "verified",
		sessionId: SAFE_ID.test(entry.sessionId) ? entry.sessionId : undefined,
		holder: selfHolder(entry),
	}));
	const counts = { sidecars: 0, records: 0, unrecognized: 0, diskBytes: 0 };
	if (!owners) return { directory: "missing", ...counts, held };
	const keys: string[] = [];
	const names = options.keys ? options.keys.map(key => `${key}${SIDECAR_SUFFIX}`) : [".", ...fs.readdirSync(owners)];
	for (const name of names) {
		let isFile = false;
		try {
			const stat = fs.lstatSync(path.join(owners, name));
			counts.diskBytes += stat.blocks ? stat.blocks * 512 : stat.size;
			isFile = stat.isFile();
		} catch {}
		if (name === ".") continue;
		const entry = classifySessionOwnerEntry(name, isFile);
		if (entry.kind === "sidecar") {
			counts.sidecars += 1;
			if (!self.has(entry.key)) keys.push(entry.key);
		} else if (entry.kind === "record") counts.records += 1;
		else counts.unrecognized += 1;
	}
	const directory = owners;
	const inspectOne = async (key: string): Promise<SessionOwnerSidecar | undefined> => {
		let state: SessionOwnerSidecar["state"] = "unknown";
		if (current.unavailable === undefined) {
			const probe = await backend().probe(path.join(directory, `${key}${SIDECAR_SUFFIX}`), NATIVE_BUDGET_MS);
			const { FileLockProbeState } = getSessionOwnershipNativeBindings();
			if (probe.state === FileLockProbeState.Free) return undefined;
			if (probe.state === FileLockProbeState.Held) state = "held";
		}
		const record = readRecord(path.join(directory, `${key}${RECORD_SUFFIX}`));
		return { key, state, self: false, ...describeRecord(record, key) };
	};
	for (let start = 0; start < keys.length; start += PROBE_CONCURRENCY) {
		const found = await Promise.all(keys.slice(start, start + PROBE_CONCURRENCY).map(inspectOne));
		for (const sidecar of found) if (sidecar) held.push(sidecar);
	}
	held.sort((a, b) => a.key.localeCompare(b.key));
	return { directory: "present", ...counts, held };
}
