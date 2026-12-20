import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FILE_LOCK_CLOUD_SYNC_HINT, stripFileLockCloudSyncHint } from "../../config/file-lock";
import { BROKER_LOCK_REFUSAL_CODES, type BrokerLockRefusalCode } from "./lock-refusal";
import { processIncarnation } from "./process-incarnation";

export interface BrokerStartupFailureMarker {
	version: 2;
	reason: string;
	/** Validated manual lock cleanup command, stored separately when it cannot fit in `reason`. */
	cleanupCommand?: string;
	/**
	 * Exact lock-acquire target path for a `FileLockAcquireError`, stored separately so
	 * the 512-character `reason` bound does not erase the startup-fence identity.
	 */
	lockTargetPath?: string;
	/**
	 * Set when the bounded `reason` no longer begins with the cloud-sync hint but the
	 * original lock failure carried it. Restored ahead of the reason on readback.
	 */
	cloudSyncHint?: true;
	/**
	 * Set only when startup failed with a `BrokerLockRefusedError`. It carries the refusal
	 * when the typed startup-exit record could not be published.
	 */
	lockRefusalCode?: BrokerLockRefusalCode;
	exitCode: number | null;
	signal: string | null;
	writtenAt: number;
	/**
	 * pid of the exact broker process that wrote this marker. `ensureBroker`
	 * only trusts a marker whose pid matches the exact spawned child it just
	 * reaped -- a marker left behind by a stale or foreign broker process (for
	 * example a losing racer from a concurrent spawn, or a marker predating the
	 * pre-spawn clear) must never be misattributed to a different spawn's
	 * failure.
	 */
	pid: number;
	/** Kernel-derived identity for the exact process incarnation that wrote the marker. */
	incarnation: string;
	/**
	 * Nonce generated per spawn attempt to bind refusal records to this specific spawn.
	 * Prevents false attribution when a foreign broker with a colliding PID writes a
	 * marker in a shared agent directory.
	 */
	spawnAttemptNonce?: string;
}

const BROKER_STARTUP_FAILURE_FILE = "broker.startup-failure.json";
const MAX_BROKER_STARTUP_FAILURE_REASON = 512;
// Windows extended paths can be 32,767 UTF-16 code units and PowerShell quoting
// can double every apostrophe; this also comfortably covers POSIX PATH_MAX paths.
const MAX_BROKER_STARTUP_FAILURE_CLEANUP_COMMAND = 66_000;
const MAX_BROKER_STARTUP_FAILURE_LOCK_TARGET = 66_000;
const FILE_LOCK_CLEANUP_GUIDANCE =
	"; manual cleanup is appropriate only after independently verifying this exact directory still belongs to the dead owner and no successor has taken it: ";
const FILE_LOCK_OWNER_GUIDANCE =
	"; a live owner is never displaced — if this is an SDK broker (gjc sdk session list), it must finish or be stopped before retrying";
const COMPACT_FILE_LOCK_CLEANUP_GUIDANCE =
	"Manual cleanup is appropriate only after independently verifying this exact directory still belongs to the dead owner and no successor has taken it: ";

function decodeFileLockCleanupCommand(command: string): string | undefined {
	if (command.length === 0 || command.length > MAX_BROKER_STARTUP_FAILURE_CLEANUP_COMMAND) return undefined;
	const prefix = process.platform === "win32" ? "Remove-Item -LiteralPath '" : "rm -rf -- '";
	const suffix = process.platform === "win32" ? "' -Recurse -Force" : "'";
	if (!command.startsWith(prefix) || !command.endsWith(suffix)) return undefined;

	const encodedPath = command.slice(prefix.length, -suffix.length);
	const quoteEscape = process.platform === "win32" ? "''" : "'\\''";
	const decodedPath = encodedPath.replaceAll(quoteEscape, "'");
	if (!decodedPath || decodedPath.replaceAll("'", quoteEscape) !== encodedPath) return undefined;
	return decodedPath;
}

function validatedFileLockCleanupCommand(reason: string): string | undefined {
	let guidanceIndex = reason.indexOf(FILE_LOCK_CLEANUP_GUIDANCE);
	while (guidanceIndex >= 0) {
		const command = reason.slice(guidanceIndex + FILE_LOCK_CLEANUP_GUIDANCE.length);
		const lockPath = decodeFileLockCleanupCommand(command);
		if (lockPath) {
			const beforeCleanup = reason.slice(0, guidanceIndex);
			const lockPathSuffix = ` (${lockPath})`;
			const lockAndOwnerGuidance = `${lockPathSuffix}${FILE_LOCK_OWNER_GUIDANCE}`;
			const acquisition = stripFileLockCloudSyncHint(
				beforeCleanup.endsWith(lockAndOwnerGuidance)
					? beforeCleanup.slice(0, -lockAndOwnerGuidance.length)
					: beforeCleanup.endsWith(lockPathSuffix)
						? beforeCleanup.slice(0, -lockPathSuffix.length)
						: "",
			);
			if (/^Failed to acquire lock for [\s\S]+ after \d+ attempts: [\s\S]+$/.test(acquisition)) {
				return command;
			}
		}
		guidanceIndex = reason.indexOf(FILE_LOCK_CLEANUP_GUIDANCE, guidanceIndex + 1);
	}
	return undefined;
}

function boundedFailureDetails(reason: string): { reason: string; cleanupCommand?: string; cloudSyncHint?: true } {
	if (reason.length <= MAX_BROKER_STARTUP_FAILURE_REASON) return { reason };

	const cloudSyncHint = reason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT) ? true : undefined;
	const cleanupCommand = validatedFileLockCleanupCommand(reason);
	if (cleanupCommand) {
		const compactReason = `${COMPACT_FILE_LOCK_CLEANUP_GUIDANCE}${cleanupCommand}`;
		if (compactReason.length <= MAX_BROKER_STARTUP_FAILURE_REASON) {
			return { reason: compactReason, ...(cloudSyncHint ? { cloudSyncHint } : {}) };
		}
		return {
			reason: COMPACT_FILE_LOCK_CLEANUP_GUIDANCE,
			cleanupCommand,
			...(cloudSyncHint ? { cloudSyncHint } : {}),
		};
	}

	const boundedReason = reason.slice(0, MAX_BROKER_STARTUP_FAILURE_REASON);
	return {
		reason: boundedReason,
		...(cloudSyncHint && !boundedReason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT) ? { cloudSyncHint } : {}),
	};
}

export function brokerStartupFailurePath(agentDir: string): string {
	return path.join(agentDir, "sdk", BROKER_STARTUP_FAILURE_FILE);
}

/** Whether validated compact cleanup guidance targets the exact lock path. */
export function brokerStartupFailureCleanupTargetsLock(
	marker: BrokerStartupFailureMarker | undefined,
	lockPath: string,
): boolean {
	if (!marker) return false;
	if (marker.cleanupCommand !== undefined) {
		return (
			marker.reason === COMPACT_FILE_LOCK_CLEANUP_GUIDANCE &&
			decodeFileLockCleanupCommand(marker.cleanupCommand) === lockPath
		);
	}
	if (!marker.reason.startsWith(COMPACT_FILE_LOCK_CLEANUP_GUIDANCE)) return false;
	return decodeFileLockCleanupCommand(marker.reason.slice(COMPACT_FILE_LOCK_CLEANUP_GUIDANCE.length)) === lockPath;
}

export type BrokerStartupFailure = {
	reason: string;
	exitCode: number | null;
	signal: string | null;
	pid: number;
	incarnation?: string;
	lockRefusalCode?: BrokerLockRefusalCode;
	spawnAttemptNonce?: string;
	/** Exact lock-acquire target path for a `FileLockAcquireError`. */
	lockTargetPath?: string;
};

function boundedMarker(failure: BrokerStartupFailure, incarnation: string): BrokerStartupFailureMarker {
	const { reason, exitCode, signal, pid, lockRefusalCode, spawnAttemptNonce, lockTargetPath } = failure;
	return {
		version: 2,
		...boundedFailureDetails(reason),
		...(lockRefusalCode === undefined ? {} : { lockRefusalCode }),
		...(lockTargetPath !== undefined &&
		lockTargetPath.length > 0 &&
		lockTargetPath.length <= MAX_BROKER_STARTUP_FAILURE_LOCK_TARGET
			? { lockTargetPath }
			: {}),
		exitCode,
		signal,
		writtenAt: Date.now(),
		pid,
		incarnation,
		...(spawnAttemptNonce === undefined ? {} : { spawnAttemptNonce }),
	};
}

/**
 * Best-effort durable marker write; returns false on failure so callers can
 * report missing evidence without masking the exit itself. `pid` must be the
 * writing broker process's own pid (`process.pid`) so a later reader can bind
 * the marker to the exact spawned child it is attributing the failure to.
 */
export async function writeBrokerStartupFailureMarker(
	agentDir: string,
	failure: BrokerStartupFailure,
	signal?: AbortSignal,
): Promise<boolean> {
	let tempPath: string | undefined;
	try {
		if (signal?.aborted) return false;
		const incarnation = failure.incarnation ?? processIncarnation(failure.pid);
		if (!incarnation) return false;
		const markerPath = brokerStartupFailurePath(agentDir);
		const markerDirectory = path.dirname(markerPath);
		await fs.mkdir(markerDirectory, { recursive: true, mode: 0o700 });
		if (signal?.aborted) return false;

		tempPath = path.join(markerDirectory, `.${path.basename(markerPath)}.${process.pid}.${randomUUID()}.tmp`);
		await Bun.write(tempPath, JSON.stringify(boundedMarker(failure, incarnation)));
		if (signal?.aborted) return false;

		// There must be no async gap between the cancellation check and publication:
		// a timed-out caller cannot be followed by a late marker rename.
		renameSync(tempPath, markerPath);
		tempPath = undefined;
		return true;
	} catch {
		return false;
	} finally {
		if (tempPath) await fs.rm(tempPath, { force: true }).catch(() => undefined);
	}
}

/** Reads a bounded startup-failure marker; `undefined` when absent or malformed. */
export async function readBrokerStartupFailureMarker(
	agentDir: string,
): Promise<BrokerStartupFailureMarker | undefined> {
	try {
		const file = Bun.file(brokerStartupFailurePath(agentDir));
		if (!(await file.exists())) return undefined;
		const raw = await file.text();
		const value: unknown = JSON.parse(raw);
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		const marker = value as Partial<BrokerStartupFailureMarker>;
		if (
			marker.version !== 2 ||
			typeof marker.reason !== "string" ||
			marker.reason.length === 0 ||
			marker.reason.length > MAX_BROKER_STARTUP_FAILURE_REASON ||
			(marker.cleanupCommand !== undefined &&
				(typeof marker.cleanupCommand !== "string" ||
					marker.reason !== COMPACT_FILE_LOCK_CLEANUP_GUIDANCE ||
					decodeFileLockCleanupCommand(marker.cleanupCommand) === undefined)) ||
			(marker.cloudSyncHint !== undefined && marker.cloudSyncHint !== true) ||
			(marker.lockTargetPath !== undefined &&
				(typeof marker.lockTargetPath !== "string" ||
					marker.lockTargetPath.length === 0 ||
					marker.lockTargetPath.length > MAX_BROKER_STARTUP_FAILURE_LOCK_TARGET)) ||
			(marker.lockRefusalCode !== undefined && !BROKER_LOCK_REFUSAL_CODES.includes(marker.lockRefusalCode)) ||
			(marker.exitCode !== null && typeof marker.exitCode !== "number") ||
			(marker.signal !== null && typeof marker.signal !== "string") ||
			typeof marker.writtenAt !== "number" ||
			typeof marker.pid !== "number" ||
			!Number.isInteger(marker.pid) ||
			marker.pid <= 0 ||
			typeof marker.incarnation !== "string" ||
			marker.incarnation.length === 0 ||
			(marker.spawnAttemptNonce !== undefined && typeof marker.spawnAttemptNonce !== "string")
		)
			return undefined;
		return marker as BrokerStartupFailureMarker;
	} catch {
		return undefined;
	}
}

/** Best-effort marker removal; used at spawn so a stale marker never misattributes an older failure. */
export async function clearBrokerStartupFailureMarker(agentDir: string): Promise<void> {
	try {
		const file = Bun.file(brokerStartupFailurePath(agentDir));
		if (await file.exists()) await file.unlink();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			// Best-effort only.
		}
	}
}

/** Typed error returned when a detached broker exits before discovery. */
export class BrokerStartupError extends Error {
	readonly code = "broker_startup_failed";
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly reason: string;
	readonly stderrExcerpt?: string;
	/** The broker's trusted startup-exit record or marker says it refused an existing `broker.lock`. */
	readonly lockRefused: boolean;
	/** The specific reason why the lock was refused, when available. */
	readonly refusalCode?: BrokerLockRefusalCode;
	/**
	 * Detailed reason including lock paths and cleanup guidance, available only for local CLI output.
	 * API-facing responses should use `reason` instead, which is path-free.
	 */
	readonly detailedReason?: string;
	/**
	 * Full stderr excerpt for local CLI output. API-facing responses should not expose this.
	 * Only populated for lock refusal errors; otherwise stderrExcerpt is used.
	 */
	readonly detailedStderr?: string;

	constructor(fields: {
		exitCode: number | null;
		signal: string | null;
		reason: string;
		stderrExcerpt?: string;
		lockRefused?: boolean;
		refusalCode?: BrokerLockRefusalCode;
		detailedReason?: string;
		detailedStderr?: string;
	}) {
		const isLockRefusal = fields.lockRefused ?? fields.refusalCode !== undefined;
		// For lock refusal errors, don't include stderr in the API-facing error message
		const messageStderr = isLockRefusal ? undefined : fields.stderrExcerpt;
		super(
			`Detached SDK broker exited before discovery (code=${fields.exitCode}, signal=${fields.signal}): ${fields.reason}${messageStderr ? ` Broker stderr: ${messageStderr}` : ""}`,
		);
		this.name = "BrokerStartupError";
		this.exitCode = fields.exitCode;
		this.signal = fields.signal;
		this.reason = fields.reason;
		this.stderrExcerpt = fields.stderrExcerpt;
		this.lockRefused = isLockRefusal;
		this.refusalCode = fields.refusalCode;
		this.detailedReason = fields.detailedReason;
		this.detailedStderr = fields.detailedStderr;
	}
}
