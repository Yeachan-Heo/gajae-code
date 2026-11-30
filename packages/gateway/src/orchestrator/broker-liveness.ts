import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Process-table seam used when judging the daemon that published discovery. */
export type PidAliveProbe = (pid: number) => boolean | Promise<boolean>;

interface BrokerExitRecord {
	readonly reason?: unknown;
	readonly path?: unknown;
	readonly detail?: unknown;
	readonly blockingLockPath?: unknown;
	readonly pid?: unknown;
	readonly writtenAt?: unknown;
	[key: string]: unknown;
}

/**
 * Valid startup failure reasons per gjc schema:
 * startup-deadline, startup-signal, startup-lock-blocked, startup-lock-unavailable
 */
const STARTUP_FAILURE_REASONS = new Set([
	"startup-deadline",
	"startup-signal",
	"startup-lock-blocked",
	"startup-lock-unavailable",
]);

/** gjc's own discovery heartbeat TTL. */
export const BROKER_HEARTBEAT_TTL_MS = 15_000;
/** Shortest gap between two `broker_heartbeat_clock_step` lines from one observer. */
const CLOCK_STEP_LOG_INTERVAL_MS = 10 * 60_000;

export type BrokerDiscovery = {
	readonly pid: number;
	readonly url: string;
	readonly token: string;
	readonly heartbeatAt: number;
};

export type BrokerLivenessVerdict =
	| { readonly state: "live"; readonly pid: number; readonly heartbeatAt: number }
	| { readonly state: "absent" }
	| {
			readonly state: "wedged";
			readonly reason: "pid_dead" | "heartbeat_stale";
			readonly pid: number;
			readonly heartbeatAt: number;
	  };
export type BrokerLivenessProbe = () => Promise<BrokerLivenessVerdict>;

function isLoopbackWebSocketUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			url.protocol === "ws:" &&
			url.hostname === "127.0.0.1" &&
			url.port !== "" &&
			url.username === "" &&
			url.password === "" &&
			(url.pathname === "" || url.pathname === "/") &&
			url.search === "" &&
			url.hash === ""
		);
	} catch {
		return false;
	}
}

function discoveryRecord(raw: unknown): BrokerDiscovery | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const value = raw as Record<string, unknown>;
	if (
		value.protocolVersion !== 3 ||
		value.host !== "127.0.0.1" ||
		typeof value.url !== "string" ||
		!isLoopbackWebSocketUrl(value.url) ||
		typeof value.token !== "string" ||
		value.token.length === 0 ||
		typeof value.pid !== "number" ||
		!Number.isSafeInteger(value.pid) ||
		value.pid <= 0 ||
		typeof value.heartbeatAt !== "number" ||
		!Number.isFinite(value.heartbeatAt)
	)
		return undefined;
	return { pid: value.pid, url: value.url, token: value.token, heartbeatAt: value.heartbeatAt };
}

/**
 * Evidence, on the monotonic clock, that a broker is still writing its heartbeat.
 *
 * `heartbeatAt` is the broker's wall clock and freshness compares it with the
 * reader's, so a wall clock that steps (a guest resynced against a skewed host,
 * an NTP correction) makes a healthy broker look frozen or future-dated for as
 * long as the reader samples inside the step. A reader on a fixed interval can
 * land inside a periodic step on every sample, which turns one bad read into a
 * broker restart. Two reads where the second heartbeat is later prove a write
 * between them whatever the wall clock says, so a caller that keeps an observer
 * across reads does not take the wall-clock verdict alone.
 */
export class BrokerHeartbeatObserver {
	readonly #monotonic: () => number;
	#last: { readonly pid: number; readonly heartbeatAt: number; readonly seenAt: number } | undefined;
	/** Earliest monotonic time the newest observed heartbeat write can have happened. */
	#writtenAfter: number | undefined;
	#loggedAt: number | undefined;

	constructor(monotonic: () => number = () => performance.now()) {
		this.#monotonic = monotonic;
	}

	/**
	 * Records one read and reports whether a heartbeat write is proven inside the
	 * last `windowMs` of monotonic time. A record from another pid starts over:
	 * its first read proves nothing.
	 */
	observe(discovery: BrokerDiscovery, windowMs: number): boolean {
		const at = this.#monotonic();
		const last = this.#last;
		this.#last = { pid: discovery.pid, heartbeatAt: discovery.heartbeatAt, seenAt: at };
		if (!last || last.pid !== discovery.pid) {
			this.#writtenAfter = undefined;
			return false;
		}
		// Only a later heartbeat counts: the broker never writes an earlier one, so a
		// value that went back says the file was replaced, not that it is being kept.
		if (discovery.heartbeatAt > last.heartbeatAt) this.#writtenAfter = last.seenAt;
		else if (discovery.heartbeatAt < last.heartbeatAt) this.#writtenAfter = undefined;
		return this.#writtenAfter !== undefined && at - this.#writtenAfter <= windowMs;
	}

	/** Names the disagreement for the operator, at most once per ten minutes. */
	noteClockStep(discovery: BrokerDiscovery, now: number): void {
		const at = this.#monotonic();
		if (this.#loggedAt !== undefined && at - this.#loggedAt < CLOCK_STEP_LOG_INTERVAL_MS) return;
		this.#loggedAt = at;
		console.error(
			`broker_heartbeat_clock_step pid=${discovery.pid} wallAgeMs=${now - discovery.heartbeatAt}; heartbeat is advancing, trusting it over the wall clock`,
		);
	}
}

/**
 * True when the heartbeat is fresh by the wall clock, or stale or future-dated
 * by it while `observer` saw it advance inside two TTLs. The window is two TTLs
 * because a reader that samples once per TTL can only prove a write inside the
 * gap between two samples.
 */
function heartbeatFresh(
	discovery: BrokerDiscovery,
	now: number,
	ttlMs: number,
	observer: BrokerHeartbeatObserver | undefined,
): boolean {
	const advancing = observer?.observe(discovery, ttlMs * 2) ?? false;
	if (now - discovery.heartbeatAt <= ttlMs && discovery.heartbeatAt <= now + ttlMs) return true;
	if (!advancing) return false;
	observer?.noteClockStep(discovery, now);
	return true;
}

/**
 * Reads a currently live, fresh discovery record for the ordinary broker client
 * path. Pass the same `observer` on every read of one path to keep a stepping
 * wall clock from hiding a broker that is still heartbeating.
 */
export async function readBrokerDiscovery(
	discoveryPath: string,
	isPidAlive: PidAliveProbe,
	now = Date.now(),
	ttlMs = BROKER_HEARTBEAT_TTL_MS,
	observer?: BrokerHeartbeatObserver,
): Promise<BrokerDiscovery | undefined> {
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(discoveryPath, "utf8"));
	} catch {
		return undefined;
	}
	const discovery = discoveryRecord(raw);
	if (!discovery) return undefined;
	if (!heartbeatFresh(discovery, now, ttlMs, observer)) return undefined;
	try {
		if (!(await isPidAlive(discovery.pid))) return undefined;
	} catch {
		return undefined;
	}
	return discovery;
}

/**
 * Judges the daemon from its own discovery file without making an SDK request.
 * A malformed/missing file is absent; a valid file with a dead owner or frozen
 * heartbeat is a wedge verdict that callers can hold on rather than rotate.
 * With an `observer`, a heartbeat seen advancing is live even when the wall
 * clock calls it stale or future-dated.
 */
export async function judgeBrokerLiveness(
	discoveryPath: string,
	isPidAlive: PidAliveProbe,
	now = Date.now(),
	ttlMs = BROKER_HEARTBEAT_TTL_MS,
	observer?: BrokerHeartbeatObserver,
): Promise<BrokerLivenessVerdict> {
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(discoveryPath, "utf8"));
	} catch {
		return { state: "absent" };
	}
	const discovery = discoveryRecord(raw);
	if (!discovery) return { state: "absent" };
	const fresh = heartbeatFresh(discovery, now, ttlMs, observer);
	if (!fresh && discovery.heartbeatAt > now + ttlMs) return { state: "absent" };
	try {
		if (!(await isPidAlive(discovery.pid)))
			return { state: "wedged", reason: "pid_dead", pid: discovery.pid, heartbeatAt: discovery.heartbeatAt };
	} catch {
		return { state: "absent" };
	}
	if (!fresh)
		return { state: "wedged", reason: "heartbeat_stale", pid: discovery.pid, heartbeatAt: discovery.heartbeatAt };
	return { state: "live", pid: discovery.pid, heartbeatAt: discovery.heartbeatAt };
}

export interface BindHoldDescription {
	readonly reason: "broker_wedged" | "broker_discovery_absent" | "sdk_unavailable";
	readonly notice: string;
	readonly brokerExitReason?: string;
}

function brokerExitRecordPaths(agentDir: string): string[] {
	return [join(agentDir, "sdk", "broker.exit.json"), join(agentDir, "sdk", "broker.startup-exit.json")];
}

function parseBrokerExitRecord(raw: string): BrokerExitRecord | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		return parsed as BrokerExitRecord;
	} catch {
		return undefined;
	}
}

/** Reads the broker exit record from the GJC agent directory. */
async function readBrokerExitRecord(agentDir: string): Promise<BrokerExitRecord | undefined> {
	for (const path of brokerExitRecordPaths(agentDir)) {
		try {
			const record = parseBrokerExitRecord(await readFile(path, "utf8"));
			if (record) return record;
		} catch {
			// Try next path
		}
	}
	return undefined;
}

/** Synchronous snapshot reader for the runtime-cycle projection. */
export function readBrokerExitRecordSync(agentDir: string): unknown {
	for (const path of brokerExitRecordPaths(agentDir)) {
		try {
			const record = parseBrokerExitRecord(readFileSync(path, "utf8"));
			if (record) return record;
		} catch {
			// Try next path
		}
	}
	return undefined;
}

/** Synchronous reader for startup-exit records only. */
export function readBrokerStartupExitRecordSync(agentDir: string): unknown {
	const path = join(agentDir, "sdk", "broker.startup-exit.json");
	try {
		return parseBrokerExitRecord(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

/** Formats broker exit information for display in hold notices. */
function describeBrokerExit(record: BrokerExitRecord | undefined): string | undefined {
	if (!record) return undefined;
	const reason = typeof record.reason === "string" ? record.reason : "unknown";
	const details: string[] = [reason];
	if (record.path && typeof record.path === "string") details.push(`path=${record.path}`);
	if (record.blockingLockPath && typeof record.blockingLockPath === "string")
		details.push(`blockingLockPath=${record.blockingLockPath}`);
	if (record.detail && typeof record.detail === "string") details.push(`detail=${record.detail}`);
	return details.join(" ");
}

/** Detects broker_index_lock_blocked from exit record. */
export function isBrokerIndexLockBlocked(record: unknown): boolean {
	if (typeof record !== "object" || record === null || Array.isArray(record)) return false;
	const candidate = record as BrokerExitRecord;
	const reason = typeof candidate.reason === "string" ? candidate.reason.toLowerCase() : "";
	const detail = typeof candidate.detail === "string" ? candidate.detail.toLowerCase() : "";
	return (
		reason.includes("startup-lock-blocked") ||
		reason.includes("heartbeat-renewal-blocked") ||
		(typeof candidate.blockingLockPath === "string" && candidate.blockingLockPath.length > 0) ||
		reason.includes("retained removal transition") ||
		detail.includes("retained removal transition")
	);
}

/** Extracts the startup failure reason from an exit record, or undefined if not a startup failure. */
export function brokerStartupFailureReason(record: unknown): string | undefined {
	if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
	const candidate = record as BrokerExitRecord;
	const reason = typeof candidate.reason === "string" ? candidate.reason : undefined;
	if (!reason) return undefined;
	const reasonLower = reason.toLowerCase();
	// Detect startup failure reasons (not normal shutdown, etc.)
	if (reasonLower.includes("startup") && (reasonLower.includes("lock") || reasonLower.includes("unavailable"))) {
		return reason;
	}
	return undefined;
}

/**
 * Extracts a validated startup-exit record from raw data, or undefined if invalid.
 * Required fields: pid (number), writtenAt (number), reason (valid startup reason).
 * Optional: blockingLockPath (string).
 */
export function validateStartupExitRecord(
	record: unknown,
):
	| { readonly pid: number; readonly writtenAt: number; readonly reason: string; readonly blockingLockPath?: string }
	| undefined {
	if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
	const candidate = record as BrokerExitRecord;

	const pid = typeof candidate.pid === "number" && Number.isSafeInteger(candidate.pid) ? candidate.pid : undefined;
	const writtenAt =
		typeof candidate.writtenAt === "number" && Number.isSafeInteger(candidate.writtenAt)
			? candidate.writtenAt
			: undefined;
	const reason = typeof candidate.reason === "string" ? candidate.reason : undefined;

	if (!pid || !writtenAt || !reason || !STARTUP_FAILURE_REASONS.has(reason)) return undefined;

	return {
		pid,
		writtenAt,
		reason,
		blockingLockPath: typeof candidate.blockingLockPath === "string" ? candidate.blockingLockPath : undefined,
	};
}

/**
 * Tracks distinct broker startup-exit records over a bounded window.
 * Identifies uniqueness by pid/writtenAt pair, so re-reading the same record doesn't count as a new failure.
 */
export class BrokerStartupFailureTracker {
	readonly #windowMs: number;
	readonly #threshold: number;
	#records: Array<{ readonly pid: number; readonly writtenAt: number; readonly reason: string; readonly at: number }> =
		[];
	#lastAlertReason: string | undefined;

	constructor(options: { windowMs?: number; threshold?: number } = {}) {
		this.#windowMs = options.windowMs ?? 30 * 60_000; // 30 minutes
		this.#threshold = options.threshold ?? 3;
	}

	/**
	 * Records a distinct broker startup-exit record and returns true if threshold is reached.
	 * Identity is by pid/writtenAt pair; duplicate records are ignored.
	 */
	recordFailure(record: unknown, now = Date.now()): boolean {
		if (typeof record !== "object" || record === null || Array.isArray(record)) return false;
		const candidate = record as Record<string, unknown>;

		// Extract record identity
		const pid = typeof candidate.pid === "number" ? candidate.pid : undefined;
		const writtenAt = typeof candidate.writtenAt === "number" ? candidate.writtenAt : undefined;
		const reason = typeof candidate.reason === "string" ? candidate.reason : undefined;

		if (!pid || !writtenAt || !reason) return false;

		// Check if this record already exists (same pid/writtenAt)
		const recordId = `${pid}:${writtenAt}`;
		const exists = this.#records.some((r) => `${r.pid}:${r.writtenAt}` === recordId);
		if (exists) return false;

		// Clean up records outside window
		const floor = now - this.#windowMs;
		const live = this.#records.findIndex((r) => r.at > floor);
		this.#records.splice(0, live < 0 ? this.#records.length : live);

		// Add new distinct record
		this.#records.push({ pid, writtenAt, reason, at: now });

		// Count records with the same reason
		const sameReasonCount = this.#records.filter((r) => r.reason === reason).length;

		// Check if threshold is reached and alert is not rate-limited
		const thresholdReached = sameReasonCount >= this.#threshold;
		const shouldAlert = thresholdReached && reason !== this.#lastAlertReason;
		if (shouldAlert) {
			this.#lastAlertReason = reason;
		}
		return shouldAlert;
	}

	/** Resets the alert when broker startup succeeds. */
	reset(): void {
		this.#records = [];
		this.#lastAlertReason = undefined;
	}

	/** Returns the current tracking state for diagnostics. */
	state(): {
		failureCount: number;
		latestReason: string | undefined;
		lastAlertedReason: string | undefined;
	} {
		return {
			failureCount: this.#records.length,
			latestReason: this.#records[this.#records.length - 1]?.reason,
			lastAlertedReason: this.#lastAlertReason,
		};
	}

	/** Returns count of recent records for alert logging. */
	recentRecordCount(): number {
		return this.#records.length;
	}
}

/** Builds the single-line operator/user-facing notice for a pending bind hold. */
export async function describeBindHold(
	verdict: BrokerLivenessVerdict | undefined,
	detail: string,
	attempts: number,
	agentDir?: string,
): Promise<BindHoldDescription> {
	const failures = `${attempts} consecutive bind failures: ${detail}`;
	const exitRecord = agentDir ? await readBrokerExitRecord(agentDir) : undefined;
	const brokerExitReason = describeBrokerExit(exitRecord);
	const exitCause = isBrokerIndexLockBlocked(exitRecord) ? "broker index lock blocked; " : "";
	const exitDetails = brokerExitReason ? ` (${exitCause}broker exit: ${brokerExitReason})` : "";

	if (verdict?.state === "wedged") {
		const since = new Date(verdict.heartbeatAt).toISOString();
		const why =
			verdict.reason === "pid_dead"
				? `daemon pid ${verdict.pid} is dead`
				: `daemon pid ${verdict.pid} stopped heartbeating`;
		return {
			reason: "broker_wedged",
			notice: `[turn held] sdk unavailable / broker wedged since ${since} (${why}; ${failures})${exitDetails}. Retrying in the background.`,
			brokerExitReason,
		};
	}
	if (verdict?.state === "absent")
		return {
			reason: "broker_discovery_absent",
			notice: `[turn held] sdk unavailable / broker discovery absent (${failures})${exitDetails}. Retrying in the background.`,
			brokerExitReason,
		};
	return {
		reason: "sdk_unavailable",
		notice: `[turn held] sdk unavailable (broker daemon ${verdict ? "is live" : "liveness unknown"}; ${failures})${exitDetails}. Retrying in the background.`,
		brokerExitReason,
	};
}
