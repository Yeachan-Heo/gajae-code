import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeExactFileIdentity, NativeExactUnlinkResult } from "@gajae-code/natives";
import { type InheritedLaunchBinding, isInheritedLaunchBinding } from "../inherited-context";
import { isCanonicalSessionId } from "../session-id";
import { isSpawnRelationV1, type SpawnRelationV1 } from "../subsession-relation";

let nativeLifecycleBindings: typeof import("@gajae-code/natives") | undefined;

function nativeLifecycle(): typeof import("@gajae-code/natives") {
	if (!nativeLifecycleBindings)
		nativeLifecycleBindings = require("@gajae-code/natives") as typeof import("@gajae-code/natives");
	return nativeLifecycleBindings;
}

import { $credentialEnv, getSessionsDir, logger, resolveEquivalentPath } from "@gajae-code/utils";
import { gjcChildInheritedEnv } from "@gajae-code/utils/shell-config";
import {
	loadAcceptedModelPresetRegistry,
	loadAcceptedModelPresetRegistryAsync,
} from "../../config/model-preset-registry";
import {
	isModelProfileError,
	type ModelProfileErrorDetails,
	validateModelProfileName,
} from "../../config/model-profile-contract";
import { mergeModelProfiles } from "../../config/model-profiles";
import { ModelsConfigFile } from "../../config/model-registry";
import {
	DependencyPreparationTimeoutError,
	ensureLaunchWorktreeCancellable,
	ensureReusableNodeModulesCancellable,
	type GjcLaunchWorktreePlan,
	planLaunchWorktree,
	reconcileInterruptedLaunchWorktree,
	recordClaimDependencyOutput,
	removeOwnedLaunchWorktree,
	WorktreePreparationTimeoutError,
} from "../../gjc-runtime/launch-worktree";
import { type LaunchWorktreeReservation, reserveLaunchWorktree } from "../../gjc-runtime/launch-worktree-reservation";
import { probeLinuxProcPidSync } from "../../gjc-runtime/linux-proc";
import {
	GJC_COORDINATOR_SESSION_BRANCH_ENV,
	GJC_COORDINATOR_SESSION_ID_ENV,
	GJC_COORDINATOR_SESSION_STATE_FILE_ENV,
	GJC_COORDINATOR_SIDECAR_KEY_ID_ENV,
	GJC_COORDINATOR_SIDECAR_SIGNATURE_REQUIRED_ENV,
	GJC_COORDINATOR_SIDECAR_SIGNING_KEY_ENV,
} from "../../gjc-runtime/session-state-sidecar";
import {
	ensureHostSessionStorageIdentity,
	hostSessionStorageBindingsMatch,
	hostStorageProbePath,
	isValidHostSessionStorageModuleSpecifier,
	isValidHostStorageProbeToken,
	loadHostSessionStorage,
	readHostSessionStorageIdentity,
	resolveConfiguredHostSessionStorageModule,
	resolveCurrentHostSessionStorageIdentity,
} from "../../session/host-session-storage";
import {
	artifactTreePayloadAbsent,
	type ManagedGcProtocolScopeInspector,
	managedGcProtocolScopeInspectorForScope,
	resolveManagedGcScopeForRead,
	taskArtifactOwnerStorageContextForScope,
} from "../../session/internal/managed-session-scope";
import { claimsUnder, resolveSessionOwnership, withScopedSessionClaim } from "../../session/internal/session-claim-set";
import { captureTaskArtifactOwnerDeletionEvidence } from "../../session/internal/task-artifact-owner-access";
import {
	hasSiblingTaskArtifactOwnerTranscript,
	taskArtifactOwnerLocatorFromTranscriptBytes,
} from "../../session/internal/task-artifact-owner-transcript";
import { CONFINE_LIFECYCLE_HOST_ERROR, SessionManager } from "../../session/session-manager";
import {
	probeSessionOwner,
	SessionHeldError,
	type SessionOwnerHolder,
	type SessionOwnerHolderSummary,
	sessionOwnerHolderPhrase,
	sessionOwnerHolderSummary,
} from "../../session/session-ownership";
import { liveSessionOwnershipModeFor, type SessionOwnershipMode } from "../../session/session-ownership-mode";
import {
	FileSessionStorage,
	type NativeDirectoryTreeSnapshot,
	type SessionArtifactsDeletionAuthority,
	SessionDeleteVerificationError,
	type SessionStorage,
	type SessionStorageFileIdentity,
	type VerifiedSessionDeleteResult,
	type VerifiedSessionDeleteTarget,
} from "../../session/session-storage";
import { parseFirstJsonlLine } from "../../session/session-transcript-header";
import type { SessionWorkLease } from "../../session/session-work-lease";
import type {
	TaskArtifactOwnerDeletionEvidence,
	TaskArtifactOwnerLocator,
	TaskArtifactOwnerRetirementOutcome,
	TaskArtifactOwnerStorageContext,
} from "../../session/task-artifact-owner-codec";
import {
	retireTaskArtifactOwner,
	verifyTaskArtifactOwnerPhysicalRetirement,
} from "../../session/task-artifact-owner-retirement";
import { spawnDetachedChild } from "../../utils/detached-spawn";
import type { SessionLifecycleMcpServer } from "../acp/mcp";
import { isTypedConnectionFailureCode, SdkClient, SdkClientError } from "../client/client";
import { BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD } from "../host/control/runtime-gate";
import { SESSION_PREPARED_EVENT } from "../host/host";
import {
	type LogicalSessionCandidate,
	listManagedSessionCandidates,
	type ManagedSessionScope,
	resolveManagedSessionScope,
} from "../session-directory";
import { MANAGED_ARTIFACT_MAX_FILE_BYTES, validateManagedArtifactTree } from "../session-readonly/inspection";
import { identityFor, type ManagedScope } from "../session-readonly/scope";
import type { SessionStorageSnapshot, SessionStorageStat } from "../session-readonly/storage";
import {
	lifecycleKnownSecrets,
	normalizeSdkStartupFailure,
	SDK_STARTUP_SESSION_HELD_CODE,
	type SdkStartupFailure,
	type SdkStartupRollbackResult,
	sanitizeSdkStartupMessage,
} from "../startup-capability";
import type { Broker, BrokerCleanupEvidence, BrokerCleanupIdentity, BrokerResponse } from "./broker";
import { endpointIncarnation, matchesIndexedEndpointFile, readEndpointFile } from "./endpoint-authority";
import { UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL } from "./launch-environment-provenance";
import { decodeLifecycleUtf8, parseLifecycleJson } from "./lifecycle-codec";
import type {
	LifecycleCleanupProof,
	LifecycleDurableEffectsReceipt,
	LifecycleEffectIntent,
	LifecycleStartupFailureReceipt,
	LifecycleWorktreeIntent,
} from "./lifecycle-ledger";
import {
	observeProcess,
	observeProcessIncarnation,
	type ProcessIncarnationCommandRunner,
	type ProcessIncarnationOptions,
	type ProcessObservation,
	parseDarwinProcessIncarnation,
	processIncarnation,
} from "./process-incarnation";
import { resolveSdkInternalSpawnCommand, type SdkInternalSpawnCommand } from "./runtime";
import {
	DEAD_HOST_HEARTBEAT_SILENCE_MS,
	type IndexedSession,
	isSessionAuthorityEligible,
	resolveSessionLocator,
	type SessionLocatorV2,
} from "./session-index";
import {
	cancellableSleep,
	DEFAULT_BROKER_PRESPAWN_PREPARATION_TIMEOUT_MS,
	DEFAULT_DEPENDENCY_PREPARATION_TIMEOUT_MS,
	DEFAULT_READINESS_TIMEOUT_MS,
	deriveLifecycleOuterDeadlines,
	isValidReadinessTimeoutMs,
	PREPARATION_TIMEOUT_INVALID_MESSAGE,
	READINESS_TIMEOUT_INVALID_MESSAGE,
	readPreparationTimeouts,
	startupQueueWaitMs,
} from "./startup-budget";
import {
	type BrokerTaskArtifactOwnerCleanupValidation,
	type BrokerTaskArtifactOwnerRetirementDisposition,
	decodeBrokerTaskArtifactOwnerCleanupFields,
	serializeBrokerTaskArtifactOwnerRetirementDisposition,
} from "./task-artifact-owner-validation";
import { worktreeOccupant } from "./worktree-occupancy";

export {
	type ProcessIncarnationCommandRunner,
	type ProcessIncarnationOptions,
	parseDarwinProcessIncarnation,
	processIncarnation,
};

const POLL_MS = 50;
const CLOSE_TIMEOUT_MS = 2_000;
/**
 * How long an owner that closes a session in place may take to let go of it, in one wait with no
 * escalation (it may stop a turn first). The budgets nest: an owner answers the close at once and
 * should let go within 5 s (the desktop Host: at most 3 s to stop a turn, 1 s to settle); the
 * Broker waits 7 s; the client's default request timeout is 10 s, which leaves 3 s for the
 * endpoint lookup, the close round trip and the answer.
 */
const OWNER_CLOSE_TIMEOUT_MS = 7_000;
const MAX_RECEIVED_AT_SKEW_MS = 5_000;
const MAX_LIFECYCLE_METADATA_BYTES = 4096;
const MAX_EFFECT_MARKER_LENGTH = 128;
const MAX_PROCESS_INCARNATION_LENGTH = 256;
const DEAD_LIFECYCLE_MARKER_EXPIRY_MS = 60 * 60 * 1000;
const READY_THEN_EXIT_MESSAGE = "became ready then exited before live admission";
/** Keep detached host stderr diagnostic-only and bounded on disk. */
const CHILD_STDERR_TAIL_BYTES = 512;
const LIFECYCLE_DIAGNOSTIC_MARKER = "[lifecycle-diagnostic-v1]";

type ChildStderrCapture = {
	tail(): string;
	exitCode(): number | null | undefined;
	signalCode(): NodeJS.Signals | null | undefined;
	flush(): Promise<void>;
	cleanup(): Promise<void>;
};

type ChildStderrSink = {
	path: string;
	drainer: ChildProcess;
	drainExited: Promise<void>;
	parentReleased: boolean;
};

const CHILD_STDERR_LOG_NAME = /^lifecycle-spawn\.[A-Za-z0-9-]+\.log$/u;
const CHILD_STDERR_ORPHAN_EXPIRY_MS = 60 * 60 * 1000;

/**
 * Detached hosts outlive the broker, so stderr must not use a broker-owned
 * pipe. A detached drainer owns the read side and writes only the bounded tail
 * to disk, keeping both the host and the artifact safe across broker restarts.
 */
function openChildStderrSink(agentDir: string): ChildStderrSink | undefined {
	// Bun on Windows cannot hand a pipe stream without an underlying fd to a
	// child's stdio ("Passing a stream.Readable without an underlying file
	// descriptor as stdio[2] is not yet implemented"), which would turn every
	// launch into spawn_failed. Windows keeps stdio ignored; the stage/child
	// diagnostics still apply, only the stderr tail reads as `none`.
	if (process.platform === "win32") return undefined;
	let logPath: string | undefined;
	try {
		const directory = path.join(agentDir, "sdk");
		fsSync.mkdirSync(directory, { recursive: true, mode: 0o700 });
		logPath = path.join(directory, `lifecycle-spawn.${randomUUID()}.log`);
		const logDescriptor = fsSync.openSync(logPath, "w", 0o600);
		fsSync.closeSync(logDescriptor);
		const command = resolveSdkInternalSpawnCommand("stderr-drain-internal");
		const drainer = spawn(
			command.file,
			[...command.args, "--path", logPath, "--max-bytes", String(CHILD_STDERR_TAIL_BYTES)],
			{
				...(command.cwd === undefined ? {} : { cwd: command.cwd }),
				detached: true,
				stdio: ["pipe", "ignore", "ignore"],
				env: command.env,
			},
		);
		if (!drainer.stdin) throw new Error("lifecycle stderr drainer has no stdin");
		const drainExit = Promise.withResolvers<void>();
		const resolveDrainExit = (): void => drainExit.resolve();
		drainer.once("exit", resolveDrainExit);
		drainer.once("error", resolveDrainExit);
		drainer.unref();
		void reapOrphanedChildStderrLogs(agentDir).catch(() => undefined);
		return { path: logPath, drainer, drainExited: drainExit.promise, parentReleased: false };
	} catch {
		if (logPath) {
			try {
				fsSync.unlinkSync(logPath);
			} catch {}
		}
		return undefined;
	}
}

function closeChildStderrSink(sink: ChildStderrSink | undefined): void {
	if (!sink || sink.parentReleased) return;
	sink.parentReleased = true;
	// `end()` closes only the broker's duplicate write end after the child has
	// inherited its own descriptor. `destroy()` can close the shared descriptor
	// before a fast child starts writing under Bun's stream implementation.
	sink.drainer.stdin?.end();
}

async function abortChildStderrSink(sink: ChildStderrSink | undefined): Promise<void> {
	if (!sink) return;
	closeChildStderrSink(sink);
	if (sink.drainer.exitCode === null) sink.drainer.kill();
	await Promise.race([sink.drainExited, Bun.sleep(100)]);
	await fs.unlink(sink.path).catch(() => undefined);
}

function readChildStderrTail(logPath: string): string {
	let descriptor: number | undefined;
	try {
		descriptor = fsSync.openSync(logPath, fsSync.constants.O_RDONLY);
		const stat = fsSync.fstatSync(descriptor);
		if (!stat.isFile() || stat.size <= 0) return "";
		const length = Math.min(CHILD_STDERR_TAIL_BYTES, stat.size);
		const buffer = Buffer.alloc(length);
		fsSync.readSync(descriptor, buffer, 0, length, stat.size - length);
		return buffer.toString("utf8");
	} catch {
		return "";
	} finally {
		if (descriptor !== undefined) {
			try {
				fsSync.closeSync(descriptor);
			} catch {
				// Best effort diagnostic read.
			}
		}
	}
}

function captureChildStderr(child: ChildProcess, sink: ChildStderrSink | undefined): ChildStderrCapture {
	let observedExitCode: number | null | undefined;
	let observedSignalCode: NodeJS.Signals | null | undefined;
	child.once("exit", (code, signal) => {
		observedExitCode = code;
		observedSignalCode = signal;
	});
	return {
		tail: () => (sink ? readChildStderrTail(sink.path) : ""),
		exitCode: () => observedExitCode,
		signalCode: () => observedSignalCode,
		flush: async () => {
			if (
				child.exitCode === null &&
				child.signalCode === null &&
				observedExitCode === undefined &&
				observedSignalCode === undefined
			)
				return;
			if (sink) await Promise.race([sink.drainExited, Bun.sleep(250)]);
		},
		cleanup: async () => {
			if (!sink) return;
			closeChildStderrSink(sink);
			// The drainer writes through a descriptor it already holds, so unlinking
			// here retires the artifact for successful and failed launches alike: any
			// later host output lands on an unlinked inode and dies with the drainer.
			await fs.unlink(sink.path).catch(() => undefined);
		},
	};
}

/** Remove lifecycle stderr artifacts abandoned by a broker or detached host crash. */
export async function reapOrphanedChildStderrLogs(
	agentDir: string,
	limit = BROKER_DEAD_REGISTRATION_SWEEP_LIMIT,
): Promise<number> {
	let directory: fsSync.Dir;
	try {
		directory = await fs.opendir(path.join(agentDir, "sdk"));
	} catch {
		return 0;
	}
	const cutoff = Date.now() - CHILD_STDERR_ORPHAN_EXPIRY_MS;
	let inspected = 0;
	let reaped = 0;
	for await (const entry of directory) {
		if (inspected >= Math.max(0, limit)) break;
		inspected += 1;
		if (!entry.isFile() || !CHILD_STDERR_LOG_NAME.test(entry.name)) continue;
		try {
			const target = path.join(agentDir, "sdk", entry.name);
			const stat = await fs.stat(target);
			if (stat.mtimeMs >= cutoff) continue;
			await fs.unlink(target);
			reaped += 1;
		} catch {
			// A concurrent drainer or another broker may own the artifact.
		}
	}
	return reaped;
}

async function settleChildExitObservation(child: ChildProcess, stderr?: ChildStderrCapture): Promise<void> {
	const exitCode = stderr?.exitCode();
	const signalCode = stderr?.signalCode();
	if (
		child.exitCode !== null ||
		child.signalCode !== null ||
		(exitCode !== null && exitCode !== undefined) ||
		(signalCode !== null && signalCode !== undefined)
	)
		return;
	const exited = Promise.withResolvers<void>();
	child.once("exit", () => exited.resolve());
	await Promise.race([exited.promise, Bun.sleep(100)]);
}

type ChildLifecycleStatus = {
	state: "alive" | "exited" | "uncertain";
	pid?: number;
	exitCode: number | null;
	signalCode: NodeJS.Signals | null;
};

function childLifecycleStatus(
	broker: Broker,
	child: ChildProcess,
	authority: EffectMarker | undefined,
	stderrCapture?: ChildStderrCapture,
): ChildLifecycleStatus {
	const exitCode = child.exitCode ?? stderrCapture?.exitCode() ?? null;
	const signalCode = child.signalCode ?? stderrCapture?.signalCode() ?? null;
	if (exitCode !== null || signalCode !== null)
		return { state: "exited", ...(child.pid === undefined ? {} : { pid: child.pid }), exitCode, signalCode };
	if (authority) {
		const observation = observeProcess(authority.pid, authority.incarnation, value =>
			processIncarnationForBroker(broker, value),
		);
		return {
			state: observation,
			pid: authority.pid,
			exitCode,
			signalCode,
		};
	}
	return {
		state: "uncertain",
		...(child.pid === undefined ? {} : { pid: child.pid }),
		exitCode,
		signalCode,
	};
}

/**
 * The drainer keeps only the last `CHILD_STDERR_TAIL_BYTES`, so a credential
 * that straddles the cutoff (or exceeds the tail) survives as a bare suffix that
 * `sanitizeSdkStartupMessage` can no longer match exactly. Any tail prefix that
 * is a suffix of a known secret is therefore redacted before sanitization.
 */
function redactTruncatedSecretPrefix(tail: string, knownSecrets: Iterable<unknown>): string {
	if (!tail) return tail;
	const leadingReplacement = tail.startsWith("\uFFFD") ? 1 : 0;
	const body = tail.slice(leadingReplacement);
	// A one- or two-character overlap is as likely to be coincidence as a cut
	// credential and reveals nothing usable; keep the diagnostic readable there.
	const minimumOverlap = 3;
	let longestMatch = 0;
	for (const secret of knownSecrets) {
		if (typeof secret !== "string" || secret.length < minimumOverlap) continue;
		const max = Math.min(secret.length, body.length);
		for (let length = max; length > Math.max(longestMatch, minimumOverlap - 1); length--) {
			if (body.startsWith(secret.slice(secret.length - length))) {
				longestMatch = length;
				break;
			}
		}
	}
	return longestMatch === 0 ? tail : `[redacted-secret]${body.slice(longestMatch)}`;
}

function lifecycleChildDiagnostic(
	stage: string,
	waitingFor: string,
	status: ChildLifecycleStatus,
	stderr: ChildStderrCapture | undefined,
	cause?: string,
	knownSecrets: Iterable<unknown> = lifecycleKnownSecrets(),
): string {
	const parts = [LIFECYCLE_DIAGNOSTIC_MARKER, `stage=${stage}`, `waiting_for=${waitingFor}`, `child=${status.state}`];
	if (status.pid !== undefined) parts.push(`pid=${status.pid}`);
	if (status.state === "exited") {
		parts.push(`exit=${status.exitCode ?? "null"}`, `signal=${status.signalCode ?? "none"}`);
	} else {
		parts.push("exit=not_observed", "signal=not_observed");
	}
	const rawStderr = redactTruncatedSecretPrefix(stderr?.tail() ?? "", knownSecrets).trim();
	if (rawStderr) parts.push(`stderr=${JSON.stringify(sanitizeSdkStartupMessage(rawStderr, knownSecrets))}`);
	else parts.push("stderr=none");
	if (cause) parts.push(`cause=${sanitizeSdkStartupMessage(cause, knownSecrets)}`);
	return parts.join(" ");
}

function validateLifecycleExecutable(file: string): void {
	// Bun's Node-compatible spawn can emit an ENOENT error before the returned
	// ChildProcess has an opportunity to receive an `error` listener. Validate
	// absolute launch paths first so a missing or non-executable runtime becomes a
	// normal broker response instead of an uncaught broker exception. Bare names
	// still resolve through PATH at spawn time.
	if (!path.isAbsolute(file)) return;
	const stat = fsSync.statSync(file);
	if (!stat.isFile()) throw new Error(`Lifecycle runtime executable is not a regular file: ${file}`);
	fsSync.accessSync(file, fsSync.constants.X_OK);
}

function lifecycleChildExitDiagnostic(child?: ChildProcess): string | undefined {
	if (!child) return undefined;
	const parts: string[] = [];
	if (child.exitCode !== null && child.exitCode !== 0) parts.push(`exit=${child.exitCode}`);
	if (child.signalCode) parts.push(`signal=${child.signalCode}`);
	return parts.length > 0 ? parts.join(", ") : undefined;
}

export function lifecycleFailureMessage(message: string, child?: ChildProcess): string {
	const details = [lifecycleChildExitDiagnostic(child)].filter((value): value is string => value !== undefined);
	return details.length > 0 ? `${message} (${details.join("; ")})` : message;
}

function readyThenExitedResponse(id: string, child?: ChildProcess): BrokerResponse {
	const parts = [`Session ${id} ${READY_THEN_EXIT_MESSAGE}.`];
	const diagnostic = lifecycleFailureMessage("", child).trim();
	if (diagnostic) parts.push(diagnostic);
	return fail("ready_then_exited", parts.join(" "));
}

const STARTUP_CLEANUP_UNCERTAIN_MESSAGE =
	"Lifecycle startup cleanup could not be proven; retained artifacts require reconciliation.";

export function terminalUncertainStartupMessage(response: BrokerResponse): string {
	if (response.ok) return STARTUP_CLEANUP_UNCERTAIN_MESSAGE;
	// Ordinary spawn errors may contain executable paths; keep the historical
	// path-free fallback for those. Lifecycle diagnostics are deliberately
	// recognizable and already bounded/redacted, so preserve their stage/cause
	// fields even when cleanup proof is the part that failed.
	const original = response.error.message.includes(LIFECYCLE_DIAGNOSTIC_MARKER)
		? sanitizeSdkStartupMessage(response.error.message)
		: "SDK internal process could not be started.";
	logger.warn("sdk broker retained a sanitized launch failure after uncertain startup cleanup", {
		message: original,
	});
	return `${STARTUP_CLEANUP_UNCERTAIN_MESSAGE} Original launch failure: ${original}`;
}

export async function waitForChildSpawn(
	spawned: Pick<ChildProcess, "off" | "on" | "once" | "pid">,
	onPostSpawnError: (error: Error) => void = error =>
		logger.warn("sdk session child emitted an error after successful spawn", {
			message: sanitizeSdkStartupMessage(error),
		}),
): Promise<void> {
	// Bun may publish the `spawn` event synchronously for native executables.
	// A populated PID is already the same ownership fact the event conveys, so
	// do not wait forever for an event that was emitted before this listener ran.
	if (spawned.pid !== undefined) {
		spawned.on("error", onPostSpawnError);
		return;
	}
	const spawnOutcome = Promise.withResolvers<void>();
	const onSpawn = () => {
		spawned.off("error", onError);
		spawned.on("error", onPostSpawnError);
		spawnOutcome.resolve();
	};
	const onError = (error: Error) => {
		spawned.off("spawn", onSpawn);
		spawnOutcome.reject(error);
	};
	spawned.once("spawn", onSpawn);
	spawned.once("error", onError);
	await spawnOutcome.promise;
}

export interface LifecycleDeadlines {
	receivedAt: number;
	requestedReadinessTimeoutMs: number;
	semanticReadyDeadlineAt: number;
	terminationStartDeadlineAt: number;
	lifecycleCleanupDeadlineAt: number;
}

export function deriveLifecycleDeadlines(receivedAt: number, requestedReadinessTimeoutMs: number): LifecycleDeadlines {
	if (!Number.isSafeInteger(receivedAt) || !isValidReadinessTimeoutMs(requestedReadinessTimeoutMs))
		throw new Error("Lifecycle timing values must be safe integers in the approved readiness range.");
	const phaseWindowMs = Math.min(1_000, Math.max(500, Math.floor(requestedReadinessTimeoutMs / 4)));
	const lifecycleCleanupDeadlineAt = receivedAt + requestedReadinessTimeoutMs;
	const semanticReadyDeadlineAt = lifecycleCleanupDeadlineAt - phaseWindowMs * 2;
	const terminationStartDeadlineAt = lifecycleCleanupDeadlineAt - phaseWindowMs;
	if (
		!Number.isSafeInteger(phaseWindowMs) ||
		!Number.isSafeInteger(lifecycleCleanupDeadlineAt) ||
		!Number.isSafeInteger(semanticReadyDeadlineAt) ||
		!Number.isSafeInteger(terminationStartDeadlineAt)
	)
		throw new Error("Lifecycle timing values overflow the safe integer range.");
	return {
		receivedAt,
		requestedReadinessTimeoutMs,
		semanticReadyDeadlineAt,
		terminationStartDeadlineAt,
		lifecycleCleanupDeadlineAt,
	};
}

export interface LifecycleTiming {
	now(): number;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const defaultLifecycleTiming: LifecycleTiming = { now: Date.now, sleep: cancellableSleep };
const lifecycleTimingsForTest = new WeakMap<Broker, LifecycleTiming>();
type LifecycleCommand = SdkInternalSpawnCommand | { file: string; args: string[] };
type LifecycleCommandResolver = () => LifecycleCommand;
const lifecycleCommandResolversForTest = new WeakMap<Broker, LifecycleCommandResolver>();
const lifecycleCleanupHooksForTest = new WeakMap<Broker, () => void>();
const startupAdmittedInputs = new WeakSet<Input>();
const startupBrokerDerivedAdmissions = new WeakMap<Input, { admittedAt: number; preSpawnDeadlineAt: number }>();
const startupLaunchInputs = new WeakMap<Input, SessionLaunch>();
type EnsureLaunchWorktreeForTest = (
	plan: GjcLaunchWorktreePlan,
	opts: { signal: AbortSignal; deadlineAt: number },
) => Promise<SessionLifecycleWorktreeReceipt & { createdBranch: boolean }>;
type EnsureReusableNodeModulesForTest = (
	sourceRoot: string,
	worktreePath: string,
	opts: { signal: AbortSignal; deadlineAt: number },
) => Promise<"symlink" | "present" | "missing">;
let ensureLaunchWorktreeForTest: EnsureLaunchWorktreeForTest | undefined;
let ensureReusableNodeModulesForTest: EnsureReusableNodeModulesForTest | undefined;

/** Test-only hook for simulating a crash immediately after one exact lifecycle detach. */
export function setLifecycleCleanupHookForTest(broker: Broker, hook: (() => void) | undefined): void {
	if (hook) lifecycleCleanupHooksForTest.set(broker, hook);
	else lifecycleCleanupHooksForTest.delete(broker);
}

export function setLifecycleCommandResolverForTest(
	broker: Broker,
	resolver: LifecycleCommandResolver | undefined,
): void {
	if (resolver) lifecycleCommandResolversForTest.set(broker, resolver);
	else lifecycleCommandResolversForTest.delete(broker);
}

export function setLifecycleTimingForTest(broker: Broker, timing: LifecycleTiming | undefined): void {
	if (timing) lifecycleTimingsForTest.set(broker, timing);
	else lifecycleTimingsForTest.delete(broker);
}
export function setEnsureLaunchWorktreeForTest(
	_broker: Broker | undefined,
	fn?: EnsureLaunchWorktreeForTest | undefined,
): void {
	ensureLaunchWorktreeForTest = typeof _broker === "function" ? (_broker as EnsureLaunchWorktreeForTest) : fn;
}

export function setEnsureReusableNodeModulesForTest(
	_broker: Broker | undefined,
	fn?: EnsureReusableNodeModulesForTest | undefined,
): void {
	ensureReusableNodeModulesForTest =
		typeof _broker === "function" ? (_broker as EnsureReusableNodeModulesForTest) : fn;
}

let lifecycleHostPlatformForTest: NodeJS.Platform | undefined;

/** Deterministic platform seam for host-platform lifecycle behavior. */
export function setLifecycleHostPlatformForTest(platform: NodeJS.Platform | undefined): void {
	lifecycleHostPlatformForTest = platform;
}

function lifecycleHostPlatform(): NodeJS.Platform {
	return lifecycleHostPlatformForTest ?? process.platform;
}

function readyThenExitToleranceEnabled(): boolean {
	return lifecycleHostPlatform() === "win32";
}

export function readyThenExitToleranceEnabledForTest(): boolean {
	return readyThenExitToleranceEnabled();
}

function lifecycleTiming(broker: Broker): LifecycleTiming {
	return lifecycleTimingsForTest.get(broker) ?? defaultLifecycleTiming;
}

type LifecycleProofBudget = {
	timing: LifecycleTiming;
	deadlineAt: number;
};

function lifecycleProofWithinDeadline(budget: LifecycleProofBudget | undefined): boolean {
	return budget === undefined || budget.timing.now() < budget.deadlineAt;
}

export function hasValidLifecycleDeadlines(value: LifecycleDeadlines, now = Date.now()): boolean {
	const {
		receivedAt,
		requestedReadinessTimeoutMs,
		semanticReadyDeadlineAt,
		terminationStartDeadlineAt,
		lifecycleCleanupDeadlineAt,
	} = value;
	if (
		!Number.isSafeInteger(receivedAt) ||
		!Number.isSafeInteger(requestedReadinessTimeoutMs) ||
		!Number.isSafeInteger(semanticReadyDeadlineAt) ||
		!Number.isSafeInteger(terminationStartDeadlineAt) ||
		!Number.isSafeInteger(lifecycleCleanupDeadlineAt) ||
		!Number.isSafeInteger(now) ||
		(receivedAt > now && receivedAt - now > MAX_RECEIVED_AT_SKEW_MS)
	)
		return false;
	try {
		const expected = deriveLifecycleDeadlines(receivedAt, requestedReadinessTimeoutMs);
		return (
			semanticReadyDeadlineAt === expected.semanticReadyDeadlineAt &&
			terminationStartDeadlineAt === expected.terminationStartDeadlineAt &&
			lifecycleCleanupDeadlineAt === expected.lifecycleCleanupDeadlineAt
		);
	} catch {
		return false;
	}
}
type Input = Record<string, unknown>;
// The admitted launch deadline must survive the response phase: executeLifecycle
// receives the caller's original input after startup admission has expanded it.
type LifecycleEffectIntentWithDeadline = LifecycleEffectIntent & {
	lifecycleCleanupDeadlineAt?: number;
	admissionCleanupDeadlineAt?: number;
};
const defaultStateRoot = (cwd: string) => path.join(path.resolve(cwd), ".gjc", "state");
const hasDefaultStateRoot = (cwd: string, root: string) => path.resolve(root) === defaultStateRoot(cwd);

export interface SessionLifecycleWorktreeTarget {
	enabled: true;
	name?: string;
}

export interface SessionLifecycleWorktreeReceipt {
	enabled: true;
	cwd: string;
	created: boolean;
	reused: boolean;
	createdBranch: boolean;
	branch?: string;
}

export interface SessionLifecycleTranscriptIdentity {
	dev: string;
	ino: string;
	size: number;
	mtimeMs: number;
	mtimeNs: string;
	sha256: string;
}

/**
 * When a lifecycle-managed session publishes its replayable readiness signal.
 *
 * `immediate` is the stock contract. `deferred` prepares the session instead:
 * the child publishes a distinct prepared signal, keeps `session_ready`
 * withheld, and stays unusable for input until it is explicitly activated. It
 * is broker-issued and session-scoped precisely so a prepared session can never
 * be produced by an inherited process-global flag.
 */
export type SessionLifecycleReadiness = "immediate" | "deferred";
export interface SessionLifecycleLaunchRequestBase {
	/** Private binding and pre-discovery policy only; no credentials or tool list. */
	inheritedContext?: InheritedLaunchBinding;
	operation: "session.create" | "session.fork" | "session.resume";
	sessionId: string;
	cwd: string;
	stateRoot: string;
	sourceSessionId?: string;
	sourceSessionPath?: string;
	sourceSessionIdentity?: SessionLifecycleTranscriptIdentity;
	sourceEntryId?: string | null;
	sourceCwd?: string;
	sessionPath?: string;
	sessionIdentity?: SessionLifecycleTranscriptIdentity;
	/** Broker-authorized temporary creation intent; never inferred by the host. */
	ephemeral?: boolean;
	/** Broker-issued effect marker which the child echoes only after host readiness. */
	effectMarker?: string;
	/**
	 * Explicit `provider/model` pin with `gjc --model` grammar (#4707). The
	 * coordinator resolves it before the broker; the session host applies it
	 * exactly like a CLI `--model` selection, so it wins over `modelPreset`
	 * (mirroring CLI precedence where an explicit `--model` overrides
	 * activated profiles).
	 */
	modelId?: string;
	modelPreset?: string;
	/** Broker-verified host session storage module carried across the host launch boundary. */
	hostSessionStorageModule?: string;
	/** Broker-issued probe token the host must find in its own configured store. */
	hostStorageProbeToken?: string;
	mcpServers?: SessionLifecycleMcpServer[];
	worktree?: SessionLifecycleWorktreeTarget;
	/** Durable hosted-child provenance, written into the fresh child header. */
	spawnProvenance?: SpawnRelationV1;
	/** Absent means the stock immediate contract; `deferred` prepares the session. */
	readiness?: SessionLifecycleReadiness;
	/** Trusted parent-owner enrollment provenance named by the broker launch request. */
	parentSurface?: "acp";
	receivedAt: number;
	requestedReadinessTimeoutMs: number;
	semanticReadyDeadlineAt: number;
	terminationStartDeadlineAt: number;
	lifecycleCleanupDeadlineAt: number;
	coordinatorSessionId?: string;
	coordinatorSessionBranch?: string;
}

export type SessionLifecycleLaunchRequest = SessionLifecycleLaunchRequestBase &
	(
		| {
				coordinatorStateDir?: undefined;
				coordinatorSidecarSigningKey?: undefined;
				coordinatorSidecarKeyId?: undefined;
		  }
		| {
				/** Coordinator namespace dir; broker computes the state file path from launch.id. */
				coordinatorStateDir: string;
				/** Public Coordinator signing authority metadata. */
				coordinatorSidecarKeyId: string;
				coordinatorSidecarSigningKey?: undefined;
		  }
	);

function hasValidCoordinatorSidecarTarget(stateDir: unknown, keyId?: unknown): boolean {
	if (stateDir === undefined && keyId === undefined) return true;
	return (
		typeof stateDir === "string" &&
		stateDir.length > 0 &&
		typeof keyId === "string" &&
		/^[a-f0-9]{64}$/.test(keyId) &&
		stateDir.length <= 4096
	);
}

function hasValidCoordinatorSidecarLaunchTarget(stateDir: unknown, signingKey: unknown, keyId?: unknown): boolean {
	if (stateDir === undefined && signingKey === undefined && keyId === undefined) return true;
	return (
		typeof stateDir === "string" &&
		stateDir.length > 0 &&
		typeof signingKey === "string" &&
		signingKey.length > 0 &&
		typeof keyId === "string" &&
		/^[a-f0-9]{64}$/.test(keyId) &&
		stateDir.length <= 4096
	);
}

function isSessionLifecycleTranscriptIdentity(value: unknown): value is SessionLifecycleTranscriptIdentity {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const identity = value as Record<string, unknown>;
	return (
		typeof identity.dev === "string" &&
		/^\d+$/.test(identity.dev) &&
		typeof identity.ino === "string" &&
		/^\d+$/.test(identity.ino) &&
		typeof identity.size === "number" &&
		Number.isSafeInteger(identity.size) &&
		identity.size >= 0 &&
		typeof identity.mtimeMs === "number" &&
		Number.isFinite(identity.mtimeMs) &&
		identity.mtimeMs >= 0 &&
		typeof identity.mtimeNs === "string" &&
		/^\d+$/.test(identity.mtimeNs) &&
		typeof identity.sha256 === "string" &&
		/^[a-f0-9]{64}$/.test(identity.sha256)
	);
}

function isValidSourceEntryId(value: unknown): value is string | null | undefined {
	return (
		value === undefined ||
		value === null ||
		(typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value))
	);
}

function hasValidTranscriptAuthority(path: unknown, identity: unknown): path is string {
	return typeof path === "string" && path.length > 0 && isSessionLifecycleTranscriptIdentity(identity);
}

function isSessionLifecycleMcpServer(value: unknown): value is SessionLifecycleMcpServer {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const server = value as Record<string, unknown>;
	if (server.type === "http" || server.type === "sse") {
		if (
			!Object.keys(server).every(key => key === "type" || key === "name" || key === "url" || key === "headers") ||
			typeof server.name !== "string" ||
			!/^[A-Za-z0-9_.-]{1,100}$/.test(server.name) ||
			typeof server.url !== "string" ||
			server.url.length > 8_192
		)
			return false;
		try {
			const url = new URL(server.url);
			if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		} catch {
			return false;
		}
		if (server.headers === undefined) return true;
		if (typeof server.headers !== "object" || server.headers === null || Array.isArray(server.headers)) return false;
		const headers = server.headers as Record<string, unknown>;
		return (
			Object.keys(headers).length <= 100 &&
			Object.entries(headers).every(
				([name, headerValue]) =>
					name.length > 0 &&
					name.length <= 256 &&
					!name.includes("\r") &&
					!name.includes("\n") &&
					typeof headerValue === "string" &&
					headerValue.length <= 8_192 &&
					!headerValue.includes("\r") &&
					!headerValue.includes("\n"),
			)
		);
	}
	const env = server.env;
	return (
		Object.keys(server).every(
			key => key === "type" || key === "name" || key === "command" || key === "args" || key === "env",
		) &&
		(server.type === undefined || server.type === "stdio") &&
		typeof server.name === "string" &&
		/^[A-Za-z0-9_.-]{1,100}$/.test(server.name) &&
		typeof server.command === "string" &&
		server.command.length <= 4_096 &&
		path.isAbsolute(server.command) &&
		Array.isArray(server.args) &&
		server.args.length <= 100 &&
		server.args.every(argument => typeof argument === "string" && argument.length <= 8_192) &&
		(env === undefined ||
			(typeof env === "object" &&
				env !== null &&
				!Array.isArray(env) &&
				Object.keys(env).length <= 100 &&
				Object.entries(env).every(
					([name, envValue]) =>
						/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof envValue === "string" && envValue.length <= 32_768,
				)))
	);
}

function isSessionLifecycleMcpServers(value: unknown): value is SessionLifecycleMcpServer[] {
	return (
		Array.isArray(value) &&
		value.length <= 64 &&
		value.every(isSessionLifecycleMcpServer) &&
		new Set(value.map(server => server.name)).size === value.length
	);
}

export function readSessionLifecycleLaunchRequest(
	value: string | undefined,
	now = Date.now(),
): SessionLifecycleLaunchRequest {
	if (!value) throw new Error("GJC_SDK_LIFECYCLE_REQUEST is required.");
	const parsed: unknown = JSON.parse(value);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new Error("GJC_SDK_LIFECYCLE_REQUEST is invalid.");
	if ("body" in parsed && parsed.body !== undefined)
		throw new Error("Lifecycle launch body is unsupported; use session.revise for prompt edits.");
	const request = parsed as Partial<SessionLifecycleLaunchRequest>;
	if (
		request.inheritedContext !== undefined &&
		(!isInheritedLaunchBinding(request.inheritedContext) ||
			request.inheritedContext.childId !== request.sessionId ||
			request.operation !== "session.create" ||
			typeof request.modelId !== "string")
	)
		throw new Error("Lifecycle inherited context binding is invalid.");
	if (
		(request.operation !== "session.create" &&
			request.operation !== "session.fork" &&
			request.operation !== "session.resume") ||
		typeof request.sessionId !== "string" ||
		!isCanonicalSessionId(request.sessionId) ||
		typeof request.cwd !== "string" ||
		!request.cwd ||
		typeof request.stateRoot !== "string" ||
		!request.stateRoot ||
		!hasDefaultStateRoot(request.cwd, request.stateRoot) ||
		(request.sourceSessionId !== undefined &&
			(typeof request.sourceSessionId !== "string" || !isCanonicalSessionId(request.sourceSessionId))) ||
		(request.sourceSessionPath !== undefined &&
			!hasValidTranscriptAuthority(request.sourceSessionPath, request.sourceSessionIdentity)) ||
		(request.sourceSessionIdentity !== undefined &&
			!isSessionLifecycleTranscriptIdentity(request.sourceSessionIdentity)) ||
		!isValidSourceEntryId(request.sourceEntryId) ||
		(request.sourceEntryId !== undefined && request.operation !== "session.fork") ||
		(request.sourceCwd !== undefined && (typeof request.sourceCwd !== "string" || !request.sourceCwd)) ||
		(request.sessionPath !== undefined &&
			!hasValidTranscriptAuthority(request.sessionPath, request.sessionIdentity)) ||
		(request.sessionIdentity !== undefined && !isSessionLifecycleTranscriptIdentity(request.sessionIdentity)) ||
		(request.effectMarker !== undefined &&
			(typeof request.effectMarker !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(request.effectMarker))) ||
		(request.modelId !== undefined && (typeof request.modelId !== "string" || !request.modelId.trim())) ||
		(request.modelPreset !== undefined && (typeof request.modelPreset !== "string" || !request.modelPreset)) ||
		(request.hostSessionStorageModule !== undefined &&
			!isValidHostSessionStorageModuleSpecifier(request.hostSessionStorageModule)) ||
		(request.hostStorageProbeToken !== undefined &&
			(!isValidHostStorageProbeToken(request.hostStorageProbeToken) ||
				request.hostSessionStorageModule === undefined)) ||
		(request.mcpServers !== undefined && !isSessionLifecycleMcpServers(request.mcpServers)) ||
		!hasValidLifecycleDeadlines(
			{
				receivedAt: request.receivedAt as number,
				requestedReadinessTimeoutMs: request.requestedReadinessTimeoutMs as number,
				semanticReadyDeadlineAt: request.semanticReadyDeadlineAt as number,
				terminationStartDeadlineAt: request.terminationStartDeadlineAt as number,
				lifecycleCleanupDeadlineAt: request.lifecycleCleanupDeadlineAt as number,
			},
			now,
		) ||
		(request.worktree !== undefined && !isLifecycleWorktreeTarget(request.worktree)) ||
		(request.readiness !== undefined && request.readiness !== "immediate" && request.readiness !== "deferred") ||
		(request.readiness === "deferred" && request.operation !== "session.create") ||
		(request.parentSurface !== undefined && request.parentSurface !== "acp") ||
		(request.ephemeral !== undefined && typeof request.ephemeral !== "boolean") ||
		(request.operation === "session.resume" &&
			!hasValidTranscriptAuthority(request.sessionPath, request.sessionIdentity)) ||
		(request.operation === "session.fork" &&
			(!hasValidTranscriptAuthority(request.sourceSessionPath, request.sourceSessionIdentity) ||
				request.sourceSessionId === undefined)) ||
		request.coordinatorSidecarSigningKey !== undefined ||
		!hasValidCoordinatorSidecarTarget(request.coordinatorStateDir, request.coordinatorSidecarKeyId) ||
		(request.coordinatorSessionId !== undefined &&
			(typeof request.coordinatorSessionId !== "string" ||
				!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(request.coordinatorSessionId))) ||
		(request.coordinatorSessionBranch !== undefined &&
			(typeof request.coordinatorSessionBranch !== "string" || request.coordinatorSessionBranch.length > 512)) ||
		(request.spawnProvenance !== undefined &&
			(request.operation !== "session.create" || !isSpawnRelationV1(request.spawnProvenance)))
	)
		throw new Error("GJC_SDK_LIFECYCLE_REQUEST is invalid.");
	return request as SessionLifecycleLaunchRequest;
}

type SessionLaunch = {
	id: string;
	cwd: string;
	root: string;
	ephemeral?: boolean;
	sourceSessionId?: string;
	sourceSessionPath?: string;
	sourceSessionIdentity?: SessionLifecycleTranscriptIdentity;
	sourceEntryId?: string | null;
	sourceCwd?: string;
	sessionPath?: string;
	sessionIdentity?: SessionLifecycleTranscriptIdentity;
	/**
	 * Explicit `provider/model` pin with `gjc --model` grammar (#4707). Applied
	 * by the session host exactly like a CLI `--model` selection, so it wins
	 * over `modelPreset` (mirroring CLI precedence where an explicit `--model`
	 * overrides activated profiles).
	 */
	modelId?: string;
	modelPreset?: string;
	mcpServers?: SessionLifecycleMcpServer[];
	/**
	 * Per-session environment for the hosted session (#6735). Applied to the
	 * session host's spawn environment (and therefore inherited by its Bash
	 * executor) on top of the broker's own environment, after `unsetEnv` has
	 * removed inherited names. Broker-reserved `GJC_*` names are rejected.
	 */
	env?: Record<string, string>;
	unsetEnv?: string[];
	/** Coordinator namespace dir; broker computes the state file path from launch.id (#2549). */
	coordinatorStateDir?: string;
	coordinatorSessionId?: string;
	coordinatorSessionBranch?: string;
	coordinatorSidecarSigningKey?: string;
	coordinatorSidecarKeyId?: string;
	worktree?: SessionLifecycleWorktreeTarget;
	readiness?: SessionLifecycleReadiness;
	parentSurface?: "acp";
	worktreePlan?: GjcLaunchWorktreePlan;
};

const CREDENTIAL_NAME_PATTERN = /(?:token|secret|password|credential|api[_-]?key|auth|cookie)/iu;
const SESSION_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SESSION_ENV_MAX_ENTRIES = 256;
const SESSION_ENV_MAX_VALUE_LENGTH = 131_072;

function isSessionEnvName(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.length <= 256 &&
		SESSION_ENV_NAME_PATTERN.test(name) &&
		// GJC_* carries broker-issued launch authority (request, effect marker,
		// state root, coordinator correlation); a caller must not shadow it.
		!name.toUpperCase().startsWith("GJC_")
	);
}

const sessionEnvKey = (name: string): string => (process.platform === "win32" ? name.toUpperCase() : name);

/**
 * Validates the optional per-session `env`/`unsetEnv` pair (#6735). Returns
 * null when either is malformed so the caller fails the launch closed.
 */
export function lifecycleSessionEnv(input: {
	env?: unknown;
	unsetEnv?: unknown;
}): { env?: Record<string, string>; unsetEnv?: string[] } | null {
	let env: Record<string, string> | undefined;
	if (input.env !== undefined) {
		if (input.env === null || typeof input.env !== "object" || Array.isArray(input.env)) return null;
		const entries = Object.entries(input.env as Record<string, unknown>);
		if (entries.length > SESSION_ENV_MAX_ENTRIES) return null;
		const seen = new Set<string>();
		for (const [name, value] of entries) {
			if (
				!isSessionEnvName(name) ||
				typeof value !== "string" ||
				value.length > SESSION_ENV_MAX_VALUE_LENGTH ||
				value.includes("\0") ||
				seen.has(sessionEnvKey(name))
			)
				return null;
			seen.add(sessionEnvKey(name));
		}
		// An empty overlay is a no-op, not a per-session override.
		if (entries.length > 0) env = Object.fromEntries(entries) as Record<string, string>;
	}
	let unsetEnv: string[] | undefined;
	if (input.unsetEnv !== undefined) {
		if (!Array.isArray(input.unsetEnv) || input.unsetEnv.length > SESSION_ENV_MAX_ENTRIES) return null;
		const keys = new Set<string>();
		for (const name of input.unsetEnv) {
			if (!isSessionEnvName(name) || keys.has(sessionEnvKey(name))) return null;
			keys.add(sessionEnvKey(name));
		}
		// Setting and unsetting the same name is contradictory, not a precedence question.
		if (env && Object.keys(env).some(name => keys.has(sessionEnvKey(name)))) return null;
		// An empty unset list is a no-op, not a per-session override.
		if (keys.size > 0) unsetEnv = [...(input.unsetEnv as string[])];
	}
	return { ...(env ? { env } : {}), ...(unsetEnv ? { unsetEnv } : {}) };
}

/**
 * Composes the inherited part of a lifecycle session host's environment:
 * drops the process-local master capability, every `unsetEnv` name, and any
 * inherited name an explicit per-session `env` entry replaces (case-folded on
 * Windows so `Path` and `PATH` never both reach the child), then layers the
 * per-session `env` on top. Broker-issued `GJC_*` keys are applied after this.
 */
export function lifecycleSessionHostBaseEnv(
	inherited: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>,
	launch: { env?: Readonly<Record<string, string>>; unsetEnv?: readonly string[] },
): Record<string, string> {
	const removed = new Set([...(launch.unsetEnv ?? []), ...Object.keys(launch.env ?? {})].map(sessionEnvKey));
	// Valid names like `__proto__` must remain own environment entries.
	const base = Object.create(null) as Record<string, string>;
	for (const [name, value] of Object.entries(inherited)) {
		if (name === "GJC_MASTER_CAPABILITY" || typeof value !== "string" || removed.has(sessionEnvKey(name))) continue;
		base[name] = value;
	}
	return { ...base, ...launch.env };
}

function lifecycleLaunchKnownSecrets(launch: SessionLaunch): string[] {
	const secrets = [
		...lifecycleKnownSecrets(),
		...(launch.coordinatorSidecarSigningKey ? [launch.coordinatorSidecarSigningKey] : []),
		...(launch.mcpServers ?? []).flatMap(server => {
			if ("url" in server) {
				// Only credential-bearing headers are secrets. Treating every header
				// value (`X-Tenant: a`) as one would redact ordinary characters out of
				// the diagnostic this path exists to expose.
				return Object.entries(server.headers ?? {}).flatMap(([name, value]) => {
					const scheme = /^(?:Bearer|Basic)\s+/iu;
					if (!CREDENTIAL_NAME_PATTERN.test(name) && !scheme.test(value)) return [];
					const bare = value.replace(scheme, "");
					return bare === value ? [value] : [value, bare];
				});
			}
			if (!server.env) return [];
			return Object.entries(server.env)
				.filter(([name, value]) => value && CREDENTIAL_NAME_PATTERN.test(name))
				.map(([, value]) => value);
		}),
		...Object.entries(launch.env ?? {})
			.filter(([name, value]) => value && CREDENTIAL_NAME_PATTERN.test(name))
			.map(([, value]) => value),
	];
	return [...new Set(secrets.filter(secret => typeof secret === "string" && secret.length > 0))];
}

type CleanupEvidence = BrokerCleanupEvidence;

function brokerTaskArtifactOwnerCleanupFields(cleanup: CleanupEvidence): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(cleanup)) {
		if (key.startsWith("taskArtifactOwner")) fields[key] = value;
	}
	return fields;
}

function managedOwnerScopeFromInventory(scope: ManagedSessionScope): ManagedScope {
	const resolved = resolveManagedGcScopeForRead({
		cwd: scope.legacyLexicalCwd,
		agentDir: scope.agentDir,
		sessionsRoot: scope.sessionsRoot,
	});
	if (
		resolved.kind !== "resolved" ||
		resolved.scope.apiVersion !== scope.apiVersion ||
		resolved.scope.layoutVersion !== scope.layoutVersion ||
		resolved.scope.identityVersion !== scope.identityVersion ||
		resolved.scope.agentDir !== scope.agentDir ||
		resolved.scope.sessionsRoot !== scope.sessionsRoot ||
		resolved.scope.canonicalCwd !== scope.canonicalCwd ||
		resolved.scope.legacyLexicalCwd !== scope.legacyLexicalCwd ||
		resolved.scope.directoryName !== scope.directoryName ||
		resolved.scope.directoryPath !== scope.directoryPath
	)
		throw new Error("managed_task_artifact_owner_scope_changed");
	return resolved.scope;
}

function taskArtifactOwnerTranscriptMatches(
	storage: FileSessionStorage,
	target: VerifiedSessionDeleteTarget,
	evidence: TaskArtifactOwnerDeletionEvidence,
): boolean {
	const transcriptPath = target.detachedTranscriptPath ?? target.transcriptPath;
	try {
		const parent = fsSync.lstatSync(path.dirname(transcriptPath), { bigint: true });
		if (
			!parent.isDirectory() ||
			parent.isSymbolicLink() ||
			parent.dev !== target.transcriptParentIdentity?.dev ||
			parent.ino !== target.transcriptParentIdentity?.ino
		)
			return false;
		const snapshot = storage.readSnapshotSync(transcriptPath);
		const digest = createHash("sha256").update(snapshot.bytes).digest("hex");
		if (
			!snapshot.stat.isFile ||
			snapshot.stat.dev !== target.transcriptIdentity.dev ||
			snapshot.stat.ino !== target.transcriptIdentity.ino ||
			snapshot.stat.nlink !== target.transcriptIdentity.nlink ||
			snapshot.stat.size !== target.transcriptIdentity.size ||
			snapshot.stat.mtimeNs !== target.transcriptIdentity.mtimeNs ||
			digest !== target.transcriptIdentity.sha256
		)
			return false;
		const header = parseFirstJsonlLine(snapshot.bytes);
		if (
			!header ||
			typeof header.cwd !== "string" ||
			canonicalExistingPath(header.cwd) !== canonicalExistingPath(target.cwd)
		)
			return false;
		const locator = taskArtifactOwnerLocatorFromTranscriptBytes(snapshot.bytes, target.sessionId);
		return (
			locator?.schemaVersion === evidence.locator.schemaVersion &&
			locator.ownerId === evidence.locator.ownerId &&
			locator.directoryDev === evidence.locator.directoryDev &&
			locator.directoryIno === evidence.locator.directoryIno
		);
	} catch {
		return false;
	}
}

function taskArtifactOwnerFailureDiagnostic(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return (
		message.startsWith("task_artifact_owner_") ? message : `task_artifact_owner_cleanup_failed:${message}`
	).slice(0, 4096);
}

function taskArtifactOwnerRetirementDisposition(
	outcome: TaskArtifactOwnerRetirementOutcome,
): BrokerTaskArtifactOwnerRetirementDisposition {
	return serializeBrokerTaskArtifactOwnerRetirementDisposition(outcome);
}

function captureTaskArtifactOwnerEvidence(
	storage: FileSessionStorage,
	target: VerifiedSessionDeleteTarget,
): { evidence?: TaskArtifactOwnerDeletionEvidence; error?: string } {
	const transcriptPath = target.detachedTranscriptPath ?? target.transcriptPath;
	let snapshot: SessionStorageSnapshot;
	try {
		snapshot = storage.readSnapshotSync(transcriptPath);
	} catch {
		return { error: "task_artifact_owner_transcript_unavailable" };
	}
	const digest = createHash("sha256").update(snapshot.bytes).digest("hex");
	if (
		!snapshot.stat.isFile ||
		snapshot.stat.dev !== target.transcriptIdentity.dev ||
		snapshot.stat.ino !== target.transcriptIdentity.ino ||
		snapshot.stat.nlink !== target.transcriptIdentity.nlink ||
		snapshot.stat.size !== target.transcriptIdentity.size ||
		snapshot.stat.mtimeNs !== target.transcriptIdentity.mtimeNs ||
		digest !== target.transcriptIdentity.sha256
	)
		return { error: "task_artifact_owner_transcript_identity_mismatch" };
	try {
		const locator = taskArtifactOwnerLocatorFromTranscriptBytes(snapshot.bytes, target.sessionId);
		if (!locator) return {};
		const context = target.taskArtifactOwnerStorageContext;
		if (!context) return { error: "task_artifact_owner_context_missing" };
		const evidence = captureTaskArtifactOwnerDeletionEvidence(context, target.sessionId, locator);
		return evidence ? { evidence } : { error: "task_artifact_owner_evidence_missing" };
	} catch (error) {
		return { error: taskArtifactOwnerFailureDiagnostic(error) };
	}
}

type CleanupIdentity = {
	dev: bigint;
	ino: bigint;
	nlink?: bigint;
	size: number;
	mtimeNs: bigint;
	sha256: string;
};

function serializeCleanupIdentity(identity: CleanupIdentity): BrokerCleanupIdentity {
	return {
		dev: identity.dev.toString(),
		ino: identity.ino.toString(),
		...(identity.nlink !== undefined ? { nlink: identity.nlink.toString() } : {}),
		size: identity.size,
		mtimeNs: identity.mtimeNs.toString(),
		sha256: identity.sha256,
	};
}

const fail = (
	code: string,
	message: string,
	cleanup?: CleanupEvidence,
	details?: Record<string, unknown>,
): BrokerResponse => ({
	ok: false,
	error: { code: code as never, message, ...(details ? { details } : {}), ...(cleanup ? { cleanup } : {}) },
});
function text(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

export function validateBrokerModelPresetSync(agentDir: string, requestedProfile: string): string | BrokerResponse {
	const modelsConfigFile = ModelsConfigFile.relocate(path.join(agentDir, "models.yml"));
	modelsConfigFile.invalidate();
	const loaded = modelsConfigFile.tryLoad();
	const accepted = loadAcceptedModelPresetRegistry(agentDir);
	const profiles = mergeModelProfiles(loaded.status === "ok" ? loaded.value.profiles : undefined, accepted.profiles);
	try {
		return validateModelProfileName(
			requestedProfile,
			profiles,
			accepted.error ?? (loaded.status === "error" ? loaded.error : undefined),
		);
	} catch (error) {
		if (isModelProfileError(error))
			return fail(error.code, error.message, undefined, error.details as unknown as Record<string, unknown>);
		throw error;
	}
}

async function validateBrokerModelPreset(agentDir: string, requestedProfile: string): Promise<string | BrokerResponse> {
	const modelsConfigFile = ModelsConfigFile.relocate(path.join(agentDir, "models.yml"));
	modelsConfigFile.invalidate();
	const loaded = modelsConfigFile.tryLoad();
	const accepted = await loadAcceptedModelPresetRegistryAsync(agentDir);
	const profiles = mergeModelProfiles(loaded.status === "ok" ? loaded.value.profiles : undefined, accepted.profiles);
	try {
		return validateModelProfileName(
			requestedProfile,
			profiles,
			accepted.error ?? (loaded.status === "error" ? loaded.error : undefined),
		);
	} catch (error) {
		if (isModelProfileError(error))
			return fail(error.code, error.message, undefined, error.details as unknown as Record<string, unknown>);
		throw error;
	}
}

export function validateBrokerModelPresetForTest(agentDir: string, requestedProfile: string): string | BrokerResponse {
	return validateBrokerModelPresetSync(agentDir, requestedProfile);
}

function readinessTimeout(input: Input): number | BrokerResponse {
	const value = input.readinessTimeoutMs;
	if (value === undefined) return DEFAULT_READINESS_TIMEOUT_MS;
	if (!isValidReadinessTimeoutMs(value)) return fail("invalid_input", READINESS_TIMEOUT_INVALID_MESSAGE);
	return value;
}

function lifecycleDeadlines(input: Input, now: number): LifecycleDeadlines | BrokerResponse {
	const supplied = [
		input.receivedAt,
		input.requestedReadinessTimeoutMs,
		input.semanticReadyDeadlineAt,
		input.terminationStartDeadlineAt,
		input.lifecycleCleanupDeadlineAt,
	];
	if (supplied.some(value => value !== undefined)) {
		if (!supplied.every(value => typeof value === "number" && Number.isSafeInteger(value)))
			return fail("invalid_input", "Lifecycle deadline fields must be supplied together as safe integers.");
		const value: LifecycleDeadlines = {
			receivedAt: input.receivedAt as number,
			requestedReadinessTimeoutMs: input.requestedReadinessTimeoutMs as number,
			semanticReadyDeadlineAt: input.semanticReadyDeadlineAt as number,
			terminationStartDeadlineAt: input.terminationStartDeadlineAt as number,
			lifecycleCleanupDeadlineAt: input.lifecycleCleanupDeadlineAt as number,
		};
		return hasValidLifecycleDeadlines(value, now)
			? value
			: fail("invalid_input", "Lifecycle deadlines do not satisfy the exact approved timing contract.");
	}
	const timeout = readinessTimeout(input);
	return typeof timeout === "number" ? deriveLifecycleDeadlines(now, timeout) : timeout;
}

function lifecycleProofBudgetFromInput(broker: Broker, input: Input): LifecycleProofBudget | undefined {
	return typeof input.lifecycleCleanupDeadlineAt === "number" && Number.isSafeInteger(input.lifecycleCleanupDeadlineAt)
		? { timing: lifecycleTiming(broker), deadlineAt: input.lifecycleCleanupDeadlineAt }
		: undefined;
}

function lifecycleProofBudgetFromEffectIntent(
	broker: Broker,
	effectIntent: LifecycleEffectIntent | undefined,
): LifecycleProofBudget | undefined {
	const deadlineAt = (effectIntent as LifecycleEffectIntentWithDeadline | undefined)?.lifecycleCleanupDeadlineAt;
	return typeof deadlineAt === "number" && Number.isSafeInteger(deadlineAt)
		? { timing: lifecycleTiming(broker), deadlineAt }
		: undefined;
}

function sessionId(input: Input): string | undefined {
	return text(input.sessionId) ?? text(input.id);
}
function lifecycleCwd(input: Input): string | undefined {
	const target = input.target as Record<string, unknown> | undefined;
	const cwd = text(input.cwd) ?? text(input.path) ?? text(target?.path);
	return cwd ? path.resolve(cwd) : undefined;
}
function stateRoot(input: Input, cwd: string | undefined): string | undefined {
	const target = input.target as Record<string, unknown> | undefined;
	const root = text(input.stateRoot) ?? text(target?.stateRoot);
	if (root) return path.resolve(root);
	return cwd ? path.join(cwd, ".gjc", "state") : undefined;
}

function isLifecycleWorktreeTarget(value: unknown): value is SessionLifecycleWorktreeTarget {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const target = value as Record<string, unknown>;
	return (
		target.enabled === true &&
		(target.name === undefined || (typeof target.name === "string" && target.name.length > 0))
	);
}

function lifecycleWorktreeTarget(input: Input): SessionLifecycleWorktreeTarget | null | undefined {
	const target = input.target as Record<string, unknown> | undefined;
	const worktree = target?.worktree ?? input.worktree;
	if (worktree === undefined) return undefined;
	return isLifecycleWorktreeTarget(worktree) ? worktree : null;
}

type LiveResumeRecord = {
	sessionId: string;
	ephemeral?: boolean;
	locator: SessionLocatorV2;
	endpointGeneration: number;
	pid: number;
	endpointMtimeMs?: number;
	processIncarnation?: string;
	hostIncarnation?: string;
	hostStorageModule?: string;
	hostStorageIdentity?: string;
	live: boolean;
	ambiguous: boolean;
};
type ResumeScope = {
	cwd: string;
	stateRoot: string;
	sessionPath: string;
	sessionIdentity: {
		dev: bigint;
		ino: bigint;
		size: number;
		mtimeMs: number;
		mtimeNs: bigint;
		sha256: string;
	};
};
function sameResumeLocator(record: LiveResumeRecord, cwd: string, root: string): boolean {
	return (
		resolveEquivalentPath(record.locator.cwd) === resolveEquivalentPath(cwd) &&
		resolveEquivalentPath(record.locator.stateRoot) === resolveEquivalentPath(root)
	);
}
function sameResumeSessionIdentity(left: ResumeScope, right: ResumeScope): boolean {
	return (
		left.sessionPath === right.sessionPath &&
		left.sessionIdentity.dev === right.sessionIdentity.dev &&
		left.sessionIdentity.ino === right.sessionIdentity.ino &&
		left.sessionIdentity.size === right.sessionIdentity.size &&
		left.sessionIdentity.mtimeMs === right.sessionIdentity.mtimeMs &&
		left.sessionIdentity.mtimeNs === right.sessionIdentity.mtimeNs &&
		left.sessionIdentity.sha256 === right.sessionIdentity.sha256
	);
}
function sameSavedTranscriptIdentity(
	actual: { dev: bigint; ino: bigint; size: number; mtimeMs: number; mtimeNs: bigint; sha256: string },
	expected: unknown,
): boolean {
	return (
		isSessionLifecycleTranscriptIdentity(expected) &&
		actual.dev.toString() === expected.dev &&
		actual.ino.toString() === expected.ino &&
		actual.size === expected.size &&
		actual.mtimeMs === expected.mtimeMs &&
		actual.mtimeNs.toString() === expected.mtimeNs &&
		actual.sha256 === expected.sha256
	);
}
function sameLiveResumeRecord(expected: LiveResumeRecord, current: LiveResumeRecord): boolean {
	return (
		current.live &&
		isSessionAuthorityEligible(current) &&
		current.endpointGeneration === expected.endpointGeneration &&
		current.pid === expected.pid &&
		current.endpointMtimeMs === expected.endpointMtimeMs &&
		(current.hostIncarnation ?? current.processIncarnation) ===
			(expected.hostIncarnation ?? expected.processIncarnation) &&
		current.hostStorageModule === expected.hostStorageModule &&
		current.hostStorageIdentity === expected.hostStorageIdentity &&
		sameResumeLocator(current, expected.locator.cwd, expected.locator.stateRoot)
	);
}

type LiveResumeAuthority = { kind: "none" } | { kind: "ambiguous" } | { kind: "live"; record: LiveResumeRecord };

function liveResumeAuthority(sessions: readonly LiveResumeRecord[], sessionId: string): LiveResumeAuthority {
	const indexedCandidates = sessions.filter(session => session.sessionId === sessionId);
	if (indexedCandidates.some(session => !isSessionAuthorityEligible(session))) return { kind: "ambiguous" };
	const liveCandidates = indexedCandidates.filter(session => session.live);
	if (liveCandidates.length > 1) return { kind: "ambiguous" };
	const record = liveCandidates[0];
	return record ? { kind: "live", record } : { kind: "none" };
}

/** A live row with an endpoint resume can hand out; a generation-0 direct-session row has none. */
function hasResumableEndpoint(authority: LiveResumeAuthority, sessionId: string): boolean {
	return authority.kind === "live" && endpointIncarnation(authority.record, sessionId) !== undefined;
}

/**
 * Longest a `session.resume` under `enforce` waits for the process that holds the session's claim to
 * publish its SDK endpoint, before it refuses. An interactive TUI holds the claim before its endpoint
 * reaches the index, while it starts and right after it switches sessions; that gap measured about
 * 0.4 s on an idle machine. 8 s leaves 2 s of the SDK client's default 10 s request timeout for the
 * reply, so a caller that never sized its deadline usually sees the refusal; index refreshes,
 * heartbeats and a slow probe come before the wait, and resumes of one session queue behind each
 * other, so it is not a guarantee. Callers that size their deadline with `lifecycleRequestTimeoutMs`
 * (ACP, the lifecycle service and so the CLI, the SDK MCP server) are well inside it.
 */
const ENFORCE_HELD_ENDPOINT_WAIT_MS = 8_000;
/**
 * Longest a resume under `observe` waits. `observe` never refuses: after the wait it goes
 * on as before ownership, so for a holder that never publishes an endpoint (an embedding such as the
 * desktop app) the wait is pure latency added to every resume, and it shortens a later launch's
 * admission window. 2 s covers the measured TUI startup gap several times over and keeps both small.
 */
const OBSERVE_HELD_ENDPOINT_WAIT_MS = 2_000;
const HELD_SESSION_ENDPOINT_POLL_MS = 100;

/** When the broker received each lifecycle request, before it queued behind its session's chain. */
const lifecycleRequestsReceivedAt = new WeakMap<Input, number>();

/** Record a lifecycle request's arrival, so a resume's wait counts the time it spent queued. */
export function markLifecycleRequestReceived(broker: Broker, input: Input): void {
	lifecycleRequestsReceivedAt.set(input, lifecycleTiming(broker).now());
}

/**
 * The wait one resume may still spend: the mode's bound, never more than the request's readiness
 * timeout (the share of the caller's budget a launch may spend queued for admission), less the time
 * the request already spent queued, so concurrent resumes of one session never stack their waits.
 */
function heldEndpointWaitBudget(broker: Broker, input: Input, mode: SessionOwnershipMode, readiness: number): number {
	const bound = Math.min(
		mode === "enforce" ? ENFORCE_HELD_ENDPOINT_WAIT_MS : OBSERVE_HELD_ENDPOINT_WAIT_MS,
		readiness,
	);
	const now = lifecycleTiming(broker).now();
	return Math.max(0, bound - (now - (lifecycleRequestsReceivedAt.get(input) ?? now)));
}

/**
 * The broker's ownership mode now: its process mode, lowered by an explicit lower value in the
 * operator's config file, reread on each call. It is read at the probe and at every poll, so `off`
 * set during a wait ends it, and `observe` set during a wait stops its refusal.
 */
function resumeOwnershipMode(): SessionOwnershipMode {
	return liveSessionOwnershipModeFor();
}

/**
 * Another live process holds the session's claim. Probes, never claims. This process's own claim
 * (an in-process host or test) is not a writer a launched host would race, and `free` or `unknown`
 * (an unsupported platform, a stalled probe) keep resume's behaviour from before ownership, as does
 * `off`.
 */
async function foreignSessionClaim(sessionId: string): Promise<{ holder: SessionOwnerHolder | undefined } | undefined> {
	if (resumeOwnershipMode() === "off") return undefined;
	try {
		const probe = await probeSessionOwner(sessionId);
		return probe.state === "held" && !probe.self ? { holder: probe.holder } : undefined;
	} catch (error) {
		logger.warn("sdk broker: session owner probe failed; resume continues as unheld", { error: String(error) });
		return undefined;
	}
}

/**
 * Under `enforce`, a live generation-0 row of another process counts as a holder even while the
 * claim is free: a terminal taking the session over with Continue here (design §13 L1) appends it
 * before the broker closes the host, and claims only once the host has exited. A resume in that gap
 * waits for the terminal's endpoint instead of refusing the endpointless row or launching a host.
 */
function handoverFence(authority: LiveResumeAuthority): { holder: SessionOwnerHolder | undefined } | undefined {
	return resumeOwnershipMode() === "enforce" &&
		authority.kind === "live" &&
		authority.record.endpointGeneration === 0 &&
		authority.record.pid !== process.pid
		? { holder: undefined }
		: undefined;
}

/**
 * The one outcome of a resume refused (under `enforce`) because another process holds the session
 * and has no endpoint to attach to: the resume wait ran out, or the launched host's claim was refused.
 * `live_session` is the code resume already uses for a live session it cannot attach to, and every
 * client already treats it as terminal; `holder` names it by surface and pid only (design §3.4).
 */
function heldSessionResponse(sessionId: string, holder: SessionOwnerHolder | undefined): BrokerResponse {
	return { ok: false, error: heldSessionError(sessionId, holder) };
}

function heldSessionError(
	sessionId: string,
	holder: SessionOwnerHolder | undefined,
): { code: "live_session"; message: string; holder?: SessionOwnerHolderSummary } {
	const summary = sessionOwnerHolderSummary(holder);
	return {
		code: "live_session",
		message: `Session ${sessionId} is open for writing in ${sessionOwnerHolderPhrase(holder)}, which has not published an SDK endpoint to attach to. Only one process can write a session at a time; try again once it is ready, or fork the session.`,
		...(summary ? { holder: summary } : {}),
	};
}

/**
 * The held outcome for a launched host whose own claim was refused, on the readiness path and the
 * reconciled terminal path alike. The holder comes from the host's startup failure, validated on read.
 */
function hostHeldRefusalError(
	sessionId: string,
	failure: SdkStartupFailure,
): { code: "live_session"; message: string; holder?: SessionOwnerHolderSummary; endpoint: "unavailable" } {
	const holder = sessionOwnerHolderSummary((failure.details as { holder?: unknown } | undefined)?.holder);
	return { ...heldSessionError(sessionId, holder), endpoint: "unavailable" };
}

/**
 * Resume's attach-or-wait (design §13 H3). Poll the index for up to `waitMs` until the holder's
 * endpoint is live, the holder lets go, or the authority turns ambiguous, and return the authority
 * to continue with. When the wait runs out with the holder still there, only `enforce` refuses
 * with the held outcome; `observe` never refuses, so resume goes on as before ownership (a launch,
 * whose host counts the conflict).
 */
async function awaitHeldSessionEndpoint(
	broker: Broker,
	sessionId: string,
	holder: SessionOwnerHolder | undefined,
	waitMs: number,
	initial: LiveResumeAuthority,
): Promise<{ authority: LiveResumeAuthority; waitedMs: number } | BrokerResponse> {
	const timing = lifecycleTiming(broker);
	const startedAt = timing.now();
	let claim: { holder: SessionOwnerHolder | undefined } | undefined = { holder };
	let authority = initial;
	while (claim) {
		const remaining = startedAt + waitMs - timing.now();
		if (remaining <= 0) {
			if (resumeOwnershipMode() === "enforce") return heldSessionResponse(sessionId, claim.holder);
			break;
		}
		await timing.sleep(Math.min(HELD_SESSION_ENDPOINT_POLL_MS, remaining));
		await broker.index.refreshIfChanged();
		authority = liveResumeAuthority(broker.index.listSessions().sessions, sessionId);
		if (authority.kind === "ambiguous" || hasResumableEndpoint(authority, sessionId)) break;
		claim = (await foreignSessionClaim(sessionId)) ?? handoverFence(authority);
	}
	return { authority, waitedMs: timing.now() - startedAt };
}

/** The readiness timeout a startup request asked for, from its deadline tuple or `readinessTimeoutMs`. */
function requestedReadinessTimeout(input: Input, now: number): number | BrokerResponse {
	if (!deadlineFieldsPresent(input)) return readinessTimeout(input);
	const supplied = lifecycleDeadlines(input, now);
	return "ok" in supplied ? supplied : supplied.requestedReadinessTimeoutMs;
}

type ValidatedTranscript = {
	path: string;
	id: string;
	identity: SessionLifecycleTranscriptIdentity;
	storageIdentity?: { nlink: string; ctimeNs: string };
};

function serializeTranscriptIdentity(identity: {
	dev: bigint;
	ino: bigint;
	size: number;
	mtimeMs: number;
	mtimeNs: bigint;
	sha256: string;
}): SessionLifecycleTranscriptIdentity {
	return {
		dev: identity.dev.toString(),
		ino: identity.ino.toString(),
		size: identity.size,
		mtimeMs: identity.mtimeMs,
		mtimeNs: identity.mtimeNs.toString(),
		sha256: identity.sha256,
	};
}

/** Compare existing directories by canonical identity so workspace symlink aliases agree. */
function sameExistingWorkspace(left: string, right: string): boolean {
	try {
		const leftIdentity = identityFor(left);
		const rightIdentity = identityFor(right);
		return (
			leftIdentity.ok &&
			rightIdentity.ok &&
			leftIdentity.platform === rightIdentity.platform &&
			leftIdentity.canonicalPath === rightIdentity.canonicalPath
		);
	} catch {
		return false;
	}
}
async function managedCandidates(
	broker: Broker,
	cwd: string,
	label: "Saved" | "Source",
): Promise<
	| {
			candidates: readonly LogicalSessionCandidate[];
			migrationPolicy: "copy-retain" | "disabled";
			scope: ManagedSessionScope;
	  }
	| BrokerResponse
> {
	const resolved = await resolveManagedSessionScope({ cwd, agentDir: broker.settings.agentDir });
	if (resolved.kind !== "resolved")
		return fail("invalid_input", `${label} session scope is invalid: ${resolved.message}`);
	const migration = await broker.settings.resolveDirectoryMigration(cwd);
	if (migration !== "copy-retain" && migration !== "disabled")
		return fail("invalid_input", "Broker directory migration policy is invalid.");
	const listed = await listManagedSessionCandidates({ scope: resolved.scope });
	if (listed.kind !== "complete")
		return fail("invalid_input", `${label} session storage could not be verified for the requested workspace.`);
	return { candidates: listed.owned, migrationPolicy: migration, scope: resolved.scope };
}

/**
 * Admission of a saved transcript when the host supplies the session store (GJC_SESSION_STORAGE_MODULE).
 * The filesystem inventory cannot see that store, so the store itself is read: the transcript must sit under
 * the broker's sessions directory, its header must carry the requested session id and workspace, and a
 * caller-supplied content digest must match. A store that cannot load refuses; nothing falls back to files.
 */
async function validateHostStoredTranscript(
	broker: Broker,
	cwd: string,
	suppliedPath: string | undefined,
	expectedSessionId: string | undefined,
	label: "Saved" | "Source",
	expectedIdentity: unknown,
	loading: Promise<SessionStorage>,
): Promise<ValidatedTranscript | BrokerResponse> {
	let storage: SessionStorage;
	try {
		storage = await loading;
	} catch {
		return fail("invalid_input", "The configured host session storage could not be loaded.");
	}
	if (label !== "Saved")
		return fail("invalid_input", "A host-supplied session store supports create and resume, not fork.");
	const migration = await broker.settings.resolveDirectoryMigration(cwd);
	if (migration !== "copy-retain" && migration !== "disabled")
		return fail("invalid_input", "Broker directory migration policy is invalid.");
	if (!suppliedPath || !expectedSessionId || !isCanonicalSessionId(expectedSessionId))
		return fail("invalid_input", "Saved session does not match the requested workspace and session id.");
	const canonicalPath = path.resolve(suppliedPath);
	const relative = path.relative(path.resolve(broker.settings.agentDir, "sessions"), canonicalPath);
	if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative) || !canonicalPath.endsWith(".jsonl"))
		return fail("invalid_input", "Saved session is outside the host-supplied session store scope.");
	let snapshot: SessionStorageSnapshot;
	try {
		if (!storage.readSnapshotSync || !storage.readSnapshotBoundedSync)
			throw new Error("bounded snapshot read is not implemented");
		// Bound the file before the snapshot: an oversized or unrelated transcript must not be
		// materialized in broker memory (the session host applies the same cap before its own read).
		let stat: SessionStorageStat;
		try {
			stat = storage.statSync(canonicalPath);
		} catch (error) {
			// A store that refuses metadata-only stat can still prove the size through a
			// descriptor-validated zero-length range read; refuse when it has neither.
			if (typeof storage.readRangeSync !== "function") throw error;
			stat = storage.readRangeSync(canonicalPath, 0, 0).stat;
		}
		if (!stat.isFile || stat.size > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("transcript_unbounded");
		// The precheck is metadata-only and racy. The bounded read allocates at most the cap from
		// one descriptor, and the returned snapshot's own size and byte length must agree before
		// anything is parsed or hashed.
		snapshot = storage.readSnapshotBoundedSync(canonicalPath, MANAGED_ARTIFACT_MAX_FILE_BYTES);
		if (
			!snapshot.stat.isFile ||
			snapshot.stat.size > MANAGED_ARTIFACT_MAX_FILE_BYTES ||
			snapshot.bytes.byteLength > MANAGED_ARTIFACT_MAX_FILE_BYTES ||
			snapshot.bytes.byteLength !== snapshot.stat.size
		)
			throw new Error("transcript_unbounded");
	} catch {
		return fail("not_found", "Requested saved session does not exist in the host-supplied session store.");
	}
	let header: { type?: unknown; id?: unknown; cwd?: unknown };
	try {
		const text = Buffer.from(snapshot.bytes).toString("utf8");
		header = JSON.parse(text.slice(0, text.includes("\n") ? text.indexOf("\n") : text.length));
	} catch {
		return fail("invalid_input", "Saved session header in the host-supplied store is unreadable.");
	}
	if (
		header.type !== "session" ||
		header.id !== expectedSessionId ||
		typeof header.cwd !== "string" ||
		!sameExistingWorkspace(header.cwd, cwd)
	)
		return fail("invalid_input", "Saved session does not match the requested workspace and session id.");
	const sha256 = createHash("sha256").update(snapshot.bytes).digest("hex");
	const actualIdentity = {
		dev: snapshot.stat.dev,
		ino: snapshot.stat.ino,
		size: snapshot.stat.size,
		mtimeMs: snapshot.stat.mtimeMs,
		mtimeNs: snapshot.stat.mtimeNs,
		sha256,
	};
	if (expectedIdentity !== undefined && !sameSavedTranscriptIdentity(actualIdentity, expectedIdentity))
		return fail("invalid_input", "Saved session transcript identity does not match the requested snapshot.");
	return {
		path: canonicalPath,
		id: expectedSessionId,
		identity: serializeTranscriptIdentity(actualIdentity),
		storageIdentity: {
			nlink: (snapshot.stat.nlink ?? 1n).toString(),
			ctimeNs: snapshot.stat.ctimeNs.toString(),
		},
	};
}

/**
 * session.list resolution of one saved session by id when the host supplies the session store.
 * Returns undefined when no store is configured (the filesystem inventory applies). Otherwise the
 * store is scanned under the broker sessions directory and each candidate is admitted through the
 * same checks as a resume, so workspace and session identity are preserved; nothing is read from
 * plaintext files.
 */
export async function resolveHostStoredSavedSession(
	broker: Broker,
	cwd: string,
	sessionId: string,
): Promise<{ savedSession: Record<string, unknown> } | { omission: Record<string, unknown> } | undefined> {
	const loading = loadHostSessionStorage(undefined, { failOnRejected: true });
	if (!loading) return undefined;
	let storage: SessionStorage;
	try {
		storage = await loading;
	} catch {
		return { omission: { sessionId, reason: "candidate_scan_failed" } };
	}
	const directory = path.resolve(broker.settings.agentDir, "sessions");
	let files: string[];
	try {
		files = storage.listFilesSync(directory, "*.jsonl");
	} catch {
		return { omission: { sessionId, reason: "candidate_scan_failed" } };
	}
	const matches: ValidatedTranscript[] = [];
	for (const file of files) {
		const admitted = await validateHostStoredTranscript(broker, cwd, file, sessionId, "Saved", undefined, loading);
		if (!("ok" in admitted)) matches.push(admitted);
	}
	if (matches.length === 0) return { omission: { sessionId, reason: "candidate_not_found" } };
	if (matches.length > 1)
		return { omission: { sessionId, reason: "candidate_ambiguous", candidateCount: matches.length } };
	const match = matches[0]!;
	return {
		savedSession: {
			id: match.id,
			path: match.path,
			identity: {
				...match.identity,
				nlink: match.storageIdentity?.nlink ?? "1",
				ctimeNs: match.storageIdentity?.ctimeNs ?? match.identity.mtimeNs,
			},
		},
	};
}

async function validateSavedTranscript(
	broker: Broker,
	cwd: string,
	suppliedPath: string | undefined,
	expectedSessionId: string | undefined,
	label: "Saved" | "Source",
	expectedIdentity?: unknown,
): Promise<ValidatedTranscript | BrokerResponse> {
	const hostStorage = loadHostSessionStorage(undefined, { failOnRejected: true });
	if (hostStorage)
		return validateHostStoredTranscript(
			broker,
			cwd,
			suppliedPath,
			expectedSessionId,
			label,
			expectedIdentity,
			hostStorage,
		);
	const inventory = await managedCandidates(broker, cwd, label);
	if ("ok" in inventory) return inventory;
	const canonicalPath = suppliedPath ? path.resolve(suppliedPath) : undefined;
	const matches = inventory.candidates.filter(
		candidate =>
			(canonicalPath === undefined || candidate.path === canonicalPath) &&
			(expectedSessionId === undefined || candidate.sessionId === expectedSessionId),
	);
	if (matches.length !== 1 || !isCanonicalSessionId(matches[0]!.sessionId))
		return fail("invalid_input", `${label} saved session does not match the requested workspace and session id.`);
	const match = matches[0]!;
	if (expectedIdentity !== undefined && !sameSavedTranscriptIdentity(match.identity, expectedIdentity))
		return fail(
			"invalid_input",
			`${label} saved session does not match the requested workspace, session id, and transcript identity.`,
		);
	if (inventory.migrationPolicy === "disabled" && match.provenance === "legacy")
		return fail("legacy_migration_disabled", `${label} legacy session migration is disabled for this workspace.`);
	return { path: match.path, id: match.sessionId, identity: serializeTranscriptIdentity(match.identity) };
}

async function validateLiveResumeScope(
	broker: Broker,
	input: Input,
	requestedSessionId: string,
	record: LiveResumeRecord,
): Promise<ResumeScope | BrokerResponse> {
	const requestedCwd = lifecycleCwd(input);
	if (!requestedCwd) return fail("invalid_input", "A target path is required.");
	const suppliedRoot = stateRoot(input, requestedCwd);
	if (!suppliedRoot || !hasDefaultStateRoot(requestedCwd, suppliedRoot))
		return fail("invalid_input", "stateRoot must be the default .gjc/state for cwd.");
	try {
		if (!(await fs.stat(requestedCwd)).isDirectory())
			return fail("invalid_input", "Lifecycle worktree must be a directory.");
	} catch {
		return fail("invalid_input", "Lifecycle worktree does not exist.");
	}
	const worktree = lifecycleWorktreeTarget(input);
	if (worktree === null) return fail("invalid_input", "Lifecycle worktree target is invalid.");
	let cwd = requestedCwd;
	if (worktree) {
		try {
			const planned = planLaunchWorktree(
				requestedCwd,
				worktree.name
					? { enabled: true, detached: false, name: worktree.name }
					: { enabled: true, detached: true, name: null },
			);
			if (!planned.enabled) return fail("invalid_input", "Lifecycle worktree target is invalid.");
			cwd = path.resolve(planned.worktreePath);
		} catch (error) {
			return fail(
				"invalid_input",
				`Unable to validate lifecycle worktree: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const root = defaultStateRoot(cwd);
	if (!sameResumeLocator(record, cwd, root))
		return fail("endpoint_stale", "Live session does not match the requested resume scope.");
	const sessionPath = text(input.sessionPath);
	if (!sessionPath) return fail("invalid_input", "sessionPath is required to resume a saved session.");
	const hostStorage = loadHostSessionStorage(undefined, { failOnRejected: true });
	if (hostStorage) {
		const validated = await validateHostStoredTranscript(
			broker,
			cwd,
			sessionPath,
			requestedSessionId,
			"Saved",
			undefined,
			hostStorage,
		);
		if ("ok" in validated) return validated;
		const sessionIdentity = {
			dev: BigInt(validated.identity.dev),
			ino: BigInt(validated.identity.ino),
			size: validated.identity.size,
			mtimeMs: validated.identity.mtimeMs,
			mtimeNs: BigInt(validated.identity.mtimeNs),
			sha256: validated.identity.sha256,
		};
		if (input.sessionIdentity !== undefined && !sameSavedTranscriptIdentity(sessionIdentity, input.sessionIdentity))
			return fail("invalid_input", "Saved session transcript identity does not match the requested snapshot.");
		return {
			cwd,
			stateRoot: root,
			sessionPath: validated.path,
			sessionIdentity,
		};
	}
	const inventory = await managedCandidates(broker, cwd, "Saved");
	if ("ok" in inventory)
		return fail("endpoint_stale", "Requested saved session could not be verified for the requested workspace.");
	const canonicalSessionPath = path.resolve(sessionPath);
	const matches = inventory.candidates.filter(
		candidate => candidate.sessionId === requestedSessionId && candidate.path === canonicalSessionPath,
	);
	if (matches.length !== 1)
		return fail("endpoint_stale", "Requested saved session does not match the live session scope.");
	const session = matches[0]!;
	if (input.sessionIdentity !== undefined && !sameSavedTranscriptIdentity(session.identity, input.sessionIdentity))
		return fail("invalid_input", "Saved session transcript identity does not match the requested snapshot.");
	if (inventory.migrationPolicy === "disabled" && matches[0]!.provenance === "legacy")
		return fail("legacy_migration_disabled", "Saved legacy session migration is disabled for this workspace.");
	return {
		cwd,
		stateRoot: root,
		sessionPath: canonicalSessionPath,
		sessionIdentity: session.identity,
	};
}
async function reconcileReadyScope(
	broker: Broker,
	id: string,
	scope: string | undefined,
	root: string,
	expected: EffectMarker,
): Promise<void> {
	if (!scope) return;
	await broker.index.refresh();
	const record = broker.index
		.listSessions()
		.sessions.find(
			session =>
				session.sessionId === id &&
				resolveEquivalentPath(session.locator.stateRoot) === resolveEquivalentPath(root) &&
				session.pid === expected.pid &&
				(session.hostIncarnation ?? session.processIncarnation) === expected.incarnation &&
				session.lifecycleRequestId === expected.effectMarker,
		);
	if (!record) return;
	const cwd = canonicalExistingPath(scope);
	if (record.locator.cwd === cwd) return;
	// Locator cwd is canonical everywhere. Reconcile only a pre-existing host row
	// whose canonical registration race observed a different path; it never retains
	// a caller's lexical spelling for ACP or any other scope consumer.
	const locator = await resolveSessionLocator(scope, record.locator.stateRoot);
	await broker.index.append({
		type: "record_reconciled",
		sessionId: id,
		locator,
		endpointGeneration: record.endpointGeneration,
		pid: record.pid,
		// Reconciliation only re-scopes the locator, so every identity fact the host
		// published about its own process has to survive it: dropping the incarnation
		// here would silently disarm the teardown fence for every lifecycle session.
		...(record.processIncarnation === undefined ? {} : { processIncarnation: record.processIncarnation }),
		...(record.hostIncarnation === undefined ? {} : { hostIncarnation: record.hostIncarnation }),
		...(record.lifecycleRequestId === undefined ? {} : { lifecycleRequestId: record.lifecycleRequestId }),
		endpointMtimeMs: record.endpointMtimeMs,
		...(record.endpointFileId === undefined ? {} : { endpointFileId: record.endpointFileId }),
		...(record.masterRole === undefined ? {} : { masterRole: record.masterRole }),
	});
}

/**
 * Operator override for the session-host command, resolved from trusted
 * environment sources only.
 *
 * The result is spawned directly, so whatever can set it chooses which binary
 * the broker runs. `$env` merges the caller's `cwd/.env` into `process.env`, so
 * reading it there would let repository content replace the session host;
 * resolve it the same way provider credentials are (launching shell plus
 * GJC/user-owned `.env` files, never the project `.env`).
 */
function sdkSessionCommandOverride(): { file: string; args: string[] } | undefined {
	const configured = $credentialEnv("GJC_SDK_SESSION_COMMAND");
	if (!configured) return undefined;
	const [file, ...args] = configured.trim().split(/\s+/);
	return file ? { file, args } : undefined;
}

/** Test seam: the session-host command override as resolved from trusted env. */
export function sdkSessionCommandOverrideForTest(): { file: string; args: string[] } | undefined {
	return sdkSessionCommandOverride();
}

class EphemeralHostUnsupportedError extends Error {
	readonly code = "ephemeral_unsupported";
}

class HostStorageOverrideUnsupportedError extends Error {
	readonly code = "invalid_input";
}

const HOST_STORAGE_HOST_OVERRIDE_REFUSAL =
	"A session-host command override is unsupported while a host session storage module is configured; the built-in session host is required to prove the configured store.";

/**
 * A permanent session-host override cannot attest that it consumes the broker's store probe,
 * so configuring both leaves transcript storage outside the configured store's guarantees.
 */
function hostStorageCommandOverrideRefusal(hasOverride: boolean): string | undefined {
	if (!hasOverride) return undefined;
	try {
		if (brokerHostSessionStorageModule() === undefined) return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return HOST_STORAGE_HOST_OVERRIDE_REFUSAL;
}

function command(broker: Broker, ephemeral = false): LifecycleCommand {
	const configured = sdkSessionCommandOverride();
	const override = lifecycleCommandResolversForTest.get(broker);
	// Only the built-in resolver proves coherent runtime/asset provenance.
	// An override's descriptor shape, executable path, or version is not proof.
	if (ephemeral && (configured || override))
		throw new EphemeralHostUnsupportedError(
			"Temporary sessions require the built-in session host; launch overrides are unsupported.",
		);
	if (configured) {
		const refusal = hostStorageCommandOverrideRefusal(true);
		if (refusal !== undefined) throw new HostStorageOverrideUnsupportedError(refusal);
		return configured;
	}
	return override?.() ?? resolveSdkInternalSpawnCommand("session-host-internal");
}

/**
 * What a session host inherits from this broker: not the `.env` files the broker loaded. A
 * host reads the user's own files again, and the project `.env` of its own directory. Only a
 * broker run in the foreground has a project `.env`, that of the directory it was started in.
 */
function sessionHostInheritedEnv(broker: Broker, cmd: LifecycleCommand): Record<string, string | undefined> {
	return gjcChildInheritedEnv("kind" in cmd ? cmd.env : process.env, broker.settings.agentDir);
}

/** The authenticated status capability and launch admission share this authority. */
export function supportsEphemeralSessions(broker: Broker): boolean {
	try {
		command(broker, true);
		return true;
	} catch {
		return false;
	}
}

function ephemeralLaunchRefusal(broker: Broker): BrokerResponse | undefined {
	try {
		command(broker, true);
		return undefined;
	} catch (error) {
		return fail("ephemeral_unsupported", String(error));
	}
}

/**
 * Reuses the ordinary lifecycle host bootstrap without performing its direct
 * process spawn. Broker-owned substrate providers receive this exact argv and
 * split inherited/child-specific environment contract as their only launch
 * authority for session.spawn.
 */
export type SpawnChildHostLaunch = {
	childId: string;
	cwd: string;
	stateRoot: string;
	argv: readonly string[];
	inheritedEnv: Readonly<Record<string, string>>;
	env: Readonly<Record<string, string>>;
	effectMarker: string;
	semanticReadyDeadlineAt: number;
	/**
	 * Broker-side bound for waiting on the host's own startup verdict after the
	 * semantic deadline (the same convention termination scheduling uses). The
	 * host does not promise its failure receipt by then.
	 */
	terminationStartDeadlineAt: number;
};

/**
 * The host-session storage module this broker verified and must hand to the session hosts it
 * launches. A configured but rejected or ambiguous module fails the launch instead of letting
 * the host fall back to plaintext file storage; an unset module preserves ordinary file storage.
 */
export function brokerHostSessionStorageModule(): string | undefined {
	const resolution = resolveConfiguredHostSessionStorageModule();
	if (resolution.kind === "unset") return undefined;
	if (resolution.kind === "trusted") return resolution.specifier;
	if (resolution.kind === "untrusted") {
		throw new Error(
			"Host session storage module provenance is not trusted; refusing to launch a session host without it.",
		);
	}
	if (resolution.kind === "rejected") {
		throw new Error(
			"Host session storage module configuration was rejected during project dotenv sanitization; refusing to launch a session host without it.",
		);
	}
	throw new Error(
		"Host session storage module provenance is incomplete; refusing to launch a session host without it.",
	);
}

/**
 * Refuses a session operation when an indexed session holds a host-store binding that the
 * currently configured provider or effective store cannot match. Keeps a managed filesystem
 * duplicate from substituting for a host-store-bound transcript.
 */
async function retainedHostStorageBindingRefusal(
	broker: Broker,
	sessionId: string,
	action: "resume" | "fork",
): Promise<BrokerResponse | undefined> {
	let configuredHostStorageModule: string | undefined;
	try {
		configuredHostStorageModule = brokerHostSessionStorageModule();
	} catch (error) {
		return fail("invalid_input", error instanceof Error ? error.message : String(error));
	}
	const configuredHostStorageIdentity =
		configuredHostStorageModule === undefined
			? undefined
			: await resolveCurrentHostSessionStorageIdentity(broker.settings.agentDir);
	const retained = broker.index.listSessions().sessions.filter(session => session.sessionId === sessionId);
	if (
		retained.some(
			session =>
				!hostSessionStorageBindingsMatch(
					{ module: session.hostStorageModule, identity: session.hostStorageIdentity },
					{ module: configuredHostStorageModule, identity: configuredHostStorageIdentity },
				),
		)
	)
		return fail(
			"unavailable",
			`Saved session is bound to a host session storage provider that does not match the configured provider or effective store; restore the bound provider to ${action}.`,
		);
	return undefined;
}

/**
 * Fork refusal follows the broker's resolved or rejected trusted provider state. A project
 * dotenv declaration alone is sanitized away by the child host and leaves the provider unset,
 * so it must not veto an otherwise ordinary file-backed fork. Configured but untrusted,
 * rejected or unprovable provider state still fails closed here.
 */
function hostStorageForkRefusal(): BrokerResponse | undefined {
	let configuredHostStorageModule: string | undefined;
	try {
		configuredHostStorageModule = brokerHostSessionStorageModule();
	} catch (error) {
		return fail("invalid_input", error instanceof Error ? error.message : String(error));
	}
	if (configuredHostStorageModule === undefined) return undefined;
	return fail("invalid_input", "A host-supplied session store supports create and resume, not fork.");
}

const hostedChildEnvironment = new Set([
	"PATH",
	"PATHEXT",
	"COMSPEC",
	"HOME",
	// Windows native tilde expansion reads the profile selector, not HOME.
	"USERPROFILE",
	"HOMEPATH",
	"TMPDIR",
	"TMP",
	"TEMP",
	"SYSTEMROOT",
	"WINDIR",
	"LANG",
	"LC_ALL",
	"TERM",
]);

function allowHostedChildVariable(name: string): boolean {
	const key = name.toUpperCase();
	return (
		hostedChildEnvironment.has(process.platform === "win32" ? key : name) ||
		key === "LOCALAPPDATA" ||
		key === "PROGRAMFILES" ||
		key === "PROGRAMFILES(X86)"
	);
}

/** Windows names ignore case, but a copied environment keeps the spelling it was set with. */
function hasRestriction(env: Record<string, string | undefined>, name: string): boolean {
	if (process.platform !== "win32") return env[name] === "1";
	return Object.entries(env).some(([key, value]) => value === "1" && key.toUpperCase() === name);
}

export function prepareSpawnChildHostLaunch(
	broker: Broker,
	input: {
		cwd: string;
		inheritedContext?: Omit<InheritedLaunchBinding, "childId">;
		modelId?: string;
		modelPreset?: string;
		childId?: string;
		receivedAt?: number;
		ephemeral?: boolean;
		hostStorageProbeToken?: string;
		spawnProvenance?: SpawnRelationV1;
		parentSurface?: "acp";
	},
): SpawnChildHostLaunch {
	const cwd = path.resolve(input.cwd);
	const childId = input.childId ?? randomUUID();
	const stateRoot = defaultStateRoot(cwd);
	const effectMarker = randomUUID();
	const deadlines = deriveLifecycleDeadlines(input.receivedAt ?? Date.now(), DEFAULT_READINESS_TIMEOUT_MS);
	const hostSessionStorageModule = input.ephemeral === true ? undefined : brokerHostSessionStorageModule();
	const request: SessionLifecycleLaunchRequest = {
		operation: "session.create",
		...(input.inheritedContext ? { inheritedContext: { ...input.inheritedContext, childId } } : {}),
		sessionId: childId,
		cwd,
		stateRoot,
		effectMarker,
		...deadlines,
		...(input.ephemeral === true ? { ephemeral: true } : {}),
		...(input.modelId === undefined ? {} : { modelId: input.modelId }),
		...(input.modelPreset === undefined ? {} : { modelPreset: input.modelPreset }),
		...(hostSessionStorageModule ? { hostSessionStorageModule } : {}),
		...(input.hostStorageProbeToken ? { hostStorageProbeToken: input.hostStorageProbeToken } : {}),
		...(input.spawnProvenance === undefined ? {} : { spawnProvenance: input.spawnProvenance }),
		...(input.parentSurface === undefined ? {} : { parentSurface: input.parentSurface }),
	};
	const cmd = command(broker, input.ephemeral === true);
	const inherited = sessionHostInheritedEnv(broker, cmd);
	const inheritedEnv = Object.fromEntries(
		Object.entries(inherited).filter(
			(entry): entry is [string, string] =>
				entry[0] !== "GJC_MASTER_CAPABILITY" &&
				typeof entry[1] === "string" &&
				(!input.inheritedContext || allowHostedChildVariable(entry[0])),
		),
	);
	return {
		childId,
		cwd,
		stateRoot,
		argv: [cmd.file, ...cmd.args],
		inheritedEnv,
		env: {
			// Apply the parent's plugin restriction before child discovery, without changing
			// a shared broker's environment or relaxing its own restrictions.
			...(input.inheritedContext
				? {
						GJC_NOTIFY: "off",
						GJC_NOTIFICATIONS: "0",
						...(hasRestriction(inherited, "GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN")
							? { GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN: "1" }
							: {}),
						// Broker recovery strips GJC_SESSION_*; do not turn a parent's policy into
						// an operator default for every other session the replacement broker starts.
						...(input.inheritedContext.disableProjectPlugins ? { GJC_SESSION_DISABLE_PROJECT_PLUGINS: "1" } : {}),
						...(hasRestriction(inherited, "GJC_DISABLE_PROJECT_PLUGINS")
							? { GJC_DISABLE_PROJECT_PLUGINS: "1" }
							: {}),
					}
				: {}),
			GJC_AGENT_DIR: broker.settings.agentDir,
			GJC_CODING_AGENT_DIR: broker.settings.agentDir,
			GJC_SESSION_ID: childId,
			GJC_STATE_ROOT: stateRoot,
			GJC_LIFECYCLE_REQUEST_ID: effectMarker,
			GJC_SDK_LIFECYCLE_REQUEST: JSON.stringify(request),
		},
		effectMarker,
		semanticReadyDeadlineAt: deadlines.semanticReadyDeadlineAt,
		terminationStartDeadlineAt: deadlines.terminationStartDeadlineAt,
	};
}

/**
 * Prepares a broker-owned host launch and, when a trusted host store is configured,
 * writes the provider probe the host must read before it can write a transcript.
 */
export async function prepareSpawnChildHostLaunchWithHostStorageProbe(
	broker: Broker,
	input: {
		cwd: string;
		inheritedContext?: Omit<InheritedLaunchBinding, "childId">;
		modelId?: string;
		modelPreset?: string;
		childId?: string;
		receivedAt?: number;
		ephemeral?: boolean;
		spawnProvenance?: SpawnRelationV1;
	},
): Promise<{ launch: SpawnChildHostLaunch; hostStorageProbeCleanup?: () => void }> {
	const childId = input.childId ?? randomUUID();
	let hostStorageProbeToken: string | undefined;
	let hostStorageProbeCleanup: (() => void) | undefined;
	if (input.ephemeral !== true) {
		const refusal = hostStorageCommandOverrideRefusal(sdkSessionCommandOverride() !== undefined);
		if (refusal !== undefined) throw new HostStorageOverrideUnsupportedError(refusal);
	}
	if (input.ephemeral !== true && brokerHostSessionStorageModule() !== undefined) {
		const token = randomUUID();
		hostStorageProbeToken = token;
		const loading = loadHostSessionStorage(undefined, { failOnRejected: true });
		if (loading) {
			try {
				const storage = await loading;
				ensureHostSessionStorageIdentity(storage, broker.settings.agentDir);
				const probePath = hostStorageProbePath(broker.settings.agentDir, childId, token);
				storage.writeTextSync(probePath, token);
				hostStorageProbeCleanup = () => {
					try {
						storage.unlinkSync(probePath);
					} catch {
						// Best-effort cleanup; the probe is outside transcript paths.
					}
				};
			} catch {
				// Keep the unproven token; a real host fails closed during provider verification.
			}
		}
	}
	try {
		const launch = prepareSpawnChildHostLaunch(broker, {
			...input,
			childId,
			...(hostStorageProbeToken ? { hostStorageProbeToken } : {}),
		});
		return { launch, ...(hostStorageProbeCleanup ? { hostStorageProbeCleanup } : {}) };
	} catch (error) {
		hostStorageProbeCleanup?.();
		throw error;
	}
}

const lifecycleMarkerPath = (root: string, id: string) => path.join(root, "sdk", `${id}.lifecycle.json`);
const lifecycleReadyPath = (root: string, id: string) => path.join(root, "sdk", `${id}.lifecycle.ready.json`);
const lifecycleFailurePath = (root: string, id: string, effectMarker: string) =>
	path.join(root, "sdk", `${id}.lifecycle.failure.${effectMarker}.json`);
const lifecycleFailurePromotionPath = (failurePath: string) => `${failurePath}.promoting`;
// No `.json` suffix: SDK endpoint scanners read every `*.json` in this directory.
const lifecycleStartupCommitName = (id: string) => `${id}.lifecycle.committed`;
type EffectMarker = { pid: number; effectMarker: string; incarnation: string };
type ReadyAuthority = {
	endpoint: Record<string, unknown>;
	endpointSource: string;
	endpointMtimeMs: number;
	endpointFileId?: string;
	endpointGeneration: number;
};
type ReadinessResult =
	| { kind: "ready"; authority: ReadyAuthority }
	| { kind: "startup_failed"; failure: SdkStartupFailure }
	| { kind: "ready_then_exited" }
	| { kind: "ready_probe_failed"; probe: ReadyAuthorityProbe }
	| { kind: "child_exited" }
	| { kind: "timeout"; stage: "readiness"; waitingFor: string };
type BrokerIndex = Pick<Broker, "index">;
const processIncarnationReadersForTest = new WeakMap<BrokerIndex, (pid: number) => string | undefined>();

export function setProcessIncarnationForTest(
	broker: Broker,
	value: ((pid: number) => string | undefined) | undefined,
): void {
	if (value) processIncarnationReadersForTest.set(broker, value);
	else processIncarnationReadersForTest.delete(broker);
}

export function processIncarnationForBroker(broker: BrokerIndex, pid: number): string | undefined {
	const reader = processIncarnationReadersForTest.get(broker);
	return reader ? reader(pid) : processIncarnation(pid);
}
function hasProcessIncarnationAuthority(): boolean {
	return processIncarnation(process.pid) !== undefined;
}

function hasObservedProcessExit(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

type StableProcessExitObserver = {
	hasExited(): boolean;
};

/**
 * Pin the indexed process before shutdown so exit remains observable after it
 * becomes a zombie. `kill(pid, 0)` and `/proc/<pid>/stat` continue to describe
 * an unreaped zombie as present, which otherwise makes a timely SIGTERM exit
 * look unverifiable and incorrectly escalates the close to terminal uncertainty.
 */
function stableProcessExitObserverForIncarnation(
	pid: number,
	incarnation: string | undefined,
): StableProcessExitObserver | undefined {
	if (!incarnation) return undefined;
	try {
		const reference = nativeLifecycle().Process.fromPid(pid);
		if (!reference || reference.incarnation !== incarnation) return undefined;
		return { hasExited: () => reference.status() === "exited" };
	} catch {
		return undefined;
	}
}

function stableProcessExitObserver(record: CloseRecord): StableProcessExitObserver | undefined {
	return stableProcessExitObserverForIncarnation(record.pid, record.processIncarnation);
}

function observedProcessExited(
	pid: number,
	expectedIncarnation: string | undefined,
	observer: StableProcessExitObserver | undefined,
): boolean {
	try {
		if (observer?.hasExited()) return true;
	} catch {}
	if (hasObservedProcessExit(pid)) return true;
	if (process.platform !== "linux" || !expectedIncarnation?.startsWith("linux:")) return false;
	const probe = probeLinuxProcPidSync(pid);
	return probe.kind === "live" && probe.state === "Z" && `linux:${probe.startTime}` === expectedIncarnation;
}

function isEffectMarker(value: unknown): value is EffectMarker {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const marker = value as Record<string, unknown>;
	return (
		typeof marker.pid === "number" &&
		Number.isSafeInteger(marker.pid) &&
		marker.pid > 0 &&
		typeof marker.effectMarker === "string" &&
		/^[A-Za-z0-9._-]+$/.test(marker.effectMarker) &&
		marker.effectMarker.length <= MAX_EFFECT_MARKER_LENGTH &&
		typeof marker.incarnation === "string" &&
		marker.incarnation.length > 0 &&
		marker.incarnation.length <= MAX_PROCESS_INCARNATION_LENGTH
	);
}

function isExactEffectMarker(value: unknown): value is EffectMarker {
	return (
		isEffectMarker(value) &&
		Object.keys(value).length === 3 &&
		Object.keys(value).every(key => key === "pid" || key === "effectMarker" || key === "incarnation")
	);
}

function sameEffectMarker(left: EffectMarker, right: EffectMarker): boolean {
	return left.pid === right.pid && left.effectMarker === right.effectMarker && left.incarnation === right.incarnation;
}

async function readEffectMarker(file: string): Promise<EffectMarker | undefined> {
	try {
		const captured = captureLifecycleFile(file, true, true);
		if (!captured) return undefined;
		const marker: unknown = parseLifecycleJson(captured.bytes);
		return isExactEffectMarker(marker) ? marker : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Retires stale lifecycle markers only when their exact owner is proven gone. These
 * files are launch bookkeeping, not authority for a future process: retaining
 * an abandoned marker indefinitely turns unrelated launch failures into
 * cleanup uncertainty. Unreadable, malformed, linked, and live markers are
 * deliberately left untouched.
 */
export async function reapDeadLifecycleMarkers(
	root: string,
	limit = BROKER_DEAD_REGISTRATION_SWEEP_LIMIT,
): Promise<number> {
	let directory: string;
	let directoryIdentity: { dev: bigint; ino: bigint };
	try {
		const canonicalRoot = fsSync.realpathSync(root);
		directory = path.join(canonicalRoot, "sdk");
		const directoryStat = fsSync.lstatSync(directory, { bigint: true });
		if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return 0;
		directoryIdentity = { dev: directoryStat.dev, ino: directoryStat.ino };
	} catch {
		return 0;
	}
	const inspectionLimit = Math.max(0, limit);
	if (inspectionLimit === 0) return 0;
	let directoryHandle: fsSync.Dir;
	try {
		directoryHandle = await fs.opendir(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		return 0;
	}
	let reaped = 0;
	let inspected = 0;
	for await (const entry of directoryHandle) {
		if (inspected >= inspectionLimit) break;
		const name = entry.name;
		if (!entry.isFile() || !name.endsWith(".lifecycle.json")) continue;
		inspected += 1;
		const id = name.slice(0, -".lifecycle.json".length);
		if (!isCanonicalSessionId(id)) continue;
		const markerPath = path.join(directory, name);
		const marker = await readEffectMarker(markerPath);
		if (!marker || observeProcess(marker.pid, marker.incarnation) !== "exited") continue;
		let primary: LifecycleFileCapture | undefined;
		try {
			primary = captureLifecycleFile(markerPath, true, true);
		} catch {
			continue;
		}
		if (!primary || Date.now() - Number(primary.identity.mtimeNs / 1_000_000n) < DEAD_LIFECYCLE_MARKER_EXPIRY_MS)
			continue;
		const readyPath = lifecycleReadyPath(path.dirname(directory), id);
		let ready: LifecycleFileCapture | undefined;
		try {
			ready = captureLifecycleFile(readyPath, true, true);
		} catch {
			continue;
		}
		if (ready) {
			try {
				const readyMarker = parseLifecycleJson(ready.bytes);
				if (!isExactEffectMarker(readyMarker) || !sameEffectMarker(readyMarker, marker)) continue;
			} catch {
				continue;
			}
		}
		try {
			const currentParent = lifecycleParentIdentity(directory);
			if (
				!currentParent ||
				BigInt(currentParent.dev) !== directoryIdentity.dev ||
				BigInt(currentParent.ino) !== directoryIdentity.ino
			)
				continue;
			const currentPrimary = captureLifecycleFile(markerPath, true, true);
			const currentReady = ready ? captureLifecycleFile(readyPath, true, true)?.identity : undefined;
			if (
				!currentPrimary ||
				!sameLifecycleCleanupIdentity(
					currentPrimary.identity,
					serializeCleanupIdentity({ ...primary.identity, size: Number(primary.identity.size) }),
				) ||
				(ready &&
					(!currentReady ||
						!sameLifecycleCleanupIdentity(
							currentReady,
							serializeCleanupIdentity({ ...ready.identity, size: Number(ready.identity.size) }),
						)))
			)
				continue;
			const currentMarker = parseLifecycleJson(currentPrimary.bytes);
			if (!isExactEffectMarker(currentMarker) || !sameEffectMarker(currentMarker, marker)) continue;
			if (
				ready &&
				!nativeLifecycle().exactUnlinkDirect(readyPath, {
					...ready.identity,
					parentDev: directoryIdentity.dev,
					parentIno: directoryIdentity.ino,
					quarantineName: `.gjc-reap-${randomUUID()}-${path.basename(readyPath)}`,
				}).ok
			)
				continue;
			// The owner marker is what finds this id again; retire its commit first.
			if (!retireLifecycleStartupCommit(directory, id, marker)) continue;
			if (
				!nativeLifecycle().exactUnlinkDirect(markerPath, {
					...primary.identity,
					parentDev: directoryIdentity.dev,
					parentIno: directoryIdentity.ino,
					quarantineName: `.gjc-reap-${randomUUID()}-${name}`,
				}).ok
			)
				continue;
		} catch {
			continue;
		}
		reaped += 1;
	}
	return reaped;
}

/**
 * Retires one launch id's lifecycle marker pair after its recorded owner has
 * exited. Unlike the bounded background sweep, this launch-local repair is
 * not age-gated and does not require the ready sibling to contain the same
 * effect marker: the primary marker is the owner authority for this id.
 */
type RetireExitedLifecycleMarkerPairHook = () => void | Promise<void>;

async function retireExitedLifecycleMarkerPairImpl(
	root: string,
	id: string,
	afterObservation?: RetireExitedLifecycleMarkerPairHook,
): Promise<boolean> {
	if (!isCanonicalSessionId(id)) return false;
	let directory: string;
	let directoryIdentity: { dev: bigint; ino: bigint };
	try {
		const canonicalRoot = fsSync.realpathSync(root);
		directory = path.join(canonicalRoot, "sdk");
		const directoryStat = fsSync.lstatSync(directory, { bigint: true });
		if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return false;
		directoryIdentity = { dev: directoryStat.dev, ino: directoryStat.ino };
	} catch {
		return false;
	}
	const markerPath = lifecycleMarkerPath(path.dirname(directory), id);
	let primary: LifecycleFileCapture | undefined;
	try {
		primary = captureLifecycleFile(markerPath, true, true);
	} catch {
		return false;
	}
	if (!primary) return false;
	let marker: EffectMarker;
	try {
		const parsed = parseLifecycleJson(primary.bytes);
		if (!isExactEffectMarker(parsed)) return false;
		marker = parsed;
	} catch {
		return false;
	}
	if (observeProcess(marker.pid, marker.incarnation) !== "exited") return false;
	await afterObservation?.();
	const readyPath = lifecycleReadyPath(path.dirname(directory), id);
	let ready: LifecycleFileCapture | undefined;
	try {
		ready = captureLifecycleFile(readyPath, true, true);
	} catch {
		return false;
	}
	try {
		const currentParent = lifecycleParentIdentity(directory);
		if (
			!currentParent ||
			BigInt(currentParent.dev) !== directoryIdentity.dev ||
			BigInt(currentParent.ino) !== directoryIdentity.ino
		)
			return false;
		const currentPrimary = captureLifecycleFile(markerPath, true, true);
		await afterObservation?.();
		if (
			!currentPrimary ||
			!sameLifecycleCleanupIdentity(
				currentPrimary.identity,
				serializeCleanupIdentity({ ...primary.identity, size: Number(primary.identity.size) }),
			)
		)
			return false;
		const currentMarker = parseLifecycleJson(currentPrimary.bytes);
		if (!isExactEffectMarker(currentMarker) || !sameEffectMarker(currentMarker, marker)) return false;
		if (ready) {
			const currentReady = captureLifecycleFile(readyPath, true, true);
			if (
				!currentReady ||
				!sameLifecycleCleanupIdentity(
					currentReady.identity,
					serializeCleanupIdentity({ ...ready.identity, size: Number(ready.identity.size) }),
				)
			)
				return false;
			const removedReady = nativeLifecycle().exactUnlinkDirect(readyPath, {
				...ready.identity,
				parentDev: directoryIdentity.dev,
				parentIno: directoryIdentity.ino,
				quarantineName: `.gjc-reap-${randomUUID()}-${path.basename(readyPath)}`,
			});
			if (!removedReady.ok && removedReady.code !== "not_found") return false;
		}
		if (!retireLifecycleStartupCommit(directory, id, marker)) return false;
		const removedMarker = nativeLifecycle().exactUnlinkDirect(markerPath, {
			...primary.identity,
			parentDev: directoryIdentity.dev,
			parentIno: directoryIdentity.ino,
			quarantineName: `.gjc-reap-${randomUUID()}-${path.basename(markerPath)}`,
		});
		return removedMarker.ok || removedMarker.code === "not_found";
	} catch {
		return false;
	}
}

export async function retireExitedLifecycleMarkerPair(root: string, id: string): Promise<boolean> {
	return retireExitedLifecycleMarkerPairImpl(root, id);
}

export async function retireExitedLifecycleMarkerPairForTest(
	root: string,
	id: string,
	afterObservation: RetireExitedLifecycleMarkerPairHook,
): Promise<boolean> {
	return retireExitedLifecycleMarkerPairImpl(root, id, afterObservation);
}

export async function writeEffectMarker(root: string, id: string, marker: EffectMarker): Promise<void> {
	const directory = path.join(root, "sdk");
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	const temporary = path.join(directory, `.${id}.lifecycle.${randomUUID()}.tmp`);
	const handle = await fs.open(
		temporary,
		fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_WRONLY,
		0o600,
	);
	try {
		await handle.writeFile(canonicalJson(marker));
		await handle.sync();
	} finally {
		await handle.close();
	}
	try {
		await fs.rename(temporary, lifecycleMarkerPath(root, id));
		await syncDirectory(directory);
	} finally {
		await fs.rm(temporary, { force: true });
	}
}

/**
 * The host's irreversible startup commit. Unlike the readiness marker, which
 * becomes visible before the host's last cutoff check and can still be revoked,
 * the host writes this only after startup completed, when no startup rollback
 * path can run any more. It names the owner and a digest of the lifecycle
 * marker, never the marker itself: the marker doubles as the host's close
 * capability, and a record left behind by a crash must not carry it.
 */
type LifecycleStartupCommit = { pid: number; incarnation: string; effectMarkerSha256: string };

function lifecycleStartupCommit(owner: EffectMarker): LifecycleStartupCommit {
	return {
		pid: owner.pid,
		incarnation: owner.incarnation,
		effectMarkerSha256: createHash("sha256").update(owner.effectMarker).digest("hex"),
	};
}

/** The commit file when it is an exact bounded regular file naming exactly `owner`. */
function captureLifecycleStartupCommit(
	directory: string,
	id: string,
	owner: EffectMarker,
): { kind: "absent" } | { kind: "other" } | { kind: "owned"; capture: LifecycleFileCapture } {
	const capture = captureLifecycleFile(path.join(directory, lifecycleStartupCommitName(id)), true, true);
	if (!capture) return { kind: "absent" };
	let value: unknown;
	try {
		value = parseLifecycleJson(capture.bytes);
	} catch {
		return { kind: "other" };
	}
	const expected = lifecycleStartupCommit(owner);
	if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "other" };
	const record = value as Record<string, unknown>;
	return Object.keys(record).length === 3 &&
		record.pid === expected.pid &&
		record.incarnation === expected.incarnation &&
		record.effectMarkerSha256 === expected.effectMarkerSha256
		? { kind: "owned", capture }
		: { kind: "other" };
}

/**
 * Host side: record that startup committed. Call only after startup can no
 * longer roll back. Written through an exclusive temp file and an atomic rename,
 * so a reader never sees a partial record.
 */
export async function writeSessionLifecycleStartupCommit(
	root: string,
	id: string,
	effectMarker: string,
): Promise<void> {
	const incarnation = processIncarnation(process.pid);
	if (!incarnation) throw new Error("Lifecycle child has no readable OS incarnation.");
	const directory = path.join(root, "sdk");
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	const temporary = path.join(directory, `.${lifecycleStartupCommitName(id)}.${randomUUID()}.tmp`);
	const handle = await fs.open(
		temporary,
		fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_WRONLY,
		0o600,
	);
	// The exclusive temp name is ours alone; remove it on every path, including
	// a failed write, sync, or close before the rename.
	try {
		try {
			await handle.writeFile(canonicalJson(lifecycleStartupCommit({ pid: process.pid, incarnation, effectMarker })));
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(temporary, path.join(directory, lifecycleStartupCommitName(id)));
		await syncDirectory(directory);
	} finally {
		await fs.rm(temporary, { force: true });
	}
}

/** Broker side: whether the host launched as `expected` committed its startup. */
export function hasSessionLifecycleStartupCommit(root: string, id: string, expected: EffectMarker): boolean {
	try {
		return captureLifecycleStartupCommit(path.join(root, "sdk"), id, expected).kind === "owned";
	} catch {
		return false;
	}
}

/**
 * Removes the startup commit only when it names exactly `owner`, by exact file
 * identity. Returns false when an owned record could not be removed; a record
 * naming another owner is left in place.
 */
function retireLifecycleStartupCommit(directory: string, id: string, owner: EffectMarker): boolean {
	try {
		const parent = lifecycleParentIdentity(directory);
		if (!parent) return false;
		const commit = captureLifecycleStartupCommit(directory, id, owner);
		if (commit.kind !== "owned") return true;
		const file = path.join(directory, lifecycleStartupCommitName(id));
		const removed = nativeLifecycle().exactUnlinkDirect(file, {
			...commit.capture.identity,
			parentDev: BigInt(parent.dev),
			parentIno: BigInt(parent.ino),
			quarantineName: `.gjc-reap-${randomUUID()}-${path.basename(file)}`,
		});
		return removed.ok || removed.code === "not_found";
	} catch {
		return false;
	}
}

/** Host side: withdraw this process's startup commit during graceful shutdown. */
export function removeSessionLifecycleStartupCommit(root: string, id: string, effectMarker: string): boolean {
	const incarnation = processIncarnation(process.pid);
	if (!incarnation) return false;
	return retireLifecycleStartupCommit(path.join(root, "sdk"), id, { pid: process.pid, incarnation, effectMarker });
}

export class LifecycleReadinessCleanupError extends Error {
	constructor(cause: unknown) {
		super("Lifecycle readiness marker cleanup could not be proven.", { cause });
		this.name = "LifecycleReadinessCleanupError";
	}
}

type LifecyclePublicationIdentity = {
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	sha256: string;
};

async function captureOpenedLifecycleFileIdentity(
	handle: fs.FileHandle,
): Promise<LifecyclePublicationIdentity & { nlink: bigint }> {
	const stat = await handle.stat({ bigint: true });
	if (
		!stat.isFile() ||
		stat.nlink !== 1n ||
		stat.size > BigInt(MAX_LIFECYCLE_METADATA_BYTES) ||
		!Number.isSafeInteger(Number(stat.size))
	)
		throw new Error("Lifecycle temporary file identity is invalid.");
	const contents = Buffer.alloc(Number(stat.size));
	const { bytesRead } = await handle.read(contents, 0, contents.length, 0);
	if (bytesRead !== contents.length) throw new Error("Lifecycle temporary file changed during identity capture.");
	const current = await handle.stat({ bigint: true });
	if (
		!current.isFile() ||
		current.dev !== stat.dev ||
		current.ino !== stat.ino ||
		current.nlink !== stat.nlink ||
		current.size !== stat.size ||
		current.mtimeNs !== stat.mtimeNs
	)
		throw new Error("Lifecycle temporary file changed during identity capture.");
	return {
		dev: stat.dev,
		ino: stat.ino,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		sha256: createHash("sha256").update(contents).digest("hex"),
		nlink: stat.nlink,
	};
}

function removeLifecyclePublicationFile(
	file: string,
	identity: LifecyclePublicationIdentity,
	parent: { dev: bigint; ino: bigint },
	allowHardLink = false,
): boolean {
	try {
		const result = nativeLifecycle().exactUnlinkDirect(file, {
			...identity,
			...(allowHardLink ? { allowHardLink: true } : {}),
			parentDev: parent.dev,
			parentIno: parent.ino,
			quarantineName: `.gjc-reap-${randomUUID()}-${path.basename(file)}`,
		});
		return result.ok || result.code === "not_found";
	} catch {
		return false;
	}
}

function removeOwnedLifecycleReadyMarker(
	root: string,
	id: string,
	identity: LifecyclePublicationIdentity,
	parent: { dev: bigint; ino: bigint },
): boolean {
	return removeLifecyclePublicationFile(lifecycleReadyPath(root, id), identity, parent);
}

/** The child writes this only after its endpoint and semantic ready event are both live. */
export async function writeSessionLifecycleReady(
	root: string,
	id: string,
	effectMarker: string,
	canPublish: () => boolean = () => true,
	onPublishing?: (revoke: () => Promise<boolean>) => void,
	onPublished?: () => void,
): Promise<void> {
	const incarnation = processIncarnation(process.pid);
	if (!incarnation) throw new Error("Lifecycle child has no readable OS incarnation.");
	const native = nativeLifecycle();
	const directory = path.join(root, "sdk");
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	const parent = lifecycleParentIdentity(directory);
	if (!parent) throw new Error("Lifecycle readiness directory identity is unavailable.");
	const parentIdentity = { dev: BigInt(parent.dev), ino: BigInt(parent.ino) };
	const temporary = path.join(directory, `.${id}.lifecycle.ready.${randomUUID()}.tmp`);
	const readyPath = lifecycleReadyPath(root, id);

	let handle: fs.FileHandle | undefined;
	let published = false;
	let placeholderHandle: fs.FileHandle | undefined;
	let temporaryCreatedByUs = false;
	let placeholderCreatedByUs = false;
	let publicationAttempted = false;
	let publicationIdentity: (NativeExactFileIdentity & LifecyclePublicationIdentity) | undefined;
	let placeholderIdentity: (LifecyclePublicationIdentity & { nlink: bigint }) | undefined;
	let directoryChanged = false;
	let retainedPublicationPath: string | undefined;
	let revocation: Promise<boolean> | undefined;
	const parentStillOwned = (): boolean => {
		const current = lifecycleParentIdentity(directory);
		return current !== undefined && current.dev === parent.dev && current.ino === parent.ino;
	};
	const capturePublicationIdentity = async (
		fileHandle: fs.FileHandle,
		file: string,
	): Promise<NativeExactFileIdentity & LifecyclePublicationIdentity> => ({
		...(await captureOpenedLifecycleFileIdentity(fileHandle)),
		parentDev: parentIdentity.dev,
		parentIno: parentIdentity.ino,
		quarantineName: `.gjc-reap-${randomUUID()}-${path.basename(file)}`,
	});
	const revoke = (): Promise<boolean> => {
		if (revocation) return revocation;
		const identity = publicationIdentity;
		if (!identity) return Promise.resolve(false);
		revocation = Promise.resolve().then(() => {
			try {
				const result = native.exactUnlinkDirect(readyPath, identity);
				return result.ok || result.code === "not_found";
			} catch {
				return false;
			}
		});
		return revocation;
	};
	try {
		handle = await fs.open(
			temporary,
			fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_RDWR,
			0o600,
		);
		temporaryCreatedByUs = true;
		directoryChanged = true;
		const contents = Buffer.from(canonicalJson({ pid: process.pid, effectMarker, incarnation }), "utf8");
		await handle.writeFile(contents);
		await handle.sync();
		publicationIdentity = await capturePublicationIdentity(handle, readyPath);
		if (publicationIdentity.sha256 !== createHash("sha256").update(contents).digest("hex"))
			throw new Error("Lifecycle readiness temp contents changed during startup.");
		await handle.close();
		handle = undefined;
		if (!canPublish()) throw new Error("Lifecycle readiness cutoff passed before publication.");
		if (!parentStillOwned()) throw new Error("Lifecycle readiness directory identity changed before publication.");
		placeholderHandle = await fs.open(
			readyPath,
			fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_RDWR,
			0o600,
		);
		placeholderCreatedByUs = true;
		directoryChanged = true;
		await placeholderHandle.sync();
		placeholderIdentity = await captureOpenedLifecycleFileIdentity(placeholderHandle);
		if (placeholderIdentity.size !== 0n || placeholderIdentity.nlink !== 1n)
			throw new Error("Lifecycle readiness placeholder identity is invalid.");
		await placeholderHandle.close();
		placeholderHandle = undefined;
		if (!parentStillOwned()) throw new Error("Lifecycle readiness directory identity changed before commit.");
		if (!canPublish()) throw new Error("Lifecycle readiness cutoff passed before publication commit.");
		publicationAttempted = true;
		const publication = nativeLifecycle().exactReplacePath(
			temporary,
			readyPath,
			{
				...publicationIdentity,
				parentDev: parentIdentity.dev,
				parentIno: parentIdentity.ino,
			},
			{
				...placeholderIdentity,
				parentDev: parentIdentity.dev,
				parentIno: parentIdentity.ino,
			},
		);
		if (!publication.ok || publication.retainedPlaceholderPath || publication.retainedUnknownPath) {
			retainedPublicationPath = publication.retainedPlaceholderPath ?? publication.retainedUnknownPath;
			throw new Error(`Lifecycle readiness atomic publication failed: ${publication.code ?? "unknown"}.`);
		}
		published = true;
		temporaryCreatedByUs = false;
		placeholderCreatedByUs = false;
		onPublishing?.(revoke);
		await syncDirectory(directory);
		if (!parentStillOwned()) throw new Error("Lifecycle readiness directory identity changed after publication.");
		if (!canPublish()) throw new Error("Lifecycle readiness cutoff passed during publication.");
		onPublished?.();
	} catch (error) {
		const cleanupErrors: unknown[] = [];
		if (temporaryCreatedByUs && !publicationIdentity && handle) {
			try {
				publicationIdentity = await capturePublicationIdentity(handle, readyPath);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (placeholderCreatedByUs && !placeholderIdentity && placeholderHandle) {
			try {
				placeholderIdentity = await captureOpenedLifecycleFileIdentity(placeholderHandle);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (handle) {
			try {
				await handle.close();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (placeholderHandle) {
			try {
				await placeholderHandle.close();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		const parentIsStillOwned = parentStillOwned();
		if (!parentIsStillOwned)
			cleanupErrors.push(new Error("Lifecycle readiness temporary parent identity changed during publication."));
		if (retainedPublicationPath)
			cleanupErrors.push(new Error("Native readiness publication retained an unresolved path."));
		if (parentIsStillOwned) {
			let readyPathRemoved = false;
			if ((published || publicationAttempted) && publicationIdentity)
				readyPathRemoved = removeOwnedLifecycleReadyMarker(root, id, publicationIdentity, parentIdentity);
			if (!readyPathRemoved && placeholderCreatedByUs && placeholderIdentity)
				readyPathRemoved = removeLifecyclePublicationFile(readyPath, placeholderIdentity, parentIdentity);
			if ((published || publicationAttempted || placeholderCreatedByUs) && !readyPathRemoved)
				cleanupErrors.push(new Error("Lifecycle readiness authority could not be exactly revoked."));
			if (temporaryCreatedByUs) {
				if (
					!publicationIdentity ||
					!removeLifecyclePublicationFile(temporary, publicationIdentity, parentIdentity, true)
				)
					cleanupErrors.push(new Error("The exact lifecycle readiness temp file could not be removed."));
			}
		}
		if (directoryChanged && parentIsStillOwned) {
			try {
				await syncDirectory(directory);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (cleanupErrors.length > 0)
			throw new LifecycleReadinessCleanupError(new AggregateError([error, ...cleanupErrors]));
		throw error;
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
}

export interface LifecycleTranscriptEvidence {
	digest: string;
	identity: SessionLifecycleTranscriptIdentity;
}

export type LifecycleFailureArtifact = EffectMarker &
	SdkStartupFailure & {
		rollback: SdkStartupRollbackResult;
		transcript?: LifecycleTranscriptEvidence;
	};

/** Lifecycle artifact digests: byte-stable; `undefined`-valued keys are kept (unlike ./canonical-json.ts, which omits them). */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
		.join(",")}}`;
}

function isRollbackResult(value: unknown): value is SdkStartupRollbackResult {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		Object.keys(record).length === 5 &&
		(record.endpointGeneration === null ||
			(typeof record.endpointGeneration === "number" &&
				Number.isSafeInteger(record.endpointGeneration) &&
				record.endpointGeneration > 0)) &&
		typeof record.fenced === "boolean" &&
		typeof record.runtimeRemoved === "boolean" &&
		typeof record.hostStopped === "boolean" &&
		typeof record.brokerRegistrationReleased === "boolean"
	);
}

function isLifecycleTranscriptEvidence(value: unknown): value is LifecycleTranscriptEvidence {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		Object.keys(record).length === 2 &&
		typeof record.digest === "string" &&
		/^[a-f0-9]{64}$/.test(record.digest) &&
		isSessionLifecycleTranscriptIdentity(record.identity) &&
		record.digest === record.identity.sha256
	);
}

function isSdkStartupFailure(value: unknown): value is SdkStartupFailure {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const failure = value as Record<string, unknown>;
	const keys = Object.keys(failure);
	if (
		!keys.every(
			key => key === "phase" || key === "reason" || key === "message" || key === "code" || key === "details",
		) ||
		(failure.phase !== "registration" && failure.phase !== "startup") ||
		(failure.reason !== "disabled" &&
			failure.reason !== "ineligible" &&
			failure.reason !== "factory_absent" &&
			failure.reason !== "runner_absent" &&
			failure.reason !== "admission_timeout" &&
			failure.reason !== "pending" &&
			failure.reason !== "failed") ||
		typeof failure.message !== "string" ||
		Buffer.byteLength(failure.message) === 0 ||
		Buffer.byteLength(failure.message) > 512
	)
		return false;
	if (failure.code === undefined && failure.details === undefined) return keys.length === 3;
	return keys.length === 5 && (isModelProfileError(failure) || isSessionHeldStartupFailure(failure));
}

/** A host's refused claim: `details` is `{}` or `{ holder }` with exactly a valid surface and pid. */
function isSessionHeldStartupFailure(failure: Record<string, unknown>): boolean {
	if (failure.code !== SDK_STARTUP_SESSION_HELD_CODE) return false;
	const details = failure.details;
	if (typeof details !== "object" || details === null || Array.isArray(details)) return false;
	const keys = Object.keys(details);
	if (keys.length === 0) return true;
	const holder = (details as { holder?: unknown }).holder;
	return (
		keys.length === 1 &&
		keys[0] === "holder" &&
		typeof holder === "object" &&
		holder !== null &&
		Object.keys(holder).length === 2 &&
		sessionOwnerHolderSummary(holder) !== undefined
	);
}

function isLifecycleFailureArtifact(value: unknown): value is LifecycleFailureArtifact {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	if (!isEffectMarker(record)) return false;
	const artifact = value as LifecycleFailureArtifact;
	return (
		Object.keys(record).length ===
			7 + (artifact.code === undefined ? 0 : 2) + (artifact.transcript === undefined ? 0 : 1) &&
		isSdkStartupFailure({
			phase: artifact.phase,
			reason: artifact.reason,
			message: artifact.message,
			...(artifact.code === undefined ? {} : { code: artifact.code, details: artifact.details }),
		}) &&
		isRollbackResult(artifact.rollback) &&
		(artifact.transcript === undefined || isLifecycleTranscriptEvidence(artifact.transcript))
	);
}

async function syncDirectory(directory: string): Promise<void> {
	// Windows does not support fsync on directory handles. File contents and
	// lifecycle markers are still written through the normal atomic path; the
	// directory durability barrier is a POSIX-only operation.
	if (process.platform === "win32") return;
	const handle = await fs.open(directory, fsSync.constants.O_RDONLY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export class LifecycleFailurePublicationCleanupError extends Error {
	readonly unresolvedPaths: readonly string[];
	constructor(cause: unknown, unresolvedPaths: readonly string[] = []) {
		super("Lifecycle failure receipt cleanup could not be proven.", { cause });
		this.name = "LifecycleFailurePublicationCleanupError";
		this.unresolvedPaths = [...unresolvedPaths];
	}
}

function unresolvedLifecycleFailurePaths(error: unknown): readonly string[] {
	try {
		return error instanceof LifecycleFailurePublicationCleanupError ? error.unresolvedPaths : [];
	} catch {
		return [];
	}
}

function removeOwnedFailurePublicationFile(
	file: string,
	identity: LifecyclePublicationIdentity,
	parent: { dev: bigint; ino: bigint },
): boolean {
	try {
		const result = nativeLifecycle().exactUnlinkDirect(file, {
			...identity,
			allowHardLink: true,
			parentDev: parent.dev,
			parentIno: parent.ino,
			quarantineName: `.gjc-reap-${randomUUID()}-${path.basename(file)}`,
		});
		return result.ok || result.code === "not_found";
	} catch {
		return false;
	}
}

function incompleteFailureArtifact(artifact: LifecycleFailureArtifact): LifecycleFailureArtifact {
	return {
		...artifact,
		rollback: {
			endpointGeneration: artifact.rollback.endpointGeneration,
			fenced: false,
			runtimeRemoved: false,
			hostStopped: false,
			brokerRegistrationReleased: false,
		},
	};
}

function hasCompleteFailureRollback(rollback: SdkStartupRollbackResult): boolean {
	return rollback.fenced && rollback.runtimeRemoved && rollback.hostStopped && rollback.brokerRegistrationReleased;
}

type LifecycleFailurePromotionFence = { path: string; identity: LifecyclePublicationIdentity };

async function writeLifecycleFailurePromotionFence(
	target: string,
	artifact: LifecycleFailureArtifact,
	artifactBytes: Buffer,
	parent: { dev: bigint; ino: bigint },
	parentStillOwned: () => boolean,
): Promise<LifecycleFailurePromotionFence> {
	const fencePath = lifecycleFailurePromotionPath(target);
	const bytes = Buffer.from(
		canonicalJson({
			pid: artifact.pid,
			effectMarker: artifact.effectMarker,
			incarnation: artifact.incarnation,
			artifactDigest: createHash("sha256").update(artifactBytes).digest("hex"),
		}),
		"utf8",
	);
	let handle: fs.FileHandle | undefined;
	let createdByUs = false;
	let identity: (LifecyclePublicationIdentity & { nlink: bigint }) | undefined;
	try {
		if (!parentStillOwned()) throw new Error("Lifecycle failure receipt parent changed before promotion fencing.");
		handle = await fs.open(
			fencePath,
			fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_RDWR,
			0o600,
		);
		createdByUs = true;
		await handle.writeFile(bytes);
		await handle.sync();
		identity = await captureOpenedLifecycleFileIdentity(handle);
		if (identity.sha256 !== createHash("sha256").update(bytes).digest("hex"))
			throw new Error("Lifecycle failure receipt promotion fence changed during setup.");
		await handle.close();
		handle = undefined;
		return { path: fencePath, identity };
	} catch (error) {
		const cleanupErrors: unknown[] = [];
		if (handle && createdByUs && !identity) {
			try {
				identity = await captureOpenedLifecycleFileIdentity(handle);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (handle) {
			try {
				await handle.close();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (createdByUs) {
			if (!identity) cleanupErrors.push(new Error("Lifecycle failure promotion fence identity is unavailable."));
			else if (!removeLifecyclePublicationFile(fencePath, identity, parent))
				cleanupErrors.push(new Error("Lifecycle failure promotion fence could not be exactly removed."));
		}
		if (cleanupErrors.length > 0)
			throw new LifecycleFailurePublicationCleanupError(
				new AggregateError([error, ...cleanupErrors], "Lifecycle failure promotion fence cleanup failed."),
			);
		throw error;
	}
}

/**
 * Reconcile a promotion fence left by a crash after fencing but before removal.
 * Returns true if the fence was validated and removed; false if it remains (fail-closed).
 */
async function reconcileLifecycleFailurePromotionFence(
	target: string,
	expected: EffectMarker,
	parent: { dev: bigint; ino: bigint },
): Promise<boolean> {
	const fencePath = lifecycleFailurePromotionPath(target);
	const parentPath = path.dirname(target);
	const parentIdentity = lifecycleParentIdentity(parentPath);

	// If parent changed, stay fail-closed
	if (!parentIdentity || parentIdentity.dev !== parent.dev.toString() || parentIdentity.ino !== parent.ino.toString())
		return false;

	let fenceHandle: fs.FileHandle | undefined;
	try {
		// Try to read the fence to get the expected artifact digest
		fenceHandle = await fs.open(fencePath, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
		const fenceStat = await fenceHandle.stat({ bigint: true });

		if (!fenceStat.isFile() || fenceStat.nlink !== 1n || fenceStat.size > 4096n) {
			// Invalid fence file; stay fail-closed
			await fenceHandle.close();
			return false;
		}

		const fenceBytes = Buffer.alloc(Number(fenceStat.size) + 1);
		const { bytesRead } = await fenceHandle.read(fenceBytes, 0, fenceBytes.length, 0);
		await fenceHandle.close();
		fenceHandle = undefined;

		if (bytesRead > 4096) return false;

		const fenceContent: unknown = parseLifecycleJson(fenceBytes.subarray(0, bytesRead));
		if (
			typeof fenceContent !== "object" ||
			fenceContent === null ||
			typeof (fenceContent as Record<string, unknown>).pid !== "number" ||
			typeof (fenceContent as Record<string, unknown>).effectMarker !== "string" ||
			typeof (fenceContent as Record<string, unknown>).incarnation !== "string" ||
			typeof (fenceContent as Record<string, unknown>).artifactDigest !== "string"
		)
			return false;

		const fence = fenceContent as {
			pid: number;
			effectMarker: string;
			incarnation: string;
			artifactDigest: string;
		};

		// Validate fence matches expected marker
		if (
			fence.pid !== expected.pid ||
			fence.effectMarker !== expected.effectMarker ||
			fence.incarnation !== expected.incarnation
		)
			return false;

		// Now check if the final receipt exists and matches the fence's recorded digest
		const finalReceipt = await readLifecycleFailureArtifact(target, expected, true);
		if (finalReceipt) {
			// Final receipt exists; validate its digest matches
			const finalDigest = createHash("sha256").update(finalReceipt.bytes).digest("hex");
			if (finalDigest === fence.artifactDigest) {
				// Validation succeeded; try to remove the fence
				let fenceHandle: fs.FileHandle | undefined;
				try {
					fenceHandle = await fs.open(fencePath, fsSync.constants.O_RDONLY);
					const fenceIdentity = await captureOpenedLifecycleFileIdentity(fenceHandle);
					await fenceHandle.close();
					fenceHandle = undefined;

					if (removeLifecyclePublicationFile(fencePath, fenceIdentity, parent)) {
						await syncDirectory(parentPath);
						return true;
					}
					// Failed to remove fence; stay fail-closed
					return false;
				} catch {
					if (fenceHandle) {
						try {
							await fenceHandle.close();
						} catch {
							// Ignore close errors
						}
					}
					return false;
				}
			}
		}

		// Check if only staged receipt exists
		const stagedReceipt = await readLifecycleFailureArtifact(target, expected, true);
		if (stagedReceipt) {
			// Staged receipt exists but final doesn't match; try to validate against it
			const stagedDigest = createHash("sha256").update(stagedReceipt.bytes).digest("hex");
			if (stagedDigest !== fence.artifactDigest) {
				// Digest mismatch; stay fail-closed
				return false;
			}
			// Staged matches; we could remove fence here, but since it's staged (not promoted),
			// we should stay fail-closed to maintain the original promotion intent
			return false;
		}

		// No receipt found matching the fence; stay fail-closed
		return false;
	} catch {
		if (fenceHandle) {
			try {
				await fenceHandle.close();
			} catch {
				// Ignore close errors
			}
		}

		// On any error, stay fail-closed
		return false;
	}
}

async function replaceOwnedFailureReceipt(
	directory: string,
	target: string,
	replacement: LifecycleFailureArtifact,
	expectedDestination: LifecyclePublicationIdentity,
	parent: { dev: bigint; ino: bigint },
): Promise<boolean> {
	const bytes = Buffer.from(canonicalJson(replacement), "utf8");
	const temporary = path.join(directory, `.${replacement.effectMarker}.lifecycle.failure.replace.${randomUUID()}.tmp`);
	let handle: fs.FileHandle | undefined;
	let temporaryCreatedByUs = false;
	let sourceIdentity: (LifecyclePublicationIdentity & { nlink: bigint }) | undefined;
	let unresolvedPaths: string[] = [];
	try {
		handle = await fs.open(
			temporary,
			fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_RDWR,
			0o600,
		);
		temporaryCreatedByUs = true;
		await handle.writeFile(bytes);
		await handle.sync();
		sourceIdentity = await captureOpenedLifecycleFileIdentity(handle);
		if (sourceIdentity.sha256 !== createHash("sha256").update(bytes).digest("hex"))
			throw new Error("Replacement lifecycle failure receipt temp changed during publication.");
		await handle.close();
		handle = undefined;
		const result = nativeLifecycle().exactReplacePath(
			temporary,
			target,
			{
				...sourceIdentity,
				parentDev: parent.dev,
				parentIno: parent.ino,
			},
			{
				...expectedDestination,
				parentDev: parent.dev,
				parentIno: parent.ino,
			},
		);
		if (!result.ok || result.retainedPlaceholderPath || result.retainedUnknownPath) {
			unresolvedPaths = [result.retainedPlaceholderPath, result.retainedUnknownPath].filter(
				(pathname): pathname is string => pathname !== undefined,
			);
			throw new Error(`Lifecycle failure receipt replacement failed: ${result.code ?? "unknown"}.`);
		}
		return true;
	} catch (error) {
		const cleanupErrors: unknown[] = [error];
		if (handle && temporaryCreatedByUs && !sourceIdentity) {
			try {
				sourceIdentity = await captureOpenedLifecycleFileIdentity(handle);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (handle) {
			try {
				await handle.close();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (temporaryCreatedByUs) {
			if (!sourceIdentity) {
				unresolvedPaths.push(temporary);
				cleanupErrors.push(new Error("Replacement lifecycle failure receipt temp identity is unavailable."));
			} else if (!removeLifecyclePublicationFile(temporary, sourceIdentity, parent, true)) {
				unresolvedPaths.push(temporary);
				cleanupErrors.push(new Error("Replacement lifecycle failure receipt temp could not be exactly removed."));
			} else {
				try {
					await syncDirectory(directory);
				} catch (cleanupError) {
					cleanupErrors.push(cleanupError);
				}
			}
		}
		if (unresolvedPaths.length > 0 || cleanupErrors.length > 1)
			throw new LifecycleFailurePublicationCleanupError(
				new AggregateError(cleanupErrors, "Replacement lifecycle failure receipt cleanup was not confirmed."),
				unresolvedPaths,
			);
		return false;
	}
}
/** Writes bounded startup diagnostics. The child stamps its own pid; the broker may stamp a proven child identity. */
export async function writeSessionLifecycleFailure(
	root: string,
	id: string,
	effectMarker: string,
	failure: SdkStartupFailure,
	rollback: SdkStartupRollbackResult,
	transcript?: LifecycleTranscriptEvidence,
	ownerIncarnation?: string,
	ownerPid?: number,
): Promise<void> {
	if (!isSdkStartupFailure(failure))
		throw new Error("Lifecycle startup failure does not satisfy the canonical failure contract.");
	if (transcript && !isLifecycleTranscriptEvidence(transcript))
		throw new Error(
			"Lifecycle startup failure transcript evidence does not bind its content digest to its identity.",
		);

	const incarnation = ownerIncarnation ?? processIncarnation(process.pid);
	if (!incarnation) return;
	const directory = path.join(root, "sdk");
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	await fs.chmod(directory, 0o700);
	const artifact: LifecycleFailureArtifact = {
		pid: ownerPid ?? process.pid,
		effectMarker,
		incarnation,
		...failure,
		rollback,
		...(transcript ? { transcript } : {}),
	};
	const completeRollback = hasCompleteFailureRollback(rollback);
	// This path has no supported Windows parent-directory durability barrier.
	// Keep the receipt incomplete there rather than treating a file flush as a
	// durable namespace commit.
	const completeRollbackPromotionAvailable = process.platform !== "win32";
	const stagedArtifact = completeRollback ? incompleteFailureArtifact(artifact) : artifact;
	const stagedBytes = Buffer.from(canonicalJson(stagedArtifact), "utf8");
	const finalBytes = Buffer.from(canonicalJson(artifact), "utf8");
	if (stagedBytes.length > MAX_LIFECYCLE_METADATA_BYTES || finalBytes.length > MAX_LIFECYCLE_METADATA_BYTES)
		throw new Error("Lifecycle startup failure exceeds the metadata size ceiling.");
	const parent = lifecycleParentIdentity(directory);
	if (!parent) throw new Error("Lifecycle failure receipt parent identity is unavailable.");
	const parentIdentity = { dev: BigInt(parent.dev), ino: BigInt(parent.ino) };
	const parentStillOwned = (): boolean => {
		const current = lifecycleParentIdentity(directory);
		return current !== undefined && current.dev === parent.dev && current.ino === parent.ino;
	};
	const target = lifecycleFailurePath(root, id, effectMarker);
	const temporary = path.join(directory, `.${id}.lifecycle.failure.${effectMarker}.${randomUUID()}.tmp`);
	let handle: fs.FileHandle | undefined;
	let temporaryCreatedByUs = false;
	let temporaryIdentity: LifecyclePublicationIdentity | undefined;
	let published = false;
	let directoryChanged = false;
	let targetIdentity: LifecyclePublicationIdentity | undefined;
	let existingFinal = false;
	let promotionFence: LifecycleFailurePromotionFence | undefined;
	try {
		handle = await fs.open(
			temporary,
			fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_RDWR,
			0o600,
		);
		temporaryCreatedByUs = true;
		directoryChanged = true;
		await handle.writeFile(stagedBytes);
		await handle.sync();
		temporaryIdentity = await captureOpenedLifecycleFileIdentity(handle);
		if (temporaryIdentity.sha256 !== createHash("sha256").update(stagedBytes).digest("hex"))
			throw new Error("Lifecycle failure receipt temp contents changed during startup.");
		await handle.close();
		handle = undefined;
		if (!parentStillOwned()) throw new Error("Lifecycle failure receipt parent identity changed before publication.");
		try {
			await fs.link(temporary, target);
			published = true;
			targetIdentity = temporaryIdentity;
			directoryChanged = true;
			if (!parentStillOwned())
				throw new Error("Lifecycle failure receipt parent identity changed after publication.");
		} catch (writeError) {
			if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError;
			if (!parentStillOwned())
				throw new Error("Lifecycle failure receipt parent identity changed during collision check.");
			const existing = await readLifecycleFailureArtifact(target, artifact);
			if (existing?.bytes.equals(finalBytes)) {
				existingFinal = true;
				targetIdentity = existing.identity;
			} else if (existing?.bytes.equals(stagedBytes)) {
				targetIdentity = existing.identity;
			} else {
				throw new Error("Lifecycle startup failure artifact collision.");
			}
		}
		if (!removeLifecyclePublicationFile(temporary, temporaryIdentity, parentIdentity, true))
			throw new Error("The exact lifecycle failure temporary file could not be removed.");
		directoryChanged = true;
		await syncDirectory(directory);
		if (!parentStillOwned()) throw new Error("Lifecycle failure receipt parent identity changed after staging sync.");
		if (completeRollback && completeRollbackPromotionAvailable && !existingFinal) {
			if (!targetIdentity) throw new Error("Lifecycle failure receipt promotion lacks exact staging identity.");
			promotionFence = await writeLifecycleFailurePromotionFence(
				target,
				artifact,
				finalBytes,
				parentIdentity,
				parentStillOwned,
			);
			directoryChanged = true;
			await syncDirectory(directory);
			if (!parentStillOwned()) throw new Error("Lifecycle failure receipt parent changed after promotion fencing.");
			const promoted = await replaceOwnedFailureReceipt(directory, target, artifact, targetIdentity, parentIdentity);
			if (!promoted) {
				const current = await readLifecycleFailureArtifact(target, artifact, true);
				let safeIncompleteState = current?.bytes.equals(stagedBytes) === true;
				if (current?.bytes.equals(finalBytes)) {
					safeIncompleteState = await replaceOwnedFailureReceipt(
						directory,
						target,
						stagedArtifact,
						current.identity,
						parentIdentity,
					);
					if (!safeIncompleteState)
						safeIncompleteState = removeOwnedFailurePublicationFile(target, current.identity, parentIdentity);
				}
				if (!safeIncompleteState)
					throw new LifecycleFailurePublicationCleanupError(
						new Error("Failed complete rollback publication could not be downgraded or revoked."),
					);
				throw new LifecycleFailurePublicationCleanupError(
					new Error("Complete rollback receipt promotion was not durably confirmed."),
				);
			}
			directoryChanged = true;
			await syncDirectory(directory);
			if (!parentStillOwned()) throw new Error("Lifecycle failure receipt parent changed after promotion sync.");
			if (!removeLifecyclePublicationFile(promotionFence.path, promotionFence.identity, parentIdentity))
				throw new LifecycleFailurePublicationCleanupError(
					new Error("The durable failure receipt promotion fence could not be removed."),
				);
			promotionFence = undefined;
			directoryChanged = true;
			await syncDirectory(directory);
			if (!parentStillOwned())
				throw new Error("Lifecycle failure receipt parent changed after promotion fence removal.");
		}
	} catch (error) {
		const cleanupErrors: unknown[] = [];
		if (temporaryCreatedByUs && !temporaryIdentity && handle) {
			try {
				temporaryIdentity = await captureOpenedLifecycleFileIdentity(handle);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (handle) await handle.close().catch(cleanupError => cleanupErrors.push(cleanupError));
		if (temporaryCreatedByUs && temporaryIdentity) {
			if (published) {
				const current = await readLifecycleFailureArtifact(target, artifact, true);
				if (current?.bytes.equals(finalBytes) && !existingFinal) {
					const downgraded = await replaceOwnedFailureReceipt(
						directory,
						target,
						stagedArtifact,
						current.identity,
						parentIdentity,
					);
					if (!downgraded && !removeOwnedFailurePublicationFile(target, current.identity, parentIdentity))
						cleanupErrors.push(
							new Error("The all-true lifecycle failure receipt could not be downgraded or revoked."),
						);
				} else if (current?.bytes.equals(stagedBytes) && !existingFinal) {
					if (!removeOwnedFailurePublicationFile(target, current.identity, parentIdentity))
						cleanupErrors.push(new Error("The incomplete lifecycle failure receipt could not be revoked."));
				}
			}
			if (!removeOwnedFailurePublicationFile(temporary, temporaryIdentity, parentIdentity))
				cleanupErrors.push(new Error("The exact lifecycle failure temporary file could not be removed."));
			directoryChanged = true;
		} else if (temporaryCreatedByUs) {
			cleanupErrors.push(new Error("Lifecycle failure receipt temp identity was unavailable for cleanup."));
		}
		if (directoryChanged) {
			try {
				await syncDirectory(directory);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		const unresolvedReplacementPaths = unresolvedLifecycleFailurePaths(error);
		if (promotionFence) {
			if (unresolvedReplacementPaths.length > 0) {
				cleanupErrors.push(
					new Error("Lifecycle failure promotion fence retained because native replacement paths are unresolved."),
				);
			} else {
				const current = await readLifecycleFailureArtifact(target, artifact, true);
				const targetAbsent = (() => {
					try {
						fsSync.lstatSync(target);
						return false;
					} catch (error) {
						return (error as NodeJS.ErrnoException).code === "ENOENT";
					}
				})();
				if (!targetAbsent && !current?.bytes.equals(stagedBytes)) {
					cleanupErrors.push(
						new Error("Lifecycle failure promotion fence retained because canonical state is unresolved."),
					);
				} else {
					let canonicalStateSynced = false;
					try {
						await syncDirectory(directory);
						canonicalStateSynced = true;
					} catch (cleanupError) {
						cleanupErrors.push(cleanupError);
					}
					if (canonicalStateSynced) {
						if (removeLifecyclePublicationFile(promotionFence.path, promotionFence.identity, parentIdentity)) {
							promotionFence = undefined;
							try {
								await syncDirectory(directory);
							} catch (cleanupError) {
								cleanupErrors.push(cleanupError);
							}
						} else {
							cleanupErrors.push(new Error("Lifecycle failure promotion fence could not be exactly removed."));
						}
					} else {
						cleanupErrors.push(
							new Error("Lifecycle failure promotion fence retained without durable canonical state."),
						);
					}
				}
			}
		}
		if (cleanupErrors.length > 0)
			throw new LifecycleFailurePublicationCleanupError(
				new AggregateError([error, ...cleanupErrors]),
				unresolvedReplacementPaths,
			);
		throw error;
	}
}

function lifecycleFailurePromotionIsPending(file: string, parentIdentity: { dev: string; ino: string }): boolean {
	const parentPath = path.dirname(file);
	const before = lifecycleParentIdentity(parentPath);
	if (!before || before.dev !== parentIdentity.dev || before.ino !== parentIdentity.ino) return true;
	let pending: boolean;
	try {
		fsSync.lstatSync(lifecycleFailurePromotionPath(file));
		pending = true;
	} catch (error) {
		pending = (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
	const after = lifecycleParentIdentity(parentPath);
	return pending || !after || after.dev !== parentIdentity.dev || after.ino !== parentIdentity.ino;
}

async function readLifecycleFailureArtifact(
	file: string,
	expected: EffectMarker,
	allowPromotionFence = false,
	attemptFenceReconciliation = false,
): Promise<
	| {
			artifact: LifecycleFailureArtifact;
			bytes: Buffer;
			digest: string;
			identity: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; sha256: string; nlink: bigint };
	  }
	| undefined
> {
	let handle: fs.FileHandle | undefined;
	try {
		const parentPath = path.dirname(file);
		const parentIdentity = lifecycleParentIdentity(parentPath);
		if (!parentIdentity) return undefined;
		handle = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
		const stat = await handle.stat({ bigint: true });
		if (!stat.isFile() || stat.nlink !== 1n || stat.size > 4096n) return undefined;
		const bytes = Buffer.alloc(Number(stat.size) + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		if (bytesRead > 4096) return undefined;
		const raw = bytes.subarray(0, bytesRead);
		const value: unknown = parseLifecycleJson(raw);
		if (
			!isLifecycleFailureArtifact(value) ||
			!sameEffectMarker(value, expected) ||
			canonicalJson(value) !== decodeLifecycleUtf8(raw)
		)
			return undefined;
		// A complete rollback receipt on Windows lacks a durable directory-entry
		// commit witness because Node cannot flush the containing directory here.
		if (process.platform === "win32" && hasCompleteFailureRollback(value.rollback)) return undefined;
		const parentAfterRead = lifecycleParentIdentity(parentPath);
		if (!parentAfterRead || parentAfterRead.dev !== parentIdentity.dev || parentAfterRead.ino !== parentIdentity.ino)
			return undefined;
		const promotionPending = lifecycleFailurePromotionIsPending(file, parentIdentity);
		const parentAfterFence = lifecycleParentIdentity(parentPath);
		if (
			!parentAfterFence ||
			parentAfterFence.dev !== parentIdentity.dev ||
			parentAfterFence.ino !== parentIdentity.ino
		)
			return undefined;

		if (!allowPromotionFence && promotionPending) {
			// Try to reconcile the fence if this is the startup path
			if (attemptFenceReconciliation) {
				await handle.close();
				handle = undefined;

				const reconciled = await reconcileLifecycleFailurePromotionFence(file, expected, {
					dev: BigInt(parentIdentity.dev),
					ino: BigInt(parentIdentity.ino),
				});

				if (reconciled) {
					// Fence was removed; retry the read without reconciliation to avoid recursion
					return readLifecycleFailureArtifact(file, expected, allowPromotionFence, false);
				}
			}
			// Reconciliation didn't happen or failed; stay fail-closed
			return undefined;
		}
		return {
			artifact: value,
			bytes: raw,
			digest: createHash("sha256").update(raw).digest("hex"),
			identity: {
				dev: stat.dev,
				ino: stat.ino,
				nlink: stat.nlink,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: createHash("sha256").update(raw).digest("hex"),
			},
		};
	} catch {
		return undefined;
	} finally {
		if (handle) await handle.close();
	}
}

function exactUnlinkLifecycleFile(
	file: string,
	identity: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; sha256: string; nlink: bigint },
	plannedPath: string,
	parentIdentity?: { dev: bigint; ino: bigint },
): NativeExactUnlinkResult {
	return nativeLifecycle().exactUnlink(file, {
		...identity,
		quarantineName: path.basename(plannedPath),
		...(parentIdentity ? { parentDev: parentIdentity.dev, parentIno: parentIdentity.ino } : {}),
	});
}

type LifecycleCleanupFile = NonNullable<BrokerCleanupEvidence["lifecycleFiles"]>[number];

function sameLifecycleCleanupIdentity(
	left: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; sha256: string; nlink: bigint },
	right: BrokerCleanupIdentity,
): boolean {
	return (
		left.dev.toString() === right.dev &&
		left.ino.toString() === right.ino &&
		left.size === BigInt(right.size) &&
		left.mtimeNs.toString() === right.mtimeNs &&
		left.sha256 === right.sha256 &&
		(right.nlink === undefined || left.nlink.toString() === right.nlink)
	);
}

function lifecycleParentIdentity(directory: string): { dev: string; ino: string } | undefined {
	try {
		const stat = fsSync.lstatSync(directory, { bigint: true });
		if (!stat.isDirectory()) return undefined;
		return { dev: stat.dev.toString(), ino: stat.ino.toString() };
	} catch {
		return undefined;
	}
}

function lifecycleCleanupPlan(
	root: string,
	id: string,
	expected: EffectMarker,
	evidence: { identity: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; sha256: string; nlink: bigint } },
): CleanupEvidence {
	const directory = path.join(root, "sdk");
	const parentIdentity = lifecycleParentIdentity(directory);
	if (!parentIdentity) throw new Error("Lifecycle cleanup parent identity is unavailable.");
	const failurePath = lifecycleFailurePath(root, id, expected.effectMarker);
	const candidates = [
		failurePath,
		path.join(directory, `${id}.json`),
		lifecycleReadyPath(root, id),
		lifecycleMarkerPath(root, id),
		lifecycleFailurePromotionPath(failurePath),
	];
	const files: LifecycleCleanupFile[] = candidates.flatMap(file => {
		const captured = captureLifecycleFile(
			file,
			true,
			file === lifecycleMarkerPath(root, id) || file === lifecycleReadyPath(root, id),
		);

		if (!captured) return [];
		if (file === lifecycleMarkerPath(root, id) || file === lifecycleReadyPath(root, id)) {
			let marker: unknown;
			try {
				marker = parseLifecycleJson(captured.bytes);
			} catch {
				throw new Error("Lifecycle marker changed before cleanup intent persistence.");
			}
			if (!isExactEffectMarker(marker) || !sameEffectMarker(marker, expected))
				throw new Error("Lifecycle marker changed before cleanup intent persistence.");
		}
		if (file.endsWith(`${id}.json`)) {
			let endpoint: { pid?: unknown };
			try {
				endpoint = parseLifecycleJson(captured.bytes) as { pid?: unknown };
			} catch {
				throw new Error("Lifecycle endpoint changed before cleanup intent persistence.");
			}
			if (endpoint.pid !== expected.pid)
				throw new Error("Lifecycle endpoint changed before cleanup intent persistence.");
		}
		const identity = file === candidates[0] ? evidence.identity : captured.identity;
		if (
			file === candidates[0] &&
			!sameLifecycleCleanupIdentity(
				captured.identity,
				serializeCleanupIdentity({ ...identity, size: Number(identity.size) }),
			)
		)
			throw new Error("Lifecycle failure artifact changed before cleanup intent persistence.");
		const attempt = 1;
		const suffix = randomUUID();
		return [
			{
				path: file,
				identity: serializeCleanupIdentity({ ...identity, size: Number(identity.size) }),
				attempt,
				plannedPath: path.join(directory, `.gjc-delete-${suffix}-${path.basename(file)}`),
			},
		];
	});
	return {
		phase: "lifecycle",
		sessionId: id,
		metadataRoot: root,
		lifecycleParentIdentity: parentIdentity,
		lifecycleFiles: files,
	};
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isCanonicalLifecycleCleanupOriginal(root: string, id: string, original: string): boolean {
	const directory = path.join(path.resolve(root), "sdk");
	if (path.dirname(original) !== directory) return false;
	const basename = path.basename(original);
	return (
		basename === `${id}.json` ||
		basename === `${id}.lifecycle.json` ||
		basename === `${id}.lifecycle.ready.json` ||
		new RegExp(`^${escapeRegExp(id)}\\.lifecycle\\.failure\\.[A-Za-z0-9._-]{1,128}\\.json$`).test(basename) ||
		new RegExp(`^${escapeRegExp(id)}\\.lifecycle\\.failure\\.[A-Za-z0-9._-]{1,128}\\.json\\.promoting$`).test(
			basename,
		)
	);
}

function lifecycleCleanupHasMixedMetadataSchema(cleanup: CleanupEvidence): boolean {
	return [
		cleanup.metadataIdentity,
		cleanup.metadataPath,
		cleanup.metadataAttempt,
		cleanup.plannedMetadataPath,
		cleanup.detachedMetadataPath,
		cleanup.metadataCompleted,
	].some(value => value !== undefined);
}

function isCleanupIdentity(value: unknown): value is BrokerCleanupIdentity {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const identity = value as Record<string, unknown>;
	return (
		(Object.keys(identity).length === 5 || Object.keys(identity).length === 6) &&
		Object.keys(identity).every(
			key =>
				key === "dev" ||
				key === "ino" ||
				key === "nlink" ||
				key === "size" ||
				key === "mtimeNs" ||
				key === "sha256",
		) &&
		typeof identity.dev === "string" &&
		/^\d+$/.test(identity.dev) &&
		typeof identity.ino === "string" &&
		/^\d+$/.test(identity.ino) &&
		(identity.nlink === undefined || (typeof identity.nlink === "string" && /^\d+$/.test(identity.nlink))) &&
		typeof identity.size === "number" &&
		Number.isSafeInteger(identity.size) &&
		identity.size >= 0 &&
		typeof identity.mtimeNs === "string" &&
		/^\d+$/.test(identity.mtimeNs) &&
		typeof identity.sha256 === "string" &&
		/^[a-f0-9]{64}$/.test(identity.sha256)
	);
}

function isLifecycleCleanupFile(value: unknown): value is LifecycleCleanupFile {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const file = value as Record<string, unknown>;
	const allowed = new Set(["path", "identity", "attempt", "plannedPath", "detachedPath", "completed"]);
	return (
		Object.keys(file).every(key => allowed.has(key)) &&
		typeof file.path === "string" &&
		file.path.length > 0 &&
		typeof file.plannedPath === "string" &&
		file.plannedPath.length > 0 &&
		isCleanupIdentity(file.identity) &&
		typeof file.attempt === "number" &&
		(file.completed === true ||
			(typeof (file.identity as BrokerCleanupIdentity).nlink === "string" &&
				(file.identity as BrokerCleanupIdentity).nlink === "1")) &&
		Number.isSafeInteger(file.attempt) &&
		file.attempt > 0 &&
		(file.detachedPath === undefined || (typeof file.detachedPath === "string" && file.detachedPath.length > 0)) &&
		(file.completed === undefined || file.completed === true)
	);
}

function isLifecycleCleanupEvidence(cleanup: CleanupEvidence): boolean {
	if (typeof cleanup !== "object" || cleanup === null || Array.isArray(cleanup)) return false;
	const record = cleanup as Record<string, unknown>;
	const allowed = new Set([
		"phase",
		"sessionId",
		"metadataRoot",
		"lifecycleDeleteMetadata",
		"lifecycleParentIdentity",
		"lifecycleFiles",
		"uncertainRetirement",
	]);
	const parentIdentity = record.lifecycleParentIdentity as Record<string, unknown> | undefined;
	const filesValid = Array.isArray(record.lifecycleFiles) && record.lifecycleFiles.every(isLifecycleCleanupFile);
	const receiptValid =
		record.uncertainRetirement === undefined || isLifecycleRetirementReceipt(record.uncertainRetirement);
	return (
		Object.keys(record).every(key => allowed.has(key)) &&
		record.phase === "lifecycle" &&
		typeof record.sessionId === "string" &&
		isCanonicalSessionId(record.sessionId) &&
		typeof record.metadataRoot === "string" &&
		record.metadataRoot.length > 0 &&
		!!parentIdentity &&
		typeof parentIdentity.dev === "string" &&
		/^\d+$/.test(parentIdentity.dev) &&
		typeof parentIdentity.ino === "string" &&
		/^\d+$/.test(parentIdentity.ino) &&
		Array.isArray(record.lifecycleFiles) &&
		(record.lifecycleFiles.length > 0 || isLifecycleRetirementCleanup(cleanup)) &&
		record.lifecycleFiles.length <= 4 &&
		(record.lifecycleDeleteMetadata === undefined || record.lifecycleDeleteMetadata === true) &&
		receiptValid &&
		filesValid
	);
}

function validateLifecycleCleanupShape(cleanup: CleanupEvidence): BrokerResponse | undefined {
	const retirement = isLifecycleRetirementCleanup(cleanup) ? cleanup.uncertainRetirement : undefined;
	if (
		!isLifecycleCleanupEvidence(cleanup) ||
		lifecycleCleanupHasMixedMetadataSchema(cleanup) ||
		(cleanup.lifecycleDeleteMetadata === true && cleanup.lifecycleFiles!.length > 2) ||
		(retirement !== undefined && cleanup.lifecycleDeleteMetadata === true) ||
		(retirement !== undefined && cleanup.sessionId !== retirement.identity.sessionId) ||
		(retirement !== undefined && path.resolve(cleanup.metadataRoot!) !== path.resolve(retirement.identity.stateRoot))
	)
		return fail("terminal_uncertain", "Lifecycle cleanup replay lacks a complete unambiguous schema.");
	const files = cleanup.lifecycleFiles!;
	const paths = new Set<string>();
	for (const file of files) {
		if (!validateLifecycleCleanupFile(cleanup.metadataRoot!, cleanup.sessionId!, file))
			return fail("terminal_uncertain", "Lifecycle cleanup replay contains an invalid path authority.");
		const entryPaths = new Map<string, "path" | "plannedPath" | "detachedPath">();
		for (const [field, candidate] of [
			["path", file.path],
			["plannedPath", file.plannedPath],
			["detachedPath", file.detachedPath],
		] as const) {
			if (candidate === undefined) continue;
			const resolved = path.resolve(candidate);
			const previousField = entryPaths.get(resolved);
			if (previousField !== undefined) {
				if (
					(previousField === "plannedPath" && field === "detachedPath") ||
					(previousField === "detachedPath" && field === "plannedPath")
				)
					continue;
				return fail("terminal_uncertain", "Lifecycle cleanup replay contains duplicate path authority.");
			}
			entryPaths.set(resolved, field);
			if (paths.has(resolved))
				return fail("terminal_uncertain", "Lifecycle cleanup replay contains duplicate path authority.");
			paths.add(resolved);
		}
	}
	return undefined;
}

function retirementCleanupFromResponse(value: unknown): LifecycleRetirementCleanup | undefined {
	if (typeof value !== "object" || value === null || (value as { ok?: unknown }).ok !== false) return undefined;
	const cleanup = (value as { error?: { cleanup?: unknown } }).error?.cleanup;
	return isLifecycleRetirementCleanup(cleanup) ? cleanup : undefined;
}

function exactLifecycleRootIdentity(root: string): { dev: string; ino: string } | undefined {
	try {
		const rootStat = fsSync.lstatSync(root, { bigint: true });
		const sdk = fsSync.lstatSync(path.join(root, "sdk"), { bigint: true });
		if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !sdk.isDirectory() || sdk.isSymbolicLink())
			return undefined;
		return { dev: sdk.dev.toString(), ino: sdk.ino.toString() };
	} catch {
		return undefined;
	}
}

/** Only ENOENT under the exact, non-symlinked sdk parent proves endpoint absence. */
function exactLifecycleEndpointAbsent(root: string, id: string): boolean {
	if (!exactLifecycleRootIdentity(root)) return false;
	try {
		fsSync.lstatSync(path.join(root, "sdk", `${id}.json`));
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function sameRetirementIdentityAsRecord(identity: LifecycleRetirementIdentity, record: IndexedSession): boolean {
	return (
		identity.sessionId === record.sessionId &&
		path.resolve(identity.stateRoot) === path.resolve(record.locator.stateRoot) &&
		identity.endpointGeneration === record.endpointGeneration &&
		identity.endpointMtimeMs === record.endpointMtimeMs &&
		identity.pid === record.pid &&
		identity.processIncarnation === record.processIncarnation &&
		identity.hostIncarnation === record.hostIncarnation &&
		identity.lifecycleRequestId === record.lifecycleRequestId
	);
}

function findRetirementRecord(
	broker: Broker,
	id: string,
	receipt: LifecycleRetirementReceipt | undefined,
): IndexedSession | undefined {
	if (receipt !== undefined) {
		const historical = broker.index.findHistoricalSessionIdentity(receipt.identity);
		if (historical) return historical;
		// A later registration may make a same-ID successor the public authority.
		// Receipt replay must search the retained identity set first so the
		// successor can never shadow the exact staged retirement identity.
		const staged = broker.index
			.listSessionIdentities()
			.find(session => session.sessionId === id && sameRetirementIdentityAsRecord(receipt.identity, session));
		if (staged) return staged;
	}
	const current = broker.index.listSessions().sessions.find(session => session.sessionId === id);
	return current;
}

function retirementMarkerCapture(
	root: string,
	id: string,
	pathName: string,
	expected: EffectMarker,
): LifecycleFileCapture | undefined {
	const capture = captureLifecycleFile(pathName, true, true);
	if (!capture) return undefined;
	let parsed: unknown;
	try {
		parsed = parseLifecycleJson(capture.bytes);
	} catch {
		throw new Error("Lifecycle retirement marker is malformed.");
	}
	if (
		!isExactEffectMarker(parsed) ||
		!sameEffectMarker(parsed, expected) ||
		canonicalJson(parsed) !== decodeLifecycleUtf8(capture.bytes) ||
		path.dirname(path.resolve(pathName)) !== path.join(path.resolve(root), "sdk") ||
		path.basename(pathName) !==
			path.basename(
				pathName === lifecycleMarkerPath(root, id) ? lifecycleMarkerPath(root, id) : lifecycleReadyPath(root, id),
			)
	)
		throw new Error("Lifecycle retirement marker identity is incomplete.");
	return capture;
}

function retirementCleanupPlan(
	root: string,
	id: string,
	create: { identity: string; effectMarker?: string },
	identity: LifecycleRetirementIdentity,
): LifecycleRetirementCleanup | BrokerResponse {
	const parentIdentity = exactLifecycleRootIdentity(root);
	if (!parentIdentity) return fail("terminal_uncertain", "Lifecycle metadata root or parent identity is unavailable.");
	if (!create.effectMarker || create.effectMarker !== identity.lifecycleRequestId)
		return fail("terminal_uncertain", "Create ledger identity lacks the indexed lifecycle request marker.");
	const expected: EffectMarker = {
		pid: identity.pid,
		effectMarker: identity.lifecycleRequestId,
		incarnation: identity.processIncarnation,
	};
	const markerPath = lifecycleMarkerPath(root, id);
	const readyPath = lifecycleReadyPath(root, id);
	let marker: LifecycleFileCapture | undefined;
	let ready: LifecycleFileCapture | undefined;
	try {
		marker = retirementMarkerCapture(root, id, markerPath, expected);
		ready = retirementMarkerCapture(root, id, readyPath, expected);
	} catch {
		return fail("terminal_uncertain", "Lifecycle marker or readiness evidence is malformed or replaced.");
	}
	// A readiness sibling without its canonical marker is never an authority. A
	// fresh retirement must also retain both captures so the owner chain is
	// complete; the staged replay receipt is the only path that may proceed with
	// both siblings already detached.
	if (!marker || !ready) return fail("terminal_uncertain", "Lifecycle marker and readiness evidence are incomplete.");
	const directory = path.join(root, "sdk");
	const files: LifecycleCleanupFile[] = [
		{
			path: markerPath,
			identity: serializeCleanupIdentity({ ...marker.identity, size: Number(marker.identity.size) }),
			attempt: 1,
			plannedPath: path.join(directory, `.gjc-delete-${randomUUID()}-${path.basename(markerPath)}`),
		},
		{
			path: readyPath,
			identity: serializeCleanupIdentity({ ...ready.identity, size: Number(ready.identity.size) }),
			attempt: 1,
			plannedPath: path.join(directory, `.gjc-delete-${randomUUID()}-${path.basename(readyPath)}`),
		},
	];
	return {
		phase: "lifecycle",
		sessionId: id,
		metadataRoot: root,
		lifecycleParentIdentity: parentIdentity,
		lifecycleFiles: files,
		uncertainRetirement: {
			version: 1,
			stage: "cleanup",
			identity,
		},
	};
}

function retirementCleanupSettled(cleanup: LifecycleRetirementCleanup): boolean {
	const expectedParent = cleanup.lifecycleParentIdentity;
	if (!expectedParent || !cleanup.metadataRoot) return false;
	const parent = lifecycleParentIdentity(path.join(cleanup.metadataRoot, "sdk"));
	if (!parent || parent.dev !== expectedParent.dev || parent.ino !== expectedParent.ino) return false;
	for (const file of cleanup.lifecycleFiles ?? []) {
		try {
			fsSync.lstatSync(file.path);
			return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
		}
		for (const candidate of [file.detachedPath, file.plannedPath]) {
			if (!candidate) continue;
			try {
				const stat = fsSync.lstatSync(candidate, { bigint: true });
				if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 0n) return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
			}
		}
	}
	return true;
}

function retirementCleanupParentMatches(cleanup: LifecycleRetirementCleanup): boolean {
	const expectedParent = cleanup.lifecycleParentIdentity;
	if (!expectedParent || !cleanup.metadataRoot) return false;
	const parent = lifecycleParentIdentity(path.join(cleanup.metadataRoot, "sdk"));
	return parent !== undefined && parent.dev === expectedParent.dev && parent.ino === expectedParent.ino;
}

function retirementIdentityFromInput(
	input: Input,
	record: IndexedSession,
	createIdentity: string,
): LifecycleRetirementIdentity | BrokerResponse {
	const stateRoot = text(input.stateRoot);
	const lifecycleRequestId = text(input.lifecycleRequestId);
	const processIdentity = text(input.processIncarnation);
	const hostIdentity = text(input.hostIncarnation);
	const remoteCreateKey = text(input.remoteCreateKey);
	const endpointGeneration = input.endpointGeneration;
	const endpointMtimeMs = input.endpointMtimeMs;
	if (
		!stateRoot ||
		!path.isAbsolute(stateRoot) ||
		!lifecycleRequestId ||
		!processIdentity ||
		!hostIdentity ||
		!remoteCreateKey ||
		typeof endpointGeneration !== "number" ||
		!Number.isSafeInteger(endpointGeneration) ||
		endpointGeneration <= 0 ||
		typeof endpointMtimeMs !== "number" ||
		!Number.isFinite(endpointMtimeMs) ||
		endpointMtimeMs <= 0 ||
		!boundedRetirementString(lifecycleRequestId, MAX_EFFECT_MARKER_LENGTH) ||
		!/^[A-Za-z0-9._-]+$/.test(lifecycleRequestId) ||
		!boundedRetirementString(processIdentity, MAX_PROCESS_INCARNATION_LENGTH) ||
		!boundedRetirementString(hostIdentity, MAX_PROCESS_INCARNATION_LENGTH)
	)
		return fail("invalid_input", "Retirement requires the complete indexed identity proof.");
	const identity: LifecycleRetirementIdentity = {
		sessionId: record.sessionId,
		stateRoot,
		endpointGeneration,
		endpointMtimeMs,
		pid: record.pid,
		processIncarnation: processIdentity,
		hostIncarnation: hostIdentity,
		lifecycleRequestId,
		createIdentity,
		remoteCreateKey,
	};
	if (!isLifecycleRetirementIdentity(identity))
		return fail("invalid_input", "Retirement identity is malformed or exceeds the bounded proof schema.");
	if (
		path.resolve(record.locator.stateRoot) !== path.resolve(stateRoot) ||
		record.endpointGeneration !== endpointGeneration ||
		record.endpointMtimeMs !== endpointMtimeMs ||
		record.lifecycleRequestId !== lifecycleRequestId ||
		(record.processIncarnation ?? record.hostIncarnation) !== processIdentity ||
		(record.hostIncarnation ?? record.processIncarnation) !== hostIdentity
	)
		return fail(
			"retirement_proof_stale",
			"Retirement proof does not match the indexed session authority before effect start.",
		);
	return identity;
}

function retirementProof(identity: LifecycleRetirementIdentity, indexSeq?: number): BrokerResponse {
	return {
		ok: true,
		result: {
			sessionId: identity.sessionId,
			retired: true,
			ledgerState: "terminal_error",
			indexType: "session_closed",
			stateRoot: identity.stateRoot,
			endpointGeneration: identity.endpointGeneration,
			endpointMtimeMs: identity.endpointMtimeMs,
			processIncarnation: identity.processIncarnation,
			hostIncarnation: identity.hostIncarnation,
			lifecycleRequestId: identity.lifecycleRequestId,
			remoteCreateKey: identity.remoteCreateKey,
			...(indexSeq === undefined ? {} : { indexSeq }),
		},
	};
}

function isLifecycleBrokerResponse(value: unknown): value is BrokerResponse {
	return (
		typeof value === "object" &&
		value !== null &&
		"ok" in value &&
		typeof (value as { ok?: unknown }).ok === "boolean"
	);
}

async function executeUncertainRetirement(
	broker: Broker,
	input: Input,
	identity: string,
	cleanup?: LifecycleRetirementCleanup,
): Promise<BrokerResponse> {
	const id = sessionId(input);
	if (!id) return fail("invalid_input", "sessionId is required.");
	if (!isCanonicalSessionId(id)) return fail("invalid_input", "sessionId must be a canonical safe identifier.");
	await broker.index.refresh();
	let receipt = cleanup?.uncertainRetirement;
	let record = findRetirementRecord(broker, id, receipt);
	if (!record) return fail("not_found", "session is not indexed");
	let retirementIdentity: LifecycleRetirementIdentity;
	let create = receipt ? broker.ledger.get(receipt.identity.createIdentity) : undefined;
	if (receipt) {
		const suppliedIdentity = retirementIdentityFromInput(input, record, receipt.identity.createIdentity);
		if (isLifecycleBrokerResponse(suppliedIdentity)) return suppliedIdentity;
		if (
			receipt.identity.sessionId !== id ||
			canonicalJson(suppliedIdentity) !== canonicalJson(receipt.identity) ||
			!sameRetirementIdentityAsRecord(receipt.identity, record)
		)
			return fail(
				"endpoint_stale",
				"Staged retirement identity no longer matches the indexed session authority.",
				cleanup,
			);
		retirementIdentity = suppliedIdentity;
		if (!create) return fail("terminal_uncertain", "Staged retirement create identity is no longer present.");
	} else {
		if (record.ambiguous || !isSessionAuthorityEligible(record))
			return fail("endpoint_stale", "Session authority is ambiguous and cannot be retired safely.");
		if (record.terminalUncertain !== true)
			return fail("invalid_input", "session.reconcile_uncertain only accepts terminalUncertain create rows.");
		const lifecycleRequestId = text(input.lifecycleRequestId);
		const remoteCreateKey = text(input.remoteCreateKey);
		if (remoteCreateKey === undefined)
			return fail("invalid_input", "remoteCreateKey must be a bounded non-empty string.");
		const matches = broker.ledger.listUncertainCreatesBySessionId(id, lifecycleRequestId, remoteCreateKey);
		if (matches.length === 0) {
			const markerCandidates = broker.ledger.listUncertainCreatesBySessionId(id, undefined, remoteCreateKey);
			if (markerCandidates.length === 1 && markerCandidates[0]!.effectMarker !== lifecycleRequestId)
				return fail(
					"retirement_proof_stale",
					"Retirement lifecycle marker does not match the indexed create identity before effect start.",
				);
			return fail("not_found", "No complete terminal_uncertain create identity matches this session.");
		}
		if (matches.length !== 1)
			return fail("terminal_uncertain", "Multiple terminal_uncertain create identities match this session.");
		create = matches[0]!;
		const proof = retirementIdentityFromInput(input, record, create.identity);
		if (isLifecycleBrokerResponse(proof)) return proof;
		retirementIdentity = proof;
		if (
			create.effectMarker !== retirementIdentity.lifecycleRequestId ||
			create.effectIntent?.sessionId !== id ||
			path.resolve(create.effectIntent.stateRoot) !== path.resolve(retirementIdentity.stateRoot)
		)
			return fail("terminal_uncertain", "Create ledger identity does not match the indexed lifecycle authority.");
		if (observeProcess(record.pid, retirementIdentity.hostIncarnation) !== "exited")
			return fail("terminal_uncertain", "Session host exit could not be proven.");
		if (!exactLifecycleEndpointAbsent(retirementIdentity.stateRoot, id))
			return fail("terminal_uncertain", "The indexed session endpoint still exists or is unsafe to inspect.");
		const planned = retirementCleanupPlan(retirementIdentity.stateRoot, id, create, retirementIdentity);
		if (isLifecycleBrokerResponse(planned)) return planned;
		cleanup = planned;
		await broker.ledger.transition(identity, "effect_started", {
			intendedSessionId: id,
			effectMarker: retirementIdentity.lifecycleRequestId,
			response: fail(
				"cleanup_pending",
				"Uncertain session retirement is staged for exact lifecycle cleanup.",
				cleanup,
			),
		});
		receipt = cleanup.uncertainRetirement;
	}

	if (!create || !receipt || !cleanup) return fail("terminal_uncertain", "Retirement receipt is incomplete.");
	if (create.state !== "terminal_uncertain" && !(create.state === "terminal_error" && receipt.stage === "ledger"))
		return fail("terminal_uncertain", "Create ledger identity is no longer an uncertain retirement candidate.");
	if (receipt.stage === "cleanup") {
		if (cleanup.lifecycleFiles?.length) {
			const cleanupResponse = await reconcileLifecycleCleanup(
				broker,
				identity,
				cleanup,
				fail("cleanup_pending", "Uncertain session retirement cleanup remains staged.", cleanup),
			);
			if (!cleanupResponse.ok && cleanupResponse.error.code !== "cleanup_pending") return cleanupResponse;
			const persisted =
				retirementCleanupFromResponse(cleanupResponse) ??
				retirementCleanupFromResponse(broker.ledger.get(identity)?.response);
			if (!persisted || !retirementCleanupSettled(persisted)) return cleanupResponse;
			cleanup = persisted;
		}
		if (!exactLifecycleEndpointAbsent(retirementIdentity.stateRoot, id))
			return fail(
				"cleanup_pending",
				"Uncertain session retirement is pending because the endpoint reappeared.",
				cleanup,
			);
		for (const candidate of [
			lifecycleMarkerPath(retirementIdentity.stateRoot, id),
			lifecycleReadyPath(retirementIdentity.stateRoot, id),
		]) {
			if (!exactLifecycleEndpointAbsent(retirementIdentity.stateRoot, id))
				return fail(
					"cleanup_pending",
					"Uncertain session retirement is pending because lifecycle authority reappeared.",
					cleanup,
				);
			try {
				if (fsSync.lstatSync(candidate))
					return fail(
						"cleanup_pending",
						"Uncertain session retirement is pending because lifecycle authority reappeared.",
						cleanup,
					);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT")
					return fail(
						"cleanup_pending",
						"Uncertain session retirement could not prove lifecycle authority absence.",
						cleanup,
					);
			}
		}
		if (!retirementCleanupParentMatches(cleanup))
			return fail(
				"cleanup_pending",
				"Uncertain session retirement is pending because the lifecycle parent identity changed.",
				cleanup,
			);
		const staged: LifecycleRetirementCleanup = {
			...cleanup,
			uncertainRetirement: { ...receipt, stage: "index" },
		};
		await broker.ledger.transition(identity, "effect_started", {
			intendedSessionId: id,
			response: fail("cleanup_pending", "Uncertain session retirement is staged before index closure.", staged),
		});
		cleanup = staged;
		receipt = staged.uncertainRetirement;
	}
	if (!retirementCleanupSettled(cleanup))
		return fail(
			"cleanup_pending",
			"Uncertain session retirement is pending because lifecycle cleanup is not durably settled.",
			cleanup,
		);

	await broker.index.refresh();
	record = findRetirementRecord(broker, id, receipt);
	if (!record || !sameRetirementIdentityAsRecord(retirementIdentity, record))
		return fail("endpoint_stale", "Session authority changed before retirement index closure.", cleanup);
	if (!exactLifecycleEndpointAbsent(retirementIdentity.stateRoot, id))
		return fail(
			"cleanup_pending",
			"Uncertain session retirement is pending because the endpoint reappeared.",
			cleanup,
		);
	if (!retirementCleanupParentMatches(cleanup))
		return fail(
			"cleanup_pending",
			"Uncertain session retirement is pending because the lifecycle parent identity changed.",
			cleanup,
		);
	if (
		receipt.stage === "ledger" &&
		(!receipt.indexSeq ||
			!record.terminal ||
			record.indexSeq < receipt.indexSeq ||
			broker.index.findSessionClosedEvidence(record) === undefined)
	)
		return fail(
			"terminal_uncertain",
			"Uncertain session retirement ledger replay lacks the durable session_closed index proof.",
			cleanup,
		);
	if (receipt.stage === "index") {
		let indexSeq = receipt.indexSeq;
		const sessionClosedEvidence = broker.index.findSessionClosedEvidence(record);
		if (sessionClosedEvidence !== undefined) indexSeq ??= sessionClosedEvidence;
		else if (broker.index.findSessionTerminalEvidence(record)?.type === "session_deleted")
			return fail(
				"terminal_uncertain",
				"Uncertain session retirement cannot certify session closure after a deletion tombstone.",
				cleanup,
			);
		else {
			try {
				await broker.index.append({
					type: "session_closed",
					sessionId: id,
					locator: record.locator,
					endpointGeneration: record.endpointGeneration,
					pid: record.pid,
					...(record.processIncarnation === undefined ? {} : { processIncarnation: record.processIncarnation }),
					...(record.hostIncarnation === undefined ? {} : { hostIncarnation: record.hostIncarnation }),
					...(record.endpointMtimeMs === undefined ? {} : { endpointMtimeMs: record.endpointMtimeMs }),
					...(record.endpointFileId === undefined ? {} : { endpointFileId: record.endpointFileId }),
					...(record.lifecycleRequestId === undefined ? {} : { lifecycleRequestId: record.lifecycleRequestId }),
				});
				const verifiedIndexSeq = broker.index.findSessionClosedEvidence(record);
				if (verifiedIndexSeq === undefined)
					return fail(
						"terminal_uncertain",
						"Uncertain session retirement could not verify the appended session closure against the current index.",
						cleanup,
					);
				indexSeq = verifiedIndexSeq;
			} catch {
				return fail("cleanup_pending", "Uncertain session retirement is staged before index closure.", cleanup);
			}
		}
		const staged: LifecycleRetirementCleanup = {
			...cleanup,
			uncertainRetirement: { ...receipt, stage: "ledger", ...(indexSeq === undefined ? {} : { indexSeq }) },
		};
		try {
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: fail("cleanup_pending", "Uncertain session retirement is staged before ledger closure.", staged),
			});
		} catch {
			return fail("cleanup_pending", "Uncertain session retirement remains staged after index closure.", staged);
		}
		cleanup = staged;
		receipt = staged.uncertainRetirement;
	}

	if (create.state !== "terminal_error") {
		try {
			await broker.ledger.transition(create.identity, "terminal_error", {
				intendedSessionId: id,
				response: fail("terminal_uncertain", "Uncertain create retired after exact identity proof."),
			});
		} catch {
			return fail("cleanup_pending", "Uncertain session retirement remains staged after index closure.", cleanup);
		}
	}
	return retirementProof(retirementIdentity, receipt.indexSeq);
}

/**
 * Fence a coordinator's dead-host cleanup against the broker's current index
 * authority. This is deliberately separate from ordinary `session.close`: the
 * runtime endpoint is already known to be unavailable, so the broker must make
 * the exact generation terminal under its index lock before coordinator state is
 * removed. A fresh heartbeat, successor, ambiguous row, or terminal-uncertain
 * authority refuses the fence.
 */
async function executeStaleSessionRetirement(broker: Broker, input: Input): Promise<BrokerResponse> {
	const id = sessionId(input);
	if (!id) return fail("invalid_input", "sessionId is required.");
	if (!isCanonicalSessionId(id)) return fail("invalid_input", "sessionId must be a canonical safe identifier.");
	const requestedAuthority = requestedCloseAuthority(input);
	if ("error" in requestedAuthority) return requestedAuthority.error;
	if (!requestedAuthority.authority)
		return fail("invalid_input", "stale session retirement requires endpoint authority.");
	const cwd = lifecycleCwd(input);
	if (!cwd) return fail("invalid_input", "stale session retirement requires cwd.");
	const result = await broker.index.retireStaleIfCurrent({
		sessionId: id,
		workspace: cwd,
		endpointGeneration: requestedAuthority.authority.endpointGeneration,
		endpointIncarnation: requestedAuthority.authority.endpointIncarnation,
	});
	if (result === "not_found") return fail("not_found", "session is not indexed");
	if (result === "stale") return fail("endpoint_stale", "session endpoint authority changed or is unresolved.");
	return {
		ok: true,
		result: {
			sessionId: id,
			retired: true,
			...(result === "already_retired" ? { alreadyRetired: true } : {}),
			heartbeatSilenceMs: DEAD_HOST_HEARTBEAT_SILENCE_MS,
		},
	};
}

function validateLifecycleCleanupFile(root: string, id: string, file: LifecycleCleanupFile): boolean {
	const directory = path.join(path.resolve(root), "sdk");
	const original = path.resolve(file.path);
	const planned = path.resolve(file.plannedPath);
	if (
		!isCanonicalLifecycleCleanupOriginal(root, id, original) ||
		path.dirname(planned) !== directory ||
		!path.basename(planned).startsWith(".gjc-delete-") ||
		(file.detachedPath !== undefined && path.dirname(path.resolve(file.detachedPath)) !== directory)
	)
		return false;
	return isCleanupIdentity(file.identity);
}

function lifecycleCleanupCandidates(file: LifecycleCleanupFile): string[] {
	return [file.path, file.detachedPath, file.plannedPath].filter(
		(value, index, values): value is string => typeof value === "string" && values.indexOf(value) === index,
	);
}

function lifecycleMetadataReplayFiles(cleanup: CleanupEvidence): LifecycleCleanupFile[] | undefined {
	if (cleanup.lifecycleDeleteMetadata !== true) return undefined;
	return cleanup.lifecycleFiles?.length ? cleanup.lifecycleFiles : undefined;
}

function isLifecycleCleanupResponse(value: LifecycleFileCapture | BrokerResponse | undefined): value is BrokerResponse {
	return typeof value === "object" && value !== null && "ok" in value;
}

function validateLifecycleMetadataReplay(cleanup: CleanupEvidence): BrokerResponse | undefined {
	const files = lifecycleMetadataReplayFiles(cleanup);
	if (!files) return undefined;
	const root = path.resolve(cleanup.metadataRoot!);
	const id = cleanup.sessionId!;
	const markerPath = lifecycleMarkerPath(root, id);
	const readyPath = lifecycleReadyPath(root, id);
	const authorities = new Set<string>();
	const candidates = new Set<string>();
	for (const file of files) {
		const authority = path.resolve(file.path);
		if ((authority !== markerPath && authority !== readyPath) || authorities.has(authority))
			return fail("terminal_uncertain", "Lifecycle metadata replay contains duplicate or non-canonical authority.");
		authorities.add(authority);
		for (const candidate of lifecycleCleanupCandidates(file)) {
			const resolved = path.resolve(candidate);
			if (candidates.has(resolved))
				return fail("terminal_uncertain", "Lifecycle metadata replay contains duplicate candidate authority.");
			candidates.add(resolved);
		}
	}
	const markerEntry = files.find(file => path.resolve(file.path) === markerPath);
	const readyEntry = files.find(file => path.resolve(file.path) === readyPath);
	const capture = (file: string): LifecycleFileCapture | undefined | BrokerResponse => {
		try {
			return captureLifecycleFile(file, true, true);
		} catch {
			return fail("terminal_uncertain", "Lifecycle metadata sibling could not be safely inspected.");
		}
	};
	const marker = capture(markerPath);
	const ready = capture(readyPath);
	if (isLifecycleCleanupResponse(marker)) return marker;
	if (isLifecycleCleanupResponse(ready)) return ready;
	if (marker && (!markerEntry || !sameLifecycleCleanupIdentity(marker.identity, markerEntry.identity)))
		return fail("terminal_uncertain", "Lifecycle marker sibling lacks exact replay authority.");
	if (ready && (!readyEntry || !sameLifecycleCleanupIdentity(ready.identity, readyEntry.identity)))
		return fail("terminal_uncertain", "Lifecycle readiness sibling lacks exact replay authority.");
	for (const file of files) {
		let activeCandidates = 0;
		for (const candidate of lifecycleCleanupCandidates(file)) {
			let current: LifecycleFileCapture | undefined;
			try {
				current = captureLifecycleFile(candidate, true, true);
			} catch {
				if (
					file.completed &&
					[file.detachedPath, file.plannedPath].some(
						bound => bound && path.resolve(candidate) === path.resolve(bound),
					)
				) {
					try {
						const stat = fsSync.lstatSync(candidate);
						if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size === 0) continue;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
					}
				}
				return fail("terminal_uncertain", "Lifecycle metadata candidate could not be safely inspected.");
			}
			if (!current) continue;
			if (
				file.completed &&
				path.resolve(candidate) === path.resolve(file.plannedPath) &&
				current.identity.size === 0n &&
				current.identity.nlink === 1n
			)
				continue;
			if (!sameLifecycleCleanupIdentity(current.identity, file.identity))
				return fail("terminal_uncertain", "Lifecycle metadata candidate lacks exact replay authority.");
			// A completed file's recorded retained quarantine is receipt-bound durable
			// evidence; anything else that remains is an active survivor.
			if (file.completed && file.detachedPath && path.resolve(candidate) === path.resolve(file.detachedPath))
				continue;
			activeCandidates++;
		}
		if (file.completed && activeCandidates > 0)
			return fail(
				"terminal_uncertain",
				"Lifecycle cleanup receipt marks a metadata target complete while a candidate remains.",
			);
		if (!file.completed && activeCandidates > 1)
			return fail("terminal_uncertain", "Lifecycle metadata replay has multiple active candidates.");
	}
	if (ready && !markerEntry)
		return fail("terminal_uncertain", "Lifecycle readiness metadata lacks canonical marker authority.");
	if (!ready) return undefined;
	let readyMarker: EffectMarker;
	try {
		const value: unknown = parseLifecycleJson(ready.bytes);
		if (!isExactEffectMarker(value)) throw new Error("invalid ready marker");

		readyMarker = value;
	} catch {
		return fail("terminal_uncertain", "Lifecycle readiness metadata ownership could not be verified.");
	}
	if (!markerEntry)
		return fail("terminal_uncertain", "Lifecycle readiness metadata lacks canonical marker authority.");
	if (!marker) {
		if (createHash("sha256").update(ready.bytes).digest("hex") !== markerEntry.identity.sha256)
			return fail(
				"terminal_uncertain",
				"Lifecycle readiness metadata is not bound to the completed marker authority.",
			);
		return undefined;
	}
	try {
		const value: unknown = parseLifecycleJson(marker.bytes);
		if (!isExactEffectMarker(value) || !sameEffectMarker(value, readyMarker)) throw new Error("mismatched marker");
	} catch {
		return fail("terminal_uncertain", "Lifecycle metadata siblings do not share one owner marker.");
	}
	return undefined;
}

/**
 * Base dev persisted metadata cleanup one file at a time. Accept only its
 * identity-bound marker receipt and translate it into the current replay plan.
 */
function hasExactLegacyMetadataCleanupKeys(cleanup: CleanupEvidence): boolean {
	if (typeof cleanup !== "object" || cleanup === null || Array.isArray(cleanup)) return false;
	const allowed = new Set([
		"phase",
		"sessionId",
		"metadataRoot",
		"metadataIdentity",
		"metadataPath",
		"metadataAttempt",
		"plannedMetadataPath",
		"detachedMetadataPath",
		"metadataCompleted",
	]);
	return Object.keys(cleanup as Record<string, unknown>).every(key => allowed.has(key));
}

function legacyMetadataCleanupPlan(cleanup: CleanupEvidence): CleanupEvidence | undefined {
	if (
		!hasExactLegacyMetadataCleanupKeys(cleanup) ||
		cleanup.phase !== "metadata" ||
		typeof cleanup.sessionId !== "string" ||
		!isCanonicalSessionId(cleanup.sessionId) ||
		typeof cleanup.metadataRoot !== "string" ||
		cleanup.metadataRoot.length === 0 ||
		typeof cleanup.metadataPath !== "string" ||
		cleanup.metadataPath.length === 0 ||
		!cleanup.metadataIdentity ||
		typeof cleanup.plannedMetadataPath !== "string" ||
		cleanup.plannedMetadataPath.length === 0 ||
		(cleanup.detachedMetadataPath !== undefined &&
			(typeof cleanup.detachedMetadataPath !== "string" || cleanup.detachedMetadataPath.length === 0)) ||
		(cleanup.metadataCompleted !== undefined && cleanup.metadataCompleted !== true)
	)
		return undefined;
	const root = path.resolve(cleanup.metadataRoot);
	const directory = path.join(root, "sdk");
	const parentIdentity = lifecycleParentIdentity(directory);
	if (!parentIdentity) return undefined;
	const markerPath = lifecycleMarkerPath(root, cleanup.sessionId);
	const readyPath = lifecycleReadyPath(root, cleanup.sessionId);
	const metadataPath = path.resolve(cleanup.metadataPath);
	const plannedPath = path.resolve(cleanup.plannedMetadataPath);
	const detachedPath = cleanup.detachedMetadataPath && path.resolve(cleanup.detachedMetadataPath);
	if (
		metadataPath !== markerPath ||
		path.dirname(plannedPath) !== directory ||
		!path.basename(plannedPath).startsWith(".gjc-delete-") ||
		(detachedPath !== undefined && path.dirname(detachedPath) !== directory) ||
		(cleanup.metadataAttempt !== undefined &&
			(!Number.isSafeInteger(cleanup.metadataAttempt) || cleanup.metadataAttempt < 1))
	)
		return undefined;
	const persistedIdentity = cleanupIdentity(cleanup.metadataIdentity, false, false);
	if (!persistedIdentity) return undefined;

	const captureExactRegular = (
		file: string,
	): { kind: "absent" } | { kind: "present"; capture: LifecycleFileCapture } | undefined => {
		try {
			const stat = fsSync.lstatSync(file);
			if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
			const capture = captureLifecycleFile(file, true, true);

			return capture ? { kind: "present", capture } : undefined;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : undefined;
		}
	};

	const markerCandidates = [metadataPath, detachedPath, plannedPath].filter(
		(candidate, index, candidates): candidate is string =>
			typeof candidate === "string" && candidates.indexOf(candidate) === index,
	);
	let activeMarker: LifecycleFileCapture | undefined;
	for (const candidate of markerCandidates) {
		const current = captureExactRegular(candidate);
		if (!current) return undefined;
		if (current.kind === "absent") continue;
		if (!sameLifecycleCleanupIdentity(current.capture.identity, serializeCleanupIdentity(persistedIdentity)))
			return undefined;
		if (activeMarker) return undefined;
		activeMarker = current.capture;
	}
	const markerCompleted = !activeMarker;
	// Legacy receipts can crash after exact marker unlink and before recording metadataCompleted.
	// With every authorized marker candidate absent, only the persisted marker digest may bind a ready sibling.
	let marker: EffectMarker | undefined;
	if (activeMarker) {
		try {
			const value: unknown = parseLifecycleJson(activeMarker.bytes);
			if (!isExactEffectMarker(value)) return undefined;

			marker = value;
		} catch {
			return undefined;
		}
	}

	const ready = captureExactRegular(readyPath);
	if (!ready) return undefined;
	let readyMarker: EffectMarker | undefined;
	if (ready.kind === "present") {
		try {
			const value: unknown = parseLifecycleJson(ready.capture.bytes);
			if (!isExactEffectMarker(value)) return undefined;

			readyMarker = value;
		} catch {
			return undefined;
		}
		if (marker && !sameEffectMarker(marker, readyMarker)) return undefined;
		if (!marker && createHash("sha256").update(ready.capture.bytes).digest("hex") !== persistedIdentity.sha256)
			return undefined;
	}

	return {
		phase: "lifecycle",
		sessionId: cleanup.sessionId,
		metadataRoot: root,
		lifecycleDeleteMetadata: true,
		lifecycleParentIdentity: parentIdentity,
		lifecycleFiles: [
			{
				path: metadataPath,
				identity: serializeCleanupIdentity({
					...(activeMarker?.identity ?? persistedIdentity),
					size: Number((activeMarker?.identity ?? persistedIdentity).size),
				}),
				attempt: cleanup.metadataAttempt ?? 1,
				plannedPath,
				...(detachedPath ? { detachedPath } : {}),
				...(markerCompleted ? { completed: true as const } : {}),
			},
			...(ready.kind === "present"
				? [
						{
							path: readyPath,
							identity: serializeCleanupIdentity({
								...ready.capture.identity,
								size: Number(ready.capture.identity.size),
							}),
							attempt: 1,
							plannedPath: path.join(directory, `.gjc-delete-${randomUUID()}-${path.basename(readyPath)}`),
						},
					]
				: []),
		],
	};
}

function lifecycleDeleteMetadataCleanupPlan(
	metadataRoot: string,
	id: string,
	files: ReadonlyArray<{ metadataPath: string; metadata: LifecycleFileCapture }>,
): CleanupEvidence {
	if (files.length === 0)
		return {
			phase: "lifecycle",
			sessionId: id,
			metadataRoot,
			lifecycleDeleteMetadata: true,
			lifecycleFiles: [],
		};
	const parentIdentity = lifecycleParentIdentity(path.join(metadataRoot, "sdk"));
	if (!parentIdentity) throw new Error("Lifecycle cleanup parent identity is unavailable.");
	return {
		phase: "lifecycle",
		sessionId: id,
		metadataRoot,
		lifecycleDeleteMetadata: true,
		lifecycleParentIdentity: parentIdentity,
		lifecycleFiles: files.map(({ metadataPath, metadata }) => ({
			path: metadataPath,
			identity: serializeCleanupIdentity({
				dev: metadata.identity.dev,
				ino: metadata.identity.ino,
				nlink: metadata.identity.nlink,
				size: Number(metadata.identity.size),
				mtimeNs: metadata.identity.mtimeNs,
				sha256: metadata.identity.sha256,
			}),
			attempt: 1,
			plannedPath: path.join(
				path.dirname(metadataPath),
				`.gjc-delete-${randomUUID()}-${path.basename(metadataPath)}`,
			),
		})),
	};
}

type LifecycleDeleteMetadataPreflight = { cleanup: CleanupEvidence } | BrokerResponse;

/**
 * Capture lifecycle metadata before deleting any saved user data. A fresh delete
 * may only clean metadata owned by one dead lifecycle process.
 */
function preflightLifecycleDeleteMetadata(
	root: string,
	id: string,
	record: { pid: number } | undefined,
	readIncarnation: (pid: number) => string | undefined,
): LifecycleDeleteMetadataPreflight {
	const metadataPaths = [lifecycleMarkerPath(root, id), lifecycleReadyPath(root, id)];
	const lifecycleMetadata: Array<{
		metadataPath: string;
		metadata: LifecycleFileCapture;
		marker: EffectMarker;
	}> = [];
	for (const metadataPath of metadataPaths) {
		let metadata: LifecycleFileCapture | undefined;
		try {
			metadata = captureLifecycleFile(metadataPath, true, true);
		} catch {
			return fail("terminal_uncertain", "Lifecycle metadata path is occupied by an unsafe object.");
		}
		if (!metadata) continue;
		let marker: unknown;
		try {
			marker = parseLifecycleJson(metadata.bytes);
		} catch {
			return fail("terminal_uncertain", "Lifecycle metadata ownership could not be verified.");
		}
		if (
			!isExactEffectMarker(marker) ||
			(record && marker.pid !== record.pid) ||
			observeProcess(marker.pid, marker.incarnation, readIncarnation) !== "exited"
		)
			return fail("terminal_uncertain", "Lifecycle metadata ownership could not be verified.");
		lifecycleMetadata.push({ metadataPath, metadata, marker });
	}
	const canonicalLifecycleMarker = lifecycleMetadata.find(
		metadata => metadata.metadataPath === lifecycleMarkerPath(root, id),
	);
	const lifecycleReadyMarker = lifecycleMetadata.find(
		metadata => metadata.metadataPath === lifecycleReadyPath(root, id),
	);
	if (lifecycleReadyMarker && !canonicalLifecycleMarker)
		return fail(
			"terminal_uncertain",
			"Lifecycle readiness metadata lacks canonical marker authority for fresh cleanup.",
		);
	if (
		canonicalLifecycleMarker &&
		lifecycleReadyMarker &&
		!sameEffectMarker(canonicalLifecycleMarker.marker, lifecycleReadyMarker.marker)
	)
		return fail("terminal_uncertain", "Lifecycle metadata siblings do not share one owner marker.");
	return { cleanup: lifecycleDeleteMetadataCleanupPlan(root, id, lifecycleMetadata) };
}

async function reconcileLifecycleCleanup(
	broker: Broker,
	identity: string,
	cleanup: CleanupEvidence,
	completion: BrokerResponse = fail("spawn_failed", "No ready SDK endpoint remains available."),
	proofBudget?: LifecycleProofBudget,
): Promise<BrokerResponse> {
	if (!lifecycleProofWithinDeadline(proofBudget))
		return fail("terminal_uncertain", "Lifecycle cleanup proof exceeded its cleanup deadline.", cleanup);
	const shapeValidation = validateLifecycleCleanupShape(cleanup);
	if (shapeValidation) return shapeValidation;
	let activeCleanup =
		cleanup.lifecycleDeleteMetadata === true || completion.ok
			? { ...cleanup, lifecycleDeleteMetadata: true as const }
			: cleanup;
	const metadataReplayValidation = validateLifecycleMetadataReplay(activeCleanup);
	if (metadataReplayValidation) return metadataReplayValidation;
	const deadlineFailure = (): BrokerResponse =>
		fail("terminal_uncertain", "Lifecycle cleanup proof exceeded its cleanup deadline.", activeCleanup);
	for (let index = 0; index < activeCleanup.lifecycleFiles!.length; index++) {
		if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
		const file = activeCleanup.lifecycleFiles![index];
		if (!validateLifecycleCleanupFile(activeCleanup.metadataRoot!, activeCleanup.sessionId!, file))
			return fail("terminal_uncertain", "Lifecycle cleanup replay contains an invalid path authority.");
		if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
		const candidates = lifecycleCleanupCandidates(file);
		if (file.completed) {
			for (const candidate of candidates) {
				let stat: ReturnType<typeof fsSync.lstatSync>;
				try {
					stat = fsSync.lstatSync(candidate);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
					return fail("terminal_uncertain", "Lifecycle cleanup completion could not be safely inspected.");
				}
				// A completed file's recorded retained quarantine is durable evidence,
				// not a survivor — accept it only at its receipt-bound path and identity.
				if (
					(file.detachedPath && path.resolve(candidate) === path.resolve(file.detachedPath)) ||
					path.resolve(candidate) === path.resolve(file.plannedPath)
				) {
					if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size === 0) continue;
				}
				return fail(
					"terminal_uncertain",
					"Lifecycle cleanup receipt marks a target complete while an authorized candidate remains.",
				);
			}
			if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
			continue;
		}
		let activePath: string | undefined;
		let captured: LifecycleFileCapture | undefined;
		let foundUnauthorized = false;
		for (const candidate of candidates) {
			if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
			if (path.resolve(candidate) !== path.resolve(file.path)) {
				try {
					const quarantineStat = fsSync.lstatSync(candidate, { bigint: true });
					if (quarantineStat.isFile() && quarantineStat.size === 0n) continue;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				}
			}
			try {
				const stat = fsSync.lstatSync(candidate);
				if (stat.isSymbolicLink() || !stat.isFile()) {
					foundUnauthorized = true;
					continue;
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				foundUnauthorized = true;
				continue;
			}
			const current = captureLifecycleFile(candidate, true, true);
			if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();

			if (!current) {
				foundUnauthorized = true;
				continue;
			}
			if (sameLifecycleCleanupIdentity(current.identity, file.identity) && !activePath) {
				activePath = candidate;
				captured = current;
			} else {
				foundUnauthorized = true;
			}
		}
		if (foundUnauthorized)
			return fail("terminal_uncertain", "Lifecycle cleanup target identity changed before reconciliation.");
		if (!captured || !activePath) {
			const lifecycleFiles = activeCleanup.lifecycleFiles!.map((candidate, candidateIndex) =>
				candidateIndex === index ? { ...candidate, completed: true as const } : candidate,
			);
			activeCleanup = { ...activeCleanup, lifecycleFiles };
			await broker.ledger.transition(identity, "effect_started", {
				response: fail("cleanup_pending", "Lifecycle cleanup completion was durably reconciled.", activeCleanup),
			});
			if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
			continue;
		}

		if (file.detachedPath || activePath === file.plannedPath) {
			const nextFile: LifecycleCleanupFile = {
				...file,
				detachedPath: activePath,
				attempt: (file.attempt ?? 1) + 1,
				plannedPath: path.join(path.dirname(file.path), `.gjc-delete-${randomUUID()}-${path.basename(file.path)}`),
			};
			const lifecycleFiles = activeCleanup.lifecycleFiles!.map((candidate, candidateIndex) =>
				candidateIndex === index ? nextFile : candidate,
			);
			activeCleanup = { ...activeCleanup, lifecycleFiles };
			await broker.ledger.transition(identity, "effect_started", {
				response: fail(
					"cleanup_pending",
					"Lifecycle retry cleanup is preauthorized for durable reconciliation.",
					activeCleanup,
				),
			});
			if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
		}
		const currentFile = activeCleanup.lifecycleFiles![index];
		if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
		const result = nativeLifecycle().exactUnlink(activePath, {
			...captured.identity,
			parentDev: BigInt(activeCleanup.lifecycleParentIdentity!.dev),
			parentIno: BigInt(activeCleanup.lifecycleParentIdentity!.ino),
			quarantineName: path.basename(currentFile.plannedPath),
		});
		if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
		if (!result.ok) {
			if (result.code === "cleanup_pending" && result.detachedPath === currentFile.plannedPath) {
				// Typed retained authority: the native verified the exact identity-bound
				// detach and retained the quarantine as durable evidence. Record the
				// evidence and advance — never claim a terminal byte deletion.
				const lifecycleFiles = activeCleanup.lifecycleFiles!.map((candidate, candidateIndex) =>
					candidateIndex === index
						? { ...candidate, detachedPath: result.detachedPath, completed: true as const }
						: candidate,
				);
				activeCleanup = { ...activeCleanup, lifecycleFiles };
				await broker.ledger.transition(identity, "effect_started", {
					response: fail("cleanup_pending", "Lifecycle cleanup completion was durably reconciled.", activeCleanup),
				});
				lifecycleCleanupHooksForTest.get(broker)?.();
				if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
				continue;
			}
			const lifecycleFiles = activeCleanup.lifecycleFiles!.map((candidate, candidateIndex) =>
				candidateIndex === index && result.detachedPath
					? { ...candidate, detachedPath: result.detachedPath }
					: candidate,
			);
			return fail("cleanup_pending", `Lifecycle cleanup remains pending: ${result.code ?? "unknown"}`, {
				...activeCleanup,
				lifecycleFiles,
			});
		}
		const lifecycleFiles = activeCleanup.lifecycleFiles!.map((candidate, candidateIndex) =>
			candidateIndex === index ? { ...candidate, detachedPath: undefined, completed: true as const } : candidate,
		);
		activeCleanup = { ...activeCleanup, lifecycleFiles };
		await broker.ledger.transition(identity, "effect_started", {
			response: fail("cleanup_pending", "Lifecycle cleanup completion was durably reconciled.", activeCleanup),
		});
		lifecycleCleanupHooksForTest.get(broker)?.();
		if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
	}
	await syncDirectory(path.join(activeCleanup.metadataRoot!, "sdk"));
	if (!lifecycleProofWithinDeadline(proofBudget)) return deadlineFailure();
	return completion;
}

export async function readSessionLifecycleFailure(
	root: string,
	id: string,
	expected: EffectMarker,
): Promise<LifecycleFailureArtifact | undefined> {
	return (await readLifecycleFailureArtifact(lifecycleFailurePath(root, id, expected.effectMarker), expected))
		?.artifact;
}

/**
 * Whether anything occupies the failure receipt path for `expected` or its
 * promotion fence, readable or not. A receipt that is still being published or
 * cannot be read is unknown evidence, not absence.
 */
export function hasSessionLifecycleFailureEvidence(root: string, id: string, expected: EffectMarker): boolean {
	const failurePath = lifecycleFailurePath(root, id, expected.effectMarker);
	for (const file of [failurePath, lifecycleFailurePromotionPath(failurePath)]) {
		try {
			fsSync.lstatSync(file);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
		}
	}
	return false;
}

/**
 * Whether the owner marker and the readiness marker both name exactly
 * `expected`. The host publishes readiness only before its semantic cutoff, but
 * may revoke it if it loses that race, so readiness is evidence, not a commit:
 * callers that need a verdict also require {@link hasSessionLifecycleStartupCommit}.
 */
export async function hasSessionLifecycleReadiness(root: string, id: string, expected: EffectMarker): Promise<boolean> {
	const [effect, ready] = await Promise.all([
		readEffectMarker(lifecycleMarkerPath(root, id)),
		readEffectMarker(lifecycleReadyPath(root, id)),
	]);
	return (
		effect !== undefined &&
		ready !== undefined &&
		sameEffectMarker(effect, expected) &&
		sameEffectMarker(ready, expected)
	);
}

/**
 * Read a failure artifact with startup-time fence reconciliation.
 * Called during startup/restart paths to recover from crashes during fence promotion.
 * Exposed for testing.
 */
export function readSessionLifecycleFailureWithReconciliation(
	root: string,
	id: string,
	expected: EffectMarker,
): Promise<LifecycleFailureArtifact | undefined> {
	return readLifecycleFailureArtifact(
		lifecycleFailurePath(root, id, expected.effectMarker),
		expected,
		false,
		true,
	).then(result => result?.artifact);
}

export async function readSessionLifecycleFailureForTest(
	root: string,
	id: string,
	expected: { pid: number; effectMarker: string; incarnation: string },
): Promise<SdkStartupFailure | undefined> {
	const artifact = await readSessionLifecycleFailure(root, id, expected);
	return artifact
		? {
				phase: artifact.phase,
				reason: artifact.reason,
				message: artifact.message,
				...(artifact.code === undefined ? {} : { code: artifact.code, details: artifact.details }),
			}
		: undefined;
}

/** Everything a signal target must prove about itself before it can be signalled. */
type SignalTarget = {
	locator: { stateRoot: string };
	pid: number;
	endpointGeneration?: number;
	lifecycleRequestId?: string;
	processIncarnation?: string;
	hostIncarnation?: string;
	terminal?: boolean;
};

type DurableSignalProof = { pid: number; incarnation: string };

/**
 * The spawn-time marker is the strongest evidence — the broker itself wrote it for
 * exactly this pid — but it lives in the session's own workspace state root. A
 * workspace deleted while its host keeps running takes that evidence with it, and
 * the host then survives every later `session.close` as an orphan still serving the
 * source it started with. The registration its host published into the broker-owned
 * index carries the same pid-to-incarnation binding, outlives the workspace, and is
 * therefore consulted when the marker is absent. A marker naming a different process
 * is contradiction rather than absence and still refuses the signal. A marker is only
 * accepted while its pid and incarnation name the current OS process; when the row
 * carries a lifecycle request or a pinned effective incarnation, the marker must
 * match that authority too. Legacy unretired rows without either require a live
 * matching broker registration, and marker-less rows require an explicit process
 * incarnation on the row (owner-routed rows omit it on purpose).
 */
async function hasDurableProcessIdentity(
	broker: BrokerIndex,
	target: SignalTarget,
	id: string,
	expected?: EffectMarker,
): Promise<DurableSignalProof | undefined> {
	if (expected && target.pid !== expected.pid) return undefined;
	const targetIncarnation = effectiveCloseIncarnation(target);
	if (expected) {
		if (target.lifecycleRequestId !== undefined && target.lifecycleRequestId !== expected.effectMarker)
			return undefined;
		if (targetIncarnation !== undefined && targetIncarnation !== expected.incarnation) return undefined;
	}
	// Read the marker before any awaited work that can race a PID reuse. The OS
	// incarnation is sampled last, after every filesystem and index check.
	const marker = await readEffectMarker(lifecycleMarkerPath(target.locator.stateRoot, id));
	let legacyLiveRegistration = false;
	if (marker) {
		if (marker.pid !== target.pid) return undefined;
		if (expected) {
			if (!sameEffectMarker(marker, expected)) return undefined;
		} else if (targetIncarnation !== undefined) {
			if (marker.incarnation !== targetIncarnation) return undefined;
		} else {
			if (target.terminal === true || typeof target.endpointGeneration !== "number") return undefined;
			legacyLiveRegistration = broker.index
				.listSessionIdentities(undefined, new Set([id]))
				.some(
					candidate =>
						candidate.sessionId === id &&
						candidate.pid === target.pid &&
						candidate.endpointGeneration === target.endpointGeneration &&
						candidate.terminal === false &&
						candidate.terminalUncertain !== true,
				);
			if (!legacyLiveRegistration) return undefined;
		}
	} else if (expected) {
		if (target.lifecycleRequestId !== expected.effectMarker) return undefined;
		if (targetIncarnation === undefined || targetIncarnation !== expected.incarnation) return undefined;
	} else if (target.processIncarnation === undefined) {
		// Without a lifecycle request or marker, dev's contract requires an explicit
		// process incarnation on the row. Owner-routed rows omit it on purpose so
		// hostIncarnation alone can never authorize signalling a shared owner.
		return undefined;
	}
	const currentIncarnation = processIncarnation(target.pid);
	if (currentIncarnation === undefined) return undefined;
	if (marker) {
		if (marker.incarnation !== currentIncarnation) return undefined;
		return { pid: target.pid, incarnation: currentIncarnation };
	}
	if (expected) {
		if (targetIncarnation !== currentIncarnation) return undefined;
		return { pid: target.pid, incarnation: currentIncarnation };
	}
	if (target.processIncarnation !== currentIncarnation) return undefined;
	return { pid: target.pid, incarnation: currentIncarnation };
}

async function hasOwnedReadinessEvidence(
	broker: Broker,
	root: string,
	id: string,
	expected: EffectMarker,
): Promise<boolean> {
	if (
		observeProcess(expected.pid, expected.incarnation, value => processIncarnationForBroker(broker, value)) !==
		"alive"
	)
		return false;
	return await hasSessionLifecycleReadiness(root, id, expected);
}

/**
 * Typed ready-then-exit probe for a dead child (#4712 review: the earlier
 * boolean collapsed EACCES/EIO/malformed JSON into "absent", routing the
 * teardown decision through the secondary authority and finally surfacing as
 * a false `spawn_failed` claim that the child "exited before registering
 * readiness" when the real failure was reading the endpoint).
 *
 * A host that died hard leaves its endpoint file on disk; a host that tore
 * down gracefully removed it first. `matched` requires the owned marker +
 * ready marker chain to still name exactly this child and the endpoint file
 * to still name the same pid and session. `absent_indexed` means the endpoint
 * file is gone (ENOENT only) and the broker's own session index recorded a
 * host registration for exactly this incarnation — the sole permitted
 * fallback authority. `malformed` and `io_error` are their own fail-closed
 * outcomes: they feed no teardown decision and assert nothing about the
 * child process.
 */
type ReadyAuthorityProbe =
	| { kind: "matched" }
	| { kind: "absent_indexed" }
	| { kind: "absent_unindexed" }
	| { kind: "not_published" }
	| { kind: "malformed" }
	| { kind: "io_error"; code: string };

async function probePublishedReadyAuthority(
	root: string,
	id: string,
	expected: EffectMarker,
	index?: BrokerIndex,
): Promise<ReadyAuthorityProbe> {
	const [effect, ready] = await Promise.all([
		readEffectMarker(lifecycleMarkerPath(root, id)),
		readEffectMarker(lifecycleReadyPath(root, id)),
	]);
	if (!effect || !ready || !sameEffectMarker(effect, expected) || !sameEffectMarker(ready, expected))
		return { kind: "not_published" };
	let endpointText: string;
	try {
		endpointText = await fs.readFile(path.join(root, "sdk", `${id}.json`), "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// Only a missing endpoint means "gracefully removed"; anything else
		// (EACCES, EIO, ...) is its own condition and must not silently route the
		// teardown decision to the secondary authority.
		if (code !== "ENOENT") return { kind: "io_error", code: code ?? "unknown" };
		if (!index) return { kind: "absent_unindexed" };
		const sessionIndex = index.index;
		await sessionIndex.refresh();
		return sessionIndex
			.listSessions()
			.sessions.some(
				session =>
					session.sessionId === id &&
					session.pid === expected.pid &&
					(session.hostIncarnation ?? session.processIncarnation) === expected.incarnation,
			)
			? { kind: "absent_indexed" }
			: { kind: "absent_unindexed" };
	}
	let endpoint: { sessionId?: unknown; pid?: unknown };
	try {
		endpoint = JSON.parse(endpointText) as { sessionId?: unknown; pid?: unknown };
	} catch {
		return { kind: "malformed" };
	}
	return endpoint.pid === expected.pid && endpoint.sessionId === id ? { kind: "matched" } : { kind: "not_published" };
}

/** Test seam for the typed ready-authority probe boundary (#4712 review). */
export async function probePublishedReadyAuthorityForTest(
	root: string,
	id: string,
	expected: EffectMarker,
): Promise<ReadyAuthorityProbe> {
	return probePublishedReadyAuthority(root, id, expected);
}

/** Human-readable, honest description of a fail-closed probe outcome. */
function describeReadyProbeFailure(probe: ReadyAuthorityProbe): string {
	return probe.kind === "io_error" ? `endpoint read failed (${probe.code})` : "endpoint file is malformed";
}

type LifecycleFileCapture = {
	bytes: Buffer;
	identity: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; sha256: string; nlink: bigint };
	digest: string;
};

/**
 * Identity-bound receipt for the three durable retirement boundaries.  This is
 * carried inside the ordinary lifecycle cleanup response so a broker restart
 * enters the same replay path as every other identity-bound cleanup receipt.
 * It is deliberately credential-free and bounded: it contains only the
 * indexed process/session identity and the ledger/index stage.
 */
type LifecycleRetirementIdentity = {
	sessionId: string;
	stateRoot: string;
	endpointGeneration: number;
	endpointMtimeMs: number;
	pid: number;
	processIncarnation: string;
	hostIncarnation: string;
	lifecycleRequestId: string;
	createIdentity: string;
	remoteCreateKey?: string;
};

type LifecycleRetirementStage = "cleanup" | "index" | "ledger";

type LifecycleRetirementReceipt = {
	version: 1;
	stage: LifecycleRetirementStage;
	identity: LifecycleRetirementIdentity;
	indexSeq?: number;
};

type LifecycleRetirementCleanup = CleanupEvidence & {
	uncertainRetirement: LifecycleRetirementReceipt;
};

function boundedRetirementString(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

function isLifecycleRetirementIdentity(value: unknown): value is LifecycleRetirementIdentity {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const identity = value as Record<string, unknown>;
	const keys = Object.keys(identity);
	if (
		keys.some(
			key =>
				!new Set([
					"sessionId",
					"stateRoot",
					"endpointGeneration",
					"endpointMtimeMs",
					"pid",
					"processIncarnation",
					"hostIncarnation",
					"lifecycleRequestId",
					"createIdentity",
					"remoteCreateKey",
				]).has(key),
		)
	) {
		return false;
	}
	const stateRoot = identity.stateRoot;
	if (typeof stateRoot !== "string" || !boundedRetirementString(stateRoot, 4096) || !path.isAbsolute(stateRoot))
		return false;
	return (
		typeof identity.sessionId === "string" &&
		isCanonicalSessionId(identity.sessionId) &&
		typeof identity.endpointGeneration === "number" &&
		Number.isSafeInteger(identity.endpointGeneration) &&
		identity.endpointGeneration > 0 &&
		typeof identity.endpointMtimeMs === "number" &&
		Number.isFinite(identity.endpointMtimeMs) &&
		identity.endpointMtimeMs > 0 &&
		typeof identity.pid === "number" &&
		Number.isSafeInteger(identity.pid) &&
		identity.pid > 0 &&
		boundedRetirementString(identity.processIncarnation, MAX_PROCESS_INCARNATION_LENGTH) &&
		boundedRetirementString(identity.hostIncarnation, MAX_PROCESS_INCARNATION_LENGTH) &&
		boundedRetirementString(identity.lifecycleRequestId, MAX_EFFECT_MARKER_LENGTH) &&
		typeof identity.lifecycleRequestId === "string" &&
		/^[A-Za-z0-9._-]+$/.test(identity.lifecycleRequestId) &&
		boundedRetirementString(identity.createIdentity, 256) &&
		boundedRetirementString(identity.remoteCreateKey, 256)
	);
}

function isLifecycleRetirementReceipt(value: unknown): value is LifecycleRetirementReceipt {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const receipt = value as Record<string, unknown>;
	if (
		Object.keys(receipt).some(key => !new Set(["version", "stage", "identity", "indexSeq"]).has(key)) ||
		receipt.version !== 1 ||
		(receipt.stage !== "cleanup" && receipt.stage !== "index" && receipt.stage !== "ledger") ||
		!isLifecycleRetirementIdentity(receipt.identity)
	)
		return false;
	return (
		receipt.indexSeq === undefined ||
		(typeof receipt.indexSeq === "number" && Number.isSafeInteger(receipt.indexSeq) && receipt.indexSeq > 0)
	);
}

function isLifecycleRetirementCleanup(value: unknown): value is LifecycleRetirementCleanup {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	return isLifecycleRetirementReceipt((value as Record<string, unknown>).uncertainRetirement);
}

function captureLifecycleFile(file: string, requireRegular = false, bounded = false): LifecycleFileCapture | undefined {
	let descriptor: number | undefined;
	try {
		const preflight = bounded ? fsSync.lstatSync(file, { bigint: true }) : undefined;
		if (
			preflight &&
			(!preflight.isFile() || preflight.size === 0n || preflight.size > BigInt(MAX_LIFECYCLE_METADATA_BYTES))
		) {
			if (requireRegular) throw new Error("Lifecycle metadata is not a bounded regular file.");
			return undefined;
		}
		descriptor = fsSync.openSync(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
		const stat = fsSync.fstatSync(descriptor, { bigint: true });
		if (
			!stat.isFile() ||
			stat.nlink !== 1n ||
			(bounded &&
				(stat.size === 0n ||
					stat.size > BigInt(MAX_LIFECYCLE_METADATA_BYTES) ||
					!preflight ||
					stat.dev !== preflight.dev ||
					stat.ino !== preflight.ino))
		) {
			if (requireRegular) throw new Error("Lifecycle cleanup candidate is not an exact bounded regular file.");
			return undefined;
		}
		const bytes = fsSync.readFileSync(descriptor);
		const current = fsSync.fstatSync(descriptor, { bigint: true });
		if (
			!current.isFile() ||
			current.dev !== stat.dev ||
			current.ino !== stat.ino ||
			current.size !== stat.size ||
			current.mtimeNs !== stat.mtimeNs
		)
			return undefined;
		return {
			bytes,
			identity: {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				nlink: stat.nlink,
				mtimeNs: stat.mtimeNs,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
			digest: createHash("sha256").update(bytes).digest("hex"),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	} finally {
		if (descriptor !== undefined) fsSync.closeSync(descriptor);
	}
}

async function removeOwnedLifecycleArtifacts(
	root: string,
	id: string,
	expected: EffectMarker,
	onRetainedUnknown?: () => void,
	onDurablePlaceholder?: (file: string) => void,
	proofBudget?: LifecycleProofBudget,
): Promise<boolean> {
	if (!lifecycleProofWithinDeadline(proofBudget)) return false;
	const marker = await readEffectMarker(lifecycleMarkerPath(root, id));
	if (!lifecycleProofWithinDeadline(proofBudget)) return false;
	if (!marker || !sameEffectMarker(marker, expected)) return false;
	const endpointPath = path.join(root, "sdk", `${id}.json`);
	const plannedEndpointPath = path.join(
		path.dirname(endpointPath),
		`.gjc-delete-endpoint-${expected.effectMarker}-${path.basename(endpointPath)}`,
	);
	const retryEndpointPath = path.join(
		path.dirname(endpointPath),
		`.gjc-delete-endpoint-retry-${expected.effectMarker}-${path.basename(endpointPath)}`,
	);
	const finalEndpointPath = path.join(
		path.dirname(endpointPath),
		`.gjc-delete-endpoint-final-${expected.effectMarker}-${path.basename(endpointPath)}`,
	);
	const endpointSource = [endpointPath, plannedEndpointPath, retryEndpointPath, finalEndpointPath].find(candidate => {
		try {
			return fsSync.lstatSync(candidate).isFile();
		} catch {
			return false;
		}
	});
	const endpoint = endpointSource ? captureLifecycleFile(endpointSource) : undefined;
	if (!lifecycleProofWithinDeadline(proofBudget)) return false;
	const endpointParent = endpointSource ? lifecycleParentIdentity(path.dirname(endpointSource)) : undefined;
	if (endpoint && endpointSource && endpointParent) {
		let parsed: { pid?: unknown };
		try {
			parsed = parseLifecycleJson(endpoint.bytes) as { pid?: unknown };
		} catch {
			return false;
		}
		if (parsed.pid !== expected.pid) return false;
		if (createHash("sha256").update(endpoint.bytes).digest("hex") !== endpoint.digest) return false;
		// Bind the deletion to the expected process incarnation and endpoint
		// identity, rechecking immediately before unlink: a successor launch for
		// this session rewrites the lifecycle marker through the broker before its
		// child can publish anything, so a marker that no longer matches `expected`
		// means this endpoint file is no longer provably the dead child's — it may
		// belong to a PID-reusing successor and must not be unlinked (#4712
		// review: PID-reuse race must not delete a successor endpoint).
		const preUnlinkMarker = await readEffectMarker(lifecycleMarkerPath(root, id));
		if (!lifecycleProofWithinDeadline(proofBudget)) return false;
		if (!preUnlinkMarker || !sameEffectMarker(preUnlinkMarker, expected)) return false;
		if (observeProcess(expected.pid, expected.incarnation) !== "exited") return false;
		const endpointRemoval = exactUnlinkLifecycleFile(
			endpointSource,
			endpoint.identity,
			endpointSource === endpointPath
				? plannedEndpointPath
				: endpointSource === plannedEndpointPath
					? retryEndpointPath
					: finalEndpointPath,
			{ dev: BigInt(endpointParent.dev), ino: BigInt(endpointParent.ino) },
		);
		if (!lifecycleProofWithinDeadline(proofBudget)) return false;
		if (endpointRemoval.ok) {
			// POSIX exact-unlink scrubs the detached exchange payload and may retain
			// its zero-byte quarantine name as durable internal evidence even when
			// the canonical removal itself succeeded. Carry that known placeholder
			// into the enclosing close reconciliation so it is not mistaken for a
			// live endpoint payload.
			for (const candidate of [plannedEndpointPath, retryEndpointPath, finalEndpointPath]) {
				try {
					const metadata = fsSync.lstatSync(candidate);
					if (metadata.isFile() && metadata.nlink === 1 && metadata.size === 0)
						onDurablePlaceholder?.(path.resolve(candidate));
				} catch {
					// A missing quarantine alias carries no retained authority.
				}
			}
		}
		if (!endpointRemoval.ok) {
			if (endpointRemoval.retainedUnknownPath) {
				onRetainedUnknown?.();
				return false;
			}
			if (endpointRemoval.code !== "cleanup_pending") return false;
			if (endpointRemoval.retainedPlaceholderPath) {
				if (endpointRemoval.payloadDurable !== true) return false;
				onDurablePlaceholder?.(path.resolve(endpointRemoval.retainedPlaceholderPath));
				for (const candidate of [endpointSource, plannedEndpointPath, retryEndpointPath, finalEndpointPath]) {
					try {
						if (fsSync.lstatSync(candidate).size === 0) onDurablePlaceholder?.(path.resolve(candidate));
					} catch {
						// Absent aliases carry no retained authority.
					}
				}
			}
			// A payload-durable POSIX detach has scrubbed its quarantine payload to a
			// zero-byte placeholder, so the original identity cannot authorize a retry.
			if (
				endpointRemoval.detachedPath &&
				endpointRemoval.payloadDurable !== true &&
				fsSync.existsSync(endpointRemoval.detachedPath)
			) {
				const detachedPath = path.resolve(endpointRemoval.detachedPath);
				if (path.dirname(detachedPath) !== path.dirname(path.resolve(endpointPath))) return false;
				let detachedRemoval: NativeExactUnlinkResult;
				try {
					detachedRemoval = exactUnlinkLifecycleFile(
						detachedPath,
						endpoint.identity,
						path.join(
							path.dirname(detachedPath),
							`.gjc-delete-endpoint-detached-${expected.effectMarker}-${path.basename(endpointPath)}`,
						),
						{ dev: BigInt(endpointParent.dev), ino: BigInt(endpointParent.ino) },
					);
				} catch {
					return false;
				}
				if (!lifecycleProofWithinDeadline(proofBudget)) return false;
				if (!detachedRemoval.ok && detachedRemoval.code !== "not_found") return false;
			}
		}
	}
	const currentMarker = await readEffectMarker(lifecycleMarkerPath(root, id));
	if (!lifecycleProofWithinDeadline(proofBudget)) return false;
	if (!currentMarker || !sameEffectMarker(currentMarker, expected)) return false;
	const readyPath = lifecycleReadyPath(root, id);
	const ready = captureLifecycleFile(readyPath, true, true);
	if (!lifecycleProofWithinDeadline(proofBudget)) return false;
	if (ready && createHash("sha256").update(ready.bytes).digest("hex") !== ready.digest) return false;
	// Readiness mutation is deferred to the same ledger-backed cleanup transaction.
	return lifecycleProofWithinDeadline(proofBudget);
}

/**
 * Test seam for the PID-reuse deletion boundary: a successor launch rewriting
 * the lifecycle marker must stop the unlink of an endpoint that only matches
 * by a reused pid (#4712 review).
 */
export async function removeOwnedLifecycleArtifactsForTest(
	root: string,
	id: string,
	expected: EffectMarker,
): Promise<boolean> {
	return removeOwnedLifecycleArtifacts(root, id, expected);
}

async function recordTerminalUncertain(
	broker: Broker,
	id: string,
	root: string,
	pid: number,
	expected?: EffectMarker,
	ephemeral = false,
): Promise<void> {
	await broker.index.refresh();
	const registered = broker.index.listSessions().sessions.find(
		session =>
			session.sessionId === id &&
			session.pid === pid &&
			path.resolve(session.locator.stateRoot) === path.resolve(root) &&
			(expected === undefined ||
				// Legacy endpoint-only children lack incarnation/marker metadata. Fence
				// their exact pid/root row as uncertain, without granting endpoint authority.
				(session.hostIncarnation === undefined &&
					session.processIncarnation === undefined &&
					session.lifecycleRequestId === undefined) ||
				((session.hostIncarnation ?? session.processIncarnation) === expected.incarnation &&
					session.lifecycleRequestId === expected.effectMarker)),
	);
	if (registered)
		await broker.index.append({
			type: "lifecycle_terminal",
			sessionId: id,
			locator: registered.locator,
			endpointGeneration: registered.endpointGeneration,
			pid: registered.pid,
			...(registered.processIncarnation === undefined ? {} : { processIncarnation: registered.processIncarnation }),
			...(registered.hostIncarnation === undefined ? {} : { hostIncarnation: registered.hostIncarnation }),
			...(registered.endpointMtimeMs === undefined ? {} : { endpointMtimeMs: registered.endpointMtimeMs }),
			...(registered.endpointFileId !== undefined &&
			registered.pid === pid &&
			path.resolve(registered.locator.stateRoot) === path.resolve(root) &&
			expected !== undefined &&
			registered.lifecycleRequestId === expected.effectMarker &&
			(registered.hostIncarnation ?? registered.processIncarnation) === expected.incarnation
				? { endpointFileId: registered.endpointFileId }
				: {}),
			...(registered.lifecycleRequestId === undefined
				? expected?.effectMarker === undefined
					? {}
					: { lifecycleRequestId: expected.effectMarker }
				: { lifecycleRequestId: registered.lifecycleRequestId }),
			terminalUncertain: true,
		});
	else
		await broker.index.append({
			type: "lifecycle_terminal",
			sessionId: id,
			locator: { cwd: "unknown", worktreeRoot: null, stateRoot: root },
			endpointGeneration: 0,
			pid,
			...(expected === undefined
				? {}
				: { hostIncarnation: expected.incarnation, lifecycleRequestId: expected.effectMarker }),
			// Launch classification is not evidence that a host registered.
			...(ephemeral ? { ephemeral: true } : {}),
			terminalUncertain: true,
		});
}

/**
 * Release the worktree held by a forced stop of a stale-endpoint session, bound to
 * the exact stale identity the caller already validated against the requested close
 * authority. A successor incarnation can re-register under this session id in the
 * window between that authority check and this claim, so refresh once and append a
 * terminal-uncertain marker ONLY when the current row is still that captured
 * identity and its owning process is not observably alive. A rotated successor no
 * longer matches, so it is left untouched and nothing is released — the strict
 * "uncertain counts as occupied" rule keeps protecting it.
 *
 * Unlike `recordTerminalUncertain`, the compare and the append share one refresh
 * boundary and the marker is keyed to the captured generation/pid/incarnation
 * rather than to whatever row a second refresh happens to read. A successor that
 * rotates in while the append is in flight therefore cannot be marked terminal:
 * the claim targets the old generation, whose row never outranks the successor's
 * higher generation in the projection (#5581).
 */
async function releaseForcedStaleWorktree(broker: Broker, id: string, expected: IndexedSession): Promise<void> {
	await broker.index.refresh();
	const current = broker.index.listSessions().sessions.find(session => session.sessionId === id);
	if (
		!current ||
		current.endpointGeneration !== expected.endpointGeneration ||
		current.pid !== expected.pid ||
		(current.hostIncarnation ?? current.processIncarnation) !==
			(expected.hostIncarnation ?? expected.processIncarnation)
	)
		return;
	// For a force-stopped stale-endpoint session, release the worktree unless the
	// owning process is provably alive. An `alive` process still owns its checkout,
	// so it stays occupied even under force. Both `exited` (proven gone) and
	// `uncertain` (the pid-reuse case, which can never be proven exited) are treated
	// as terminal here: otherwise the row stays occupied forever and follow-up
	// delegate launches into the same checkout are refused with worktree_in_use
	// indefinitely. The identity guards above (generation/PID/incarnation) already
	// ensure a live successor that rotated in under the same id is never released.
	const observation = observeProcess(current.pid, current.hostIncarnation ?? current.processIncarnation, value =>
		processIncarnationForBroker(broker, value),
	);
	if (observation === "alive") return;
	if (observation === "uncertain")
		logger.warn("sdk broker recording forced stale-worktree release under uncertain process state", {
			sessionId: id,
			pid: current.pid,
			endpointGeneration: current.endpointGeneration,
		});
	await broker.index.append({
		type: "lifecycle_terminal",
		sessionId: id,
		locator: current.locator,
		endpointGeneration: current.endpointGeneration,
		pid: current.pid,
		...(current.processIncarnation === undefined ? {} : { processIncarnation: current.processIncarnation }),
		...(current.hostIncarnation === undefined ? {} : { hostIncarnation: current.hostIncarnation }),
		...(current.endpointMtimeMs === undefined ? {} : { endpointMtimeMs: current.endpointMtimeMs }),
		...(current.endpointFileId === undefined ? {} : { endpointFileId: current.endpointFileId }),
		...(current.lifecycleRequestId === undefined ? {} : { lifecycleRequestId: current.lifecycleRequestId }),
		terminalUncertain: true,
		// Marks this claim as the forced release, which is the only terminal-uncertain
		// claim that frees the worktree. The fail-closed teardown tail writes
		// `terminalUncertain` without it and keeps its checkout (see `worktreeOccupant`).
		forcedStaleRelease: true,
	});
	if (observation === "exited") await broker.index.recordTerminalUncertainExitReceipt(current);
}

async function waitUntil(timing: LifecycleTiming, deadline: number): Promise<void> {
	while (timing.now() < deadline) await timing.sleep(Math.max(0, Math.min(POLL_MS, deadline - timing.now())));
}

async function terminateSpawnedChild(
	child: ChildProcess,
	broker: Broker,
	id: string,
	root: string,
	deadline: number,
	terminationStartDeadlineAt: number,
	expected: EffectMarker | undefined,
	timing: LifecycleTiming,
	ephemeral: boolean,
): Promise<boolean> {
	const pid = child.pid;
	if (!pid || (expected && pid !== expected.pid)) return false;
	const incarnation = expected?.incarnation ?? processIncarnationForBroker(broker, pid);
	const proofBudget: LifecycleProofBudget = { timing, deadlineAt: deadline };
	const failClosed = async (): Promise<boolean> => {
		await recordTerminalUncertain(broker, id, root, pid, expected, ephemeral);
		return false;
	};
	if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
	await broker.index.refresh();
	if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
	const registered = expected ? broker.index.hasHostRegistrationForLifecycle(id, pid, expected.effectMarker) : false;
	// Keep one poll interval inside the lifecycle deadline for the final exact
	// cleanup proof. Registered sessions retain the original deadline partition;
	// only an unregistered child needs this extra bounded margin.
	const processExitDeadlineAt = expected && !registered ? deadline - POLL_MS : deadline;
	const unregisteredTerminationDeadlineAt =
		processExitDeadlineAt - Math.max(POLL_MS, Math.floor((processExitDeadlineAt - terminationStartDeadlineAt) / 2));
	const observe = (): ProcessObservation =>
		child.exitCode !== null
			? "exited"
			: observeProcess(pid, incarnation, value => processIncarnationForBroker(broker, value));
	const waitForExit = async (until: number): Promise<ProcessObservation> => {
		let observation = observe();
		while (observation !== "exited" && timing.now() < until) {
			await timing.sleep(Math.max(0, Math.min(POLL_MS, until - timing.now())));
			observation = observe();
		}

		return observation;
	};

	let observation = observe();
	const recheckOwnedExitObservation = async (): Promise<void> => {
		if (observation !== "uncertain") return;
		// This direct ChildProcess is owned by this broker invocation. A process-incarnation
		// read can briefly lag its exit event, so recheck only this owned child before failing.
		observation = await waitForExit(processExitDeadlineAt);
	};
	if (observation === "alive") {
		if (expected && !registered) {
			// A child that has not registered yet owns the cutoff receipt. Give it
			// the bounded pre-registration window to publish that proof, but reserve
			// the final proof interval for post-signal observation inside the request
			// deadline. A valid receipt does not interrupt the child's own rollback.
			while (timing.now() < unregisteredTerminationDeadlineAt) {
				if (await readLifecycleFailureArtifact(lifecycleFailurePath(root, id, expected.effectMarker), expected))
					await waitUntil(timing, unregisteredTerminationDeadlineAt);
				else await timing.sleep(Math.max(0, Math.min(POLL_MS, unregisteredTerminationDeadlineAt - timing.now())));
			}
		} else {
			await waitUntil(timing, terminationStartDeadlineAt);
		}
		observation = observe();
	}
	if (observation === "alive") {
		if (
			(await signalVerifiedSession(broker, { locator: { stateRoot: root }, pid }, id, "SIGTERM", expected)) ===
			"refused"
		) {
			observation = observe();
			await recheckOwnedExitObservation();
			if (observation !== "exited") {
				await recordTerminalUncertain(broker, id, root, pid, expected, ephemeral);
				return false;
			}
		} else {
			const remaining = Math.max(0, processExitDeadlineAt - timing.now());
			const gracefulDeadline = timing.now() + Math.min(CLOSE_TIMEOUT_MS, Math.floor(remaining / 2));
			observation = await waitForExit(gracefulDeadline);
		}
	}
	if (observation === "alive") {
		if (
			(await signalVerifiedSession(broker, { locator: { stateRoot: root }, pid }, id, "SIGKILL", expected)) ===
			"refused"
		) {
			observation = observe();
			await recheckOwnedExitObservation();
			if (observation !== "exited") {
				await recordTerminalUncertain(broker, id, root, pid, expected, ephemeral);
				return false;
			}
		} else {
			observation = await waitForExit(processExitDeadlineAt);
		}
	}
	await recheckOwnedExitObservation();
	if (observation !== "exited" || !lifecycleProofWithinDeadline(proofBudget)) return failClosed();
	let rollbackGeneration: number | null | undefined;
	if (expected) {
		const failure = await readLifecycleFailureArtifact(
			lifecycleFailurePath(root, id, expected.effectMarker),
			expected,
		);
		if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
		const rollbackComplete =
			failure?.artifact.rollback.fenced === true &&
			failure.artifact.rollback.runtimeRemoved &&
			failure.artifact.rollback.hostStopped &&
			failure.artifact.rollback.brokerRegistrationReleased;
		if (!rollbackComplete) {
			if (!readyThenExitToleranceEnabled()) {
				// A child that exited with a non-zero status before publishing any
				// lifecycle receipt has no durable rollback to wait for. Prove the
				// owned artifacts are gone and release its registration, but retain
				// terminal uncertainty for timeouts, clean exits, and child-authored
				// startup receipts whose rollback is incomplete.
				if (failure || child.exitCode === null || child.exitCode === 0) return failClosed();
				if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
				const publishedReady = (await probePublishedReadyAuthority(root, id, expected)).kind === "matched";
				if (publishedReady) return failClosed();
				const artifactsRemoved = await removeOwnedLifecycleArtifacts(
					root,
					id,
					expected,
					undefined,
					undefined,
					proofBudget,
				);
				if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
				await broker.index.refresh();
				if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
				const registered = broker.index
					.listSessions()
					.sessions.find(session => session.sessionId === id && session.pid === pid);
				let registrationReleased =
					!broker.index.hasHostRegistrationForLifecycle(id, pid, expected.effectMarker) ||
					registered?.terminal === true ||
					registered?.terminalUncertain === true;
				if (registered && !registrationReleased) {
					registrationReleased = await broker.index.unregisterIfCurrent(registered);
					if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
					await broker.index.refresh();
					registrationReleased =
						registrationReleased || !broker.index.hasHostRegistrationForLifecycle(id, pid, expected.effectMarker);
				}
				const stillExited =
					observeProcess(pid, expected.incarnation, value => processIncarnationForBroker(broker, value)) ===
					"exited";
				const endpointGone = await endpointRemoved(root, id);
				if (
					stillExited &&
					artifactsRemoved &&
					endpointGone &&
					registrationReleased &&
					lifecycleProofWithinDeadline(proofBudget)
				)
					return true;
				return failClosed();
			}
			if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
			const publishedReady = (await probePublishedReadyAuthority(root, id, expected)).kind === "matched";
			if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
			const artifactsRemoved = await removeOwnedLifecycleArtifacts(
				root,
				id,
				expected,
				undefined,
				undefined,
				proofBudget,
			);
			if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
			await broker.index.refresh();
			if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
			const registered = broker.index
				.listSessions()
				.sessions.find(session => session.sessionId === id && session.pid === pid);
			const registeredRowTerminal = registered?.terminal === true || registered?.terminalUncertain === true;
			let registrationReleased =
				!broker.index.hasHostRegistrationForLifecycle(id, pid, expected.effectMarker) || registeredRowTerminal;
			if (registered && !registrationReleased) {
				if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
				registrationReleased = await broker.index.unregisterIfCurrent(registered);
				if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
				await broker.index.refresh();
				if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
				registrationReleased =
					registrationReleased || !broker.index.hasHostRegistrationForLifecycle(id, pid, expected.effectMarker);
			}
			const stillExited =
				observeProcess(pid, expected.incarnation, value => processIncarnationForBroker(broker, value)) === "exited";
			if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
			const endpointGone = await endpointRemoved(root, id);
			if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
			try {
				if (publishedReady && !failure) {
					await writeSessionLifecycleFailure(
						root,
						id,
						expected.effectMarker,
						{
							phase: "startup",
							reason: "failed",
							message: `Session ${id} ${READY_THEN_EXIT_MESSAGE}.`,
						},
						{
							endpointGeneration: registered?.endpointGeneration ?? null,
							fenced: stillExited && registrationReleased,
							runtimeRemoved: artifactsRemoved && endpointGone,
							hostStopped: stillExited,
							brokerRegistrationReleased: registrationReleased,
						},
						undefined,
						expected.incarnation,
						expected.pid,
					);
				}
			} catch {
				// A missing broker-authored receipt must not hide a proven dead child.
			}
			if (
				stillExited &&
				artifactsRemoved &&
				endpointGone &&
				registrationReleased &&
				lifecycleProofWithinDeadline(proofBudget)
			)
				return true;
			return failClosed();
		}
		rollbackGeneration = failure.artifact.rollback.endpointGeneration;
	}
	if (expected && !(await removeOwnedLifecycleArtifacts(root, id, expected, undefined, undefined, proofBudget)))
		return failClosed();
	if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
	await broker.index.refresh();
	if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
	if (
		rollbackGeneration === null &&
		expected &&
		!broker.index.hasHostRegistrationForLifecycle(id, pid, expected.effectMarker)
	)
		return lifecycleProofWithinDeadline(proofBudget) ? true : failClosed();
	const registeredBeforeTermination =
		rollbackGeneration === undefined || rollbackGeneration === null
			? undefined
			: broker.index.findHostRegistration(id, rollbackGeneration, pid, expected?.effectMarker);
	const unregistered = registeredBeforeTermination
		? broker.index.hostUnregisteredAfter(registeredBeforeTermination)
		: undefined;
	if (!registeredBeforeTermination || !unregistered) {
		return failClosed();
	}
	if (!lifecycleProofWithinDeadline(proofBudget)) return failClosed();
	const endpointGone = await endpointRemoved(root, id);
	return endpointGone && lifecycleProofWithinDeadline(proofBudget) ? true : failClosed();
}

type VerifiedSignalDelivery = "sent" | "already_exited" | "refused";

async function signalVerifiedSession(
	broker: BrokerIndex,
	record: SignalTarget,
	id: string,
	signal: NodeJS.Signals,
	expected?: EffectMarker,
): Promise<VerifiedSignalDelivery> {
	const absentOutcome = (): VerifiedSignalDelivery =>
		observeProcessIncarnation(record.pid).status === "absent" ? "already_exited" : "refused";
	// An exited process may remain a zombie until its parent reaps it. Its
	// incarnation is intentionally unavailable at that point, but native
	// observation positively classifies the pid as absent. Treat that as a
	// successful no-op so close can continue with endpoint/index cleanup rather
	// than escalating to an unverifiable signal and reporting terminal uncertainty.
	if (!(await hasDurableProcessIdentity(broker, record, id, expected))) return absentOutcome();
	try {
		const proof = await hasDurableProcessIdentity(broker, record, id, expected);
		if (!proof) return absentOutcome();
		if (processIncarnation(record.pid) !== proof.incarnation) return absentOutcome();
		const signalNumber = os.constants.signals[signal];
		if (signalNumber === undefined) return "refused";
		const hostPlatform = lifecycleHostPlatform();
		if (hostPlatform === "linux" || hostPlatform === "win32") {
			// Bind delivery to the verified OS incarnation where the platform supports
			// it (pidfd on Linux, process handle on Windows) so a later pid reuse cannot
			// redirect the signal to another process.
			const reference = nativeLifecycle().Process.fromPid(record.pid);
			if (!reference) return absentOutcome();
			if (reference.incarnation !== proof.incarnation) return "refused";
			if (reference.signalRoot(signalNumber)) return "sent";
			return absentOutcome();
		}
		if (hostPlatform === "darwin") {
			// Darwin has no pidfd or owned process handle, so delivery is a numeric
			// kill(2). Recheck the incarnation immediately before the kill and send
			// nothing unless it still matches the durable proof. The recheck and kill
			// are not atomic: a PID that exits and is reused between them can still be
			// signalled. That residual check-to-kill window remains open. Failing closed
			// when retiring a broker only spares the broker; here it would leave an owned
			// session host running and block its deletion, so this caller makes the same
			// exception as signalOwnedProcessAlone in exec/bash-shell-release.ts.
			if (processIncarnationForBroker(broker, record.pid) !== proof.incarnation) return absentOutcome();
			process.kill(record.pid, signal);
			return "sent";
		}
		// Other platforms without an identity-bound signal primitive fail closed;
		// close callers record terminal uncertainty after the bounded wait.
		return "refused";
	} catch {
		return absentOutcome();
	}
}

async function endpointRemoved(root: string, id: string): Promise<boolean> {
	try {
		await fs.access(path.join(root, "sdk", `${id}.json`));
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

async function removeExactDeadSessionEndpoint(
	broker: Broker,
	id: string,
	record: CloseRecord,
	attempt = 0,
	authorizedSource?: string,
	durablePlaceholders?: Set<string>,
	processExitObserver?: StableProcessExitObserver,
): Promise<boolean> {
	if (record.endpointMtimeMs === undefined) return await endpointRemoved(record.locator.stateRoot, id);
	await broker.index.refresh();
	const current = broker.index.listSessions().sessions.find(session => session.sessionId === id);
	if (
		!current ||
		current.endpointGeneration !== record.endpointGeneration ||
		current.pid !== record.pid ||
		current.endpointMtimeMs !== record.endpointMtimeMs ||
		current.lifecycleRequestId !== record.lifecycleRequestId ||
		current.processIncarnation !== record.processIncarnation ||
		path.resolve(current.locator.stateRoot) !== path.resolve(record.locator.stateRoot)
	)
		return false;
	const endpointPath = path.join(record.locator.stateRoot, "sdk", `${id}.json`);
	const suffix = `${id}-${record.endpointGeneration}-${record.pid}-${String(record.endpointMtimeMs).replaceAll(".", "_")}.json`;
	const plannedEndpointPath = path.join(path.dirname(endpointPath), `.gjc-dead-endpoint-${suffix}`);
	const retryEndpointPath = path.join(path.dirname(endpointPath), `.gjc-dead-endpoint-retry-${suffix}`);
	const finalEndpointPath = path.join(path.dirname(endpointPath), `.gjc-dead-endpoint-final-${suffix}`);
	const ownedEndpointPaths = record.lifecycleRequestId
		? [
				`.gjc-delete-endpoint-detached-${record.lifecycleRequestId}-${path.basename(endpointPath)}`,
				`.gjc-delete-endpoint-final-${record.lifecycleRequestId}-${path.basename(endpointPath)}`,
				`.gjc-delete-endpoint-retry-${record.lifecycleRequestId}-${path.basename(endpointPath)}`,
				`.gjc-delete-endpoint-${record.lifecycleRequestId}-${path.basename(endpointPath)}`,
			].map(name => path.join(path.dirname(endpointPath), name))
		: [];
	const ownedPayloadPaths: string[] = [];
	for (const ownedPath of ownedEndpointPaths) {
		let size: number;
		try {
			size = fsSync.lstatSync(ownedPath).size;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			return false;
		}
		if (size > 0) ownedPayloadPaths.push(ownedPath);
	}
	const candidates = [...ownedPayloadPaths, finalEndpointPath, retryEndpointPath, plannedEndpointPath, endpointPath];
	let authorizedDetachedSource: string | undefined;
	if (authorizedSource && path.dirname(path.resolve(authorizedSource)) === path.dirname(path.resolve(endpointPath))) {
		try {
			if (fsSync.lstatSync(authorizedSource).size > 0) authorizedDetachedSource = authorizedSource;
		} catch {
			// The detached source was already retired; deterministic candidates remain authoritative.
		}
	}
	const endpointSource =
		authorizedDetachedSource && fsSync.existsSync(authorizedDetachedSource)
			? authorizedDetachedSource
			: candidates.find(candidate => {
					try {
						const metadata = fsSync.lstatSync(candidate);
						// A native-proven scrubbed placeholder is no longer endpoint JSON.
						// Unknown empty files and nonempty replacements still require validation.
						if (
							durablePlaceholders?.has(path.resolve(candidate)) &&
							metadata.isFile() &&
							metadata.nlink === 1 &&
							metadata.size === 0
						)
							return false;
						return metadata.isFile();
					} catch {
						return false;
					}
				});
	if (!endpointSource) return await endpointRemoved(record.locator.stateRoot, id);
	const plannedPath =
		endpointSource === endpointPath
			? plannedEndpointPath
			: endpointSource === plannedEndpointPath
				? retryEndpointPath
				: finalEndpointPath;
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(
			endpointSource,
			fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0) | (fsSync.constants.O_NONBLOCK ?? 0),
		);
		const metadata = await handle.stat({ bigint: true });
		if (!metadata.isFile() || metadata.nlink !== 1n || metadata.size > 4096n) return false;
		const bytes = Buffer.alloc(Number(metadata.size) + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		if (bytesRead !== Number(metadata.size)) return false;
		const source = bytes.subarray(0, bytesRead);
		const endpoint = JSON.parse(source.toString("utf8")) as { sessionId?: unknown; pid?: unknown; stale?: unknown };
		const indexedEndpointMtimeMs = Math.trunc(record.endpointMtimeMs);
		if (
			endpoint.sessionId !== id ||
			endpoint.pid !== record.pid ||
			endpoint.stale === true ||
			!Number.isSafeInteger(indexedEndpointMtimeMs) ||
			metadata.mtimeNs / 1_000_000n !== BigInt(indexedEndpointMtimeMs)
		)
			return false;
		await handle.close();
		handle = undefined;
		if (!observedProcessExited(record.pid, record.processIncarnation, processExitObserver)) return false;
		const removed = exactUnlinkLifecycleFile(
			endpointSource,
			{
				dev: metadata.dev,
				ino: metadata.ino,
				nlink: metadata.nlink,
				size: metadata.size,
				mtimeNs: metadata.mtimeNs,
				sha256: createHash("sha256").update(source).digest("hex"),
			},
			plannedPath,
			(() => {
				const parent = lifecycleParentIdentity(path.dirname(endpointSource));
				return parent ? { dev: BigInt(parent.dev), ino: BigInt(parent.ino) } : undefined;
			})(),
		);
		if (removed.ok || removed.code === "not_found") return true;
		if (removed.code === "cleanup_pending" && removed.retainedUnknownPath) return false;
		if (removed.code === "cleanup_pending" && removed.retainedPlaceholderPath) {
			if (removed.payloadDurable !== true) return false;
			durablePlaceholders?.add(path.resolve(removed.retainedPlaceholderPath));
			for (const candidate of [endpointSource, plannedEndpointPath, retryEndpointPath, finalEndpointPath]) {
				try {
					if (fsSync.lstatSync(candidate).size === 0) durablePlaceholders?.add(path.resolve(candidate));
				} catch {
					// Absent aliases carry no retained authority.
				}
			}
		}
		if (removed.code === "cleanup_pending" && attempt < 4)
			return await removeExactDeadSessionEndpoint(
				broker,
				id,
				record,
				attempt + 1,
				removed.detachedPath,
				durablePlaceholders,
				processExitObserver,
			);
		return false;
	} catch {
		return false;
	} finally {
		await handle?.close();
	}
}

async function hasOwnedEndpointPayload(
	root: string,
	id: string,
	effectMarker: string,
	durablePlaceholders: ReadonlySet<string>,
): Promise<boolean> {
	const directory = path.join(root, "sdk");
	const endpointName = `${id}.json`;
	const knownScrubbedPlaceholders = new Set([
		`.gjc-delete-endpoint-${effectMarker}-${endpointName}`,
		`.gjc-delete-endpoint-retry-${effectMarker}-${endpointName}`,
		`.gjc-delete-endpoint-final-${effectMarker}-${endpointName}`,
		`.gjc-delete-endpoint-detached-${effectMarker}-${endpointName}`,
	]);
	let names: string[];
	try {
		names = await fs.readdir(directory);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
	for (const name of names) {
		if (!name.startsWith(".gjc-delete-endpoint-") || !name.includes(effectMarker) || !name.includes(endpointName))
			continue;
		try {
			const candidate = path.join(directory, name);
			const metadata = await fs.lstat(candidate);
			if (
				!metadata.isFile() ||
				metadata.size > 0 ||
				(metadata.size === 0 &&
					!durablePlaceholders.has(path.resolve(candidate)) &&
					!knownScrubbedPlaceholders.has(name))
			)
				return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
		}
	}
	return false;
}
/**
 * A row whose in-process owner closes the session in place (it published a close marker
 * and has no lifecycle request): its process serves other sessions too, so the Broker closes
 * it only through its endpoint, never signals it, and does not wait for it to exit.
 */
function ownerClosesInPlace(record: CloseRecord): boolean {
	return record.lifecycleRequestId === undefined && typeof closeMarker(record) === "string";
}

/**
 * The close marker this Broker honours on a row. The test seam that hides the discovery
 * advertisement also makes the Broker ignore the marker, so it behaves as one that predates it.
 */
function closeMarker(record: CloseRecord): string | undefined {
	return process.env.GJC_SDK_TEST_BROKER_WITHOUT_OWNER_CLOSE === "1" ? undefined : record.closeCapability;
}

async function waitForClose(
	broker: Broker,
	id: string,
	record: CloseRecord,
	timeoutMs: number,
	processExitObserver?: StableProcessExitObserver,
	mode: "observe_only" | "retire_dead" | "recover_uncertain" = "retire_dead",
): Promise<boolean> {
	const timing = lifecycleTiming(broker);
	const deadline = timing.now() + timeoutMs;
	const durablePlaceholders = new Set<string>();
	const exitIncarnation = mode === "recover_uncertain" ? effectiveCloseIncarnation(record) : record.processIncarnation;
	while (timing.now() < deadline) {
		await broker.index.refresh();
		const registration = broker.index.findHostRegistration(
			id,
			record.endpointGeneration,
			record.pid,
			record.lifecycleRequestId,
		);
		if (
			mode !== "recover_uncertain" &&
			registration &&
			broker.index.hostUnregisteredAfter(registration) &&
			(await endpointRemoved(record.locator.stateRoot, id)) &&
			(ownerClosesInPlace(record) || observedProcessExited(record.pid, exitIncarnation, processExitObserver)) &&
			(!record.lifecycleRequestId ||
				!(await hasOwnedEndpointPayload(
					record.locator.stateRoot,
					id,
					record.lifecycleRequestId,
					durablePlaceholders,
				)))
		)
			return true;
		// A host that dies before it can withdraw its own registration — killed
		// mid-teardown, or unable to finish one because its workspace is gone —
		// leaves the index advertising a session whose process is provably absent.
		// That is exactly the evidence the dead-registration sweep retires records
		// on, so retire it here too instead of escalating signals at a pid that no
		// longer exists and then reporting the teardown as unfinished.
		if (
			(mode === "retire_dead" || mode === "recover_uncertain") &&
			registration &&
			observedProcessExited(record.pid, exitIncarnation, processExitObserver)
		) {
			const expected =
				typeof record.lifecycleRequestId === "string" && typeof exitIncarnation === "string"
					? {
							pid: record.pid,
							effectMarker: record.lifecycleRequestId,
							incarnation: exitIncarnation,
						}
					: undefined;
			let retainedUnknown = false;
			if (expected)
				await removeOwnedLifecycleArtifacts(
					record.locator.stateRoot,
					id,
					expected,
					() => {
						retainedUnknown = true;
					},
					file => durablePlaceholders.add(path.resolve(file)),
				);
			if (retainedUnknown) return false;
			if (
				!(await removeExactDeadSessionEndpoint(
					broker,
					id,
					record,
					0,
					undefined,
					durablePlaceholders,
					processExitObserver,
				))
			)
				return false;
			if (
				expected &&
				(await hasOwnedEndpointPayload(record.locator.stateRoot, id, expected.effectMarker, durablePlaceholders))
			)
				return false;
			if (!(await endpointRemoved(record.locator.stateRoot, id))) return false;
			let released: boolean;
			if (mode === "recover_uncertain") {
				if (record.indexSeq === undefined) return false;
				const recoveredCloseIdentity = {
					sessionId: id,
					locator: record.locator,
					endpointGeneration: record.endpointGeneration,
					pid: record.pid,
					indexSeq: record.indexSeq,
					...(record.endpointMtimeMs === undefined ? {} : { endpointMtimeMs: record.endpointMtimeMs }),
					...(record.endpointFileId === undefined ? {} : { endpointFileId: record.endpointFileId }),
					...(record.lifecycleRequestId === undefined ? {} : { lifecycleRequestId: record.lifecycleRequestId }),
					...(record.processIncarnation === undefined ? {} : { processIncarnation: record.processIncarnation }),
					...(record.hostIncarnation === undefined ? {} : { hostIncarnation: record.hostIncarnation }),
				};
				released =
					(await broker.index.closeTerminalUncertainIfCurrent(recoveredCloseIdentity)) ||
					(await broker.index.isTerminalUncertainRecoveredMatch(recoveredCloseIdentity));
			} else released = await broker.index.unregisterIfCurrent(registration);
			if (!released) return false;
			return await endpointRemoved(record.locator.stateRoot, id);
		}
		await timing.sleep(POLL_MS);
	}
	return false;
}

async function currentReadyAuthority(
	broker: Broker,
	id: string,
	root: string,
	expected: EffectMarker,
): Promise<ReadyAuthority | undefined> {
	if (!(await hasOwnedReadinessEvidence(broker, root, id, expected))) return undefined;
	const endpointPath = path.join(root, "sdk", `${id}.json`);
	try {
		const endpointFile = await readEndpointFile(endpointPath);
		if (!endpointFile) return undefined;
		const endpointSource = endpointFile.source;
		const endpoint = JSON.parse(endpointSource) as {
			sessionId?: unknown;
			url?: unknown;
			token?: unknown;
			pid?: unknown;
		};
		// Native-alive owned readiness is the admission authority. The indexed
		// projection can lag a just-registered detached Windows host, so the
		// change-stamp refresh is deliberately separate from heartbeat liveness.
		// Never admit a terminal/uncertain or native-dead child.
		await broker.index.refreshIfChanged();
		const record = broker.index
			.listSessions()
			.sessions.find(
				session =>
					session.sessionId === id &&
					session.pid === expected.pid &&
					resolveEquivalentPath(session.locator.stateRoot) === resolveEquivalentPath(root) &&
					(session.hostIncarnation ?? session.processIncarnation) === expected.incarnation &&
					session.lifecycleRequestId === expected.effectMarker,
			);
		if (
			!record ||
			record.terminal ||
			record.terminalUncertain ||
			record.pid !== expected.pid ||
			resolveEquivalentPath(record.locator.stateRoot) !== resolveEquivalentPath(root) ||
			(record.hostIncarnation ?? record.processIncarnation) !== expected.incarnation ||
			!matchesIndexedEndpointFile(endpointFile, record) ||
			endpoint.pid !== expected.pid ||
			endpoint.sessionId !== id ||
			typeof endpoint.url !== "string" ||
			typeof endpoint.token !== "string"
		)
			return undefined;
		if (
			observeProcess(expected.pid, expected.incarnation, value => processIncarnationForBroker(broker, value)) !==
			"alive"
		)
			return undefined;
		// Every other field of this authority comes from the indexed record, and
		// `matchesIndexedEndpointFile` above already proved the on-disk file is
		// that record's endpoint. Re-deriving the mtime from a fresh `stat` made
		// the tuple internally inconsistent: the float differed from the indexed
		// value in its last digits (…272.1147 vs …272.1145), and replay hashing
		// then read the same endpoint as replaced. Prefer the validated value.
		return {
			endpoint: endpoint as Record<string, unknown>,
			endpointSource,
			endpointMtimeMs: record.endpointMtimeMs ?? endpointFile.mtimeMs,
			...(record.endpointFileId === undefined ? {} : { endpointFileId: record.endpointFileId }),
			endpointGeneration: record.endpointGeneration,
		};
	} catch {
		return undefined;
	}
}

function sameReadyAuthority(left: ReadyAuthority, right: ReadyAuthority): boolean {
	return (
		left.endpointSource === right.endpointSource &&
		Math.abs(left.endpointMtimeMs - right.endpointMtimeMs) <= 0.001 &&
		left.endpointFileId === right.endpointFileId &&
		left.endpointGeneration === right.endpointGeneration
	);
}

/**
 * Wait for the child's semantic completion signal at exactly this endpoint.
 *
 * `session_ready` is the stock signal. A deferred launch waits on
 * `session_prepared` instead: it is the same authenticated, replayable proof
 * that the child finished initializing and owns its endpoint, minus the
 * readiness no consumer may act on yet. Both are additionally bound to the
 * owner-proved lifecycle receipt through `currentReadyAuthority`, so an
 * endpoint file appearing on its own never satisfies either wait.
 */
async function waitForReady(
	broker: Broker,
	id: string,
	root: string,
	deadline: number,
	expected: EffectMarker,
	timing: LifecycleTiming,
	child?: ChildProcess,
	signal: "session_ready" | typeof SESSION_PREPARED_EVENT = "session_ready",
): Promise<ReadinessResult> {
	const classifyExitedAfterReady = async (): Promise<ReadinessResult> => {
		const probe = await probePublishedReadyAuthority(root, id, expected, broker);
		if (probe.kind === "malformed" || probe.kind === "io_error") return { kind: "ready_probe_failed", probe };
		const publishedReady = probe.kind === "matched" || probe.kind === "absent_indexed";
		return publishedReady && readyThenExitToleranceEnabled()
			? { kind: "ready_then_exited" }
			: { kind: "child_exited" };
	};
	while (timing.now() < deadline) {
		const startupFailure = await readSessionLifecycleFailureWithReconciliation(root, id, expected);
		if (startupFailure) {
			if (
				observeProcess(expected.pid, expected.incarnation, value => processIncarnationForBroker(broker, value)) ===
				"exited"
			) {
				const afterReady = await classifyExitedAfterReady();
				if (afterReady.kind !== "child_exited") return afterReady;
			}
			return { kind: "startup_failed", failure: startupFailure };
		}
		const childExited = child !== undefined && (child.exitCode !== null || child.signalCode !== null);
		const processObservation = observeProcess(expected.pid, expected.incarnation, value =>
			processIncarnationForBroker(broker, value),
		);
		if (childExited || processObservation === "exited") {
			const finalStartupFailure = await readSessionLifecycleFailureWithReconciliation(root, id, expected);
			if (finalStartupFailure) {
				const afterReady = await classifyExitedAfterReady();
				if (afterReady.kind !== "child_exited") return afterReady;
				return { kind: "startup_failed", failure: finalStartupFailure };
			}
			// A malformed or unreadable endpoint is its own fail-closed outcome: it
			// never feeds the teardown decision and never claims the child "exited
			// before registering readiness" (#4712 review).
			return classifyExitedAfterReady();
		}
		try {
			const authority = await currentReadyAuthority(broker, id, root, expected);
			if (!authority) {
				const remaining = deadline - timing.now();
				if (remaining > 0) await timing.sleep(Math.min(POLL_MS, remaining));

				continue;
			}
			const connectionTimeoutMs = Math.min(2_000, deadline - timing.now());

			if (connectionTimeoutMs <= 0) break;
			const endpoint = authority.endpoint as { url: string; token: string };
			const client = await SdkClient.connect(endpoint.url, endpoint.token, {
				timeoutMs: connectionTimeoutMs,
				deadline,
				reconnectAttempts: 0,
			});
			try {
				const requestTimeoutMs = Math.min(2_000, deadline - timing.now());

				if (requestTimeoutMs <= 0) break;
				const replay = await client.request(
					{
						type: "event_replay",
						sinceGeneration: authority.endpointGeneration,
						sinceSeq: 0,
					},
					{ timeoutMs: requestTimeoutMs },
				);
				const events = (replay.events as unknown[]) ?? [];
				if (
					events.some(event => {
						const frame = event as Record<string, unknown>;
						return (
							frame.type === "event" &&
							frame.name === signal &&
							frame.sessionId === id &&
							frame.generation === authority.endpointGeneration
						);
					})
				) {
					const current = await currentReadyAuthority(broker, id, root, expected);
					if (current && sameReadyAuthority(authority, current)) return { kind: "ready", authority: current };
				}
			} finally {
				await client.close();
			}
		} catch {
			// A partially initialized or unauthenticated endpoint is not ready yet.
		}
		const remaining = deadline - timing.now();
		if (remaining > 0) await timing.sleep(Math.min(POLL_MS, remaining));
	}
	return { kind: "timeout", stage: "readiness", waitingFor: signal };
}

function worktreeIntent(plan: GjcLaunchWorktreePlan | undefined): LifecycleWorktreeIntent | undefined {
	if (!plan) return undefined;
	return {
		repoRoot: path.resolve(plan.repoRoot),
		worktreePath: path.resolve(plan.worktreePath),
		detached: plan.detached,
		baseRef: plan.baseRef,
		...(plan.branchName ? { branchName: plan.branchName } : {}),
	};
}

/** Test seam for the worktree occupancy boundary. */
export function worktreeOccupantForTest(
	sessions: IndexedSession[],
	worktreePath: string,
	observe: (pid: number, expectedIncarnation: string | undefined) => ProcessObservation = observeProcess,
): string | null {
	return worktreeOccupant(sessions, worktreePath, observe);
}

/** Test seam for the forced stale-worktree release boundary. */
export async function releaseForcedStaleWorktreeForTest(
	broker: Broker,
	id: string,
	expected: IndexedSession,
): Promise<void> {
	await releaseForcedStaleWorktree(broker, id, expected);
}

/** Shared lifecycle/parent-spawn worktree preparation path, including the test seam. */
export async function prepareBrokerLaunchWorktree(
	plan: GjcLaunchWorktreePlan,
	opts: { signal?: AbortSignal; deadlineAt: number },
): Promise<SessionLifecycleWorktreeReceipt> {
	const signal = opts.signal ?? new AbortController().signal;
	const receipt = await preparePlannedWorktree(plan, {
		signal,
		deadlineAt: opts.deadlineAt,
		now: Date.now,
		suppressGitFilters: true,
	});
	try {
		if (receipt.created && !receipt.reused) recordClaimDependencyOutput(plan, { suppressGitFilters: true });
		const dependencyDeadlineAt = Date.now() + DEFAULT_DEPENDENCY_PREPARATION_TIMEOUT_MS;
		const depHook = ensureReusableNodeModulesForTest;
		if (depHook) {
			await depHook(plan.repoRoot, plan.worktreePath, { signal, deadlineAt: dependencyDeadlineAt });
		} else {
			await ensureReusableNodeModulesCancellable(plan.repoRoot, plan.worktreePath, {
				signal,
				deadlineAt: dependencyDeadlineAt,
				now: () => Date.now(),
			});
		}
	} catch (error) {
		if (receipt.created && !receipt.reused) {
			reconcileInterruptedLaunchWorktree(
				plan,
				{
					existedBefore: false,
					branchExistedBefore: plan.branchName !== null && !receipt.createdBranch,
				},
				{ suppressGitFilters: true },
			);
		}
		throw error;
	}
	return receipt;
}

async function preparePlannedWorktree(
	plan: GjcLaunchWorktreePlan,
	opts: { signal: AbortSignal; deadlineAt: number; now: () => number; suppressGitFilters?: boolean },
): Promise<SessionLifecycleWorktreeReceipt> {
	const hooked = ensureLaunchWorktreeForTest;
	if (hooked) {
		const receipt = await hooked(plan, { signal: opts.signal, deadlineAt: opts.deadlineAt });
		if (!receipt.enabled || path.resolve(receipt.cwd) !== path.resolve(plan.worktreePath))
			throw new Error("Lifecycle worktree preparation did not preserve the durable worktree identity.");
		return receipt;
	}
	const prepared = await ensureLaunchWorktreeCancellable(plan, {
		signal: opts.signal,
		deadlineAt: opts.deadlineAt,
		now: opts.now,
		...(opts.suppressGitFilters ? { suppressGitFilters: true } : {}),
	});
	if (!prepared.enabled || path.resolve(prepared.worktreePath) !== path.resolve(plan.worktreePath))
		throw new Error("Lifecycle worktree preparation did not preserve the durable worktree identity.");
	return {
		enabled: true,
		cwd: path.resolve(prepared.worktreePath),
		created: prepared.created,
		reused: prepared.reused,
		createdBranch: prepared.createdBranch,
		...(prepared.branchName ? { branch: prepared.branchName } : {}),
	};
}

function mapPreparationFailure(error: unknown): BrokerResponse {
	const message = sanitizeSdkStartupMessage(error);
	if (
		error instanceof WorktreePreparationTimeoutError ||
		(error as { code?: string }).code === "worktree_preparation_timeout"
	) {
		return fail("worktree_preparation_timeout", message);
	}
	if (
		error instanceof DependencyPreparationTimeoutError ||
		(error as { code?: string }).code === "dependency_preparation_timeout"
	) {
		return fail("dependency_preparation_timeout", message);
	}
	return fail("spawn_failed", `Unable to prepare lifecycle worktree: ${message}`);
}

function abortWhenDue(
	controller: AbortController,
	deadlineAt: number,
	now: () => number,
): ReturnType<typeof setInterval> {
	const tick = (): void => {
		if (now() >= deadlineAt && !controller.signal.aborted) controller.abort();
	};
	tick();
	return setInterval(tick, 10);
}

function durableWorktreeEffects(
	receipt: SessionLifecycleWorktreeReceipt,
	timings: { worktreePreparationMs?: number; dependencyPreparationMs?: number; spawnAuthorizedAtOffsetMs?: number },
): LifecycleDurableEffectsReceipt {
	const worktree = {
		cwdDigest: createHash("sha256").update(receipt.cwd, "utf8").digest("hex"),
		created: receipt.created,
		reused: receipt.reused,
		createdBranch: receipt.createdBranch,
		...(receipt.branch ? { branchDigest: createHash("sha256").update(receipt.branch, "utf8").digest("hex") } : {}),
	};
	return {
		worktree,
		timings,
		digest: createHash("sha256").update(canonicalJson({ worktree, timings })).digest("hex"),
	};
}

function deadlineFieldsPresent(input: Input): boolean {
	return [
		input.receivedAt,
		input.requestedReadinessTimeoutMs,
		input.semanticReadyDeadlineAt,
		input.terminationStartDeadlineAt,
		input.lifecycleCleanupDeadlineAt,
	].some(value => value !== undefined);
}
async function launchInput(
	broker: Broker,
	operation: "session.create" | "session.fork" | "session.resume",
	input: Input,
): Promise<SessionLaunch | BrokerResponse> {
	if (!broker.settings.embeddedLaunchEnvVerified) return fail("unavailable", UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL);
	if (input.body !== undefined)
		return fail("invalid_input", "Lifecycle launch body is unsupported; use session.revise for prompt edits.");
	const requestedCwd = lifecycleCwd(input);
	if (!requestedCwd) return fail("invalid_input", "A target path is required.");
	const sourceCwd = requestedCwd;
	const suppliedRoot = stateRoot(input, requestedCwd);
	if (!suppliedRoot || !hasDefaultStateRoot(requestedCwd, suppliedRoot))
		return fail("invalid_input", "stateRoot must be the default .gjc/state for cwd.");

	try {
		if (!(await fs.stat(sourceCwd)).isDirectory())
			return fail("invalid_input", "Lifecycle worktree must be a directory.");
	} catch {
		return fail("invalid_input", "Lifecycle worktree does not exist.");
	}
	let modelPreset = text(input.modelPreset);
	if (input.modelPreset !== undefined && (typeof input.modelPreset !== "string" || input.modelPreset.length === 0))
		return fail("invalid_input", "modelPreset must be a non-empty exact profile ID.");
	if (modelPreset !== undefined) {
		const validatedModelPreset = await validateBrokerModelPreset(broker.settings.agentDir, modelPreset);
		if (typeof validatedModelPreset !== "string") return validatedModelPreset;
		modelPreset = validatedModelPreset;
	}
	// An explicit model pin (#4707) is coordinator-resolved before it reaches
	// the broker; the broker only guards shape here. It deliberately does NOT
	// shadow modelPreset: both are threaded to the child, whose startup applies
	// the profile first and then overrides it with the explicit model exactly
	// like `gjc --mpreset p --model m` behaves on the CLI.
	const modelId = text(input.modelId)?.trim();
	if (input.modelId !== undefined && !modelId)
		return fail("invalid_input", "modelId must be a non-empty explicit provider/model selector.");
	if (
		!isValidSourceEntryId(input.sourceEntryId) ||
		(input.sourceEntryId !== undefined && operation !== "session.fork")
	)
		return fail("invalid_input", "sourceEntryId must be a fork entry ID or null.");
	const ephemeral = input.ephemeral === true;
	if (input.ephemeral !== undefined && typeof input.ephemeral !== "boolean")
		return fail("invalid_input", "ephemeral must be a boolean.");
	if (ephemeral && operation !== "session.create")
		return fail("invalid_input", "ephemeral sessions can only be created, not forked or resumed.");
	if (ephemeral) {
		const refusal = ephemeralLaunchRefusal(broker);
		if (refusal) return refusal;
	}
	const worktree = lifecycleWorktreeTarget(input);
	if (worktree === null || (worktree !== undefined && requestedCwd === undefined))
		return fail("invalid_input", "Lifecycle worktree target is invalid.");
	let cwd = sourceCwd;
	let worktreePlan: GjcLaunchWorktreePlan | undefined;
	if (worktree) {
		try {
			const planned = planLaunchWorktree(
				sourceCwd,
				worktree.name
					? { enabled: true, detached: false, name: worktree.name }
					: { enabled: true, detached: true, name: null },
			);
			if (!planned.enabled) return fail("invalid_input", "Lifecycle worktree target is invalid.");
			worktreePlan = planned;
			cwd = path.resolve(planned.worktreePath);
		} catch (error) {
			return fail(
				"invalid_input",
				`Unable to plan lifecycle worktree: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const resolvedRoot = defaultStateRoot(cwd);

	const requested = sessionId(input);
	if (requested !== undefined && !isCanonicalSessionId(requested))
		return fail("invalid_input", "sessionId must be a canonical safe identifier.");
	if (input.mcpServers !== undefined && !isSessionLifecycleMcpServers(input.mcpServers))
		return fail("invalid_input", "mcpServers must contain unique valid stdio, HTTP, or SSE server definitions.");
	const mcpServers = input.mcpServers as SessionLifecycleMcpServer[] | undefined;
	const sessionEnv = lifecycleSessionEnv(input);
	if (!sessionEnv)
		return fail(
			"invalid_input",
			"env must map valid non-GJC_ variable names to strings, and unsetEnv must list distinct valid names not also set in env.",
		);
	// A host storage module's factory reads its configuration from the process environment, so
	// a per-session overlay can make the host write to a different backend than the broker's own
	// instance of the same module. Refuse those overrides instead of persisting a binding whose
	// stores disagree.
	if (
		(sessionEnv.env !== undefined || sessionEnv.unsetEnv !== undefined) &&
		resolveConfiguredHostSessionStorageModule().kind === "trusted"
	)
		return fail(
			"invalid_input",
			"Per-session env and unsetEnv are unavailable while a host session storage module is configured; the broker and session host must instantiate the store from the same environment.",
		);

	/**
	 * Prepared readiness is an explicit creation-only intent. Only the two exact
	 * enum values are admissible, and a foreign value is refused rather than
	 * collapsed into the stock immediate contract.
	 */
	if (input.readiness !== undefined && input.readiness !== "immediate" && input.readiness !== "deferred")
		return fail("invalid_input", "readiness must be either immediate or deferred.");
	const readiness = input.readiness as SessionLifecycleReadiness | undefined;
	if (readiness === "deferred" && operation !== "session.create")
		return fail("invalid_input", "readiness deferred is only supported for session.create.");
	if (input.parentSurface !== undefined && input.parentSurface !== "acp")
		return fail("invalid_input", "parentSurface must be acp when present.");
	const parentSurface = input.parentSurface as "acp" | undefined;

	// Coordinator-correlation env scoped to this designated launch only (#2549).
	// The coordinator passes these so the broker-spawned runtime writes terminal
	// state to the coordinator-shared file instead of an unread session-local
	// fallback. They are threaded into the child env, not exported broadly.
	const coordinatorStateDir = text(input.coordinatorStateDir);
	const coordinatorSessionId = text(input.coordinatorSessionId);
	const coordinatorSessionBranch = text(input.coordinatorSessionBranch);
	const coordinatorSidecarSigningKey =
		typeof input.coordinatorSidecarSigningKey === "string" ? input.coordinatorSidecarSigningKey : undefined;
	const coordinatorSidecarKeyId =
		typeof input.coordinatorSidecarKeyId === "string" ? input.coordinatorSidecarKeyId : undefined;
	if (
		(input.coordinatorStateDir !== undefined && !coordinatorStateDir) ||
		(input.coordinatorSidecarSigningKey !== undefined && !coordinatorSidecarSigningKey) ||
		!hasValidCoordinatorSidecarLaunchTarget(
			coordinatorStateDir,
			coordinatorSidecarSigningKey,
			coordinatorSidecarKeyId,
		)
	)
		return fail(
			"invalid_input",
			"Coordinator state directory, signing key, and verifier id must be supplied together as a valid target.",
		);
	const coordinatorAuthority =
		coordinatorSidecarSigningKey && coordinatorSidecarKeyId
			? { coordinatorSidecarSigningKey, coordinatorSidecarKeyId }
			: {};

	if (operation === "session.create")
		return {
			id: randomUUID(),
			cwd,
			root: resolvedRoot,
			...(ephemeral ? { ephemeral: true } : {}),
			modelId,
			modelPreset,
			mcpServers,
			...sessionEnv,
			worktree,
			worktreePlan,
			...(readiness ? { readiness } : {}),
			...(parentSurface ? { parentSurface } : {}),
			...(coordinatorStateDir ? { coordinatorStateDir } : {}),
			...(coordinatorSessionId ? { coordinatorSessionId } : {}),
			...(coordinatorSessionBranch ? { coordinatorSessionBranch } : {}),
			...coordinatorAuthority,
		};
	if (operation === "session.resume") {
		if (!requested) return fail("invalid_input", "sessionId is required to resume a saved session.");
		const savedPath = text(input.sessionPath);
		if (!savedPath) return fail("invalid_input", "sessionPath is required to resume a saved session.");
		const saved = await validateSavedTranscript(broker, cwd, savedPath, requested, "Saved", input.sessionIdentity);
		if ("ok" in saved) return saved;
		// Read-only, bounded header peek: refuses a confined target before a host is spawned
		// with its cwd in the confined root, so the root's project settings and `.env` are
		// never read by an unsandboxed process for it. With a host-supplied store, that store
		// is the authority: a stale filesystem file at the same path must not veto resume.
		const hostStorageLoading = loadHostSessionStorage(undefined, { failOnRejected: true });
		const transcriptStorage = hostStorageLoading ? await hostStorageLoading : undefined;
		// A header read failure fails closed before a host can be spawned for a confined root.
		const confined = await SessionManager.isConfinedTranscriptHeader(saved.path, transcriptStorage).catch(() => true);
		if (confined) return fail("confined_host_refused", CONFINE_LIFECYCLE_HOST_ERROR);
		return {
			id: requested,
			cwd,
			root: resolvedRoot,
			sessionPath: saved.path,
			modelId,
			sessionIdentity: saved.identity,
			modelPreset,
			mcpServers,
			...sessionEnv,
			worktree,
			worktreePlan,
			...(parentSurface ? { parentSurface } : {}),
			...(coordinatorStateDir ? { coordinatorStateDir } : {}),
			...(coordinatorSessionId ? { coordinatorSessionId } : {}),
			...(coordinatorSessionBranch ? { coordinatorSessionBranch } : {}),
			...coordinatorAuthority,
		};
	}
	const sourceSessionId = text(input.sourceSessionId) ?? text(input.sourceId);
	if (sourceSessionId !== undefined && !isCanonicalSessionId(sourceSessionId))
		return fail("invalid_input", "sourceSessionId must be a canonical safe identifier.");
	const sourceSessionPath = text(input.sourceSessionPath) ?? text(input.sourcePath) ?? text(input.sessionPath);
	if (!sourceSessionId && !sourceSessionPath)
		return fail("invalid_input", "sourceSessionId or sourceSessionPath is required to fork a session.");
	const source = await validateSavedTranscript(
		broker,
		sourceCwd,
		sourceSessionPath,
		sourceSessionId,
		"Source",
		input.sourceSessionIdentity,
	);
	if ("ok" in source) return source;
	const retainedSourceRefusal = await retainedHostStorageBindingRefusal(broker, source.id, "fork");
	if (retainedSourceRefusal) return retainedSourceRefusal;
	// Same read-only, bounded peek as the resume path above: refuses a confined fork source
	// before a host is spawned with its cwd in the confined root.
	const sourceConfined = await SessionManager.isConfinedTranscriptHeader(source.path).catch(() => true);
	if (sourceConfined) return fail("confined_host_refused", CONFINE_LIFECYCLE_HOST_ERROR);
	const hostStorageRefusal = hostStorageForkRefusal();
	if (hostStorageRefusal) return hostStorageRefusal;
	return {
		id: randomUUID(),
		cwd,
		root: resolvedRoot,
		sourceSessionId: source.id,
		sourceSessionPath: source.path,
		sourceSessionIdentity: source.identity,
		...(input.sourceEntryId !== undefined ? { sourceEntryId: input.sourceEntryId as string | null } : {}),
		sourceCwd,
		modelId,
		modelPreset,
		mcpServers,
		...sessionEnv,
		worktree,
		worktreePlan,
		...(parentSurface ? { parentSurface } : {}),
		...(coordinatorStateDir ? { coordinatorStateDir } : {}),
		...(coordinatorSessionId ? { coordinatorSessionId } : {}),
		...(coordinatorSessionBranch ? { coordinatorSessionBranch } : {}),
		...coordinatorAuthority,
	};
}

type ValidatedDelete = {
	storage: FileSessionStorage;
	target: VerifiedSessionDeleteTarget;
	metadataRoot: string;
	transcriptParentIdentity: { dev: string; ino: string };
	taskArtifactOwnerCaptureError?: string;
	inspectProtocol?: ManagedGcProtocolScopeInspector;
};
type ValidatedHostDelete = {
	storage: SessionStorage;
	target: VerifiedSessionDeleteTarget;
	metadataRoot: string;
	hostStorageIdentity: string;
};
function cleanupIdentity(
	identity: BrokerCleanupEvidence["transcriptIdentity"],
	allowEmptySha256 = false,
	requireNlink = true,
): CleanupIdentity | undefined {
	if (
		!identity ||
		!/^[0-9]+$/.test(identity.dev) ||
		!/^[0-9]+$/.test(identity.ino) ||
		(requireNlink && (typeof identity.nlink !== "string" || !/^[0-9]+$/.test(identity.nlink))) ||
		!Number.isSafeInteger(identity.size) ||
		identity.size < 0 ||
		!/^[0-9]+$/.test(identity.mtimeNs) ||
		(!allowEmptySha256 && !/^[a-f0-9]{64}$/.test(identity.sha256)) ||
		(allowEmptySha256 && identity.sha256 !== "" && !/^[a-f0-9]{64}$/.test(identity.sha256))
	)
		return undefined;
	return {
		dev: BigInt(identity.dev),
		ino: BigInt(identity.ino),
		...(typeof identity.nlink === "string" ? { nlink: BigInt(identity.nlink) } : {}),
		size: identity.size,
		mtimeNs: BigInt(identity.mtimeNs),
		sha256: identity.sha256,
	};
}

function replayDeleteTarget(cleanup: CleanupEvidence): ValidatedDelete | BrokerResponse {
	const parsedTranscriptIdentity = cleanupIdentity(cleanup.transcriptIdentity);
	const transcriptIdentity: SessionStorageFileIdentity | undefined =
		parsedTranscriptIdentity?.nlink !== undefined
			? { ...parsedTranscriptIdentity, nlink: parsedTranscriptIdentity.nlink }
			: undefined;
	const transcriptParentIdentity = cleanup.transcriptParentIdentity;
	if (
		(cleanup.phase !== "artifacts" && cleanup.phase !== "transcript") ||
		!cleanup.sessionId ||
		!isCanonicalSessionId(cleanup.sessionId) ||
		!cleanup.sessionsRoot ||
		!cleanup.transcriptPath ||
		!cleanup.cwd ||
		!cleanup.metadataRoot ||
		!transcriptIdentity ||
		!transcriptParentIdentity ||
		!/^[0-9]+$/.test(transcriptParentIdentity.dev) ||
		!/^[0-9]+$/.test(transcriptParentIdentity.ino)
	) {
		return fail("terminal_uncertain", "Cleanup replay lacks a complete ledger-bound deletion target.");
	}
	const artifactsIdentity = cleanupIdentity(cleanup.artifactsIdentity, true, false);
	const artifactTreeIdentity = cleanup.artifactTree
		? cleanupIdentity(cleanup.artifactTree.identity, true, false)
		: undefined;
	if (cleanup.artifactsAbsentAtAuthorization !== undefined && cleanup.artifactsAbsentAtAuthorization !== true)
		return fail("terminal_uncertain", "Artifact absence authority is malformed.");
	if (
		cleanup.artifactsAbsentAtAuthorization === true &&
		(cleanup.artifactsRemoved === true || artifactsIdentity !== undefined || cleanup.artifactTree !== undefined)
	)
		return fail("terminal_uncertain", "Artifact absence authority contradicts retained or completed artifacts.");
	if (cleanup.artifactTree && !artifactTreeIdentity)
		return fail("terminal_uncertain", "Artifact tree cleanup lacks its ledger-bound identity.");
	if (cleanup.artifactsRemoved !== true && (artifactsIdentity !== undefined) !== (artifactTreeIdentity !== undefined))
		return fail("terminal_uncertain", "Artifact cleanup receipt lacks its immutable tree snapshot.");
	if (cleanup.artifactsRemoved === true && (artifactsIdentity !== undefined) !== (artifactTreeIdentity !== undefined))
		return fail("terminal_uncertain", "Artifacts-removed cleanup receipt dropped its immutable tree authority.");
	if (
		artifactsIdentity &&
		artifactTreeIdentity &&
		(artifactsIdentity.dev !== artifactTreeIdentity.dev || artifactsIdentity.ino !== artifactTreeIdentity.ino)
	)
		return fail("terminal_uncertain", "Artifact cleanup tree does not match its ledger-bound root identity.");
	if (
		cleanup.phase === "artifacts" &&
		cleanup.artifactsRemoved === true &&
		cleanup.taskArtifactOwnerDeletionEvidence === undefined
	)
		return fail("terminal_uncertain", "Artifacts-phase cleanup receipt lacks immutable owner evidence.");
	if (
		cleanup.artifactsRemoved === true &&
		cleanup.artifactTree &&
		(cleanup.artifactTree.completed !== true || cleanup.artifactTree.detachedPath !== undefined)
	)
		return fail("terminal_uncertain", "Artifacts-removed cleanup receipt retains unfinished nested authority.");
	if (cleanup.phase === "transcript" && cleanup.artifactsRemoved !== true)
		return fail("terminal_uncertain", "Transcript cleanup lacks durable artifact completion proof.");

	const retainedArtifactSidePaths = [
		cleanup.retainedArtifactsSuccessorPath,
		cleanup.retainedArtifactsPlaceholderPath,
		cleanup.retainedArtifactsUnknownPath,
	];
	const retainedArtifactSideAuthority = cleanup.retainedArtifactsSideAuthority;
	const cleanupReceiptVersion = cleanup.cleanupReceiptVersion;
	const hasRetainedArtifactSidePath = retainedArtifactSidePaths.some(
		candidate => typeof candidate === "string" && candidate.length > 0,
	);
	if ((cleanup.phase === "artifacts" || cleanup.phase === "transcript") && cleanupReceiptVersion !== 1)
		return fail("terminal_uncertain", "Cleanup replay lacks supported versioned authority.");
	if (
		cleanup.artifactsRemoved === true &&
		(cleanup.detachedArtifactsPath !== undefined ||
			retainedArtifactSidePaths.some(Boolean) ||
			retainedArtifactSideAuthority === "retained")
	)
		return fail("terminal_uncertain", "Artifacts-removed cleanup receipt retains contradictory artifact authority.");
	if (
		cleanup.artifactsRemoved !== true &&
		((retainedArtifactSideAuthority !== "none" && retainedArtifactSideAuthority !== "retained") ||
			(retainedArtifactSideAuthority === "retained") !== hasRetainedArtifactSidePath)
	)
		return fail("terminal_uncertain", "Retained artifact side authority receipt is incomplete or corrupt.");
	if ((cleanup.detachedArtifactsPath || retainedArtifactSidePaths.some(Boolean)) && !artifactsIdentity)
		return fail("terminal_uncertain", "Retained artifact cleanup lacks its ledger-bound identity.");
	const plannedArtifactsPath = cleanup.plannedArtifactsPath;
	const plannedTranscriptPath = cleanup.plannedTranscriptPath;
	if (
		(plannedArtifactsPath &&
			(path.dirname(plannedArtifactsPath) !== path.dirname(cleanup.transcriptPath) ||
				!path.basename(plannedArtifactsPath).startsWith(".gjc-delete-"))) ||
		(plannedTranscriptPath &&
			(path.dirname(plannedTranscriptPath) !== path.dirname(cleanup.transcriptPath) ||
				!path.basename(plannedTranscriptPath).startsWith(".gjc-delete-"))) ||
		(cleanup.artifactTree &&
			(path.dirname(cleanup.artifactTree.plannedPath) !== path.dirname(cleanup.transcriptPath) ||
				!path.basename(cleanup.artifactTree.plannedPath).startsWith(".gjc-delete-") ||
				(cleanup.artifactTree.detachedPath !== undefined &&
					path.dirname(cleanup.artifactTree.detachedPath) !== path.dirname(cleanup.transcriptPath)))) ||
		retainedArtifactSidePaths.some(
			candidate =>
				typeof candidate === "string" && path.dirname(candidate) !== path.dirname(cleanup.transcriptPath!),
		)
	)
		return fail("terminal_uncertain", "Cleanup replay has invalid preauthorized quarantine paths.");
	const artifactRemovingPath =
		cleanup.artifactsRemoved === true
			? undefined
			: cleanup.artifactTree
				? `${cleanup.artifactTree.plannedPath}.removing`
				: plannedArtifactsPath
					? `${plannedArtifactsPath}.removing`
					: undefined;
	const recoveredDetachedArtifactsPath =
		cleanup.detachedArtifactsPath && fsSync.existsSync(cleanup.detachedArtifactsPath)
			? cleanup.detachedArtifactsPath
			: artifactRemovingPath && fsSync.existsSync(artifactRemovingPath)
				? artifactRemovingPath
				: plannedArtifactsPath &&
						!fsSync.existsSync(cleanup.transcriptPath.slice(0, -6)) &&
						fsSync.existsSync(plannedArtifactsPath)
					? plannedArtifactsPath
					: undefined;
	const replayPlannedArtifactsPath =
		plannedArtifactsPath !== recoveredDetachedArtifactsPath ? plannedArtifactsPath : undefined;
	const recoveredDetachedTranscriptPath =
		cleanup.detachedTranscriptPath && fsSync.existsSync(cleanup.detachedTranscriptPath)
			? cleanup.detachedTranscriptPath
			: plannedTranscriptPath &&
					!fsSync.existsSync(cleanup.transcriptPath) &&
					fsSync.existsSync(plannedTranscriptPath)
				? plannedTranscriptPath
				: undefined;
	return {
		storage: new FileSessionStorage(),
		target: {
			sessionsRoot: cleanup.sessionsRoot,
			transcriptPath: cleanup.transcriptPath,
			sessionId: cleanup.sessionId,
			cwd: cleanup.cwd,
			transcriptIdentity,
			transcriptParentIdentity: {
				dev: BigInt(cleanup.transcriptParentIdentity!.dev),
				ino: BigInt(cleanup.transcriptParentIdentity!.ino),
			},
			...(cleanup.artifactsRemoved === true ? { artifactsRemoved: true } : {}),
			...(cleanup.artifactsAbsentAtAuthorization === true ? { artifactsAbsentAtAuthorization: true as const } : {}),
			...(cleanup.artifactsRemoved !== true && artifactsIdentity
				? { expectedArtifactsIdentity: artifactsIdentity }
				: {}),
			...(cleanup.artifactsRemoved !== true && recoveredDetachedArtifactsPath
				? { detachedArtifactsPath: recoveredDetachedArtifactsPath }
				: {}),
			...(cleanup.artifactsRemoved !== true && cleanup.retainedArtifactsSuccessorPath
				? { retainedArtifactsSuccessorPath: cleanup.retainedArtifactsSuccessorPath }
				: {}),
			...(cleanup.artifactsRemoved !== true && cleanup.retainedArtifactsPlaceholderPath
				? { retainedArtifactsPlaceholderPath: cleanup.retainedArtifactsPlaceholderPath }
				: {}),
			...(cleanup.artifactsRemoved !== true && cleanup.retainedArtifactsUnknownPath
				? { retainedArtifactsUnknownPath: cleanup.retainedArtifactsUnknownPath }
				: {}),
			...(recoveredDetachedTranscriptPath ? { detachedTranscriptPath: recoveredDetachedTranscriptPath } : {}),
			...(cleanup.retainedTranscriptSuccessorPath
				? { retainedTranscriptSuccessorPath: cleanup.retainedTranscriptSuccessorPath }
				: {}),
			...(cleanup.retainedTranscriptPlaceholderPath
				? { retainedTranscriptPlaceholderPath: cleanup.retainedTranscriptPlaceholderPath }
				: {}),
			...(cleanup.retainedTranscriptUnknownPath
				? { retainedTranscriptUnknownPath: cleanup.retainedTranscriptUnknownPath }
				: {}),
			...(replayPlannedArtifactsPath ? { plannedArtifactsPath: replayPlannedArtifactsPath } : {}),
			...(plannedTranscriptPath ? { plannedTranscriptPath } : {}),
			...(cleanup.artifactsRemoved !== true && cleanup.artifactTree && artifactTreeIdentity
				? {
						expectedArtifactsIdentity: artifactTreeIdentity,
						expectedArtifactsTree: cleanup.artifactTree.snapshot,
						detachedArtifactsPath: cleanup.artifactTree.detachedPath ?? recoveredDetachedArtifactsPath,
						...(replayPlannedArtifactsPath ? { plannedArtifactsPath: replayPlannedArtifactsPath } : {}),
					}
				: {}),
		},
		metadataRoot: cleanup.metadataRoot,
		transcriptParentIdentity: cleanup.transcriptParentIdentity!,
	};
}

function canonicalExistingPath(pathname: string): string {
	try {
		return fsSync.realpathSync.native(pathname);
	} catch {
		return path.resolve(pathname);
	}
}

export function canonicalDeleteLocatorPath(pathname: string): string {
	let current = path.resolve(pathname);
	const suffix: string[] = [];
	for (;;) {
		try {
			return path.join(fsSync.realpathSync.native(current), ...suffix.reverse());
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return path.resolve(pathname);
			suffix.push(path.basename(current));
			current = parent;
		}
	}
}

function hostStoreProviderIdentity(): string | undefined {
	const resolution = resolveConfiguredHostSessionStorageModule();
	return resolution.kind === "trusted" ? resolution.specifier : undefined;
}

function hostStoreDeleteReceipt(input: {
	target: VerifiedSessionDeleteTarget;
	transcriptIdentity?: SessionStorageFileIdentity;
	metadataRoot: string;
	hostStorageIdentity: string;
	phase: "artifacts" | "transcript";
	artifactsRemoved?: boolean;
	artifactsAbsentAtAuthorization?: true;
	artifactsIdentity?: SessionStorageFileIdentity;
	artifactTree?: NativeDirectoryTreeSnapshot;
	detachedArtifactsPath?: string;
	retainedArtifactsSuccessorPath?: string;
	retainedArtifactsPlaceholderPath?: string;
	retainedArtifactsUnknownPath?: string;
	detachedTranscriptPath?: string;
	retainedTranscriptSuccessorPath?: string;
	retainedTranscriptPlaceholderPath?: string;
	retainedTranscriptUnknownPath?: string;
}): CleanupEvidence {
	const { target } = input;
	const provider = hostStoreProviderIdentity();
	const transcriptIdentity = input.transcriptIdentity ?? target.transcriptIdentity;
	const retainedArtifactsSide = [
		input.retainedArtifactsSuccessorPath,
		input.retainedArtifactsPlaceholderPath,
		input.retainedArtifactsUnknownPath,
	].some(candidate => candidate !== undefined);
	return {
		cleanupReceiptVersion: 1,
		hostStorage: true,
		...(provider !== undefined ? { hostStorageModule: provider } : {}),
		hostStorageIdentity: input.hostStorageIdentity,
		phase: input.phase,
		sessionId: target.sessionId,
		sessionsRoot: target.sessionsRoot,
		transcriptPath: target.transcriptPath,
		cwd: target.cwd,
		metadataRoot: input.metadataRoot,
		transcriptIdentity: serializeCleanupIdentity(transcriptIdentity),
		...(input.artifactsRemoved === true ? { artifactsRemoved: true } : {}),
		...(input.artifactsAbsentAtAuthorization === true && input.artifactsRemoved !== true
			? { artifactsAbsentAtAuthorization: true as const }
			: {}),
		...(input.artifactsIdentity ? { artifactsIdentity: serializeCleanupIdentity(input.artifactsIdentity) } : {}),
		...(input.artifactTree && input.artifactsIdentity && target.plannedArtifactsPath
			? {
					artifactTree: {
						identity: serializeCleanupIdentity(input.artifactsIdentity),
						snapshot: input.artifactTree,
						plannedPath: target.plannedArtifactsPath,
						...(input.artifactsRemoved === true ? { completed: true as const } : {}),
					},
				}
			: {}),
		...(input.detachedArtifactsPath ? { detachedArtifactsPath: input.detachedArtifactsPath } : {}),
		...(input.retainedArtifactsSuccessorPath
			? { retainedArtifactsSuccessorPath: input.retainedArtifactsSuccessorPath }
			: {}),
		...(input.retainedArtifactsPlaceholderPath
			? { retainedArtifactsPlaceholderPath: input.retainedArtifactsPlaceholderPath }
			: {}),
		...(input.retainedArtifactsUnknownPath
			? { retainedArtifactsUnknownPath: input.retainedArtifactsUnknownPath }
			: {}),
		...(input.artifactsRemoved !== true
			? { retainedArtifactsSideAuthority: retainedArtifactsSide ? "retained" : "none" }
			: {}),
		...(input.detachedTranscriptPath ? { detachedTranscriptPath: input.detachedTranscriptPath } : {}),
		...(input.retainedTranscriptSuccessorPath
			? { retainedTranscriptSuccessorPath: input.retainedTranscriptSuccessorPath }
			: {}),
		...(input.retainedTranscriptPlaceholderPath
			? { retainedTranscriptPlaceholderPath: input.retainedTranscriptPlaceholderPath }
			: {}),
		...(input.retainedTranscriptUnknownPath
			? { retainedTranscriptUnknownPath: input.retainedTranscriptUnknownPath }
			: {}),
		...(target.plannedArtifactsPath ? { plannedArtifactsPath: target.plannedArtifactsPath } : {}),
		...(target.plannedTranscriptPath ? { plannedTranscriptPath: target.plannedTranscriptPath } : {}),
	};
}

function replayHostStoreDeleteTarget(
	cleanup: CleanupEvidence,
): { target: VerifiedSessionDeleteTarget; metadataRoot: string } | BrokerResponse {
	if (
		cleanup.hostStorage !== true ||
		cleanup.cleanupReceiptVersion !== 1 ||
		(cleanup.phase !== "artifacts" && cleanup.phase !== "transcript") ||
		!cleanup.sessionId ||
		!isCanonicalSessionId(cleanup.sessionId) ||
		!cleanup.sessionsRoot ||
		!cleanup.transcriptPath ||
		!cleanup.cwd ||
		!cleanup.metadataRoot
	)
		return fail("terminal_uncertain", "Host-store cleanup replay lacks a complete ledger-bound deletion target.");
	if (!cleanup.hostStorageIdentity || !isValidHostStorageProbeToken(cleanup.hostStorageIdentity))
		return fail("terminal_uncertain", "Host-store cleanup replay lacks a proven effective-store identity.");
	const parsed = cleanupIdentity(cleanup.transcriptIdentity);
	const transcriptIdentity: SessionStorageFileIdentity | undefined =
		parsed?.nlink !== undefined ? { ...parsed, nlink: parsed.nlink } : undefined;
	if (!transcriptIdentity)
		return fail("terminal_uncertain", "Host-store cleanup replay lacks exact transcript identity authority.");
	const plannedArtifactsPath = cleanup.plannedArtifactsPath;
	const plannedTranscriptPath = cleanup.plannedTranscriptPath;
	const validPlannedPath = (candidate: string | undefined): candidate is string =>
		candidate !== undefined &&
		path.dirname(candidate) === path.dirname(cleanup.transcriptPath!) &&
		path.basename(candidate).startsWith(".gjc-delete-");
	if (!validPlannedPath(plannedArtifactsPath) || !validPlannedPath(plannedTranscriptPath))
		return fail("terminal_uncertain", "Host-store cleanup replay lacks preauthorized quarantine paths.");
	if (cleanup.phase === "transcript" && cleanup.artifactsRemoved !== true)
		return fail("terminal_uncertain", "Host-store transcript cleanup lacks artifact completion proof.");
	const artifactsIdentity = cleanupIdentity(cleanup.artifactsIdentity, true, false);
	const artifactTreeIdentity = cleanup.artifactTree
		? cleanupIdentity(cleanup.artifactTree.identity, true, false)
		: undefined;
	if (cleanup.artifactsRemoved === true) {
		if (cleanup.detachedArtifactsPath)
			return fail("terminal_uncertain", "Host-store artifacts-removed receipt retains artifact authority.");
		if (cleanup.artifactsIdentity || cleanup.artifactTree) {
			if (
				!artifactsIdentity ||
				!artifactTreeIdentity ||
				!cleanup.artifactTree ||
				cleanup.artifactTree.completed !== true ||
				artifactsIdentity.dev !== artifactTreeIdentity.dev ||
				artifactsIdentity.ino !== artifactTreeIdentity.ino
			)
				return fail(
					"terminal_uncertain",
					"Host-store artifacts-removed receipt has invalid completed artifact-tree authority.",
				);
		}
	}
	if (cleanup.artifactsRemoved === true && cleanup.artifactsAbsentAtAuthorization !== undefined)
		return fail("terminal_uncertain", "Host-store artifacts-removed receipt retains absence authority.");
	if (cleanup.artifactsAbsentAtAuthorization !== undefined && cleanup.artifactsAbsentAtAuthorization !== true)
		return fail("terminal_uncertain", "Host-store artifact absence receipt is invalid.");
	if (cleanup.artifactsRemoved !== true && cleanup.artifactsAbsentAtAuthorization === true) {
		if (artifactsIdentity || cleanup.artifactTree || cleanup.detachedArtifactsPath)
			return fail("terminal_uncertain", "Host-store artifact absence receipt retains artifact authority.");
	} else if (cleanup.artifactsRemoved !== true && (!artifactsIdentity || !artifactTreeIdentity)) {
		return fail(
			"terminal_uncertain",
			"Host-store artifact cleanup receipt lacks persisted artifact-tree identity authority.",
		);
	}
	if (cleanup.artifactsRemoved !== true && (artifactsIdentity !== undefined) !== (artifactTreeIdentity !== undefined))
		return fail("terminal_uncertain", "Host-store artifact cleanup receipt lacks its immutable tree snapshot.");
	if (
		artifactsIdentity &&
		artifactTreeIdentity &&
		(artifactsIdentity.dev !== artifactTreeIdentity.dev || artifactsIdentity.ino !== artifactTreeIdentity.ino)
	)
		return fail("terminal_uncertain", "Host-store artifact cleanup tree does not match its root identity.");
	return {
		metadataRoot: cleanup.metadataRoot,
		target: {
			sessionsRoot: cleanup.sessionsRoot,
			transcriptPath: cleanup.transcriptPath,
			sessionId: cleanup.sessionId,
			cwd: cleanup.cwd,
			transcriptIdentity,
			plannedArtifactsPath,
			plannedTranscriptPath,
			...(cleanup.artifactsRemoved === true ? { artifactsRemoved: true } : {}),
			...(cleanup.artifactsRemoved !== true && cleanup.artifactsAbsentAtAuthorization === true
				? { artifactsAbsentAtAuthorization: true as const }
				: {}),
			...(artifactsIdentity ? { expectedArtifactsIdentity: artifactsIdentity } : {}),
			...(cleanup.artifactTree ? { expectedArtifactsTree: cleanup.artifactTree.snapshot } : {}),
			...(cleanup.detachedArtifactsPath ? { detachedArtifactsPath: cleanup.detachedArtifactsPath } : {}),
			...(cleanup.retainedArtifactsSuccessorPath
				? { retainedArtifactsSuccessorPath: cleanup.retainedArtifactsSuccessorPath }
				: {}),
			...(cleanup.retainedArtifactsPlaceholderPath
				? { retainedArtifactsPlaceholderPath: cleanup.retainedArtifactsPlaceholderPath }
				: {}),
			...(cleanup.retainedArtifactsUnknownPath
				? { retainedArtifactsUnknownPath: cleanup.retainedArtifactsUnknownPath }
				: {}),
			...(cleanup.detachedTranscriptPath ? { detachedTranscriptPath: cleanup.detachedTranscriptPath } : {}),
			...(cleanup.retainedTranscriptSuccessorPath
				? { retainedTranscriptSuccessorPath: cleanup.retainedTranscriptSuccessorPath }
				: {}),
			...(cleanup.retainedTranscriptPlaceholderPath
				? { retainedTranscriptPlaceholderPath: cleanup.retainedTranscriptPlaceholderPath }
				: {}),
			...(cleanup.retainedTranscriptUnknownPath
				? { retainedTranscriptUnknownPath: cleanup.retainedTranscriptUnknownPath }
				: {}),
		},
	};
}

function hostStoreDeleteReceiptFromResult(
	target: VerifiedSessionDeleteTarget,
	metadataRoot: string,
	hostStorageIdentity: string,
	result: Extract<VerifiedSessionDeleteResult, { kind: "cleanup_pending" }>,
): CleanupEvidence | BrokerResponse {
	if (
		result.taskArtifactOwnerDeletionEvidence !== undefined ||
		result.taskArtifactOwnerRetirementOutcome !== undefined ||
		result.taskArtifactOwnerTranscriptDeleted === true ||
		result.taskArtifactOwnerRetired === true ||
		result.taskArtifactOwnerRetirementContinuation !== undefined ||
		result.taskArtifactOwnerPayloadRetired === true ||
		result.taskArtifactOwnerNamespaceRetained === true
	)
		return fail("unavailable", "Host session store deletion returned unsupported task-artifact-owner cleanup state.");
	const resultTarget = { ...target, transcriptIdentity: result.transcriptIdentity };
	if (result.phase === "transcript") {
		return hostStoreDeleteReceipt({
			target: resultTarget,
			metadataRoot,
			hostStorageIdentity,
			phase: "transcript",
			artifactsRemoved: true,
			...(target.expectedArtifactsIdentity ? { artifactsIdentity: target.expectedArtifactsIdentity } : {}),
			...(target.expectedArtifactsTree ? { artifactTree: target.expectedArtifactsTree } : {}),
			detachedTranscriptPath: result.detachedTranscriptPath,
			retainedTranscriptSuccessorPath: result.retainedSuccessorPath,
			retainedTranscriptPlaceholderPath: result.retainedPlaceholderPath,
			retainedTranscriptUnknownPath: result.retainedUnknownPath,
		});
	}
	if (result.phase === "artifacts") {
		return hostStoreDeleteReceipt({
			target: resultTarget,
			metadataRoot,
			hostStorageIdentity,
			phase: "artifacts",
			artifactsRemoved: target.artifactsRemoved === true ? true : undefined,
			artifactsIdentity: result.artifactsIdentity,
			artifactTree: result.artifactsTree,
			detachedArtifactsPath: result.detachedArtifactsPath,
			retainedArtifactsSuccessorPath: result.retainedSuccessorPath,
			retainedArtifactsPlaceholderPath: result.retainedPlaceholderPath,
			retainedArtifactsUnknownPath: result.retainedUnknownPath,
		});
	}
	return fail("unavailable", "Host session store deletion returned unsupported task-artifact-owner cleanup state.");
}

async function validateHostStoreDelete(
	broker: Broker,
	input: Input,
	id: string,
	record: { locator: SessionLocatorV2 } | undefined,
	cleanup: CleanupEvidence | undefined,
	loading: Promise<SessionStorage>,
): Promise<ValidatedHostDelete | BrokerResponse> {
	const sessionPath = text(input.sessionPath);
	const lexicalCwd = lifecycleCwd(input);
	if (!sessionPath || !lexicalCwd)
		return fail("invalid_input", "session.delete requires sessionPath and its configured cwd.");
	const requestedRoot = stateRoot(input, lexicalCwd);
	if (!requestedRoot || !hasDefaultStateRoot(lexicalCwd, requestedRoot))
		return fail("invalid_input", "stateRoot must be the default .gjc/state for cwd.");
	const cwd = canonicalExistingPath(lexicalCwd);
	const canonicalRequestedRoot = canonicalExistingPath(requestedRoot);
	if (
		record &&
		(canonicalExistingPath(record.locator.cwd) !== cwd ||
			canonicalExistingPath(record.locator.stateRoot) !== canonicalRequestedRoot)
	)
		return fail("invalid_input", "session.delete locator does not match the indexed session.");
	const candidatePath = canonicalDeleteLocatorPath(sessionPath);
	let storage: SessionStorage;
	try {
		storage = await loading;
	} catch {
		return fail("invalid_input", "The configured host session storage could not be loaded.");
	}
	if (typeof storage.deleteSessionVerified !== "function")
		return fail("invalid_input", "The configured host session store does not support verified deletion.");
	if (cleanup) {
		if (cleanup.hostStorageIdentity === undefined || !isValidHostStorageProbeToken(cleanup.hostStorageIdentity))
			return fail("terminal_uncertain", "Host-store cleanup replay lacks a proven effective-store identity.");
		const provider = hostStoreProviderIdentity();
		const hostStorageIdentity = readHostSessionStorageIdentity(storage, broker.settings.agentDir);
		if (
			provider === undefined ||
			hostStorageIdentity === undefined ||
			!hostSessionStorageBindingsMatch(
				{ module: cleanup.hostStorageModule, identity: cleanup.hostStorageIdentity },
				{ module: provider, identity: hostStorageIdentity },
			)
		)
			return fail(
				"cleanup_pending",
				"Host-store cleanup receipt belongs to a different host session store provider or effective store; restore that provider to finish the deletion.",
				cleanup,
			);
		const replay = replayHostStoreDeleteTarget(cleanup);
		if ("ok" in replay) return replay;
		if (
			replay.target.sessionId !== id ||
			canonicalDeleteLocatorPath(replay.target.transcriptPath) !== candidatePath ||
			canonicalExistingPath(replay.target.cwd) !== cwd ||
			canonicalExistingPath(replay.metadataRoot) !== canonicalRequestedRoot
		)
			return fail("invalid_input", "Cleanup receipt does not match the requested saved-session locator.");
		if (replay.target.detachedArtifactsPath === replay.target.plannedArtifactsPath)
			replay.target.plannedArtifactsPath = path.join(
				path.dirname(replay.target.transcriptPath),
				`.gjc-delete-${randomUUID()}-artifacts`,
			);
		return { storage, target: replay.target, metadataRoot: canonicalRequestedRoot, hostStorageIdentity };
	}
	const validated = await validateHostStoredTranscript(
		broker,
		cwd,
		candidatePath,
		id,
		"Saved",
		input.sessionIdentity,
		loading,
	);
	if ("ok" in validated) return validated;
	const nlink = validated.storageIdentity?.nlink ?? "1";
	if (!/^[0-9]+$/.test(nlink)) return fail("invalid_input", "Saved session transcript link identity is invalid.");
	if (typeof storage.captureVerifiedDeleteArtifactsSync !== "function")
		return fail(
			"invalid_input",
			"The configured host session store does not support verified artifact deletion authority.",
		);
	let artifactsAuthority: SessionArtifactsDeletionAuthority;
	try {
		artifactsAuthority = storage.captureVerifiedDeleteArtifactsSync(validated.path);
	} catch (error) {
		if (error instanceof SessionDeleteVerificationError)
			return fail("invalid_input", `Saved session deletion verification failed (${error.kind}): ${error.message}`);
		return fail(
			"unavailable",
			`Unable to inspect saved session artifacts: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const target: VerifiedSessionDeleteTarget = {
		sessionsRoot: path.resolve(broker.settings.agentDir, "sessions"),
		transcriptPath: validated.path,
		sessionId: id,
		cwd,
		transcriptIdentity: {
			dev: BigInt(validated.identity.dev),
			ino: BigInt(validated.identity.ino),
			nlink: BigInt(nlink),
			size: validated.identity.size,
			mtimeNs: BigInt(validated.identity.mtimeNs),
			sha256: validated.identity.sha256,
		},
		...(artifactsAuthority.kind === "present"
			? { expectedArtifactsIdentity: artifactsAuthority.identity, expectedArtifactsTree: artifactsAuthority.tree }
			: { artifactsAbsentAtAuthorization: true as const }),
		plannedArtifactsPath: path.join(path.dirname(validated.path), `.gjc-delete-${randomUUID()}-artifacts`),
		plannedTranscriptPath: path.join(path.dirname(validated.path), `.gjc-delete-${randomUUID()}-transcript`),
	};
	const hostStorageIdentity = ensureHostSessionStorageIdentity(storage, broker.settings.agentDir);
	if (hostStorageIdentity === undefined)
		return fail(
			"unavailable",
			"The effective host session storage identity could not be proven for deletion; retry once the store is readable.",
		);
	return {
		storage,
		target,
		metadataRoot: canonicalRequestedRoot,
		hostStorageIdentity,
	};
}

async function hostStoreTranscriptAbsent(
	storage: SessionStorage,
	target: VerifiedSessionDeleteTarget,
): Promise<boolean> {
	const candidates = [
		target.transcriptPath,
		target.detachedTranscriptPath,
		target.plannedTranscriptPath,
		target.plannedTranscriptPath ? `${target.plannedTranscriptPath}.removing` : undefined,
		target.retainedTranscriptSuccessorPath,
		target.retainedTranscriptPlaceholderPath,
		target.retainedTranscriptUnknownPath,
	].filter((candidate): candidate is string => candidate !== undefined);
	try {
		for (const candidate of candidates) if (await storage.exists(candidate)) return false;
		return true;
	} catch {
		return false;
	}
}

async function hostStoreArtifactsAbsent(
	storage: SessionStorage,
	target: VerifiedSessionDeleteTarget,
): Promise<boolean> {
	const artifactRoot = target.transcriptPath.endsWith(".jsonl")
		? target.transcriptPath.slice(0, -6)
		: target.transcriptPath;
	const scrubbedRetainedPath = target.plannedArtifactsPath ? `${target.plannedArtifactsPath}.removing` : undefined;
	const candidates = [
		artifactRoot,
		target.detachedArtifactsPath,
		target.plannedArtifactsPath,
		scrubbedRetainedPath,
		target.retainedArtifactsSuccessorPath,
		target.retainedArtifactsPlaceholderPath,
		target.retainedArtifactsUnknownPath,
	].filter((candidate): candidate is string => candidate !== undefined);
	try {
		for (const candidate of candidates) {
			if (!(await storage.exists(candidate))) continue;
			// Historical receipt flags do not prove payload absence now: a recreated artifact
			// must remain cleanup_pending. The only absent-namespace case is a provider-proven
			// scrubbed `.removing` root, whose payload has already been durably removed.
			if (
				candidate === scrubbedRetainedPath &&
				target.plannedArtifactsPath !== undefined &&
				target.expectedArtifactsIdentity !== undefined &&
				storage.verifyVerifiedDeleteArtifactsNamespaceScrubbedSync?.(
					target.plannedArtifactsPath,
					target.expectedArtifactsIdentity,
				) === true
			)
				continue;
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

async function executeHostStoreDelete(
	broker: Broker,
	identity: string,
	id: string,
	record: IndexedSession | undefined,
	validated: ValidatedHostDelete,
): Promise<BrokerResponse> {
	const metadataPreflight = preflightLifecycleDeleteMetadata(validated.metadataRoot, id, record, value =>
		processIncarnationForBroker(broker, value),
	);
	if ("ok" in metadataPreflight) return metadataPreflight;
	const metadataCleanup = metadataPreflight.cleanup;
	let target = { ...validated.target };
	const preauthorized = hostStoreDeleteReceipt({
		target,
		metadataRoot: validated.metadataRoot,
		hostStorageIdentity: validated.hostStorageIdentity,
		phase: target.artifactsRemoved === true ? "transcript" : "artifacts",
		artifactsRemoved: target.artifactsRemoved === true ? true : undefined,
		artifactsAbsentAtAuthorization: target.artifactsAbsentAtAuthorization,
		artifactsIdentity: target.expectedArtifactsIdentity,
		artifactTree: target.expectedArtifactsTree,
		detachedArtifactsPath: target.detachedArtifactsPath,
		retainedArtifactsSuccessorPath: target.retainedArtifactsSuccessorPath,
		retainedArtifactsPlaceholderPath: target.retainedArtifactsPlaceholderPath,
		retainedArtifactsUnknownPath: target.retainedArtifactsUnknownPath,
	});
	await broker.ledger.transition(identity, "effect_started", {
		intendedSessionId: id,
		response: fail(
			"cleanup_pending",
			"Saved session host-store cleanup is preauthorized for durable reconciliation.",
			preauthorized,
		),
	});
	for (let attempt = 0; attempt < 4; attempt++) {
		let result: VerifiedSessionDeleteResult;
		try {
			let storageTarget = target;
			if (
				target.artifactsRemoved === true &&
				target.plannedArtifactsPath &&
				target.expectedArtifactsIdentity &&
				validated.storage.verifyVerifiedDeleteArtifactsNamespaceScrubbedSync?.(
					target.plannedArtifactsPath,
					target.expectedArtifactsIdentity,
				) === true
			) {
				// The host store retained only its deterministic scrubbed `.removing` namespace
				// after the artifact phase. Bind that exact retained root to the storage retry so
				// transcript cleanup verifies its receipt authority instead of refusing it.
				storageTarget = { ...target, detachedArtifactsPath: `${target.plannedArtifactsPath}.removing` };
			}
			result = await validated.storage.deleteSessionVerified!(storageTarget);
		} catch (error) {
			if (error instanceof SessionDeleteVerificationError) {
				// A provider may remove artifacts and transcript in one call without a durable
				// artifacts-removed handoff. After a crash before the terminal ledger transition,
				// a replay from the pre-call receipt proves completion when both are already absent,
				// even though `artifactsRemoved` is unset and the provider reports the missing
				// transcript as a stat verification error.
				const transcriptGone =
					error.kind === "stat" && (await hostStoreTranscriptAbsent(validated.storage, target));
				if (transcriptGone && (await hostStoreArtifactsAbsent(validated.storage, target))) {
					result = { kind: "deleted" };
				} else if (target.artifactsRemoved !== true) {
					const receipt = hostStoreDeleteReceipt({
						target,
						metadataRoot: validated.metadataRoot,
						hostStorageIdentity: validated.hostStorageIdentity,
						phase: "artifacts",
						artifactsAbsentAtAuthorization: target.artifactsAbsentAtAuthorization,
						artifactsIdentity: target.expectedArtifactsIdentity,
						artifactTree: target.expectedArtifactsTree,
						detachedArtifactsPath: target.detachedArtifactsPath,
						retainedArtifactsSuccessorPath: target.retainedArtifactsSuccessorPath,
						retainedArtifactsPlaceholderPath: target.retainedArtifactsPlaceholderPath,
						retainedArtifactsUnknownPath: target.retainedArtifactsUnknownPath,
					});
					const pending = fail(
						"cleanup_pending",
						`Saved session host-store cleanup remains pending in artifacts: ${error.message}`,
						receipt,
					);
					await broker.ledger.transition(identity, "effect_started", {
						intendedSessionId: id,
						response: pending,
					});
					return pending;
				} else {
					// Artifacts are already removed, so the transcript unlink may have landed before its
					// completion was recorded. Absence in the host store is completion evidence; any other
					// verification failure stays replayable instead of becoming an immutable terminal error.
					const receipt = hostStoreDeleteReceipt({
						target,
						metadataRoot: validated.metadataRoot,
						hostStorageIdentity: validated.hostStorageIdentity,
						phase: "transcript",
						artifactsRemoved: true,
						...(target.expectedArtifactsIdentity ? { artifactsIdentity: target.expectedArtifactsIdentity } : {}),
						...(target.expectedArtifactsTree ? { artifactTree: target.expectedArtifactsTree } : {}),
						detachedTranscriptPath: target.detachedTranscriptPath,
						retainedTranscriptSuccessorPath: target.retainedTranscriptSuccessorPath,
						retainedTranscriptPlaceholderPath: target.retainedTranscriptPlaceholderPath,
						retainedTranscriptUnknownPath: target.retainedTranscriptUnknownPath,
					});
					const pending = fail(
						"cleanup_pending",
						`Saved session host-store cleanup remains pending in transcript: ${error.message}`,
						receipt,
					);
					await broker.ledger.transition(identity, "effect_started", {
						intendedSessionId: id,
						response: pending,
					});
					return pending;
				}
			} else {
				return fail(
					"unavailable",
					`Unable to delete saved session transcript: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (
			result.kind === "cleanup_pending" &&
			result.phase === "artifacts" &&
			result.artifactsPayloadDurable === true &&
			result.retainedSuccessorPath === undefined &&
			result.retainedPlaceholderPath === undefined &&
			result.retainedUnknownPath === undefined &&
			target.plannedArtifactsPath !== undefined &&
			target.expectedArtifactsIdentity !== undefined &&
			validated.storage.verifyVerifiedDeleteArtifactsNamespaceScrubbedSync?.(
				target.plannedArtifactsPath,
				target.expectedArtifactsIdentity,
			) === true
		) {
			// The host store durably removed the artifact payload and retained only its
			// deterministic payload-free `.removing` namespace; continue to transcript cleanup.
			result = {
				kind: "artifacts_removed",
				phase: "artifacts",
				transcriptIdentity: result.transcriptIdentity,
			};
		}
		if (result.kind === "deleted") {
			const completion = { ok: true, result: { sessionId: id } } as const;
			if (metadataCleanup.lifecycleFiles?.length) {
				await broker.ledger.transition(identity, "effect_started", {
					intendedSessionId: id,
					response: fail(
						"cleanup_pending",
						"Lifecycle metadata cleanup is preauthorized for durable reconciliation.",
						metadataCleanup,
					),
				});
				const reconciled = await reconcileLifecycleCleanup(broker, identity, metadataCleanup, completion);
				if (!reconciled.ok) return reconciled;
			}
			if (record) await appendSessionDeletedEvidence(broker, record);
			return completion;
		}
		if (result.kind === "artifacts_removed") {
			const receipt = hostStoreDeleteReceipt({
				target: { ...target, transcriptIdentity: result.transcriptIdentity },
				metadataRoot: validated.metadataRoot,
				hostStorageIdentity: validated.hostStorageIdentity,
				phase: "transcript",
				artifactsRemoved: true,
				...(target.expectedArtifactsIdentity ? { artifactsIdentity: target.expectedArtifactsIdentity } : {}),
				...(target.expectedArtifactsTree ? { artifactTree: target.expectedArtifactsTree } : {}),
			});
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: fail(
					"cleanup_pending",
					"Saved session artifacts are removed; transcript cleanup is preauthorized.",
					receipt,
				),
			});
			target = {
				...target,
				transcriptIdentity: result.transcriptIdentity,
				artifactsRemoved: true,
				artifactsAbsentAtAuthorization: undefined,
				detachedArtifactsPath: undefined,
				retainedArtifactsSuccessorPath: undefined,
				retainedArtifactsPlaceholderPath: undefined,
				retainedArtifactsUnknownPath: undefined,
			};
			continue;
		}
		const receipt = hostStoreDeleteReceiptFromResult(
			target,
			validated.metadataRoot,
			validated.hostStorageIdentity,
			result,
		);
		if ("ok" in receipt) return receipt;
		const pending = fail(
			"cleanup_pending",
			`Saved session cleanup is pending in ${result.phase}: ${result.error.message}`,
			receipt,
		);
		await broker.ledger.transition(identity, "effect_started", { intendedSessionId: id, response: pending });
		return pending;
	}
	return fail("unavailable", "Saved session host-store deletion did not converge.");
}

async function validateDeletePath(
	broker: Broker,
	input: Input,
	id: string,
	record: { locator: SessionLocatorV2 } | undefined,
	cleanup?: CleanupEvidence,
): Promise<ValidatedDelete | BrokerResponse> {
	const sessionPath = text(input.sessionPath);
	const lexicalCwd = lifecycleCwd(input);
	if (!sessionPath || !lexicalCwd)
		return fail("invalid_input", "session.delete requires sessionPath and its configured cwd.");
	const requestedRoot = stateRoot(input, lexicalCwd);
	if (!requestedRoot || !hasDefaultStateRoot(lexicalCwd, requestedRoot))
		return fail("invalid_input", "stateRoot must be the default .gjc/state for cwd.");
	const cwd = canonicalExistingPath(lexicalCwd);
	const canonicalRequestedRoot = canonicalExistingPath(requestedRoot);
	if (
		record &&
		(canonicalExistingPath(record.locator.cwd) !== cwd ||
			canonicalExistingPath(record.locator.stateRoot) !== canonicalRequestedRoot)
	)
		return fail("invalid_input", "session.delete locator does not match the indexed session.");
	const candidatePath = canonicalDeleteLocatorPath(sessionPath);
	let transcriptParentStat: fsSync.BigIntStats;
	try {
		transcriptParentStat = fsSync.lstatSync(path.dirname(candidatePath), { bigint: true });
		if (!transcriptParentStat.isDirectory())
			return fail("invalid_input", "session.delete transcript parent is not a directory.");
	} catch {
		return fail("invalid_input", "session.delete transcript parent cannot be authorized.");
	}
	if (cleanup) {
		const replay = replayDeleteTarget(cleanup);
		if ("ok" in replay) return replay;
		if (
			replay.target.sessionId !== id ||
			canonicalDeleteLocatorPath(replay.target.transcriptPath) !== candidatePath ||
			canonicalExistingPath(replay.target.cwd) !== cwd ||
			canonicalExistingPath(replay.metadataRoot) !== canonicalRequestedRoot
		)
			return fail("invalid_input", "Cleanup receipt does not match the requested saved-session locator.");
		const ownerFields = brokerTaskArtifactOwnerCleanupFields(cleanup);
		if (Object.keys(ownerFields).length === 0) {
			const sessionsRoot = canonicalExistingPath(getSessionsDir(broker.settings.agentDir));
			const relative = path.relative(sessionsRoot, replay.target.transcriptPath);
			if (
				path.resolve(replay.target.sessionsRoot) !== sessionsRoot ||
				relative === "" ||
				relative === ".." ||
				relative.startsWith(`..${path.sep}`) ||
				path.isAbsolute(relative)
			)
				return fail("terminal_uncertain", "Cleanup receipt does not match the configured session root.");
			return replay;
		}
		const inventory = await managedCandidates(broker, cwd, "Saved");
		if ("ok" in inventory) return inventory;
		const transcriptRelative = path.relative(inventory.scope.sessionsRoot, replay.target.transcriptPath);
		if (
			path.resolve(replay.target.sessionsRoot) !== inventory.scope.sessionsRoot ||
			transcriptRelative === "" ||
			transcriptRelative === ".." ||
			transcriptRelative.startsWith(`..${path.sep}`) ||
			path.isAbsolute(transcriptRelative)
		)
			return fail("terminal_uncertain", "Cleanup receipt does not match the current managed session authority.");
		replay.target.sessionsRoot = inventory.scope.sessionsRoot;
		let ownerContext: TaskArtifactOwnerStorageContext;
		let ownerScope: ManagedScope;
		try {
			ownerScope = managedOwnerScopeFromInventory(inventory.scope);
			ownerContext = taskArtifactOwnerStorageContextForScope(ownerScope);
		} catch {
			return fail(
				"terminal_uncertain",
				"Managed task-artifact-owner authority could not be restored for cleanup replay.",
			);
		}
		let owner: BrokerTaskArtifactOwnerCleanupValidation;
		try {
			owner = decodeBrokerTaskArtifactOwnerCleanupFields(
				ownerFields,
				ownerContext,
				id,
				cleanup.phase,
				cleanup.artifactsRemoved,
			);
		} catch {
			return fail("terminal_uncertain", "Cleanup receipt contains invalid task-artifact owner state.");
		}
		let captureError = owner.cleanupDiagnostic;
		if (!owner.deletionEvidence && captureError === "task_artifact_owner_writer_not_quiescent") {
			const retainedPaths = [
				replay.target.detachedArtifactsPath,
				replay.target.detachedTranscriptPath,
				replay.target.retainedArtifactsSuccessorPath,
				replay.target.retainedArtifactsPlaceholderPath,
				replay.target.retainedArtifactsUnknownPath,
				replay.target.retainedTranscriptSuccessorPath,
				replay.target.retainedTranscriptPlaceholderPath,
				replay.target.retainedTranscriptUnknownPath,
			];
			const plannedPaths = [
				cleanup.plannedArtifactsPath,
				cleanup.artifactTree?.plannedPath,
				cleanup.plannedTranscriptPath,
			];
			const occupiedPlan = plannedPaths.some(planned => {
				if (!planned) return false;
				return [planned, `${planned}.removing`].some(candidate => {
					try {
						fsSync.lstatSync(candidate);
						return true;
					} catch (error) {
						return (error as NodeJS.ErrnoException).code !== "ENOENT";
					}
				});
			});
			if (
				cleanup.phase !== "artifacts" ||
				cleanup.artifactsRemoved === true ||
				Object.keys(ownerFields).some(key => key !== "taskArtifactOwnerCleanupError") ||
				retainedPaths.some(candidate => candidate !== undefined) ||
				occupiedPlan ||
				transcriptParentStat.dev.toString() !== replay.transcriptParentIdentity.dev ||
				transcriptParentStat.ino.toString() !== replay.transcriptParentIdentity.ino
			)
				return fail(
					"terminal_uncertain",
					"Initial task-artifact owner capture cannot be retried after unverified cleanup effects.",
				);
			replay.target.taskArtifactOwnerStorageContext = ownerContext;
			const captured = captureTaskArtifactOwnerEvidence(replay.storage, replay.target);
			if (!captured.evidence && !captured.error)
				return fail(
					"terminal_uncertain",
					"The original task-artifact owner claim could not be restored for capture retry.",
				);
			if (captured.evidence) {
				replay.target.taskArtifactOwnerDeletionEvidence = captured.evidence;
				replay.target.deferTaskArtifactOwnerRetirement = true;
			}
			captureError = captured.error;
		}
		if (owner.deletionEvidence) {
			replay.target.taskArtifactOwnerStorageContext = ownerContext;
			replay.target.taskArtifactOwnerDeletionEvidence = owner.deletionEvidence;
			replay.target.deferTaskArtifactOwnerRetirement = true;
			if (owner.retirementContinuation)
				replay.target.taskArtifactOwnerRetirementContinuation = owner.retirementContinuation;
			if (owner.retirementOutcome) replay.target.taskArtifactOwnerRetirementOutcome = owner.retirementOutcome;
			if (owner.retired) replay.target.taskArtifactOwnerRetired = true;
			if (owner.payloadRetired) replay.target.taskArtifactOwnerPayloadRetired = true;
			if (owner.namespaceRetained) replay.target.taskArtifactOwnerNamespaceRetained = true;
			if (owner.transcriptDeleted) replay.target.taskArtifactOwnerTranscriptDeleted = true;
		}
		return {
			...replay,
			inspectProtocol: managedGcProtocolScopeInspectorForScope(ownerScope),
			...(captureError && !owner.deletionEvidence ? { taskArtifactOwnerCaptureError: captureError } : {}),
		};
	}
	const inventory = await managedCandidates(broker, cwd, "Saved");
	if ("ok" in inventory) return inventory;
	const matches = inventory.candidates.filter(
		candidate => canonicalExistingPath(candidate.path) === candidatePath && candidate.sessionId === id,
	);
	if (matches.length !== 1)
		return fail("invalid_input", "session.delete path is not an owned managed session for the configured cwd.");
	const match = matches[0]!;
	if (inventory.migrationPolicy === "disabled" && match.provenance === "legacy")
		return fail("legacy_migration_disabled", "Saved legacy session migration is disabled for this workspace.");
	const storage = new FileSessionStorage();
	let snapshot: SessionStorageSnapshot;
	try {
		snapshot = storage.readSnapshotSync(candidatePath);
	} catch {
		return fail("not_found", "Requested saved session does not exist or cannot be read.");
	}
	const digest = createHash("sha256").update(snapshot.bytes).digest("hex");
	if (
		snapshot.stat.dev !== match.identity.dev ||
		snapshot.stat.ino !== match.identity.ino ||
		snapshot.stat.nlink !== 1n ||
		snapshot.stat.size !== match.identity.size ||
		snapshot.stat.mtimeNs !== match.identity.mtimeNs ||
		digest !== match.identity.sha256
	)
		return fail("invalid_input", "session.delete session changed after managed ownership was verified.");
	try {
		const currentParent = fsSync.lstatSync(path.dirname(candidatePath), { bigint: true });
		if (
			!currentParent.isDirectory() ||
			currentParent.dev !== transcriptParentStat.dev ||
			currentParent.ino !== transcriptParentStat.ino
		)
			return fail("invalid_input", "session.delete transcript parent changed during authorization.");
	} catch {
		return fail("invalid_input", "session.delete transcript parent changed during authorization.");
	}
	let ownerContext: TaskArtifactOwnerStorageContext | undefined;
	let ownerScope: ManagedScope | undefined;
	let ownerCaptureError: string | undefined;
	let ownerLocator: TaskArtifactOwnerLocator | undefined;
	try {
		ownerLocator = taskArtifactOwnerLocatorFromTranscriptBytes(snapshot.bytes, id);
	} catch (error) {
		ownerCaptureError = taskArtifactOwnerFailureDiagnostic(error);
	}
	if (ownerLocator) {
		try {
			ownerScope = managedOwnerScopeFromInventory(inventory.scope);
			ownerContext = taskArtifactOwnerStorageContextForScope(ownerScope);
		} catch {
			return fail("invalid_input", "Managed task-artifact-owner authority could not be established for deletion.");
		}
	}
	const target: VerifiedSessionDeleteTarget = {
		sessionsRoot: canonicalExistingPath(inventory.scope.sessionsRoot),
		transcriptPath: candidatePath,
		sessionId: id,
		cwd,
		transcriptIdentity: {
			dev: snapshot.stat.dev,
			ino: snapshot.stat.ino,
			nlink: snapshot.stat.nlink,
			size: snapshot.stat.size,
			mtimeNs: snapshot.stat.mtimeNs,
			sha256: digest,
		},
		transcriptParentIdentity: { dev: transcriptParentStat.dev, ino: transcriptParentStat.ino },
		...(ownerContext ? { taskArtifactOwnerStorageContext: ownerContext } : {}),
	};
	const capturedOwner: { evidence?: TaskArtifactOwnerDeletionEvidence; error?: string } = ownerCaptureError
		? { error: ownerCaptureError }
		: captureTaskArtifactOwnerEvidence(storage, target);
	if (capturedOwner.evidence) {
		target.taskArtifactOwnerDeletionEvidence = capturedOwner.evidence;
		target.deferTaskArtifactOwnerRetirement = true;
	}
	return {
		storage,
		target,
		metadataRoot: canonicalRequestedRoot,
		...(ownerScope ? { inspectProtocol: managedGcProtocolScopeInspectorForScope(ownerScope) } : {}),
		transcriptParentIdentity: {
			dev: transcriptParentStat.dev.toString(),
			ino: transcriptParentStat.ino.toString(),
		},
		...(capturedOwner.error ? { taskArtifactOwnerCaptureError: capturedOwner.error } : {}),
	};
}
type CloseAuthority = { endpointGeneration: number; endpointIncarnation: string };
type CloseRecord = {
	locator: SessionLocatorV2;
	endpointGeneration: number;
	pid: number;
	endpointMtimeMs?: number;
	endpointFileId?: string;
	indexSeq?: number;
	lifecycleRequestId?: string;
	closeCapability?: string;
	processIncarnation?: string;
	hostIncarnation?: string;
};

function effectiveCloseIncarnation(
	record: Pick<CloseRecord, "hostIncarnation" | "processIncarnation">,
): string | undefined {
	const incarnation = record.hostIncarnation ?? record.processIncarnation;
	return typeof incarnation === "string" && incarnation.length > 0 ? incarnation : undefined;
}

function requestedCloseAuthority(input: Input): { authority: CloseAuthority | undefined } | { error: BrokerResponse } {
	const endpointGeneration = input.endpointGeneration;
	const endpointIncarnation = input.endpointIncarnation;
	if (endpointGeneration === undefined && endpointIncarnation === undefined) return { authority: undefined };
	if (
		typeof endpointGeneration !== "number" ||
		!Number.isSafeInteger(endpointGeneration) ||
		endpointGeneration <= 0 ||
		typeof endpointIncarnation !== "string" ||
		!/^[a-f0-9]{64}$/.test(endpointIncarnation)
	)
		return {
			error: fail("invalid_input", "session.close endpoint authority is invalid"),
		};
	return { authority: { endpointGeneration, endpointIncarnation } };
}

function sameCloseAuthority(authority: CloseAuthority, record: CloseRecord, sessionId: string): boolean {
	return (
		authority.endpointGeneration === record.endpointGeneration &&
		authority.endpointIncarnation === endpointIncarnation(record, sessionId)
	);
}

function sameCloseStoredProcessIdentity(expected: CloseRecord, current: CloseRecord): boolean {
	return (
		current.pid === expected.pid &&
		typeof expected.processIncarnation === "string" &&
		expected.processIncarnation.length > 0 &&
		current.processIncarnation === expected.processIncarnation &&
		typeof expected.lifecycleRequestId === "string" &&
		expected.lifecycleRequestId.length > 0 &&
		current.lifecycleRequestId === expected.lifecycleRequestId &&
		path.resolve(current.locator.cwd) === path.resolve(expected.locator.cwd) &&
		path.resolve(current.locator.stateRoot) === path.resolve(expected.locator.stateRoot)
	);
}

/**
 * Endpoint control remains safe without a durable signal identity: the caller has
 * just read and re-read this exact generation before connecting. This narrower
 * identity is never sufficient for signal fallback, but permits the host's typed
 * close response to remain observable instead of being masked as stale.
 */
function sameCloseEndpointIdentity(expected: CloseRecord, current: CloseRecord): boolean {
	return (
		current.endpointGeneration === expected.endpointGeneration &&
		current.pid === expected.pid &&
		current.endpointMtimeMs !== undefined &&
		expected.endpointMtimeMs !== undefined &&
		current.lifecycleRequestId === expected.lifecycleRequestId &&
		path.resolve(current.locator.cwd) === path.resolve(expected.locator.cwd) &&
		path.resolve(current.locator.stateRoot) === path.resolve(expected.locator.stateRoot)
	);
}

function sameCloseProcessIdentity(expected: CloseRecord, current: CloseRecord & { live: boolean }): boolean {
	return current.live && sameCloseStoredProcessIdentity(expected, current);
}

function sameCloseGeneration(expected: CloseRecord, current: CloseRecord & { live: boolean }): boolean {
	return (
		current.live &&
		current.endpointGeneration === expected.endpointGeneration &&
		current.pid === expected.pid &&
		current.endpointMtimeMs === expected.endpointMtimeMs &&
		current.lifecycleRequestId === expected.lifecycleRequestId &&
		current.processIncarnation === expected.processIncarnation &&
		path.resolve(current.locator.cwd) === path.resolve(expected.locator.cwd) &&
		path.resolve(current.locator.stateRoot) === path.resolve(expected.locator.stateRoot)
	);
}

async function revalidateCloseGeneration(
	broker: Broker,
	id: string,
	expected: CloseRecord,
	authority: CloseAuthority | undefined,
	signalAuthority: EffectMarker | undefined,
): Promise<BrokerResponse | undefined> {
	await broker.index.refresh();
	const current = broker.index.listSessions().sessions.find(session => session.sessionId === id);
	if (
		!authority &&
		current &&
		(sameCloseEndpointIdentity(expected, current) || sameCloseStoredProcessIdentity(expected, current))
	) {
		expected.endpointMtimeMs = current.endpointMtimeMs;
		return undefined;
	}
	const sameLiveGeneration =
		authority !== undefined &&
		current !== undefined &&
		sameCloseGeneration(expected, current) &&
		sameCloseAuthority(authority, current, id);
	if (sameLiveGeneration) return undefined;
	// Once a host unregisters, the public authority may switch to a generation-0
	// handover fence row while that same host finishes disposing. That is the
	// target generation retiring, not a successor: escalation after the bounded
	// graceful wait must still be able to signal the identified process.
	const identities = broker.index.listSessionIdentities(undefined, new Set([id]));
	const hasLiveSuccessor = identities.some(
		candidate =>
			candidate.live &&
			candidate.endpointGeneration > 0 &&
			!(candidate.endpointGeneration === expected.endpointGeneration && candidate.pid === expected.pid),
	);
	if (!hasLiveSuccessor && signalAuthority !== undefined) {
		const expectedIncarnation = effectiveCloseIncarnation(expected);
		const retired = identities.some(candidate => {
			if (!candidate.terminal || candidate.terminalUncertain) return false;
			if (
				expectedIncarnation === undefined ||
				effectiveCloseIncarnation(candidate) !== expectedIncarnation ||
				candidate.lifecycleRequestId !== signalAuthority.effectMarker
			)
				return false;
			if (authority) {
				return sameCloseEndpointIdentity(expected, candidate) && sameCloseAuthority(authority, candidate, id);
			}
			return sameCloseEndpointIdentity(expected, candidate) || sameCloseStoredProcessIdentity(expected, candidate);
		});
		if (retired) return undefined;
	}
	return fail("endpoint_stale", "session endpoint is stale");
}

type RecoverableUncertainClose = EffectMarker;

/**
 * A terminal-uncertain row left by a failed close of a host whose launch ledger
 * row proves creation succeeded. Its exact indexed identity, recorded
 * incarnation, and a unique source-root generation make it recoverable through
 * the ordinary close path; uncertain creates, forced stale releases, and
 * idle-fenced requests keep the existing refusal. A spawn-launched child's
 * ordinary close routes through spawn authority before this path and leaves
 * neither this index row nor a lifecycle close record, even when close fails or
 * the broker dies mid-close. Idle-fenced or release_idle requests bypass that
 * pre-route and can leave saved uncertainty, which keeps the existing refusal.
 */
function recoverableUncertainCloseAuthority(
	broker: Broker,
	id: string,
	record: IndexedSession,
	input: Input,
): RecoverableUncertainClose | undefined {
	if (record.forcedStaleRelease === true) return undefined;
	if (input.ifIdle === true || input.forceReleaseStaleWorktree === true) return undefined;
	if (!record.terminalUncertain || record.terminal || !isSessionAuthorityEligible(record)) return undefined;
	if (
		!Number.isSafeInteger(record.endpointGeneration) ||
		record.endpointGeneration <= 0 ||
		!Number.isSafeInteger(record.pid) ||
		record.pid <= 0 ||
		record.pid > 0x7fffffff
	)
		return undefined;
	const incarnation = effectiveCloseIncarnation(record);
	if (incarnation === undefined) return undefined;
	const lifecycleRequestId = record.lifecycleRequestId;
	if (typeof lifecycleRequestId !== "string" || lifecycleRequestId.length === 0) return undefined;
	const root = record.locator.stateRoot;
	const expectedRoot = path.resolve(root);
	const launches = broker.ledger.findLaunchEntriesForSessionLifecycle(id, root, lifecycleRequestId);
	if (launches.length !== 1) return undefined;
	const launch = launches[0]!;
	if (launch.state !== "terminal_ok" || launch.intendedSessionId !== id) return undefined;
	const intent = launch.effectIntent;
	if (intent?.sessionId !== id || intent.childOwnershipEstablished !== true) return undefined;
	if (typeof intent.stateRoot !== "string" || path.resolve(intent.stateRoot) !== expectedRoot) return undefined;
	const identities = broker.index.listSessionIdentities(new Map(), new Set([id]));
	const exactMatches = identities.filter(
		session =>
			session.sessionId === id &&
			session.endpointGeneration === record.endpointGeneration &&
			session.pid === record.pid &&
			path.resolve(session.locator.stateRoot) === expectedRoot &&
			resolveEquivalentPath(session.locator.cwd) === resolveEquivalentPath(record.locator.cwd) &&
			effectiveCloseIncarnation(session) === incarnation &&
			session.lifecycleRequestId === lifecycleRequestId &&
			session.terminalUncertain === true &&
			!session.terminal &&
			!session.ambiguous,
	);
	if (exactMatches.length !== 1) return undefined;
	const exact = exactMatches[0]!;
	if (exact.indexSeq !== record.indexSeq) return undefined;
	if (identities.some(session => session.sessionId === id && session.endpointGeneration > record.endpointGeneration))
		return undefined;
	if (identities.some(session => session.sessionId === id && session !== exact && !session.terminal)) return undefined;
	return { pid: record.pid, effectMarker: lifecycleRequestId, incarnation };
}

function classifyRecoverableUncertainCloseHost(
	broker: Broker,
	record: CloseRecord,
	authority: EffectMarker,
	observer: StableProcessExitObserver | undefined,
): "alive" | "exited" | "mismatch" {
	if (observedProcessExited(record.pid, authority.incarnation, observer)) return "exited";
	const currentIncarnation = processIncarnationForBroker(broker, record.pid);
	if (currentIncarnation === undefined) return "mismatch";
	return currentIncarnation === authority.incarnation ? "alive" : "mismatch";
}

async function settleRecoveredUncertainCloseLedger(broker: Broker, id: string, identity: string): Promise<void> {
	const identities = new Set([
		...broker.ledger.uncertainCloseIdentitiesForSession(id, identity),
		...broker.ledger.uncertainPreEffectDeleteIdentitiesForSession(id, identity),
	]);
	for (const uncertainIdentity of identities) {
		const entry = broker.ledger.get(uncertainIdentity);
		if (entry?.state !== "terminal_uncertain") continue;
		const response = entry.response ?? {
			ok: false as const,
			error: {
				code: "terminal_uncertain" as const,
				message: "Session close was settled by a later exact-identity close recovery.",
			},
		};
		await broker.ledger.transition(uncertainIdentity, "terminal_error", { response });
	}
}

/**
 * Retry ledger settlement when a previous close recovery already recorded the
 * exact terminal index identity but crashed or failed before settling ledger
 * fences. Delete and repeated close use this path so the settlement cannot
 * become unreachable once the uncertain index row is gone.
 */
async function settleAlreadyRecoveredTerminalSession(
	broker: Broker,
	id: string,
	excludingIdentity: string,
): Promise<boolean> {
	await broker.index.refresh();
	const record = broker.index.listSessions().sessions.find(session => session.sessionId === id);
	if (
		!record?.terminal ||
		record.terminalUncertain === true ||
		record.ambiguous ||
		record.terminalUncertainRecovered !== true
	)
		return false;
	const identities = broker.index.listSessionIdentities(new Map(), new Set([id]));
	if (
		identities.some(
			session =>
				session.sessionId === id && (!session.terminal || session.endpointGeneration > record.endpointGeneration),
		)
	)
		return false;
	await settleRecoveredUncertainCloseLedger(broker, id, excludingIdentity);
	return true;
}

async function closeRecoverableUncertainSession(
	broker: Broker,
	id: string,
	record: IndexedSession,
	input: Input,
	identity: string,
): Promise<BrokerResponse | undefined> {
	const authority = recoverableUncertainCloseAuthority(broker, id, record, input);
	if (!authority) return undefined;
	const observer = stableProcessExitObserverForIncarnation(record.pid, authority.incarnation);
	const hostState = classifyRecoverableUncertainCloseHost(broker, record, authority, observer);
	if (hostState === "mismatch") return undefined;
	const requestedAuthority = requestedCloseAuthority(input);
	if ("error" in requestedAuthority) return requestedAuthority.error;
	if (requestedAuthority.authority && !sameCloseAuthority(requestedAuthority.authority, record, id))
		return fail("endpoint_stale", "session endpoint is stale");
	await broker.ledger.transition(identity, "effect_started", { intendedSessionId: id, effectMarker: randomUUID() });
	if (hostState === "exited") {
		const closed = await waitForClose(broker, id, record, CLOSE_TIMEOUT_MS, observer, "recover_uncertain");
		if (!closed)
			return fail(
				"terminal_uncertain",
				"The session host had already exited, but its endpoint could not be removed and its terminal close could not be recorded.",
			);
		await settleRecoveredUncertainCloseLedger(broker, id, identity);
		return { ok: true, result: { sessionId: id } };
	}
	let note: string | undefined;
	const sigterm = await signalVerifiedSession(broker, record, id, "SIGTERM", authority);
	if (sigterm === "refused")
		return fail(
			"terminal_uncertain",
			"Session ownership is uncertain and its durable process identity could not be verified for shutdown escalation.",
		);
	if (sigterm === "sent")
		note = "Session ownership was uncertain; sent SIGTERM to the durably identified session process.";
	let closed = await waitForClose(broker, id, record, CLOSE_TIMEOUT_MS, observer, "recover_uncertain");
	if (!closed) {
		const sigkill = await signalVerifiedSession(broker, record, id, "SIGKILL", authority);
		if (sigkill === "refused")
			return fail(
				"terminal_uncertain",
				"Session did not close after SIGTERM and its durable process identity could not be verified for SIGKILL.",
			);
		if (sigkill === "sent")
			note = "Session ownership was uncertain; sent SIGKILL to the durably identified session process.";
		closed = await waitForClose(broker, id, record, CLOSE_TIMEOUT_MS, observer, "recover_uncertain");
	}
	if (!closed)
		return fail(
			"terminal_uncertain",
			"Session did not unregister, remove its endpoint, and exit after bounded shutdown escalation.",
		);
	await settleRecoveredUncertainCloseLedger(broker, id, identity);
	return { ok: true, result: { sessionId: id, ...(note ? { note } : {}) } };
}

function isTransportFailure(error: unknown): error is SdkClientError {
	return (
		error instanceof SdkClientError &&
		(["unavailable", "timeout", "connection_closed", "reconnect_exhausted"].includes(error.code) ||
			isTypedConnectionFailureCode(error.code))
	);
}

function closeEndpoint(endpoint: unknown): { url: string; token: string } | undefined {
	if (typeof endpoint !== "object" || endpoint === null) return undefined;
	const value = endpoint as { url?: unknown; token?: unknown };
	return typeof value.url === "string" && typeof value.token === "string"
		? { url: value.url, token: value.token }
		: undefined;
}

/**
 * Distinct on both wires: neither an older broker nor an older host may interpret release as
 * administrative close. V1 requires the host to atomically stop admission iff all activity,
 * jobs and unresolved output are clear and persist checkpoint and receipts before acknowledging.
 * The broker only observes teardown; it never signals, retires or cleans up the host.
 */
async function releaseIdleHost(
	broker: Broker,
	record: IndexedSession,
	input: Input,
	identity: string,
): Promise<BrokerResponse> {
	const requested = requestedCloseAuthority(input);
	if ("error" in requested) return requested.error;
	const authority = requested.authority;
	if (!authority) return fail("invalid_input", "Idle release requires endpoint authority.");
	const sessionId = record.sessionId;
	const target = { sessionId, ...authority };
	const receipt = { ...target, operationId: identity };
	const refused = (message: string) => fail("close_refused", message, undefined, { ...receipt, outcome: "refused" });
	const uncertain = () =>
		fail("terminal_uncertain", "Idle release could not be confirmed; reconcile before retrying.", undefined, {
			...receipt,
			outcome: "uncertain",
		});
	const check = (current: IndexedSession | undefined): BrokerResponse | undefined => {
		if (
			!current?.live ||
			current.terminal ||
			current.terminalUncertain ||
			current.ephemeral ||
			!current.endpointFileId ||
			!isSessionAuthorityEligible(current) ||
			!sameCloseAuthority(authority, current, sessionId) ||
			!sameCloseStoredProcessIdentity(record, current) ||
			!current.hostIncarnation ||
			current.hostIncarnation !== record.hostIncarnation ||
			observeProcess(current.pid, current.processIncarnation, pid => processIncarnationForBroker(broker, pid)) !==
				"alive"
		)
			return refused("Live durable host identity could not be proven.");
		if (current.activity?.state !== "idle")
			return fail("busy", "Host has not reported idle.", undefined, { ...receipt, outcome: "busy" });
		return undefined;
	};
	const initial = check(record);
	if (initial) return initial;
	let client: SdkClient | undefined;
	let dispatched = false;
	try {
		const first = await broker.handleRequest("session.get_endpoint", target);
		const endpoint = first.ok && closeEndpoint(first.result);
		if (!endpoint) return refused("Session endpoint is unavailable.");
		client = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 2_000, reconnectAttempts: 0 });
		if (!client.supportsIdleRelease) return refused("Host does not support atomic idle release v1.");
		await broker.ledger.transition(identity, "effect_started", {
			intendedSessionId: sessionId,
			effectMarker: randomUUID(),
			// Restart promotes this marker to terminal_uncertain. Preserve the original
			// endpoint now, before dispatch can retire it or a resume can replace it.
			response: uncertain(),
		});
		const second = await broker.handleRequest("session.get_endpoint", target);
		const refreshed = second.ok && closeEndpoint(second.result);
		if (!refreshed || refreshed.url !== endpoint.url || refreshed.token !== endpoint.token)
			return refused("Session endpoint changed before release.");
		await broker.index.refresh();
		const stale = check(broker.index.listSessions().sessions.find(row => row.sessionId === sessionId));
		if (stale) return stale;
		const observer = stableProcessExitObserver(record);
		const response = (await client.control(
			"session.release_idle",
			{
				...receipt,
				hostIncarnation: record.hostIncarnation,
				[BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD]: record.lifecycleRequestId,
			},
			{
				connectedOnly: true,
				onDispatch: () => {
					dispatched = true;
				},
			},
		)) as {
			ok?: boolean;
			result?: { outcome?: string; operationId?: string; endpointIncarnation?: string };
		};
		if (
			response?.ok !== true ||
			response.result?.outcome !== "accepted" ||
			response.result.operationId !== identity ||
			response.result.endpointIncarnation !== authority.endpointIncarnation
		)
			return uncertain();
		if (!(await waitForClose(broker, sessionId, record, CLOSE_TIMEOUT_MS, observer, "observe_only")))
			return uncertain();
		return { ok: true, result: { ...receipt, outcome: "released" } };
	} catch (error) {
		if (error instanceof SdkClientError && !error.transport) {
			if (error.code === "busy")
				return fail("busy", "Host refused idle release.", undefined, { ...receipt, outcome: "busy" });
			if (error.code === "operation_prohibited" || error.code === "unknown_operation")
				return refused("Host rejected idle release.");
		}
		return dispatched ? uncertain() : refused("Could not dispatch idle release.");
	} finally {
		await client?.close().catch(() => undefined);
	}
}

/** Executes broker-owned global lifecycle effects. */
async function executeLifecycleResponse(
	broker: Broker,
	operation: string,
	input: Input,
	identity: string,
	cleanup?: CleanupEvidence,
	onIdleHostExited?: (record: IndexedSession) => void,
	underDeleteClaim = false,
): Promise<BrokerResponse> {
	const requestedSessionId = cleanup && operation === "session.delete" ? cleanup.sessionId : sessionId(input);
	if (requestedSessionId !== undefined && !isCanonicalSessionId(requestedSessionId))
		return fail("invalid_input", "sessionId must be a canonical safe identifier.");
	if (
		operation === "session.delete" &&
		requestedSessionId &&
		broker.ledger.hasUncertainCleanupForSession(requestedSessionId, identity)
	) {
		if (!(await settleAlreadyRecoveredTerminalSession(broker, requestedSessionId, identity)))
			return fail("terminal_uncertain", "Prior cleanup authority for this session is corrupt or incomplete.");
		if (broker.ledger.hasUncertainCleanupForSession(requestedSessionId, identity))
			return fail("terminal_uncertain", "Prior cleanup authority for this session is corrupt or incomplete.");
	}
	const requestedSourceSessionId = text(input.sourceSessionId) ?? text(input.sourceId);
	if (requestedSourceSessionId !== undefined && !isCanonicalSessionId(requestedSourceSessionId))
		return fail("invalid_input", "sourceSessionId must be a canonical safe identifier.");
	if (operation === "session.create" || operation === "session.fork" || operation === "session.resume") {
		if (operation === "session.create" && input.ephemeral === true) {
			const refusal = ephemeralLaunchRefusal(broker);
			if (refusal) return refusal;
		}
		// Creates without managed-worktree admission have no existing session
		// authority to reconcile, so the change-stamp fast path avoids replaying
		// the full index under its lock on every ACP spawn. Managed-worktree creates
		// must serialize with registrations before checking checkout occupancy.
		if (operation === "session.create" && lifecycleWorktreeTarget(input) === undefined)
			await broker.index.refreshIfChanged();
		else await broker.index.refresh();
		if (operation === "session.create") {
			// Creation has no existing session authority to reconcile. Keep the
			// broker's periodic/startup heartbeat checkpoint as the reaping owner,
			// but do not make a new session wait behind an O(hosts) process-table
			// pass on the shared agent directory.
			void broker.heartbeatSessions().catch(error => {
				logger.warn(`sdk broker: deferred create heartbeat checkpoint failed: ${String(error)}`);
			});
		} else {
			await broker.heartbeatSessions();
			// The heartbeat mutates the durable index; resume/fork must re-read its
			// authority before validating the source session below.
			await broker.index.refresh();
		}
		// Time a resume already spent waiting for a holder's endpoint comes out of its startup
		// queue wait, so a launch after the holder let go still ends inside the caller's budget.
		let heldEndpointWaitedMs = 0;
		if (operation === "session.resume") {
			const requestedSessionId = sessionId(input);
			if (
				broker.index
					.listSessions()
					.sessions.some(session => session.sessionId === requestedSessionId && session.ephemeral)
			)
				return fail("ephemeral_unsupported", "Temporary sessions cannot be resumed.");
			let authority: LiveResumeAuthority = requestedSessionId
				? liveResumeAuthority(broker.index.listSessions().sessions, requestedSessionId)
				: { kind: "none" };
			// No endpoint to reuse, and another process holds the session: wait for its endpoint
			// rather than launch a second writer. The admitted pass of a launch re-probes without
			// waiting, so under `enforce` a holder that claimed while the launch was queued refuses
			// it at once; `observe` launches.
			if (
				requestedSessionId &&
				authority.kind !== "ambiguous" &&
				!hasResumableEndpoint(authority, requestedSessionId)
			) {
				const claim = (await foreignSessionClaim(requestedSessionId)) ?? handoverFence(authority);
				if (claim) {
					const readiness = startupAdmittedInputs.has(input)
						? 0
						: requestedReadinessTimeout(input, lifecycleTiming(broker).now());
					if (typeof readiness !== "number") return readiness;
					const waited = await awaitHeldSessionEndpoint(
						broker,
						requestedSessionId,
						claim.holder,
						heldEndpointWaitBudget(broker, input, resumeOwnershipMode(), readiness),
						authority,
					);
					if ("ok" in waited) return waited;
					authority = waited.authority;
					heldEndpointWaitedMs = waited.waitedMs;
				}
			}
			if (authority.kind === "ambiguous")
				return fail("endpoint_stale", "Session authority is ambiguous and cannot be resumed safely.");
			const existing = authority.kind === "live" ? authority.record : undefined;
			if (existing?.live) {
				let configuredHostStorageModule: string | undefined;
				try {
					configuredHostStorageModule = brokerHostSessionStorageModule();
				} catch (error) {
					return fail("invalid_input", error instanceof Error ? error.message : String(error));
				}
				const configuredHostStorageIdentity =
					configuredHostStorageModule === undefined
						? undefined
						: await resolveCurrentHostSessionStorageIdentity(broker.settings.agentDir);
				if (
					!hostSessionStorageBindingsMatch(
						{ module: existing.hostStorageModule, identity: existing.hostStorageIdentity },
						{ module: configuredHostStorageModule, identity: configuredHostStorageIdentity },
					)
				)
					return fail(
						"live_session",
						"Live session host is bound to a different host session storage provider; close or relaunch it before resuming.",
					);
				const initialScope = await validateLiveResumeScope(broker, input, requestedSessionId!, existing);
				if ("ok" in initialScope) return initialScope;
				const initialIncarnation = endpointIncarnation(existing, requestedSessionId!);
				if (!initialIncarnation)
					return fail("live_session", "Session is already live but its endpoint incarnation is unavailable.");
				const endpoint = await broker.handleRequest("session.get_endpoint", {
					sessionId: requestedSessionId,
					endpointGeneration: existing.endpointGeneration,
					endpointIncarnation: initialIncarnation,
				});
				if (!endpoint.ok)
					return fail(
						"live_session",
						"Session is already live but its incarnation-bound endpoint is unavailable.",
					);
				const finalScope = await validateLiveResumeScope(broker, input, requestedSessionId!, existing);
				if ("ok" in finalScope) return finalScope;
				if (!sameResumeSessionIdentity(initialScope, finalScope))
					return fail("endpoint_stale", "Saved session changed while its resume authority was being verified.");
				await broker.index.refresh();
				const finalAuthority = liveResumeAuthority(broker.index.listSessions().sessions, requestedSessionId!);
				if (finalAuthority.kind === "ambiguous")
					return fail("endpoint_stale", "Session authority became ambiguous while it was being verified.");
				const current = finalAuthority.kind === "live" ? finalAuthority.record : undefined;
				if (!current || !sameLiveResumeRecord(existing, current))
					return fail("endpoint_stale", "Live session changed while its resume authority was being verified.");
				if (current.endpointMtimeMs === undefined)
					return fail("endpoint_stale", "Live session endpoint authority is incomplete.");
				const finalIncarnation = endpointIncarnation(current, requestedSessionId!);
				if (!finalIncarnation) return fail("endpoint_stale", "Live session endpoint incarnation is unavailable.");
				return {
					ok: true,
					result: {
						sessionId: requestedSessionId,
						cwd: finalScope.cwd,
						endpointGeneration: current.endpointGeneration,
						endpointIncarnation: finalIncarnation,
						pid: current.pid,
						endpointMtimeMs: current.endpointMtimeMs,
						endpoint: endpoint.result,
						reused: true,
					},
				};
			}
			if (requestedSessionId) {
				const retainedRefusal = await retainedHostStorageBindingRefusal(broker, requestedSessionId, "resume");
				if (retainedRefusal) return retainedRefusal;
			}
		}
		const timing = lifecycleTiming(broker);
		const admissionGranted = startupAdmittedInputs.has(input);
		if (!admissionGranted) {
			const startupReceivedAt = timing.now();
			const callerSuppliedDeadlines = deadlineFieldsPresent(input);
			const requestedReadinessTimeoutMs = requestedReadinessTimeout(input, timing.now());
			if (typeof requestedReadinessTimeoutMs !== "number") return requestedReadinessTimeoutMs;
			const queueWaitMs = Math.max(0, startupQueueWaitMs(requestedReadinessTimeoutMs) - heldEndpointWaitedMs);
			const launch = await launchInput(broker, operation, input);
			if ("ok" in launch) return launch;
			if (launch.worktreePlan && deadlineFieldsPresent(input)) {
				return fail(
					"invalid_input",
					"Lifecycle worktree launches cannot carry a caller-supplied child deadline tuple.",
				);
			}
			const admitted = await broker.runStartup(queueWaitMs, timing, async admittedAt => {
				let admittedInput: Input;
				if (launch.worktreePlan) admittedInput = { ...input, admittedAt, requestedReadinessTimeoutMs };
				else if (callerSuppliedDeadlines) admittedInput = { ...input };
				else admittedInput = { ...input, ...deriveLifecycleDeadlines(admittedAt, requestedReadinessTimeoutMs) };
				startupAdmittedInputs.add(admittedInput);
				if (!launch.worktreePlan && !callerSuppliedDeadlines)
					startupBrokerDerivedAdmissions.set(admittedInput, {
						admittedAt,
						preSpawnDeadlineAt: Math.min(
							admittedAt + DEFAULT_BROKER_PRESPAWN_PREPARATION_TIMEOUT_MS,
							startupReceivedAt + queueWaitMs,
						),
					});
				startupLaunchInputs.set(admittedInput, launch);
				try {
					return await executeLifecycleResponse(broker, operation, admittedInput, identity, cleanup);
				} finally {
					startupLaunchInputs.delete(admittedInput);
					startupBrokerDerivedAdmissions.delete(admittedInput);
					startupAdmittedInputs.delete(admittedInput);
				}
			});
			if (admitted.status === "completed") return admitted.value;
			if (admitted.status === "admission_refused")
				return fail(
					"startup_admission_refused",
					"SDK host startup was refused because the broker no longer owns the session root.",
				);
			const failure = normalizeSdkStartupFailure("startup", admitted.reason);
			return fail("startup_admission_timeout", failure.message);
		}

		const launch = startupLaunchInputs.get(input) ?? (await launchInput(broker, operation, input));
		if ("ok" in launch) return launch;
		let hostSessionStorageModule: string | undefined;
		if (launch.ephemeral !== true) {
			try {
				hostSessionStorageModule = brokerHostSessionStorageModule();
			} catch (error) {
				return fail("invalid_input", error instanceof Error ? error.message : String(error));
			}
			if (hostSessionStorageModule !== undefined && sdkSessionCommandOverride() !== undefined)
				return fail("invalid_input", HOST_STORAGE_HOST_OVERRIDE_REFUSAL);
		}
		if (launch.worktreePlan && deadlineFieldsPresent(input) && input.admittedAt === undefined) {
			return fail(
				"invalid_input",
				"Lifecycle worktree launches cannot carry a caller-supplied child deadline tuple.",
			);
		}

		let childDeadlines: LifecycleDeadlines | undefined;
		let lifecycleDeadline: number;
		let readinessDeadline: number;
		let terminationStartDeadline: number;
		let outerCleanupDeadlineAt: number | undefined;
		const brokerAdmission = startupBrokerDerivedAdmissions.get(input);
		const preSpawnDeadlineAt = brokerAdmission?.preSpawnDeadlineAt;
		if (launch.worktreePlan) {
			const prepTimeouts = readPreparationTimeouts(input);
			if (!prepTimeouts.ok) return fail("invalid_input", PREPARATION_TIMEOUT_INVALID_MESSAGE);
			const admittedAt =
				typeof input.admittedAt === "number" && Number.isSafeInteger(input.admittedAt)
					? input.admittedAt
					: timing.now();
			const requestedReadinessTimeoutMs =
				typeof input.requestedReadinessTimeoutMs === "number" &&
				isValidReadinessTimeoutMs(input.requestedReadinessTimeoutMs)
					? input.requestedReadinessTimeoutMs
					: readinessTimeout(input);
			if (typeof requestedReadinessTimeoutMs !== "number") return requestedReadinessTimeoutMs;
			const outer = deriveLifecycleOuterDeadlines({
				admittedAt,
				worktreePrepTimeoutMs: prepTimeouts.worktreePrepTimeoutMs,
				dependencyPrepTimeoutMs: prepTimeouts.dependencyPrepTimeoutMs,
				requestedReadinessTimeoutMs,
			});
			outerCleanupDeadlineAt = outer.lifecycleCleanupDeadlineAt;
			lifecycleDeadline = outer.lifecycleCleanupDeadlineAt;
			readinessDeadline = outer.lifecycleCleanupDeadlineAt;
			terminationStartDeadline = outer.lifecycleCleanupDeadlineAt;
		} else {
			const deadlines = lifecycleDeadlines(input, input.receivedAt as number);
			if ("ok" in deadlines) return deadlines;
			childDeadlines = deadlines;
			lifecycleDeadline = deadlines.lifecycleCleanupDeadlineAt;
			readinessDeadline = deadlines.semanticReadyDeadlineAt;
			terminationStartDeadline = deadlines.terminationStartDeadlineAt;
			if (preSpawnDeadlineAt !== undefined) {
				outerCleanupDeadlineAt = preSpawnDeadlineAt + deadlines.requestedReadinessTimeoutMs;
				lifecycleDeadline = outerCleanupDeadlineAt;
			}
		}

		if (!hasProcessIncarnationAuthority())
			return fail(
				"incarnation_unavailable",
				"OS process incarnation authority is unavailable; refusing to spawn a lifecycle session.",
			);
		let worktreeReservation: LaunchWorktreeReservation | undefined;
		if (launch.worktreePlan) {
			const occupant = worktreeOccupant(broker.index.listSessions().sessions, launch.worktreePlan.worktreePath);
			if (occupant && occupant !== launch.id)
				return fail(
					"worktree_in_use",
					`The requested worktree is already held by session ${occupant}. Choose another worktree name or stop that session.`,
				);
			try {
				worktreeReservation =
					(await reserveLaunchWorktree(broker.settings.agentDir, launch.worktreePlan.worktreePath)) ?? undefined;
			} catch (error) {
				return fail(
					"spawn_failed",
					`Unable to reserve lifecycle worktree: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (!worktreeReservation)
				return fail(
					"worktree_in_use",
					"The requested worktree is already held by another launch. Choose another worktree name or stop that session.",
				);
		}
		let hostStorageProbeCleanup: (() => void) | undefined;
		try {
			const effectMarker = randomUUID();
			const plannedWorktreeIntent = worktreeIntent(launch.worktreePlan);
			const effectIntent: LifecycleEffectIntentWithDeadline = {
				sessionId: launch.id,
				stateRoot: launch.root,
				childOwnershipEstablished: false,
				lifecycleCleanupDeadlineAt:
					outerCleanupDeadlineAt ?? (childDeadlines as LifecycleDeadlines).lifecycleCleanupDeadlineAt,
				...(brokerAdmission
					? { admissionCleanupDeadlineAt: (childDeadlines as LifecycleDeadlines).lifecycleCleanupDeadlineAt }
					: {}),
				...(plannedWorktreeIntent ? { worktree: plannedWorktreeIntent } : {}),
			};

			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: launch.id,
				effectMarker,
				effectIntent,
			});
			if (!hasProcessIncarnationAuthority())
				return fail(
					"incarnation_unavailable",
					"OS process incarnation authority is unavailable; refusing to prepare a lifecycle worktree.",
				);
			let worktreeReceipt: SessionLifecycleWorktreeReceipt | undefined;
			try {
				if (launch.worktreePlan) {
					const prepTimeouts = readPreparationTimeouts(input);
					if (!prepTimeouts.ok) return fail("invalid_input", PREPARATION_TIMEOUT_INVALID_MESSAGE);
					const admittedAt =
						typeof input.admittedAt === "number" && Number.isSafeInteger(input.admittedAt)
							? input.admittedAt
							: timing.now();
					const requestedReadinessTimeoutMs =
						typeof input.requestedReadinessTimeoutMs === "number" &&
						isValidReadinessTimeoutMs(input.requestedReadinessTimeoutMs)
							? input.requestedReadinessTimeoutMs
							: readinessTimeout(input);
					if (typeof requestedReadinessTimeoutMs !== "number") return requestedReadinessTimeoutMs;
					const outer = deriveLifecycleOuterDeadlines({
						admittedAt,
						worktreePrepTimeoutMs: prepTimeouts.worktreePrepTimeoutMs,
						dependencyPrepTimeoutMs: prepTimeouts.dependencyPrepTimeoutMs,
						requestedReadinessTimeoutMs,
					});
					const controller = new AbortController();
					const worktreeStartedAt = timing.now();
					const worktreeWatch = abortWhenDue(controller, outer.worktreePreparationDeadlineAt, () => timing.now());
					try {
						worktreeReceipt = await preparePlannedWorktree(launch.worktreePlan, {
							signal: controller.signal,
							deadlineAt: outer.worktreePreparationDeadlineAt,
							now: () => timing.now(),
						});
					} finally {
						clearInterval(worktreeWatch);
					}
					const worktreeDoneAt = timing.now();
					const worktreePreparationMs = Math.max(0, worktreeDoneAt - worktreeStartedAt);
					await broker.ledger.transition(identity, "effect_started", {
						durableEffects: durableWorktreeEffects(worktreeReceipt, { worktreePreparationMs }),
					});
					const remainingDepBudget = Math.min(
						prepTimeouts.dependencyPrepTimeoutMs,
						Math.max(0, outer.lifecycleCleanupDeadlineAt - worktreeDoneAt - requestedReadinessTimeoutMs),
					);
					const dependencyDeadlineAt = worktreeDoneAt + remainingDepBudget;
					if (timing.now() >= dependencyDeadlineAt) throw new DependencyPreparationTimeoutError();
					const depWatch = abortWhenDue(controller, dependencyDeadlineAt, () => timing.now());
					const depHook = ensureReusableNodeModulesForTest;
					const dependencyStartedAt = timing.now();
					try {
						if (depHook) {
							await depHook(launch.worktreePlan.repoRoot, launch.worktreePlan.worktreePath, {
								signal: controller.signal,
								deadlineAt: dependencyDeadlineAt,
							});
						} else {
							await ensureReusableNodeModulesCancellable(
								launch.worktreePlan.repoRoot,
								launch.worktreePlan.worktreePath,
								{
									signal: controller.signal,
									deadlineAt: dependencyDeadlineAt,
									now: () => timing.now(),
								},
							);
						}
					} finally {
						clearInterval(depWatch);
					}
					const dependencyPreparationMs = Math.max(0, timing.now() - dependencyStartedAt);
					await broker.ledger.transition(identity, "effect_started", {
						durableEffects: durableWorktreeEffects(worktreeReceipt, {
							worktreePreparationMs,
							dependencyPreparationMs,
							spawnAuthorizedAtOffsetMs: Math.max(0, timing.now() - admittedAt),
						}),
					});
					const prepSucceededAt = timing.now();
					childDeadlines = deriveLifecycleDeadlines(prepSucceededAt, requestedReadinessTimeoutMs);
					readinessDeadline = childDeadlines.semanticReadyDeadlineAt;
					terminationStartDeadline = childDeadlines.terminationStartDeadlineAt;
					lifecycleDeadline = childDeadlines.lifecycleCleanupDeadlineAt;
				}
				await retireExitedLifecycleMarkerPair(launch.root, launch.id);
				await reapDeadLifecycleMarkers(launch.root);
			} catch (error) {
				if (launch.worktreePlan && worktreeReceipt?.created && !worktreeReceipt.reused) {
					removeOwnedLaunchWorktree(launch.worktreePlan, worktreeReceipt);
				}
				return mapPreparationFailure(error);
			}
			if (preSpawnDeadlineAt !== undefined && brokerAdmission !== undefined) {
				const prepFinishedAt = timing.now();
				if (prepFinishedAt >= preSpawnDeadlineAt)
					return fail(
						"readiness_timeout",
						`Broker pre-spawn preparation exceeded its ${Math.max(0, preSpawnDeadlineAt - brokerAdmission.admittedAt)} ms allowance after ${Math.max(0, prepFinishedAt - brokerAdmission.admittedAt)} ms.`,
					);
				// Only broker-derived tuples restart here; exact caller deadlines remain unchanged.
				childDeadlines = deriveLifecycleDeadlines(
					prepFinishedAt,
					(childDeadlines as LifecycleDeadlines).requestedReadinessTimeoutMs,
				);
				readinessDeadline = childDeadlines.semanticReadyDeadlineAt;
				terminationStartDeadline = childDeadlines.terminationStartDeadlineAt;
				lifecycleDeadline = childDeadlines.lifecycleCleanupDeadlineAt;
			} else if (!launch.worktreePlan && timing.now() >= readinessDeadline)
				return fail(
					"readiness_timeout",
					"Lifecycle preparation exhausted the semantic readiness deadline before spawning.",
				);
			if (launch.worktreePlan && !childDeadlines)
				return fail(
					worktreeReceipt ? "dependency_preparation_timeout" : "worktree_preparation_timeout",
					worktreeReceipt
						? "Dependency preparation exceeded its deadline before the session host was spawned."
						: "Worktree preparation exceeded its deadline before the session host was spawned.",
				);
			if (!hasProcessIncarnationAuthority())
				return fail(
					"incarnation_unavailable",
					"OS process incarnation authority is unavailable; refusing to spawn a lifecycle session.",
				);
			const deadlines = childDeadlines as LifecycleDeadlines;

			// Prove the host's configured store resolves to the broker's store before the host
			// can write a transcript anywhere. A host-storage factory reads its backend from the
			// process environment, and the host's project `.env` can differ from the broker's
			// environment; a same-path module replacement can split generations the same way.
			let hostStorageProbeToken: string | undefined;
			if (hostSessionStorageModule !== undefined && operation !== "session.fork") {
				const token = randomUUID();
				hostStorageProbeToken = token;
				const loading = loadHostSessionStorage(undefined, { failOnRejected: true });
				if (loading) {
					try {
						const storage = await loading;
						ensureHostSessionStorageIdentity(storage, broker.settings.agentDir);
						const probePath = hostStorageProbePath(broker.settings.agentDir, launch.id, token);
						storage.writeTextSync(probePath, token);
						hostStorageProbeCleanup = () => {
							try {
								storage.unlinkSync(probePath);
							} catch {
								// Best-effort cleanup; the probe is outside transcript paths.
							}
						};
					} catch {
						// The broker cannot use its store either. Keep the unproven token so a real
						// host refuses to open any session while a test stand-in still receives the
						// launch environment it observes.
					}
				}
			}

			const coordinatorSidecarTarget =
				typeof launch.coordinatorStateDir === "string" && typeof launch.coordinatorSidecarKeyId === "string"
					? {
							coordinatorStateDir: launch.coordinatorStateDir,
							coordinatorSidecarKeyId: launch.coordinatorSidecarKeyId,
						}
					: {};
			const request: SessionLifecycleLaunchRequest = {
				operation,
				sessionId: launch.id,
				cwd: launch.cwd,
				stateRoot: launch.root,
				effectMarker,
				receivedAt: deadlines.receivedAt,
				requestedReadinessTimeoutMs: deadlines.requestedReadinessTimeoutMs,
				semanticReadyDeadlineAt: deadlines.semanticReadyDeadlineAt,
				terminationStartDeadlineAt: deadlines.terminationStartDeadlineAt,
				lifecycleCleanupDeadlineAt: deadlines.lifecycleCleanupDeadlineAt,
				...(launch.ephemeral === true ? { ephemeral: true } : {}),
				...(launch.sourceSessionId ? { sourceSessionId: launch.sourceSessionId } : {}),
				...(launch.sourceSessionPath ? { sourceSessionPath: launch.sourceSessionPath } : {}),
				...(launch.sourceSessionIdentity ? { sourceSessionIdentity: launch.sourceSessionIdentity } : {}),
				...(launch.sourceEntryId !== undefined ? { sourceEntryId: launch.sourceEntryId } : {}),
				...(launch.sourceCwd ? { sourceCwd: launch.sourceCwd } : {}),
				...(launch.sessionPath ? { sessionPath: launch.sessionPath } : {}),
				...(launch.sessionIdentity ? { sessionIdentity: launch.sessionIdentity } : {}),
				...(launch.modelPreset ? { modelPreset: launch.modelPreset } : {}),
				...(hostSessionStorageModule ? { hostSessionStorageModule } : {}),
				...(hostStorageProbeToken ? { hostStorageProbeToken } : {}),
				...(launch.modelId ? { modelId: launch.modelId } : {}),
				...(launch.mcpServers ? { mcpServers: launch.mcpServers } : {}),
				...(launch.worktree ? { worktree: launch.worktree } : {}),
				...(launch.readiness ? { readiness: launch.readiness } : {}),
				...(launch.parentSurface ? { parentSurface: launch.parentSurface } : {}),
				...coordinatorSidecarTarget,
				...(launch.coordinatorSessionId ? { coordinatorSessionId: launch.coordinatorSessionId } : {}),
				...(launch.coordinatorSessionBranch ? { coordinatorSessionBranch: launch.coordinatorSessionBranch } : {}),
			};
			let child: ChildProcess | undefined;
			let childStderr: ChildStderrCapture | undefined;
			let spawnedAuthority: EffectMarker | undefined;
			let childSpawned = false;
			const knownSecrets = lifecycleLaunchKnownSecrets(launch);
			const childStderrSink = openChildStderrSink(broker.settings.agentDir);
			// Runs once every diagnostic that reads the stderr tail has been composed.
			const cleanupChildStderr = async (): Promise<void> => {
				if (childStderr) await childStderr.cleanup();
				else await abortChildStderrSink(childStderrSink);
			};
			try {
				const authorizedSpawn = broker.runSynchronousEffectWithFreshPublicationAuthority(() => {
					const cmd = command(broker, launch.ephemeral === true);
					validateLifecycleExecutable(cmd.file);
					// hiddenConsole suppresses the console windows on Windows: the host owns
					// a real hidden console (CREATE_NEW_CONSOLE + SW_HIDE) that its shell
					// children and their console descendants inherit, whereas a detached host
					// has none and allocates a visible one. The native Windows spawn runs
					// outside Bun's kill-on-close job, so the host still survives a broker
					// crash or restart.
					return spawnDetachedChild(cmd.file, cmd.args, {
						cwd: launch.cwd,
						hiddenConsole: true,
						// The detached drainer owns the read side, so the host's stderr remains
						// usable after this broker exits while the artifact stays bounded.
						stdio: ["ignore", "ignore", childStderrSink?.drainer.stdin ?? "ignore"],
						env: {
							// Master capability is process-local to direct Bash children and must
							// never cross a broker lifecycle launch boundary. Per-session env
							// (#6735) is layered here, below the broker-issued GJC_* keys.
							...lifecycleSessionHostBaseEnv(sessionHostInheritedEnv(broker, cmd), launch),
							GJC_AGENT_DIR: broker.settings.agentDir,
							GJC_CODING_AGENT_DIR: broker.settings.agentDir,
							GJC_SESSION_ID: launch.id,
							GJC_STATE_ROOT: launch.root,
							GJC_LIFECYCLE_REQUEST_ID: effectMarker,
							GJC_SDK_LIFECYCLE_REQUEST: JSON.stringify(request),
							// Coordinator-correlation env scoped to this designated launch only (#2549).
							// The runtime sidecar reads these to write terminal state to the
							// coordinator-shared file instead of an unread session-local fallback.
							// The broker computes the file path from coordinatorStateDir + launch.id
							// because the session ID is generated at spawn time.
							...(launch.coordinatorStateDir
								? {
										[GJC_COORDINATOR_SESSION_STATE_FILE_ENV]: path.join(
											launch.coordinatorStateDir,
											"session-states",
											`${launch.id}.json`,
										),
									}
								: {}),
							...(launch.coordinatorSessionId
								? { [GJC_COORDINATOR_SESSION_ID_ENV]: launch.coordinatorSessionId }
								: {}),
							...(launch.coordinatorSessionBranch
								? { [GJC_COORDINATOR_SESSION_BRANCH_ENV]: launch.coordinatorSessionBranch }
								: {}),
							...(launch.coordinatorSidecarSigningKey
								? {
										[GJC_COORDINATOR_SIDECAR_SIGNATURE_REQUIRED_ENV]: "true",
										[GJC_COORDINATOR_SIDECAR_SIGNING_KEY_ENV]: launch.coordinatorSidecarSigningKey,
										[GJC_COORDINATOR_SIDECAR_KEY_ID_ENV]: launch.coordinatorSidecarKeyId,
									}
								: {}),
						},
					});
				});
				if (!authorizedSpawn.authorized) {
					await cleanupChildStderr();
					return fail(
						"startup_admission_refused",
						"SDK host startup was refused because the broker no longer owns the session root.",
					);
				}
				const spawned = authorizedSpawn.value;
				child = spawned;
				childStderr = captureChildStderr(spawned, childStderrSink);
				closeChildStderrSink(childStderrSink);
				await waitForChildSpawn(spawned);
				childSpawned = true;
				const pid = spawned.pid;
				if (!pid) throw new Error("spawned session has no pid");
				const incarnation = processIncarnationForBroker(broker, pid);
				if (!incarnation) throw new Error("spawned session has no readable OS incarnation");
				spawnedAuthority = { pid, effectMarker, incarnation };
				await broker.ledger.transition(identity, "effect_started", {
					effectIntent: { ...effectIntent, childOwnershipEstablished: true },
				});
				await writeEffectMarker(launch.root, launch.id, spawnedAuthority);
				spawned.unref();
			} catch (error) {
				closeChildStderrSink(childStderrSink);
				const terminated =
					child && childSpawned
						? await terminateSpawnedChild(
								child,
								broker,
								launch.id,
								launch.root,
								lifecycleDeadline,
								terminationStartDeadline,
								spawnedAuthority,
								timing,
								launch.ephemeral === true,
							)
						: true;

				const response = terminated
					? fail(
							error instanceof EphemeralHostUnsupportedError ? error.code : "spawn_failed",
							lifecycleFailureMessage(
								`Unable to spawn session: ${sanitizeSdkStartupMessage(error, knownSecrets)}`,
								child,
							),
						)
					: fail(
							"terminal_uncertain",
							lifecycleFailureMessage(
								`Unable to establish spawned-session ownership and could not prove the child dead: ${sanitizeSdkStartupMessage(error, knownSecrets)}`,
								child,
							),
						);
				await cleanupChildStderr();
				return response;
			}
			try {
				if (!child || !spawnedAuthority) {
					return fail("spawn_failed", "Unable to retain the spawned session process identity.");
				}
				await broker.ledger.transition(identity, "awaiting_ready", { intendedSessionId: launch.id, effectMarker });
				const readiness = await waitForReady(
					broker,
					launch.id,
					launch.root,
					readinessDeadline,
					spawnedAuthority,
					timing,
					child,
					launch.readiness === "deferred" ? SESSION_PREPARED_EVENT : "session_ready",
				);

				if (readiness.kind !== "ready") {
					if (readiness.kind !== "timeout") await settleChildExitObservation(child, childStderr);
					if (readiness.kind !== "timeout") await childStderr?.flush();
					const statusAtFailure = childLifecycleStatus(broker, child, spawnedAuthority, childStderr);
					const diagnostic =
						readiness.kind === "startup_failed"
							? lifecycleChildDiagnostic(
									readiness.failure.phase,
									"startup completion",
									statusAtFailure,
									childStderr,
									readiness.failure.message,
									knownSecrets,
								)
							: readiness.kind === "timeout"
								? lifecycleChildDiagnostic(
										readiness.stage,
										readiness.waitingFor,
										statusAtFailure,
										childStderr,
										undefined,
										knownSecrets,
									)
								: readiness.kind === "ready_probe_failed"
									? lifecycleChildDiagnostic(
											"readiness",
											"session_ready",
											statusAtFailure,
											childStderr,
											undefined,
											knownSecrets,
										)
									: readiness.kind === "child_exited"
										? lifecycleChildDiagnostic(
												"readiness",
												"session_ready",
												statusAtFailure,
												childStderr,
												undefined,
												knownSecrets,
											)
										: undefined;
					const terminated = await terminateSpawnedChild(
						child,
						broker,
						launch.id,
						launch.root,
						lifecycleDeadline,
						terminationStartDeadline,
						spawnedAuthority,
						timing,
						launch.ephemeral === true,
					);

					if (!terminated)
						return readiness.kind === "ready_probe_failed"
							? fail(
									"endpoint_unreadable",
									`Session ${launch.id} exited, and its readiness could not be determined: ${describeReadyProbeFailure(readiness.probe)}; cleanup could not be proven. ${diagnostic ?? "stage=readiness waiting_for=session_ready child=uncertain exit=not_observed signal=not_observed stderr=none"}`,
								)
							: fail(
									"terminal_uncertain",
									`Session ${launch.id} did not become ready and its spawned process could not be verified dead. ${diagnostic ?? "stage=readiness waiting_for=session_ready child=uncertain exit=not_observed signal=not_observed stderr=none"}`,
								);
					if (
						readiness.kind === "startup_failed" &&
						launch.worktreePlan &&
						worktreeReceipt?.created &&
						!worktreeReceipt.reused &&
						!removeOwnedLaunchWorktree(launch.worktreePlan, worktreeReceipt)
					)
						logger.warn(
							`sdk broker: failed to roll back lifecycle worktree after child startup refusal: ${launch.worktreePlan.worktreePath}`,
						);
					if (readiness.kind === "startup_failed" && readiness.failure.code === SDK_STARTUP_SESSION_HELD_CODE)
						return { ok: false, error: hostHeldRefusalError(launch.id, readiness.failure) };
					return readiness.kind === "startup_failed"
						? fail(
								readiness.failure.code ?? "spawn_failed",
								// The child-side normalizer only knows process-scoped secrets; launch-scoped
								// ones (sidecar key, MCP headers) must be redacted here before the message
								// leaves the broker.
								`${sanitizeSdkStartupMessage(readiness.failure.message, knownSecrets)} ${diagnostic ?? "stage=startup waiting_for=startup completion child=uncertain exit=not_observed signal=not_observed stderr=none"}`,
								undefined,
								// Only a model-profile failure carries details here; a held one returned above.
								readiness.failure.details as unknown as Record<string, unknown> | undefined,
							)
						: readiness.kind === "ready_then_exited"
							? readyThenExitedResponse(launch.id, child)
							: readiness.kind === "ready_probe_failed"
								? fail(
										"endpoint_unreadable",
										`Session ${launch.id} exited, and its readiness could not be determined: ${describeReadyProbeFailure(readiness.probe)} ${diagnostic}.`,
									)
								: readiness.kind === "child_exited"
									? fail(
											"spawn_failed",
											`Session ${launch.id} exited before registering readiness. ${diagnostic}.`,
										)
									: fail(
											"readiness_timeout",
											`Session ${launch.id} did not register an endpoint before the readiness timeout. ${diagnostic}.`,
										);
				}
				await reconcileReadyScope(broker, launch.id, launch.cwd, launch.root, spawnedAuthority);
				const verified = await currentReadyAuthority(broker, launch.id, launch.root, spawnedAuthority);
				if (!verified || !sameReadyAuthority(readiness.authority, verified)) {
					const exited =
						child.exitCode !== null ||
						observeProcess(spawnedAuthority.pid, spawnedAuthority.incarnation, value =>
							processIncarnationForBroker(broker, value),
						) === "exited";
					const terminated = await terminateSpawnedChild(
						child,
						broker,
						launch.id,
						launch.root,
						lifecycleDeadline,
						terminationStartDeadline,
						spawnedAuthority,
						timing,
						launch.ephemeral === true,
					);
					if (exited && readyThenExitToleranceEnabled())
						return terminated
							? readyThenExitedResponse(launch.id, child)
							: fail(
									"terminal_uncertain",
									`Session ${launch.id} ${READY_THEN_EXIT_MESSAGE} and cleanup could not be proven.`,
								);
					return terminated
						? fail("endpoint_stale", "Session endpoint changed while lifecycle readiness was being verified.")
						: fail(
								"terminal_uncertain",
								"Session readiness authority changed and its spawned process could not be verified dead.",
							);
				}
				if (!spawnedAuthority) {
					return fail("endpoint_stale", "Session endpoint authority is unavailable.");
				}
				const replayIncarnation = endpointIncarnation(
					{
						endpointGeneration: verified.endpointGeneration,
						endpointMtimeMs: verified.endpointMtimeMs,
						pid: spawnedAuthority.pid,
						...(verified.endpointFileId === undefined ? {} : { endpointFileId: verified.endpointFileId }),
					},
					launch.id,
				);
				if (!replayIncarnation) {
					return fail("endpoint_stale", "Session endpoint incarnation is unavailable.");
				}
				return {
					ok: true,
					result: {
						sessionId: launch.id,
						cwd: launch.cwd,
						endpointGeneration: verified.endpointGeneration,
						endpointIncarnation: replayIncarnation,
						pid: verified.endpoint.pid,
						endpointMtimeMs: verified.endpointMtimeMs,
						endpoint: verified.endpoint,
						// Public, ledger-replayable evidence of the bootstrap authority that
						// reached this runtime. The private key never enters the response.
						...(launch.coordinatorSidecarKeyId
							? { coordinatorSidecarKeyId: launch.coordinatorSidecarKeyId }
							: {}),
						...(launch.readiness === "deferred" ? { readiness: "prepared" as const } : {}),
						...(worktreeReceipt ? { worktree: worktreeReceipt } : {}),
					},
				};
			} catch (error) {
				let terminated = false;
				if (child && childSpawned) {
					try {
						terminated = await terminateSpawnedChild(
							child,
							broker,
							launch.id,
							launch.root,
							lifecycleDeadline,
							terminationStartDeadline,
							spawnedAuthority,
							timing,
							launch.ephemeral === true,
						);
					} catch {
						terminated = false;
					}
				}
				return terminated
					? fail(
							"spawn_failed",
							`Unable to complete lifecycle startup: ${error instanceof Error ? error.message : String(error)}`,
						)
					: fail(
							"terminal_uncertain",
							`Unable to complete lifecycle startup and could not prove the child dead: ${error instanceof Error ? error.message : String(error)}`,
						);
			} finally {
				await cleanupChildStderr();
			}
		} finally {
			if (worktreeReservation) {
				try {
					await worktreeReservation.release();
				} catch (error) {
					logger.warn(`sdk broker: failed to release lifecycle worktree reservation: ${String(error)}`);
				}
			}
			hostStorageProbeCleanup?.();
		}
	}

	const id = cleanup && operation === "session.delete" ? cleanup.sessionId : sessionId(input);
	if (!id) return fail("invalid_input", "sessionId is required.");
	if (!isCanonicalSessionId(id)) return fail("invalid_input", "sessionId must be a canonical safe identifier.");
	if (operation === "session.close" && input.ifIdle === true && input.forceRetireStale === true)
		return fail("invalid_input", "Idle-fenced close cannot force stale retirement.");
	if (operation === "session.close" && input.forceRetireStale === true)
		return await executeStaleSessionRetirement(broker, input);
	await broker.index.refresh();
	let record = broker.index.listSessions().sessions.find(session => session.sessionId === id);
	if (operation === "session.release_idle")
		return record ? releaseIdleHost(broker, record, input, identity) : fail("not_found", "session is not indexed");
	if (operation === "session.close") {
		if (input.ifIdle !== undefined && typeof input.ifIdle !== "boolean")
			return fail("invalid_input", "ifIdle must be a boolean.");
		if (input.ifIdle === true && (input.forceRetireStale === true || input.forceReleaseStaleWorktree === true))
			return fail("invalid_input", "Idle-fenced close cannot force stale retirement.");
		if (!record) return fail("not_found", "session is not indexed");
		if (record.terminal && record.terminalUncertainRecovered === true) {
			const requestedAuthority = requestedCloseAuthority(input);
			if ("error" in requestedAuthority) return requestedAuthority.error;
			if (requestedAuthority.authority && !sameCloseAuthority(requestedAuthority.authority, record, id))
				return fail("endpoint_stale", "session endpoint is stale");
			if (await settleAlreadyRecoveredTerminalSession(broker, id, identity))
				return { ok: true, result: { sessionId: id } };
			return fail("endpoint_stale", "session endpoint is stale");
		}
		// A forced stop of a session whose endpoint is already stale (its coordinator
		// service went away mid-run) cannot reach the runtime to prove teardown. The
		// caller has explicitly requested force, so when the endpoint proves stale
		// below and the owning process is no longer observably alive, record a
		// terminal-uncertain claim before surfacing endpoint_stale — otherwise the
		// row keeps holding its worktree forever, since an OS probe of a reused pid
		// returns `uncertain` and never `exited` (#5581).
		const forceReleaseStaleWorktree = input.forceReleaseStaleWorktree === true;
		if (record.terminalUncertain) {
			const recovered = await closeRecoverableUncertainSession(broker, id, record, input, identity);
			if (recovered) return recovered;
			return fail("terminal_uncertain", "Session ownership is uncertain and cannot be closed safely.");
		}
		if (!isSessionAuthorityEligible(record))
			return fail("endpoint_stale", "Session authority is ambiguous and cannot be closed safely.");
		if (!record.live && !record.terminal) {
			await broker.heartbeatSessions();
			await broker.index.refresh();
			record = broker.index.listSessions().sessions.find(session => session.sessionId === id);
			if (!record) return fail("not_found", "session is not indexed");
			if (record.terminalUncertain) {
				const recovered = await closeRecoverableUncertainSession(broker, id, record, input, identity);
				if (recovered) return recovered;
				return fail("terminal_uncertain", "Session ownership is uncertain and cannot be closed safely.");
			}
			if (!isSessionAuthorityEligible(record))
				return fail("endpoint_stale", "Session authority is ambiguous and cannot be closed safely.");
		}
		const requestedAuthority = requestedCloseAuthority(input);
		if ("error" in requestedAuthority) return requestedAuthority.error;
		if (requestedAuthority.authority && !sameCloseAuthority(requestedAuthority.authority, record, id))
			return fail("endpoint_stale", "session endpoint is stale");
		await broker.ledger.transition(identity, "effect_started", { intendedSessionId: id, effectMarker: randomUUID() });
		const signalIncarnation = effectiveCloseIncarnation(record);
		const signalAuthority: EffectMarker | undefined =
			typeof record.lifecycleRequestId === "string" &&
			record.lifecycleRequestId.length > 0 &&
			signalIncarnation !== undefined
				? { pid: record.pid, effectMarker: record.lifecycleRequestId, incarnation: signalIncarnation }
				: undefined;
		let processExitObserver = stableProcessExitObserver(record);

		let usedSignalFallback = false;
		// Set immediately before the endpoint `session.close` dispatch: a refusal raised while this is
		// still false provably sent nothing, so its public outcome is definite (#8207).
		let closeDispatched = false;
		let note: string | undefined;
		let endpointResult = await broker.handleRequest("session.get_endpoint", {
			sessionId: id,
			endpointGeneration: record.endpointGeneration,
		});
		if (!endpointResult.ok && endpointResult.error.code === "endpoint_stale" && !requestedAuthority.authority) {
			await broker.index.refresh();
			await broker.heartbeatSessions();
			const refreshed = broker.index.listSessions().sessions.find(session => session.sessionId === id);
			if (refreshed && sameCloseProcessIdentity(record, refreshed)) {
				record = refreshed;
				endpointResult = await broker.handleRequest("session.get_endpoint", {
					sessionId: id,
					endpointGeneration: record.endpointGeneration,
				});
			}
		}
		if (!endpointResult.ok) {
			if (endpointResult.error.code === "endpoint_stale") {
				// `record` matched the requested close authority above, so it is the exact
				// stale identity the forced stop targeted — never a live successor, which
				// would have failed that authority check. Release its worktree bound to
				// that identity so a rotated successor is left untouched (#5581).
				// Best-effort: the endpoint_stale outcome is already proven and must be
				// returned. A release failure (index/broker write error) must not mask it;
				// the stale-endpoint recovery paths retry the release later.
				if (forceReleaseStaleWorktree) {
					try {
						await releaseForcedStaleWorktree(broker, id, record);
					} catch (error) {
						logger.warn("sdk broker forced stale-worktree release failed; returning endpoint_stale", {
							sessionId: id,
							error: String(error),
						});
					}
				}
				return endpointResult;
			}
			if (endpointResult.error.code !== "resource_gone") return endpointResult;
			usedSignalFallback = true;
		} else {
			const endpoint = closeEndpoint(endpointResult.result);
			if (!endpoint)
				return fail("close_refused", "Session endpoint is malformed.", undefined, { closeDispatched: false });
			let client: SdkClient | undefined;
			try {
				client = await SdkClient.connect(endpoint.url, endpoint.token, {
					timeoutMs: 2_000,
					reconnectAttempts: 0,
				});
				let refreshedEndpointResult = await broker.handleRequest("session.get_endpoint", {
					sessionId: id,
					endpointGeneration: record.endpointGeneration,
				});
				if (
					!refreshedEndpointResult.ok &&
					refreshedEndpointResult.error.code === "endpoint_stale" &&
					!requestedAuthority.authority
				) {
					await broker.index.refresh();
					const heartbeatRecord = broker.index.listSessions().sessions.find(session => session.sessionId === id);
					if (
						heartbeatRecord &&
						heartbeatRecord.endpointGeneration === record.endpointGeneration &&
						sameCloseProcessIdentity(record, heartbeatRecord)
					) {
						record = heartbeatRecord;
						refreshedEndpointResult = await broker.handleRequest("session.get_endpoint", {
							sessionId: id,
							endpointGeneration: record.endpointGeneration,
						});
					}
				}
				if (!refreshedEndpointResult.ok) return refreshedEndpointResult;
				await broker.index.refresh();
				const refreshedRecord = broker.index.listSessions().sessions.find(session => session.sessionId === id);
				if (!refreshedRecord || !sameCloseEndpointIdentity(record, refreshedRecord))
					return fail("endpoint_stale", "session endpoint is stale");
				record = refreshedRecord;
				const refreshedEndpoint = closeEndpoint(refreshedEndpointResult.result);
				if (
					!refreshedEndpoint ||
					refreshedEndpoint.url !== endpoint.url ||
					refreshedEndpoint.token !== endpoint.token
				)
					return fail("endpoint_stale", "session endpoint is stale");
				const stale = await revalidateCloseGeneration(
					broker,
					id,
					record,
					requestedAuthority.authority,
					signalAuthority,
				);
				if (stale) return stale;
				// A launched host proves the close with its lifecycle request; a host whose owner
				// closes the session in place, with the close marker it published.
				const closeAuthority = record.lifecycleRequestId ?? closeMarker(record);
				if (closeAuthority === undefined) {
					usedSignalFallback = true;
				} else {
					processExitObserver ??= stableProcessExitObserver(record);
					closeDispatched = true;
					const response = await client.control("session.close", {
						[BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD]: closeAuthority,
						...(input.ifIdle === true ? { ifIdle: true } : {}),
					});
					if ((response as { ok?: unknown }).ok !== true) {
						const closeError = (response as { error?: { code?: unknown } }).error;
						if (closeError?.code === "busy") return fail("busy", "Session is not idle.");
						if (closeError?.code === "operation_prohibited") usedSignalFallback = true;
						else
							return fail("close_refused", "Session endpoint rejected session.close.", undefined, {
								closeDispatched: true,
							});
					}
				}
			} catch (error) {
				if (isTransportFailure(error)) usedSignalFallback = true;
				else if (error instanceof SdkClientError && error.code === "operation_prohibited" && input.ifIdle === true)
					return fail("close_refused", error.message, undefined, { closeDispatched });
				else if (error instanceof SdkClientError && error.code === "operation_prohibited")
					usedSignalFallback = true;
				else if (error instanceof SdkClientError) return fail(error.code, error.message);
				else
					return fail(
						"close_refused",
						`Session endpoint close failed: ${error instanceof Error ? error.message : String(error)}`,
						undefined,
						{ closeDispatched },
					);
			} finally {
				await client
					?.close()
					.catch(error =>
						logger.warn(
							`SDK session-close client cleanup failed after control dispatch: ${error instanceof Error ? error.message : String(error)}`,
						),
					);
			}
		}

		// The process of a session its owner closes in place serves other sessions too: it is never
		// signalled, so a close its endpoint cannot take is refused.
		if (usedSignalFallback && ownerClosesInPlace(record))
			return fail(
				"close_refused",
				"The session's owner could not take the close; its process is never signalled.",
				undefined,
				{ closeDispatched },
			);
		if (usedSignalFallback) {
			if (input.ifIdle === true)
				return fail("close_refused", "Session endpoint could not accept an idle-fenced close.", undefined, {
					closeDispatched,
				});
			const stale = await revalidateCloseGeneration(
				broker,
				id,
				record,
				requestedAuthority.authority,
				signalAuthority,
			);
			if (stale) return stale;
			processExitObserver ??= stableProcessExitObserver(record);
			const exited =
				typeof record.processIncarnation === "string" &&
				observeProcess(record.pid, record.processIncarnation, value =>
					processIncarnationForBroker(broker, value),
				) === "exited";
			if (!exited) {
				const delivery = await signalVerifiedSession(broker, record, id, "SIGTERM", signalAuthority);
				if (delivery === "refused")
					return fail(
						"close_refused",
						"Session endpoint is unavailable and its durable process identity could not be verified.",
						undefined,
						{ closeDispatched },
					);
				if (delivery === "sent")
					note = "Endpoint close was unreachable; sent SIGTERM to the durably identified session process.";
			}
		}

		let closed = await waitForClose(
			broker,
			id,
			record,
			ownerClosesInPlace(record) ? OWNER_CLOSE_TIMEOUT_MS : CLOSE_TIMEOUT_MS,
			processExitObserver,
		);
		if (!closed && ownerClosesInPlace(record))
			return fail(
				"close_refused",
				"The session's owner accepted the close but did not let go of the session in time; its process is never signalled.",
			);
		if (!closed && !usedSignalFallback) {
			const stale = await revalidateCloseGeneration(
				broker,
				id,
				record,
				requestedAuthority.authority,
				signalAuthority,
			);
			if (stale) return stale;
			const delivery = await signalVerifiedSession(broker, record, id, "SIGTERM", signalAuthority);
			if (delivery === "refused") {
				await recordTerminalUncertain(broker, id, record.locator.stateRoot, record.pid);
				return fail(
					"terminal_uncertain",
					"Session acknowledged session.close but its durable process identity could not be verified for shutdown escalation.",
				);
			}
			if (delivery === "sent")
				note =
					"Session acknowledged session.close but graceful teardown did not complete within the bounded deadline; sent SIGTERM to the durably identified session process.";
			closed = await waitForClose(broker, id, record, CLOSE_TIMEOUT_MS, processExitObserver);
		}
		if (!closed) {
			const stale = await revalidateCloseGeneration(
				broker,
				id,
				record,
				requestedAuthority.authority,
				signalAuthority,
			);
			if (stale) return stale;
			const delivery = await signalVerifiedSession(broker, record, id, "SIGKILL", signalAuthority);
			if (delivery === "refused") {
				await recordTerminalUncertain(broker, id, record.locator.stateRoot, record.pid);
				return fail(
					"terminal_uncertain",
					"Session did not close after SIGTERM and its durable process identity could not be verified for SIGKILL.",
				);
			}
			if (delivery === "sent")
				note =
					"Session teardown did not complete after SIGTERM within the bounded deadline; sent SIGKILL to the durably identified session process.";
			closed = await waitForClose(broker, id, record, CLOSE_TIMEOUT_MS, processExitObserver);
		}
		if (!closed) {
			await recordTerminalUncertain(broker, id, record.locator.stateRoot, record.pid);
			return fail(
				"terminal_uncertain",
				"Session did not unregister, remove its endpoint, and exit after bounded shutdown escalation.",
			);
		}

		if (input.ifIdle === true) onIdleHostExited?.(record);
		return { ok: true, result: { sessionId: id, ...(note ? { note } : {}) } };
	}
	if (operation === "session.delete") {
		if (record?.terminalUncertain)
			return fail("terminal_uncertain", "Session ownership is uncertain and cannot be deleted safely.");
		if (record && !isSessionAuthorityEligible(record))
			return fail("endpoint_stale", "Session authority is ambiguous and cannot be deleted safely.");
		if (record?.live) return fail("live_session", "Refusing to delete a live session; close it first.");
		// Scoped claim (single-owner design §1 row 17), held for the whole delete: under enforce a session
		// another process holds without a live row (a `-p` run, an embedding, a TUI without the SDK) is
		// refused with the live-row refusal's code, before this request records any cleanup phase. `id` is the
		// requested id: the header id on a fresh delete (only the managed candidate whose header names it
		// is deleted) and `cleanup.sessionId` on a replay. Both refusals leave the key retryable
		// (broker.ts `isRetryableDeleteRefusal`). Lifecycle- and metadata-phase cleanup replays return from
		// `executeLifecycle` before this point and run without a claim. A host this broker
		// launched is never the holder here: its live row is refused above, and close waits for its exit.
		const ownership = resolveSessionOwnership();
		if (!underDeleteClaim && claimsUnder(ownership)) {
			let admitted = false;
			try {
				return await withScopedSessionClaim(ownership, id, "delete", () => {
					admitted = true;
					return executeLifecycleResponse(broker, operation, input, identity, cleanup, onIdleHostExited, true);
				});
			} catch (error) {
				// Only the claim's refusal is thrown before the delete is admitted. A real hold is the
				// live-row refusal, naming the holder; a claim that could not be checked has nothing to
				// close, so it is the retryable `unavailable`.
				if (admitted || !(error instanceof Error)) throw error;
				if (!(error.cause instanceof SessionHeldError)) return fail("unavailable", error.message);
				const holder = sessionOwnerHolderSummary(error.cause.holder);
				return {
					ok: false,
					error: { code: "live_session", message: error.message, ...(holder ? { holder } : {}) },
				};
			}
		}
		if (cleanup === undefined) {
			const requestedTranscriptPath = text(input.sessionPath);
			const requestedCwd = lifecycleCwd(input);
			if (requestedTranscriptPath && requestedCwd) {
				const transcriptPath = canonicalExistingPath(requestedTranscriptPath);
				const foreignCleanup = broker.ledger.findCleanupPendingByDeleteTarget(
					{
						sessionId: id,
						transcriptPath,
						cwd: canonicalExistingPath(requestedCwd),
					},
					identity,
				);
				if (foreignCleanup) {
					const response = foreignCleanup.response as BrokerResponse | undefined;
					if (!response || response.ok || response.error.code !== "cleanup_pending" || !response.error.cleanup)
						return fail("terminal_uncertain", "Session cleanup authority is incomplete or corrupt.");
					return response;
				}
			}
		}
		// A fresh delete must not select a backend that disagrees with the provider binding
		// retained in the session index: an unset or different configured provider could
		// otherwise match a duplicate transcript while leaving the session's own host-store
		// transcript behind. Replay backends instead come from durable receipt provenance:
		// hostStore-tagged receipts replay through the configured host store, and historical
		// untagged file receipts replay through the legacy file-backed path even when a host
		// store is now configured.
		if (cleanup === undefined && record !== undefined) {
			let configuredHostStorageModule: string | undefined;
			try {
				configuredHostStorageModule = brokerHostSessionStorageModule();
			} catch (error) {
				return fail("invalid_input", error instanceof Error ? error.message : String(error));
			}
			const configuredHostStorageIdentity =
				configuredHostStorageModule === undefined
					? undefined
					: await resolveCurrentHostSessionStorageIdentity(broker.settings.agentDir);
			if (
				!hostSessionStorageBindingsMatch(
					{ module: record.hostStorageModule, identity: record.hostStorageIdentity },
					{ module: configuredHostStorageModule, identity: configuredHostStorageIdentity },
				)
			)
				return fail(
					"unavailable",
					"Saved session is bound to a host session storage provider that does not match the configured provider or effective store; restore the bound provider to finish the deletion.",
				);
		}
		const hostReceiptReplay = cleanup?.hostStorage === true;
		const hostStorageLoading =
			cleanup !== undefined && !hostReceiptReplay
				? undefined
				: loadHostSessionStorage(undefined, { failOnRejected: true });
		if (hostReceiptReplay || (cleanup === undefined && hostStorageLoading)) {
			if (!hostStorageLoading)
				return fail("terminal_uncertain", "The configured host session store is unavailable for cleanup replay.");
			const hostValidated = await validateHostStoreDelete(broker, input, id, record, cleanup, hostStorageLoading);
			if ("ok" in hostValidated) return hostValidated;
			return await executeHostStoreDelete(broker, identity, id, record, hostValidated);
		}
		const validated = await validateDeletePath(broker, input, id, record, cleanup);
		if ("ok" in validated) return validated;
		const metadataPreflight = preflightLifecycleDeleteMetadata(validated.metadataRoot, id, record, value =>
			processIncarnationForBroker(broker, value),
		);
		if ("ok" in metadataPreflight) return metadataPreflight;
		const metadataCleanup = metadataPreflight.cleanup;
		let cleanupTarget: VerifiedSessionDeleteTarget = {
			...validated.target,
			...(validated.target.plannedArtifactsPath &&
			validated.target.detachedArtifactsPath !== validated.target.plannedArtifactsPath
				? {}
				: {
						plannedArtifactsPath: path.join(
							path.dirname(validated.target.transcriptPath),
							`.gjc-delete-${randomUUID()}-artifacts`,
						),
					}),
			...(validated.target.plannedTranscriptPath &&
			validated.target.detachedTranscriptPath !== validated.target.plannedTranscriptPath
				? {}
				: {
						plannedTranscriptPath: path.join(
							path.dirname(validated.target.transcriptPath),
							`.gjc-delete-${randomUUID()}-transcript`,
						),
					}),
		};
		if (!cleanupTarget.artifactsRemoved && !cleanupTarget.expectedArtifactsIdentity) {
			const artifactsPath = cleanupTarget.transcriptPath.slice(0, -6);
			try {
				const stat = fsSync.lstatSync(artifactsPath, { bigint: true });
				if (stat.isSymbolicLink() || !stat.isDirectory())
					return fail("terminal_uncertain", "Artifact cleanup target is not an exact directory.");
				validateManagedArtifactTree(artifactsPath);
				const tree = nativeLifecycle().snapshotDirectoryTree(artifactsPath);
				if (!tree.ok || !tree.snapshot)
					return fail(
						"terminal_uncertain",
						`Artifact tree authority could not be captured: ${tree.code ?? "unknown"}`,
					);
				cleanupTarget = {
					...cleanupTarget,
					expectedArtifactsIdentity: {
						dev: stat.dev,
						ino: stat.ino,
						size: Number(stat.size),
						mtimeNs: stat.mtimeNs,
						sha256: "",
					},
					expectedArtifactsTree: tree.snapshot,
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				cleanupTarget = { ...cleanupTarget, artifactsAbsentAtAuthorization: true };
			}
		}
		const pathIsAbsent = (candidate: string | undefined): boolean => {
			if (!candidate) return true;
			try {
				fsSync.lstatSync(candidate);
				return false;
			} catch (error) {
				return (error as NodeJS.ErrnoException).code === "ENOENT";
			}
		};
		try {
			const currentTranscript = fsSync.lstatSync(cleanupTarget.transcriptPath, { bigint: true });
			if (
				currentTranscript.isFile() &&
				!currentTranscript.isSymbolicLink() &&
				currentTranscript.dev === cleanupTarget.transcriptIdentity.dev &&
				currentTranscript.ino === cleanupTarget.transcriptIdentity.ino
			)
				cleanupTarget.transcriptIdentity = {
					...cleanupTarget.transcriptIdentity,
					nlink: currentTranscript.nlink,
				};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const transcriptParentIdentity = cleanup?.transcriptParentIdentity ?? validated.transcriptParentIdentity;
		const durableArtifactsPlan =
			cleanup?.artifactTree?.plannedPath ?? cleanup?.plannedArtifactsPath ?? cleanupTarget.plannedArtifactsPath;
		let ownerRetirementOutcome = cleanupTarget.taskArtifactOwnerRetirementOutcome
			? taskArtifactOwnerRetirementDisposition(cleanupTarget.taskArtifactOwnerRetirementOutcome)
			: undefined;
		let ownerTranscriptDeleted = cleanupTarget.taskArtifactOwnerTranscriptDeleted;
		let freshPayloadRetirementForThisAttempt = false;
		const ownerNamespacePending =
			cleanupTarget.taskArtifactOwnerPayloadRetired === true &&
			cleanupTarget.taskArtifactOwnerNamespaceRetained === true &&
			cleanupTarget.taskArtifactOwnerRetired !== true;
		const preauthorizedCleanup: CleanupEvidence = {
			cleanupReceiptVersion: 1,
			phase:
				cleanupTarget.artifactsRemoved &&
				!ownerNamespacePending &&
				(cleanupTarget.taskArtifactOwnerRetired === true || !cleanupTarget.taskArtifactOwnerDeletionEvidence)
					? "transcript"
					: "artifacts",
			sessionId: cleanupTarget.sessionId,
			sessionsRoot: cleanupTarget.sessionsRoot,
			transcriptPath: cleanupTarget.transcriptPath,
			cwd: cleanupTarget.cwd,
			...(cleanupTarget.artifactsRemoved ? { artifactsRemoved: true } : {}),
			...(cleanupTarget.artifactsAbsentAtAuthorization ? { artifactsAbsentAtAuthorization: true as const } : {}),
			...(cleanupTarget.taskArtifactOwnerDeletionEvidence
				? { taskArtifactOwnerDeletionEvidence: cleanupTarget.taskArtifactOwnerDeletionEvidence }
				: {}),
			...(cleanupTarget.taskArtifactOwnerRetirementContinuation
				? { taskArtifactOwnerRetirementContinuation: cleanupTarget.taskArtifactOwnerRetirementContinuation }
				: {}),
			...(ownerRetirementOutcome ? { taskArtifactOwnerRetirementOutcome: ownerRetirementOutcome } : {}),
			...(cleanupTarget.taskArtifactOwnerPayloadRetired ? { taskArtifactOwnerPayloadRetired: true as const } : {}),
			...(cleanupTarget.taskArtifactOwnerNamespaceRetained
				? { taskArtifactOwnerNamespaceRetained: true as const }
				: {}),
			...(cleanupTarget.taskArtifactOwnerRetired ? { taskArtifactOwnerRetired: true as const } : {}),
			...(ownerTranscriptDeleted ? { taskArtifactOwnerTranscriptDeleted: true as const } : {}),
			...(validated.taskArtifactOwnerCaptureError
				? { taskArtifactOwnerCleanupError: validated.taskArtifactOwnerCaptureError }
				: {}),
			metadataRoot: validated.metadataRoot,
			transcriptIdentity: serializeCleanupIdentity(cleanupTarget.transcriptIdentity),
			transcriptParentIdentity,
			...(cleanupTarget.expectedArtifactsIdentity
				? { artifactsIdentity: serializeCleanupIdentity(cleanupTarget.expectedArtifactsIdentity) }
				: {}),
			...(cleanupTarget.expectedArtifactsIdentity && durableArtifactsPlan
				? {
						artifactTree: {
							identity: serializeCleanupIdentity(cleanupTarget.expectedArtifactsIdentity),
							snapshot: cleanupTarget.expectedArtifactsTree!,
							plannedPath: durableArtifactsPlan,
							...(cleanupTarget.detachedArtifactsPath
								? { detachedPath: cleanupTarget.detachedArtifactsPath }
								: {}),
						},
					}
				: {}),
			...(cleanup?.artifactTree ? { artifactTree: cleanup.artifactTree } : {}),
			...(cleanup?.artifactsIdentity ? { artifactsIdentity: cleanup.artifactsIdentity } : {}),
			...(cleanupTarget.retainedArtifactsSuccessorPath
				? { retainedArtifactsSuccessorPath: cleanupTarget.retainedArtifactsSuccessorPath }
				: {}),
			...(cleanupTarget.retainedArtifactsPlaceholderPath
				? { retainedArtifactsPlaceholderPath: cleanupTarget.retainedArtifactsPlaceholderPath }
				: {}),
			...(cleanupTarget.retainedArtifactsUnknownPath
				? { retainedArtifactsUnknownPath: cleanupTarget.retainedArtifactsUnknownPath }
				: {}),
			retainedArtifactsSideAuthority: [
				cleanupTarget.retainedArtifactsSuccessorPath,
				cleanupTarget.retainedArtifactsPlaceholderPath,
				cleanupTarget.retainedArtifactsUnknownPath,
			].some(candidate => candidate !== undefined)
				? "retained"
				: "none",
			...(cleanupTarget.detachedTranscriptPath
				? { detachedTranscriptPath: cleanupTarget.detachedTranscriptPath }
				: {}),
			...(cleanupTarget.retainedTranscriptSuccessorPath
				? { retainedTranscriptSuccessorPath: cleanupTarget.retainedTranscriptSuccessorPath }
				: {}),
			...(cleanupTarget.retainedTranscriptPlaceholderPath
				? { retainedTranscriptPlaceholderPath: cleanupTarget.retainedTranscriptPlaceholderPath }
				: {}),
			...(cleanupTarget.retainedTranscriptUnknownPath
				? { retainedTranscriptUnknownPath: cleanupTarget.retainedTranscriptUnknownPath }
				: {}),

			...(cleanupTarget.plannedArtifactsPath ? { plannedArtifactsPath: cleanupTarget.plannedArtifactsPath } : {}),
			...(cleanupTarget.plannedTranscriptPath ? { plannedTranscriptPath: cleanupTarget.plannedTranscriptPath } : {}),
		};
		const publishChangedArtifactRoot = async (
			retainedPath: string | undefined,
			message = "Saved session cleanup is pending in artifacts: retained artifact root changed before exact removal.",
		): Promise<BrokerResponse> => {
			const artifactPhaseCleanup: CleanupEvidence = {
				...preauthorizedCleanup,
				phase: "artifacts",
				...(retainedPath ? { detachedArtifactsPath: retainedPath } : {}),
				...(retainedPath && preauthorizedCleanup.artifactTree
					? {
							artifactTree: {
								...preauthorizedCleanup.artifactTree,
								detachedPath: retainedPath,
							},
						}
					: {}),
			};
			const changedRoot = fail("cleanup_pending", message, artifactPhaseCleanup);
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: changedRoot,
			});
			return changedRoot;
		};
		const publishCanonicalArtifactReappearance = async (
			transcriptPhaseCleanup: CleanupEvidence,
			message = "Saved session cleanup is pending in artifacts: canonical artifact path reappeared before transcript reconciliation.",
		): Promise<BrokerResponse> => {
			const pending = fail("cleanup_pending", message, transcriptPhaseCleanup);
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: pending,
			});
			return pending;
		};
		const publishRetainedTranscriptSideAuthority = async (): Promise<BrokerResponse> => {
			const pending = fail(
				"cleanup_pending",
				"Saved session cleanup is pending in transcript side authority.",
				preauthorizedCleanup,
			);
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: pending,
			});
			return pending;
		};
		const cleanupWithFreshOwnerPayload = (receipt: CleanupEvidence): CleanupEvidence => {
			const current = { ...receipt };
			delete current.taskArtifactOwnerDeletionEvidence;
			delete current.taskArtifactOwnerRetirementContinuation;
			delete current.taskArtifactOwnerRetirementOutcome;
			delete current.taskArtifactOwnerPayloadRetired;
			delete current.taskArtifactOwnerNamespaceRetained;
			delete current.taskArtifactOwnerRetired;
			delete current.taskArtifactOwnerTranscriptDeleted;
			delete current.taskArtifactOwnerCleanupError;
			return {
				...current,
				...(cleanupTarget.taskArtifactOwnerDeletionEvidence
					? { taskArtifactOwnerDeletionEvidence: cleanupTarget.taskArtifactOwnerDeletionEvidence }
					: {}),
				...(cleanupTarget.taskArtifactOwnerRetirementContinuation
					? { taskArtifactOwnerRetirementContinuation: cleanupTarget.taskArtifactOwnerRetirementContinuation }
					: {}),
				...(ownerRetirementOutcome ? { taskArtifactOwnerRetirementOutcome: ownerRetirementOutcome } : {}),
				...(cleanupTarget.taskArtifactOwnerPayloadRetired
					? { taskArtifactOwnerPayloadRetired: true as const }
					: {}),
				...(cleanupTarget.taskArtifactOwnerNamespaceRetained
					? { taskArtifactOwnerNamespaceRetained: true as const }
					: {}),
				...(cleanupTarget.taskArtifactOwnerRetired ? { taskArtifactOwnerRetired: true as const } : {}),
				...(ownerTranscriptDeleted ? { taskArtifactOwnerTranscriptDeleted: true as const } : {}),
			};
		};
		const publishTaskArtifactOwnerPending = async (
			error: unknown,
			receipt: CleanupEvidence = preauthorizedCleanup,
		): Promise<BrokerResponse> => {
			const diagnostic = taskArtifactOwnerFailureDiagnostic(error);
			const evidence = cleanupTarget.taskArtifactOwnerDeletionEvidence;
			const ownerReceipt: CleanupEvidence = {
				...cleanupWithFreshOwnerPayload(receipt),
				phase: "artifacts",
				artifactsRemoved: receipt.artifactsRemoved === true && evidence ? true : undefined,
				artifactsAbsentAtAuthorization:
					receipt.artifactsRemoved === true ? undefined : receipt.artifactsAbsentAtAuthorization,
				taskArtifactOwnerCleanupError: diagnostic,
			};
			const pending = fail(
				"cleanup_pending",
				`Saved session cleanup is pending in artifacts: ${diagnostic}`,
				ownerReceipt,
			);
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: pending,
			});
			return pending;
		};
		const persistFreshTaskArtifactOwnerRetirement = async (
			receipt: CleanupEvidence,
		): Promise<BrokerResponse | undefined> => {
			const evidence = cleanupTarget.taskArtifactOwnerDeletionEvidence;
			if (!evidence) return undefined;
			const ownerContext = cleanupTarget.taskArtifactOwnerStorageContext;
			if (!ownerContext)
				return await publishTaskArtifactOwnerPending("task_artifact_owner_context_missing", receipt);
			if (
				ownerTranscriptDeleted === true
					? !logicalTranscriptRetirementMatches()
					: !taskArtifactOwnerTranscriptMatches(validated.storage, cleanupTarget, evidence)
			)
				return await publishTaskArtifactOwnerPending("task_artifact_owner_transcript_identity_mismatch", receipt);
			let outcome: TaskArtifactOwnerRetirementOutcome;
			try {
				if (
					await hasSiblingTaskArtifactOwnerTranscript(
						validated.storage,
						cleanupTarget.transcriptPath,
						evidence.locator,
						ownerContext,
						validated.inspectProtocol,
					)
				)
					return await publishTaskArtifactOwnerPending(
						"task_artifact_owner_shared_with_sibling_transcript",
						receipt,
					);
				outcome = retireTaskArtifactOwner(
					ownerContext,
					evidence,
					cleanupTarget.taskArtifactOwnerRetirementContinuation,
				);
			} catch (error) {
				freshPayloadRetirementForThisAttempt = false;
				return await publishTaskArtifactOwnerPending(error, receipt);
			}
			freshPayloadRetirementForThisAttempt = outcome.kind === "payload_retired";
			cleanupTarget.taskArtifactOwnerRetirementOutcome = outcome;
			ownerRetirementOutcome = taskArtifactOwnerRetirementDisposition(outcome);
			cleanupTarget.taskArtifactOwnerRetired = outcome.kind === "completed" ? true : undefined;
			cleanupTarget.taskArtifactOwnerRetirementContinuation =
				outcome.kind === "completed" ? undefined : outcome.continuation;
			cleanupTarget.taskArtifactOwnerPayloadRetired = outcome.kind === "payload_retired" ? true : undefined;
			cleanupTarget.taskArtifactOwnerNamespaceRetained = outcome.kind === "payload_retired" ? true : undefined;
			if (outcome.kind === "completed") ownerTranscriptDeleted = undefined;
			const ownerError =
				outcome.kind === "uncertain"
					? taskArtifactOwnerFailureDiagnostic(outcome.reason)
					: outcome.kind === "cleanup_pending"
						? taskArtifactOwnerFailureDiagnostic(
								outcome.nativeOutcome?.code ?? "task_artifact_owner_cleanup_pending",
							)
						: undefined;
			const ownerReceipt: CleanupEvidence = {
				...cleanupWithFreshOwnerPayload(receipt),
				phase: "artifacts",
				artifactsRemoved: true,
				artifactsAbsentAtAuthorization: undefined,
				...(ownerError ? { taskArtifactOwnerCleanupError: ownerError } : {}),
			};
			const stateResponse = fail(
				"cleanup_pending",
				outcome.kind === "payload_retired"
					? "Task-artifact payload is retired; its native namespace remains pending in artifacts."
					: outcome.kind === "completed"
						? "Task-artifact owner retirement is durably complete; transcript cleanup is preauthorized."
						: `Task-artifact owner retirement remains ${outcome.kind} in artifacts.`,
				ownerReceipt,
			);
			await broker.ledger.transition(identity, "effect_started", { intendedSessionId: id, response: stateResponse });
			return outcome.kind === "completed" || outcome.kind === "payload_retired" ? undefined : stateResponse;
		};
		const storageOwnerFields = (): Partial<VerifiedSessionDeleteTarget> => {
			const evidence = cleanupTarget.taskArtifactOwnerDeletionEvidence;
			if (!evidence) return {};
			if (!cleanupTarget.taskArtifactOwnerStorageContext) throw new Error("task_artifact_owner_context_missing");
			return {
				deferTaskArtifactOwnerRetirement: true,
				...(cleanupTarget.taskArtifactOwnerRetirementOutcome
					? { taskArtifactOwnerRetirementOutcome: cleanupTarget.taskArtifactOwnerRetirementOutcome }
					: {}),
			};
		};
		const canonicalArtifactsPath = cleanupTarget.transcriptPath.slice(0, -6);
		const transcriptCleanupAuthorityIsAbsent = (): boolean =>
			[
				cleanupTarget.transcriptPath,
				cleanupTarget.detachedTranscriptPath,
				cleanupTarget.plannedTranscriptPath,
				cleanupTarget.plannedTranscriptPath ? `${cleanupTarget.plannedTranscriptPath}.removing` : undefined,
				cleanupTarget.retainedTranscriptSuccessorPath,
				cleanupTarget.retainedTranscriptPlaceholderPath,
				cleanupTarget.retainedTranscriptUnknownPath,
			].every(pathIsAbsent);
		const authorizedArtifactPlans = [
			cleanup?.plannedArtifactsPath,
			cleanup?.artifactTree?.plannedPath,
			cleanupTarget.plannedArtifactsPath,
		].filter((candidate): candidate is string => candidate !== undefined);
		// Native POSIX exact tree removal cannot bind a namespace unlink to a verified
		// descriptor, so it durably scrubs every authorized file payload and retains
		// the deterministic `.removing` namespace. That retained root is complete
		// artifact cleanup only while it is still the receipt-bound artifact root and
		// holds no payload; anything else stays fail-closed.
		const retainedArtifactNamespaceIsScrubbed = (aliasPath: string): boolean => {
			const identity = preauthorizedCleanup.artifactTree?.identity;
			if (!identity || !authorizedArtifactPlans.some(plannedPath => aliasPath === `${plannedPath}.removing`))
				return false;
			try {
				validateManagedArtifactTree(aliasPath);
				const tree = nativeLifecycle().snapshotDirectoryTree(aliasPath);
				return (
					tree.ok &&
					tree.snapshot !== undefined &&
					tree.snapshot.rootDev === identity.dev &&
					tree.snapshot.rootIno === identity.ino &&
					artifactTreePayloadAbsent(tree.snapshot)
				);
			} catch {
				return false;
			}
		};
		const artifactQuarantineAliasesAreAbsent = (allowDetachedRoot: boolean): boolean =>
			authorizedArtifactPlans.every(plannedPath =>
				[plannedPath, `${plannedPath}.removing`].every(
					aliasPath =>
						(allowDetachedRoot && aliasPath === cleanupTarget.detachedArtifactsPath) ||
						pathIsAbsent(aliasPath) ||
						retainedArtifactNamespaceIsScrubbed(aliasPath),
				),
			);
		const verifyArtifactQuarantineAliasesAreAbsent = (): void => {
			if (!artifactQuarantineAliasesAreAbsent(false))
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Authorized artifact quarantine alias reappeared before transcript deletion",
				);
		};
		const retainedArtifactReplayHasNoSideAuthority = [
			cleanupTarget.retainedArtifactsSuccessorPath,
			cleanupTarget.retainedArtifactsPlaceholderPath,
			cleanupTarget.retainedArtifactsUnknownPath,
		].every(candidate => candidate === undefined);
		if (cleanup && !retainedArtifactReplayHasNoSideAuthority) {
			const retainedPath = cleanupTarget.detachedArtifactsPath;
			return await publishChangedArtifactRoot(
				retainedPath,
				"Saved session cleanup is pending in artifacts: retained artifact side authority remains before transcript cleanup.",
			);
		}
		const retainedTranscriptSidePaths = [
			cleanupTarget.retainedTranscriptSuccessorPath,
			cleanupTarget.retainedTranscriptPlaceholderPath,
			cleanupTarget.retainedTranscriptUnknownPath,
		];
		const transcriptParentMatchesPersistedIdentity = (): boolean => {
			const expectedParent = preauthorizedCleanup.transcriptParentIdentity;
			try {
				const stat = fsSync.lstatSync(path.dirname(cleanupTarget.transcriptPath), { bigint: true });
				return (
					stat.isDirectory() &&
					expectedParent !== undefined &&
					stat.dev.toString() === expectedParent.dev &&
					stat.ino.toString() === expectedParent.ino
				);
			} catch {
				return false;
			}
		};
		const logicalTranscriptRetirementMatches = (): boolean =>
			transcriptParentMatchesPersistedIdentity() &&
			pathIsAbsent(cleanupTarget.transcriptPath) &&
			pathIsAbsent(cleanupTarget.retainedTranscriptSuccessorPath) &&
			pathIsAbsent(cleanupTarget.retainedTranscriptUnknownPath);
		const retainedTranscriptIdentityIsAbsentFromParent = (): boolean => {
			const transcriptParent = path.dirname(cleanupTarget.transcriptPath);
			const expectedParent = preauthorizedCleanup.transcriptParentIdentity;
			const pendingDirectories = [transcriptParent];
			const snapshots: Array<{ path: string; stat: fsSync.BigIntStats }> = [];
			let entryCount = 0;
			try {
				while (pendingDirectories.length > 0) {
					const directory = pendingDirectories.pop();
					if (!directory) return false;
					const before = fsSync.lstatSync(directory, { bigint: true });
					if (!before.isDirectory()) return false;
					if (
						directory === transcriptParent &&
						(!expectedParent ||
							before.dev.toString() !== expectedParent.dev ||
							before.ino.toString() !== expectedParent.ino)
					)
						return false;
					snapshots.push({ path: directory, stat: before });
					const entries = fsSync.readdirSync(directory);
					entryCount += entries.length;
					if (entryCount > 10_000) return false;
					for (const entry of entries) {
						const pathname = path.join(directory, entry);
						let stat: fsSync.BigIntStats;
						try {
							stat = fsSync.lstatSync(pathname, { bigint: true });
						} catch {
							return false;
						}
						if (
							stat.dev === cleanupTarget.transcriptIdentity.dev &&
							stat.ino === cleanupTarget.transcriptIdentity.ino
						)
							return false;
						if (stat.isDirectory()) pendingDirectories.push(pathname);
					}
				}
				for (const snapshot of snapshots) {
					const after = fsSync.lstatSync(snapshot.path, { bigint: true });
					if (
						!after.isDirectory() ||
						after.dev !== snapshot.stat.dev ||
						after.ino !== snapshot.stat.ino ||
						after.mtimeNs !== snapshot.stat.mtimeNs ||
						after.ctimeNs !== snapshot.stat.ctimeNs
					)
						return false;
				}
				return true;
			} catch {
				return false;
			}
		};
		const retainedTranscriptReplayHasNoSideAuthority = retainedTranscriptSidePaths.every(
			candidate => candidate === undefined,
		);
		if (cleanup && !retainedTranscriptReplayHasNoSideAuthority) {
			const successorOrUnknownRemains = [
				cleanupTarget.retainedTranscriptSuccessorPath,
				cleanupTarget.retainedTranscriptUnknownPath,
			].some(candidate => candidate !== undefined && !pathIsAbsent(candidate));
			if (
				successorOrUnknownRemains ||
				!pathIsAbsent(cleanupTarget.retainedTranscriptPlaceholderPath) ||
				(!cleanupTarget.detachedTranscriptPath && !retainedTranscriptIdentityIsAbsentFromParent())
			)
				return await publishRetainedTranscriptSideAuthority();
			cleanupTarget.retainedTranscriptSuccessorPath = undefined;
			cleanupTarget.retainedTranscriptPlaceholderPath = undefined;
			cleanupTarget.retainedTranscriptUnknownPath = undefined;
			preauthorizedCleanup.retainedTranscriptSuccessorPath = undefined;
			preauthorizedCleanup.retainedTranscriptPlaceholderPath = undefined;
			preauthorizedCleanup.retainedTranscriptUnknownPath = undefined;
		}
		if (cleanup?.phase === "artifacts" && !artifactQuarantineAliasesAreAbsent(true))
			return await publishChangedArtifactRoot(
				cleanupTarget.detachedArtifactsPath,
				"Saved session cleanup is pending in artifacts: another authorized quarantine alias remains.",
			);
		if (cleanup?.phase === "transcript" && !artifactQuarantineAliasesAreAbsent(false))
			return await publishCanonicalArtifactReappearance(
				preauthorizedCleanup,
				"Saved session cleanup is pending in artifacts: a planned quarantine alias reappeared before transcript reconciliation.",
			);
		await broker.ledger.transition(identity, "effect_started", {
			intendedSessionId: id,
			effectMarker: randomUUID(),
			response: fail(
				"cleanup_pending",
				"Saved session cleanup is preauthorized for durable reconciliation.",
				preauthorizedCleanup,
			),
		});
		if (validated.taskArtifactOwnerCaptureError)
			return await publishTaskArtifactOwnerPending(validated.taskArtifactOwnerCaptureError);
		if (
			cleanup?.phase === "artifacts" &&
			cleanupTarget.artifactsRemoved === true &&
			cleanupTarget.taskArtifactOwnerDeletionEvidence &&
			cleanupTarget.taskArtifactOwnerRetired !== true
		) {
			if (!pathIsAbsent(canonicalArtifactsPath))
				return await publishCanonicalArtifactReappearance(preauthorizedCleanup);
			const ownerPending = await persistFreshTaskArtifactOwnerRetirement(preauthorizedCleanup);
			if (ownerPending) return ownerPending;
		}
		let deleted: VerifiedSessionDeleteResult | undefined;
		if (cleanup?.taskArtifactOwnerTranscriptDeleted === true) {
			if (!logicalTranscriptRetirementMatches())
				return await publishTaskArtifactOwnerPending(
					"task_artifact_owner_transcript_disposition_mismatch",
					preauthorizedCleanup,
				);
			if (cleanupTarget.taskArtifactOwnerPayloadRetired === true) {
				const residual = fail(
					"cleanup_pending",
					"Transcript retirement is complete; the task-artifact owner namespace remains pending in artifacts.",
					cleanupWithFreshOwnerPayload({ ...preauthorizedCleanup, phase: "artifacts", artifactsRemoved: true }),
				);
				await broker.ledger.transition(identity, "effect_started", { intendedSessionId: id, response: residual });
				return residual;
			}
			if (cleanupTarget.taskArtifactOwnerRetired === true) {
				const ownerEvidence = cleanupTarget.taskArtifactOwnerDeletionEvidence;
				const ownerContext = cleanupTarget.taskArtifactOwnerStorageContext;
				const ownerOutcome = cleanupTarget.taskArtifactOwnerRetirementOutcome;
				if (!ownerEvidence || !ownerContext || !ownerOutcome)
					return await publishTaskArtifactOwnerPending(
						"task_artifact_owner_retired_evidence_missing",
						preauthorizedCleanup,
					);
				try {
					verifyTaskArtifactOwnerPhysicalRetirement(ownerContext, ownerEvidence, ownerOutcome);
				} catch (error) {
					return await publishTaskArtifactOwnerPending(error, preauthorizedCleanup);
				}
				deleted = { kind: "deleted" };
			}
		}
		try {
			if (deleted === undefined) {
				const completedArtifactReplay = cleanup?.phase === "transcript" && cleanup.artifactsRemoved === true;
				if (completedArtifactReplay && !pathIsAbsent(canonicalArtifactsPath))
					return await publishCanonicalArtifactReappearance(preauthorizedCleanup);
				if (
					completedArtifactReplay &&
					transcriptCleanupAuthorityIsAbsent() &&
					retainedTranscriptIdentityIsAbsentFromParent()
				)
					return fail(
						"cleanup_pending",
						"Saved session cleanup remains pending because transcript authority disappeared without native deletion proof.",
						preauthorizedCleanup,
					);
				if (!transcriptParentMatchesPersistedIdentity())
					return fail(
						"cleanup_pending",
						"Saved session cleanup is pending because transcript parent identity changed before exact mutation.",
						preauthorizedCleanup,
					);
				deleted = await validated.storage.deleteSessionVerified(
					{ ...cleanupTarget, ...storageOwnerFields() },
					validated.inspectProtocol,
					verifyArtifactQuarantineAliasesAreAbsent,
					retainedArtifactNamespaceIsScrubbed,
				);
			}
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("task_artifact_owner_"))
				return await publishTaskArtifactOwnerPending(error);
			if (error instanceof SessionDeleteVerificationError) {
				if (cleanup?.phase === "artifacts")
					return await publishChangedArtifactRoot(
						cleanupTarget.detachedArtifactsPath,
						`Saved session cleanup remains pending in exact artifact authority: ${error.message}`,
					);
				if (cleanup?.phase === "transcript" && cleanup.artifactsRemoved === true && error.kind === "artifacts")
					return await publishCanonicalArtifactReappearance(preauthorizedCleanup);
				return fail(
					"invalid_input",
					`Saved session deletion verification failed (${error.kind}): ${error.message}`,
				);
			}
			return fail(
				"unavailable",
				`Unable to delete saved session artifacts: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!deleted) return fail("unavailable", "Saved session deletion did not produce an outcome.");
		if (
			deleted.kind === "cleanup_pending" &&
			deleted.phase === "artifacts" &&
			deleted.artifactsPayloadDurable === true &&
			deleted.retainedSuccessorPath === undefined &&
			deleted.retainedPlaceholderPath === undefined &&
			deleted.retainedUnknownPath === undefined &&
			retainedArtifactNamespaceIsScrubbed(deleted.detachedArtifactsPath)
		) {
			// The artifact payload is durably gone; only the retained, payload-free
			// namespace remains. Finish the transcript phase like managed GC does
			// instead of reporting a cleanup that can never progress (issue #7749).
			const {
				taskArtifactOwnerDeletionEvidence,
				taskArtifactOwnerRetirementOutcome,
				taskArtifactOwnerTranscriptDeleted,
				taskArtifactOwnerRetired,
				taskArtifactOwnerRetirementContinuation,
				taskArtifactOwnerPayloadRetired,
				taskArtifactOwnerNamespaceRetained,
			} = deleted;
			deleted = {
				kind: "artifacts_removed",
				phase: "artifacts",
				transcriptIdentity: deleted.transcriptIdentity,
				taskArtifactOwnerDeletionEvidence,
				taskArtifactOwnerRetirementOutcome,
				taskArtifactOwnerTranscriptDeleted,
				taskArtifactOwnerRetired,
				taskArtifactOwnerRetirementContinuation,
				taskArtifactOwnerPayloadRetired,
				taskArtifactOwnerNamespaceRetained,
			};
		}
		if (
			deleted.kind === "deleted" &&
			cleanup?.phase === "transcript" &&
			cleanup.artifactsRemoved === true &&
			!pathIsAbsent(canonicalArtifactsPath)
		)
			return await publishCanonicalArtifactReappearance(preauthorizedCleanup);
		if (
			deleted.kind === "deleted" &&
			cleanup?.phase === "transcript" &&
			cleanup.artifactsRemoved === true &&
			!artifactQuarantineAliasesAreAbsent(false)
		)
			return await publishCanonicalArtifactReappearance(
				preauthorizedCleanup,
				"Saved session cleanup is pending in artifacts: a planned quarantine alias reappeared during transcript cleanup.",
			);
		if (deleted.kind === "artifacts_removed") {
			if (!artifactQuarantineAliasesAreAbsent(false))
				return await publishChangedArtifactRoot(
					cleanupTarget.detachedArtifactsPath,
					"Saved session cleanup is pending in artifacts: an authorized quarantine alias remains after exact removal.",
				);
			const returnedOwnerEvidence = deleted.taskArtifactOwnerDeletionEvidence;
			if (
				cleanupTarget.taskArtifactOwnerDeletionEvidence &&
				returnedOwnerEvidence &&
				JSON.stringify(cleanupTarget.taskArtifactOwnerDeletionEvidence) !== JSON.stringify(returnedOwnerEvidence)
			)
				return await publishTaskArtifactOwnerPending("task_artifact_owner_evidence_changed_during_delete");
			if (returnedOwnerEvidence && !cleanupTarget.taskArtifactOwnerDeletionEvidence)
				return await publishTaskArtifactOwnerPending("task_artifact_owner_evidence_not_prepared_before_effect");
			const ownerEvidence = cleanupTarget.taskArtifactOwnerDeletionEvidence;
			const artifactCompletionCleanup: CleanupEvidence = {
				...cleanupWithFreshOwnerPayload(preauthorizedCleanup),
				phase: ownerEvidence ? "artifacts" : "transcript",
				artifactsRemoved: true,
				artifactsAbsentAtAuthorization: undefined,
				...(ownerEvidence ? { taskArtifactOwnerDeletionEvidence: ownerEvidence } : {}),
				detachedArtifactsPath: undefined,
				retainedArtifactsSuccessorPath: undefined,
				retainedArtifactsPlaceholderPath: undefined,
				retainedArtifactsUnknownPath: undefined,
				retainedArtifactsSideAuthority: "none",
				...(preauthorizedCleanup.artifactTree
					? {
							artifactTree: {
								...preauthorizedCleanup.artifactTree,
								detachedPath: undefined,
								completed: true as const,
							},
						}
					: {}),
			};
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: fail(
					"cleanup_pending",
					"Saved session artifacts are removed; owner cleanup is durably preauthorized.",
					artifactCompletionCleanup,
				),
			});
			if (ownerEvidence && cleanupTarget.taskArtifactOwnerRetired !== true) {
				const ownerPending = await persistFreshTaskArtifactOwnerRetirement(artifactCompletionCleanup);
				if (ownerPending) return ownerPending;
			}
			const ownerNamespaceRetained =
				cleanupTarget.taskArtifactOwnerPayloadRetired === true &&
				cleanupTarget.taskArtifactOwnerNamespaceRetained === true;
			const transcriptPhaseCleanup: CleanupEvidence = {
				...cleanupWithFreshOwnerPayload(artifactCompletionCleanup),
				phase: ownerNamespaceRetained ? "artifacts" : "transcript",
				artifactsRemoved: true,
				artifactsAbsentAtAuthorization: undefined,
				...(artifactCompletionCleanup.artifactTree
					? {
							artifactTree: {
								...artifactCompletionCleanup.artifactTree,
								detachedPath: undefined,
								completed: true as const,
							},
						}
					: {}),
			};
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: fail(
					"cleanup_pending",
					"Saved session artifacts and owner cleanup are durably recorded; transcript cleanup is preauthorized.",
					transcriptPhaseCleanup,
				),
			});
			if (!pathIsAbsent(canonicalArtifactsPath))
				return await publishCanonicalArtifactReappearance(transcriptPhaseCleanup);
			if (transcriptCleanupAuthorityIsAbsent() && retainedTranscriptIdentityIsAbsentFromParent())
				return fail(
					"cleanup_pending",
					"Saved session cleanup remains pending because transcript authority disappeared without native deletion proof.",
					transcriptPhaseCleanup,
				);
			if (!transcriptParentMatchesPersistedIdentity())
				return fail(
					"cleanup_pending",
					"Saved session cleanup is pending because transcript parent identity changed before exact mutation.",
					transcriptPhaseCleanup,
				);
			try {
				deleted = await validated.storage.deleteSessionVerified(
					{
						...cleanupTarget,
						...storageOwnerFields(),
						expectedArtifactsIdentity: undefined,
						detachedArtifactsPath: undefined,
						artifactsRemoved: true,
					},
					validated.inspectProtocol,
					verifyArtifactQuarantineAliasesAreAbsent,
					retainedArtifactNamespaceIsScrubbed,
				);
			} catch (error) {
				if (error instanceof Error && error.message.startsWith("task_artifact_owner_"))
					return await publishTaskArtifactOwnerPending(error, transcriptPhaseCleanup);
				if (error instanceof SessionDeleteVerificationError && error.kind === "artifacts")
					return await publishCanonicalArtifactReappearance(transcriptPhaseCleanup);
				if (error instanceof SessionDeleteVerificationError)
					return fail(
						"invalid_input",
						`Saved session deletion verification failed (${error.kind}): ${error.message}`,
					);
				if (freshPayloadRetirementForThisAttempt)
					return await publishTaskArtifactOwnerPending(error, transcriptPhaseCleanup);
				return fail(
					"unavailable",
					`Unable to delete saved session transcript: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (deleted.kind === "deleted" && !pathIsAbsent(canonicalArtifactsPath))
				return await publishCanonicalArtifactReappearance(transcriptPhaseCleanup);
			if (deleted.kind === "deleted" && !artifactQuarantineAliasesAreAbsent(false))
				return await publishCanonicalArtifactReappearance(
					transcriptPhaseCleanup,
					"Saved session cleanup is pending in artifacts: a planned quarantine alias reappeared during transcript cleanup.",
				);
		}
		if (deleted.kind === "deleted" && !artifactQuarantineAliasesAreAbsent(false))
			return await publishCanonicalArtifactReappearance(
				preauthorizedCleanup,
				"Saved session cleanup is pending in artifacts: a planned quarantine alias remains before terminal completion.",
			);
		const retainedRootArtifactsPlan = durableArtifactsPlan;
		if (deleted.kind === "cleanup_pending") {
			if (deleted.phase === "task_artifact_owner" && !deleted.artifactsRemoved)
				return await publishTaskArtifactOwnerPending(deleted.error.message);
			const ownerEvidence =
				deleted.taskArtifactOwnerDeletionEvidence ?? cleanupTarget.taskArtifactOwnerDeletionEvidence;
			const ownerRetired = deleted.taskArtifactOwnerRetired ?? cleanupTarget.taskArtifactOwnerRetired;
			const ownerPayloadRetired =
				deleted.taskArtifactOwnerPayloadRetired ?? cleanupTarget.taskArtifactOwnerPayloadRetired;
			const ownerNamespaceRetained =
				deleted.taskArtifactOwnerNamespaceRetained ?? cleanupTarget.taskArtifactOwnerNamespaceRetained;
			const retainedOwnerNamespace = ownerPayloadRetired === true && ownerNamespaceRetained === true;
			const ownerContinuation =
				deleted.taskArtifactOwnerRetirementContinuation ?? cleanupTarget.taskArtifactOwnerRetirementContinuation;
			const ownerOutcome = deleted.taskArtifactOwnerRetirementOutcome
				? taskArtifactOwnerRetirementDisposition(deleted.taskArtifactOwnerRetirementOutcome)
				: ownerRetirementOutcome;
			const transcriptDeleted =
				deleted.taskArtifactOwnerTranscriptDeleted === true || ownerTranscriptDeleted === true;
			const ownerError =
				deleted.phase === "task_artifact_owner" || deleted.error.message.startsWith("task_artifact_owner_")
					? taskArtifactOwnerFailureDiagnostic(deleted.error)
					: undefined;
			const publicPhase =
				retainedOwnerNamespace || deleted.phase === "task_artifact_owner" ? "artifacts" : deleted.phase;
			const pending = fail(
				"cleanup_pending",
				`Saved session cleanup is pending in ${publicPhase}: ${deleted.error.message}`,
				{
					cleanupReceiptVersion: 1,
					phase: publicPhase,
					...(ownerEvidence && (deleted.phase === "task_artifact_owner" || retainedOwnerNamespace)
						? { artifactsRemoved: true }
						: {}),
					...(ownerEvidence ? { taskArtifactOwnerDeletionEvidence: ownerEvidence } : {}),
					...(ownerContinuation ? { taskArtifactOwnerRetirementContinuation: ownerContinuation } : {}),
					...(ownerOutcome ? { taskArtifactOwnerRetirementOutcome: ownerOutcome } : {}),
					...(ownerPayloadRetired ? { taskArtifactOwnerPayloadRetired: true as const } : {}),
					...(ownerNamespaceRetained ? { taskArtifactOwnerNamespaceRetained: true as const } : {}),
					...(ownerRetired ? { taskArtifactOwnerRetired: true as const } : {}),
					...(transcriptDeleted ? { taskArtifactOwnerTranscriptDeleted: true as const } : {}),
					...(ownerError ? { taskArtifactOwnerCleanupError: ownerError } : {}),
					sessionId: validated.target.sessionId,
					sessionsRoot: validated.target.sessionsRoot,
					transcriptPath: validated.target.transcriptPath,
					cwd: validated.target.cwd,
					metadataRoot: validated.metadataRoot,
					transcriptIdentity: serializeCleanupIdentity(deleted.transcriptIdentity),
					transcriptParentIdentity: preauthorizedCleanup.transcriptParentIdentity,
					...(deleted.phase === "artifacts" && deleted.artifactsIdentity
						? { artifactsIdentity: serializeCleanupIdentity(deleted.artifactsIdentity) }
						: {}),
					...(deleted.phase === "artifacts" && deleted.artifactsIdentity && durableArtifactsPlan
						? {
								artifactTree: {
									identity: serializeCleanupIdentity(deleted.artifactsIdentity),
									snapshot: deleted.artifactsTree,
									plannedPath: durableArtifactsPlan,
									...(deleted.detachedArtifactsPath ? { detachedPath: deleted.detachedArtifactsPath } : {}),
								},
							}
						: {}),
					...(deleted.phase === "artifacts" ? { detachedArtifactsPath: deleted.detachedArtifactsPath } : {}),
					...(deleted.phase === "artifacts" && deleted.retainedSuccessorPath
						? { retainedArtifactsSuccessorPath: deleted.retainedSuccessorPath }
						: {}),
					...(deleted.phase === "artifacts" && deleted.retainedPlaceholderPath
						? { retainedArtifactsPlaceholderPath: deleted.retainedPlaceholderPath }
						: {}),
					...(deleted.phase === "artifacts" && deleted.retainedUnknownPath
						? { retainedArtifactsUnknownPath: deleted.retainedUnknownPath }
						: {}),
					...(deleted.phase === "artifacts"
						? {
								retainedArtifactsSideAuthority: [
									deleted.retainedSuccessorPath,
									deleted.retainedPlaceholderPath,
									deleted.retainedUnknownPath,
								].some(candidate => candidate !== undefined)
									? ("retained" as const)
									: ("none" as const),
							}
						: {}),
					...(deleted.phase === "transcript" && deleted.detachedTranscriptPath
						? { detachedTranscriptPath: deleted.detachedTranscriptPath }
						: {}),
					...(deleted.phase === "transcript" && deleted.retainedSuccessorPath
						? { retainedTranscriptSuccessorPath: deleted.retainedSuccessorPath }
						: {}),
					...(deleted.phase === "transcript" && deleted.retainedPlaceholderPath
						? { retainedTranscriptPlaceholderPath: deleted.retainedPlaceholderPath }
						: {}),
					...(deleted.phase === "transcript" && deleted.retainedUnknownPath
						? { retainedTranscriptUnknownPath: deleted.retainedUnknownPath }
						: {}),
					...(deleted.phase === "transcript" ? { artifactsRemoved: true } : {}),
					...(deleted.phase === "transcript" &&
					retainedRootArtifactsPlan &&
					cleanupTarget.expectedArtifactsIdentity
						? {
								artifactTree: {
									identity: serializeCleanupIdentity(cleanupTarget.expectedArtifactsIdentity),
									snapshot: cleanupTarget.expectedArtifactsTree!,
									plannedPath: retainedRootArtifactsPlan,
									completed: true as const,
								},
							}
						: {}),
					...(deleted.phase === "transcript" && preauthorizedCleanup.artifactTree
						? {
								artifactTree: {
									...preauthorizedCleanup.artifactTree,
									detachedPath: undefined,
									completed: true as const,
								},
							}
						: {}),
					...(cleanupTarget.plannedArtifactsPath
						? { plannedArtifactsPath: cleanupTarget.plannedArtifactsPath }
						: {}),
					...(cleanupTarget.plannedTranscriptPath
						? { plannedTranscriptPath: cleanupTarget.plannedTranscriptPath }
						: {}),
				},
			);
			await broker.ledger.transition(identity, "effect_started", { intendedSessionId: id, response: pending });
			return pending;
		}
		if (
			deleted.kind === "deleted" &&
			cleanupTarget.taskArtifactOwnerPayloadRetired === true &&
			cleanupTarget.taskArtifactOwnerNamespaceRetained === true
		) {
			if (!logicalTranscriptRetirementMatches())
				return await publishTaskArtifactOwnerPending(
					"task_artifact_owner_transcript_disposition_mismatch",
					preauthorizedCleanup,
				);
			if (record) await appendSessionDeletedEvidence(broker, record);
			const residual = fail(
				"cleanup_pending",
				"Transcript retirement is complete; the task-artifact owner namespace remains pending in artifacts.",
				{
					...cleanupWithFreshOwnerPayload(preauthorizedCleanup),
					phase: "artifacts",
					artifactsRemoved: true,
					artifactsAbsentAtAuthorization: undefined,
					taskArtifactOwnerTranscriptDeleted: true,
				},
			);
			await broker.ledger.transition(identity, "effect_started", { intendedSessionId: id, response: residual });
			return residual;
		}

		const completion = { ok: true, result: { sessionId: id } } as const;
		if (metadataCleanup.lifecycleFiles?.length) {
			await broker.ledger.transition(identity, "effect_started", {
				intendedSessionId: id,
				response: fail(
					"cleanup_pending",
					"Lifecycle metadata cleanup is preauthorized for durable reconciliation.",
					metadataCleanup,
				),
			});
			const reconciled = await reconcileLifecycleCleanup(broker, identity, metadataCleanup, completion);
			if (!reconciled.ok) return reconciled;
		}
		// Persist exact retirement authority in the broker-owned index only. These
		// identity fields are deliberately not added to `completion`, so the public
		// lifecycle response remains the credential-free `{ sessionId }` contract.
		if (record) await appendSessionDeletedEvidence(broker, record);
		return completion;
	}
	if (operation === "session.reconcile_uncertain") {
		return await executeUncertainRetirement(broker, input, identity, undefined);
	}
	return fail("invalid_input", "Unknown lifecycle operation.");
}

async function appendSessionDeletedEvidence(broker: Broker, record: IndexedSession): Promise<void> {
	await broker.index.append({
		type: "session_deleted",
		sessionId: record.sessionId,
		locator: record.locator,
		endpointGeneration: record.endpointGeneration,
		pid: record.pid,
		...(record.processIncarnation === undefined ? {} : { processIncarnation: record.processIncarnation }),
		...(record.hostIncarnation === undefined ? {} : { hostIncarnation: record.hostIncarnation }),
		...(record.endpointMtimeMs === undefined ? {} : { endpointMtimeMs: record.endpointMtimeMs }),
		...(record.endpointFileId === undefined ? {} : { endpointFileId: record.endpointFileId }),
		...(record.lifecycleRequestId === undefined ? {} : { lifecycleRequestId: record.lifecycleRequestId }),
	});
}

async function exactCleanupProof(
	broker: Broker,
	root: string | undefined,
	id: string | undefined,
	expected: EffectMarker | undefined,
	evidence: { artifact: LifecycleFailureArtifact } | undefined,
	proofBudget?: LifecycleProofBudget,
	allowObservedWindowsReadyExit = false,
): Promise<LifecycleCleanupProof | undefined> {
	const rollback = evidence?.artifact.rollback;
	const durableRollbackComplete =
		rollback?.fenced === true &&
		rollback.runtimeRemoved &&
		rollback.hostStopped &&
		rollback.brokerRegistrationReleased;
	// Windows deliberately keeps the failure receipt incomplete because its
	// directory-entry publication cannot be flushed. A broker-observed
	// ready-then-exit can still authorize the separate ledger-backed exact
	// artifact cleanup below when process, endpoint, and registration absence
	// are independently verified.
	const observedWindowsReadyExit =
		process.platform === "win32" &&
		allowObservedWindowsReadyExit &&
		rollback?.fenced === false &&
		rollback.runtimeRemoved === false &&
		rollback.hostStopped === false &&
		rollback.brokerRegistrationReleased === false;
	if (!lifecycleProofWithinDeadline(proofBudget)) return undefined;
	if (
		!root ||
		!id ||
		!expected ||
		(!durableRollbackComplete && !observedWindowsReadyExit) ||
		observeProcess(expected.pid, expected.incarnation, value => processIncarnationForBroker(broker, value)) !==
			"exited"
	)
		return undefined;
	if (!lifecycleProofWithinDeadline(proofBudget)) return undefined;
	if (!(await endpointRemoved(root, id))) return undefined;
	if (!lifecycleProofWithinDeadline(proofBudget)) return undefined;
	await broker.index.refresh();
	if (!lifecycleProofWithinDeadline(proofBudget)) return undefined;
	if (rollback.endpointGeneration === null) {
		if (broker.index.hasHostRegistrationForLifecycle(id, expected.pid, expected.effectMarker)) return undefined;
		if (!lifecycleProofWithinDeadline(proofBudget)) return undefined;
		return {
			processExited: true,
			endpointRemoved: true,
			hostUnregistered: { state: "not_registered" },
			rollback: {
				endpointGeneration: null,
				fenced: true,
				runtimeRemoved: true,
				hostStopped: true,
				brokerRegistrationReleased: true,
			},
		};
	}
	const registration = broker.index.findHostRegistration(
		id,
		rollback.endpointGeneration,
		expected.pid,
		expected.effectMarker,
	);
	const hostUnregistered = registration ? broker.index.hostUnregisteredAfter(registration) : undefined;
	return hostUnregistered && lifecycleProofWithinDeadline(proofBudget)
		? {
				processExited: true,
				endpointRemoved: true,
				hostUnregistered: { state: "unregistered", ...hostUnregistered },
				rollback: {
					endpointGeneration: rollback.endpointGeneration,
					fenced: true,
					runtimeRemoved: true,
					hostStopped: true,
					brokerRegistrationReleased: true,
				},
			}
		: undefined;
}

function validateLifecycleDeleteMetadataBinding(
	broker: Broker,
	operation: string,
	input: Input,
	identity: string,
	cleanup: CleanupEvidence,
): BrokerResponse | undefined {
	if (operation !== "session.delete")
		return fail("terminal_uncertain", "Lifecycle delete metadata cleanup is not authorized for this operation.");
	const requestedId = sessionId(input);
	const cwd = lifecycleCwd(input);
	const requestedRoot = stateRoot(input, cwd);
	const canonicalRequestedRoot = requestedRoot ? canonicalExistingPath(requestedRoot) : undefined;
	if (
		!requestedId ||
		!isCanonicalSessionId(requestedId) ||
		!cwd ||
		!requestedRoot ||
		!hasDefaultStateRoot(cwd, requestedRoot) ||
		!canonicalRequestedRoot ||
		cleanup.sessionId !== requestedId ||
		!cleanup.metadataRoot ||
		canonicalExistingPath(cleanup.metadataRoot) !== canonicalRequestedRoot
	)
		return fail("terminal_uncertain", "Lifecycle delete metadata cleanup does not match the normalized request.");
	const recordedRoot = broker.ledger.get(identity)?.effectIntent?.stateRoot;
	if (recordedRoot && canonicalExistingPath(recordedRoot) !== canonicalRequestedRoot)
		return fail("terminal_uncertain", "Lifecycle delete metadata cleanup does not match the recorded workspace.");
	return undefined;
}

export interface LifecycleExecutionOutcome {
	response: BrokerResponse;
	/** Internal proof from waitForClose, never accepted from callers or persisted as a response. */
	idleHostExited?: IndexedSession;
	durableEffects?: LifecycleDurableEffectsReceipt;
	startupFailure?: LifecycleStartupFailureReceipt;
	deferredArtifactCleanup?: () => Promise<void>;
}

export function classifyLateAdmissionSpawnFailure(
	response: BrokerResponse,
	effectIntent: LifecycleEffectIntentWithDeadline | undefined,
	now: number,
	messageSource: BrokerResponse,
): BrokerResponse {
	if (
		response.ok ||
		response.error.code !== "spawn_failed" ||
		effectIntent?.childOwnershipEstablished !== true ||
		effectIntent.admissionCleanupDeadlineAt === undefined ||
		now < effectIntent.admissionCleanupDeadlineAt
	)
		return response;
	return {
		...response,
		error: { code: "terminal_uncertain", message: terminalUncertainStartupMessage(messageSource) },
	};
}

/** Returns the response together with every durable lifecycle fact needed for truthful replay. */
export async function executeLifecycle(
	broker: Broker,
	operation: string,
	input: Input,
	identity: string,
	cleanup?: CleanupEvidence,
): Promise<LifecycleExecutionOutcome> {
	if (input.body !== undefined)
		return { response: fail("invalid_input", "Lifecycle body is unsupported; use session.revise for prompt edits.") };
	const timing = lifecycleTiming(broker);
	let proofBudget = lifecycleProofBudgetFromInput(broker, input);
	if (!proofBudget)
		proofBudget = lifecycleProofBudgetFromEffectIntent(broker, broker.ledger.get(identity)?.effectIntent);
	if (operation === "session.reconcile_uncertain" && cleanup && isLifecycleRetirementCleanup(cleanup)) {
		const shapeValidation = validateLifecycleCleanupShape(cleanup);
		if (shapeValidation) return { response: shapeValidation };
		return { response: await executeUncertainRetirement(broker, input, identity, cleanup) };
	}
	if (cleanup?.phase === "metadata") {
		if (operation !== "session.delete")
			return {
				response: fail(
					"terminal_uncertain",
					"Legacy metadata cleanup is not authorized for this lifecycle operation.",
				),
			};
		const migrated = legacyMetadataCleanupPlan(cleanup);
		if (!migrated)
			return {
				response: fail(
					"terminal_uncertain",
					"Legacy metadata cleanup replay lacks immutable identity-bound intent.",
				),
			};
		const binding = validateLifecycleDeleteMetadataBinding(broker, operation, input, identity, migrated);
		if (binding) return { response: binding };
		await broker.ledger.transition(identity, "effect_started", {
			response: fail(
				"cleanup_pending",
				"Legacy lifecycle metadata cleanup is preauthorized for durable reconciliation.",
				migrated,
			),
		});
		return {
			response: await reconcileLifecycleCleanup(
				broker,
				identity,
				migrated,
				{
					ok: true,
					result: { sessionId: migrated.sessionId },
				},
				proofBudget,
			),
		};
	}
	if (cleanup?.phase === "lifecycle") {
		const shapeValidation = validateLifecycleCleanupShape(cleanup);
		if (shapeValidation) return { response: shapeValidation };
		if (cleanup.lifecycleDeleteMetadata === true || operation === "session.delete") {
			const binding = validateLifecycleDeleteMetadataBinding(broker, operation, input, identity, cleanup);
			if (binding) return { response: binding };
		}
		const reconciled = await reconcileLifecycleCleanup(
			broker,
			identity,
			cleanup,
			operation === "session.delete"
				? { ok: true, result: { sessionId: cleanup.sessionId } }
				: fail("spawn_failed", "No ready SDK endpoint remains available."),
			proofBudget,
		);
		return {
			response:
				operation === "session.delete"
					? reconciled
					: classifyLateAdmissionSpawnFailure(
							reconciled,
							broker.ledger.get(identity)?.effectIntent,
							timing.now(),
							reconciled,
						),
		};
	}
	let idleHostExited: IndexedSession | undefined;
	const response = await executeLifecycleResponse(broker, operation, input, identity, cleanup, record => {
		idleHostExited = record;
	});
	// Release never owns launch artifacts, including after an ambiguous acknowledgement.
	if (operation === "session.release_idle") return { response };
	const entry = broker.ledger.get(identity);
	if (!proofBudget) proofBudget = lifecycleProofBudgetFromEffectIntent(broker, entry?.effectIntent);
	const priorDurableEffects = entry?.durableEffects;
	const evidenceCwd = entry?.effectIntent?.worktree?.worktreePath ?? lifecycleCwd(input);
	const root = entry?.effectIntent?.stateRoot ?? stateRoot(input, evidenceCwd);
	const marker =
		entry?.effectMarker && entry.intendedSessionId && root
			? await readEffectMarker(lifecycleMarkerPath(root, entry.intendedSessionId))
			: undefined;
	const expected = marker && marker.effectMarker === entry?.effectMarker ? marker : undefined;
	const evidence =
		root && entry?.intendedSessionId && expected
			? await readLifecycleFailureArtifact(
					lifecycleFailurePath(root, entry.intendedSessionId, expected.effectMarker),
					expected,
				)
			: undefined;
	const cleanupProof = await exactCleanupProof(
		broker,
		root,
		entry?.intendedSessionId,
		expected,
		evidence,
		proofBudget,
		!response.ok ? response.error.code === "ready_then_exited" : false,
	);
	const startupFailure: LifecycleStartupFailureReceipt | undefined =
		evidence && !response.ok
			? {
					artifactDigest: evidence.digest,
					message: evidence.artifact.message,
					phase: evidence.artifact.phase,
					reason: evidence.artifact.reason,
					...(evidence.artifact.code === undefined
						? {}
						: { code: evidence.artifact.code, details: evidence.artifact.details }),
					rollback: {
						endpointGeneration: evidence.artifact.rollback.endpointGeneration,
						fenced: evidence.artifact.rollback.fenced,
						runtimeRemoved: evidence.artifact.rollback.runtimeRemoved,
						hostStopped: evidence.artifact.rollback.hostStopped,
						brokerRegistrationReleased: evidence.artifact.rollback.brokerRegistrationReleased,
					},
					...(cleanupProof ? { cleanupProof } : {}),
				}
			: undefined;
	const durableEffectsBody: Omit<LifecycleDurableEffectsReceipt, "digest"> = {
		...(priorDurableEffects?.worktree ? { worktree: priorDurableEffects.worktree } : {}),
		...(evidence?.artifact.transcript
			? {
					transcript: {
						identityDigest: createHash("sha256")
							.update(canonicalJson(evidence.artifact.transcript.identity))
							.digest("hex"),
						contentDigest: evidence.artifact.transcript.digest,
					},
				}
			: {}),
		...(startupFailure ? { startup: startupFailure } : {}),
	};
	const durableEffects =
		Object.keys(durableEffectsBody).length > 0
			? {
					...durableEffectsBody,
					digest: createHash("sha256").update(canonicalJson(durableEffectsBody)).digest("hex"),
				}
			: undefined;
	const lifecycleCleanupResponse =
		evidence && root && entry?.intendedSessionId && expected && cleanupProof
			? await (async () => {
					const cleanupIntent = lifecycleCleanupPlan(root, entry.intendedSessionId!, expected, evidence);
					if (!lifecycleProofWithinDeadline(proofBudget))
						return fail(
							"terminal_uncertain",
							"Lifecycle cleanup proof exceeded its cleanup deadline.",
							cleanupIntent,
						);
					await broker.ledger.transition(identity, "effect_started", {
						response: fail(
							"cleanup_pending",
							"Lifecycle failure cleanup is preauthorized for durable reconciliation.",
							cleanupIntent,
						),
					});
					if (!lifecycleProofWithinDeadline(proofBudget))
						return fail(
							"terminal_uncertain",
							"Lifecycle cleanup proof exceeded its cleanup deadline.",
							cleanupIntent,
						);
					return reconcileLifecycleCleanup(broker, identity, cleanupIntent, undefined, proofBudget);
				})()
			: undefined;
	if (
		lifecycleCleanupResponse &&
		!lifecycleCleanupResponse.ok &&
		lifecycleCleanupResponse.error.code !== "spawn_failed"
	)
		return {
			response: lifecycleCleanupResponse,
			...(durableEffects ? { durableEffects } : {}),
			...(startupFailure ? { startupFailure } : {}),
		};
	const provenExpected = expected;
	const provenRoot = root;
	const provenId = entry?.intendedSessionId;
	let provenDeadCleanup = false;
	if (provenExpected && provenRoot && provenId && lifecycleProofWithinDeadline(proofBudget)) {
		const processExited =
			observeProcess(provenExpected!.pid, provenExpected!.incarnation, value =>
				processIncarnationForBroker(broker, value),
			) === "exited";
		if (processExited && lifecycleProofWithinDeadline(proofBudget)) {
			const endpointGone = await endpointRemoved(provenRoot!, provenId!);
			provenDeadCleanup = endpointGone && lifecycleProofWithinDeadline(proofBudget);
		}
	}
	const terminalResponse: BrokerResponse =
		!response.ok &&
		entry?.effectMarker &&
		(operation === "session.create" || operation === "session.fork" || operation === "session.resume")
			? entry.effectIntent?.childOwnershipEstablished === false
				? response
				: response.error.code === "endpoint_unreadable"
					? response
					: // An unreadable/corrupt endpoint is already the fail-closed honest
						// terminal classification (it names the artifact, not the
						// child); the reconciliation wrapper must not erase it.
						response.error.code === "ready_then_exited" && (cleanupProof || provenDeadCleanup)
						? {
								...response,
								...(durableEffects ? { durableEffects } : {}),
								...(startupFailure ? { startupFailure } : {}),
							}
						: startupFailure && cleanupProof
							? {
									ok: false,
									error:
										startupFailure.code === SDK_STARTUP_SESSION_HELD_CODE
											? hostHeldRefusalError(entry.intendedSessionId!, startupFailure)
											: startupFailure.code
												? {
														code: startupFailure.code,
														message: startupFailure.message,
														details: startupFailure.details as ModelProfileErrorDetails,
														endpoint: "unavailable" as const,
													}
												: {
														code: "spawn_failed",
														message: startupFailure.message,
														endpoint: "unavailable" as const,
													},
									...(durableEffects ? { durableEffects } : {}),
									startupFailure,
								}
							: provenDeadCleanup && response.error.code !== "terminal_uncertain"
								? response
								: {
										ok: false,
										error: {
											code: "terminal_uncertain",
											message: terminalUncertainStartupMessage(response),
										},
										...(durableEffects ? { durableEffects } : {}),
										...(startupFailure ? { startupFailure } : {}),
									}
			: response;
	// The extended proof window may reconcile artifacts after the original
	// admission deadline, but cannot retroactively prove a timely spawn failure.
	return {
		response: classifyLateAdmissionSpawnFailure(terminalResponse, entry?.effectIntent, timing.now(), response),
		...(idleHostExited ? { idleHostExited } : {}),
		...(durableEffects ? { durableEffects } : {}),
		...(startupFailure ? { startupFailure } : {}),
	};
}

/**
 * The live SDK demand count of the session endpoint this process serves, or
 * `undefined` while this process serves no endpoint. Observer-only sockets are
 * excluded by {@link SessionHostRuntimeEvidence.observerClients}.
 *
 * Only the SDK session runtime owns the real socket table, so it publishes a
 * reader here instead of every consumer re-deriving attachment from the OS.
 * Consumers must treat `undefined` as "no evidence" and never as "detached".
 */
export type SessionHostAttachmentReader = () => number;

/** What one serving runtime reports about itself while its transport is up. */
export interface SessionHostRuntimeEvidence {
	/** This runtime's own live SDK client/socket subscription count. */
	attachedClients: SessionHostAttachmentReader;
	/** Optional subset of attached sockets that only observes the host. */
	observerClients?: SessionHostAttachmentReader;
	/** One authoritative lease held by every admitted or continuing work state. */
	workLease: SessionWorkLease;
}

/** One runtime's live publication, retractable only by its owner. */
export interface SessionHostRuntimePublication {
	/**
	 * Withdraws the evidence this handle published. Idempotent, and never able
	 * to touch a sibling runtime's evidence.
	 */
	retract(): void;
}

/**
 * Every runtime in this process that currently serves an SDK endpoint.
 *
 * A process can serve more than one at a time: an identity-rotating control op
 * starts the successor before the predecessor's deferred stop runs. A single
 * global slot let that predecessor's teardown retract the live successor's
 * reader and manufacture "no evidence" for a host with clients attached, so
 * publications are held per runtime and retracted only through their own handle.
 */
const sessionHostRuntimes = new Set<SessionHostRuntimeEvidence>();

/**
 * Publishes this runtime's own liveness evidence for the lifetime of its
 * transport. Retraction goes through the returned handle, so a runtime can only
 * ever withdraw evidence it owns.
 */
export function publishSessionHostRuntimeEvidence(evidence: SessionHostRuntimeEvidence): SessionHostRuntimePublication {
	const published: SessionHostRuntimeEvidence = { ...evidence };
	sessionHostRuntimes.add(published);
	return {
		retract(): void {
			sessionHostRuntimes.delete(published);
		},
	};
}

/**
 * This process's currently demanding SDK client count, summed across every
 * serving runtime, or `undefined` when no runtime publishes a readable count
 * (before startup, after teardown, or when every reader itself fails). Never
 * guesses: absence of a reader is absence of evidence.
 */
export function sessionHostAttachedClients(): number | undefined {
	let total: number | undefined;
	for (const { attachedClients, observerClients } of sessionHostRuntimes) {
		let count: number;
		try {
			count = attachedClients();
		} catch {
			continue;
		}
		if (!Number.isSafeInteger(count) || count < 0) continue;
		let observers = 0;
		if (observerClients) {
			try {
				const observed = observerClients();
				if (Number.isSafeInteger(observed) && observed >= 0) observers = Math.min(count, observed);
			} catch {
				// If the observer subset is unavailable, retain the full attachment
				// count. Losing positive demand evidence is fail-closed.
			}
		}
		total = (total ?? 0) + count - observers;
	}
	return total;
}

/**
 * Whether any runtime in this process still holds its authoritative work lease.
 *
 * Positive evidence only: a runtime that publishes nothing, or whose reader
 * fails, reports no work, so this can never keep an abandoned host alive.
 */
export function sessionHostWorkLeaseActive(): boolean {
	for (const { workLease } of sessionHostRuntimes) {
		try {
			if (workLease.isHeld()) return true;
		} catch {}
	}
	return false;
}

/**
 * How often a live broker re-checks its own session registrations against OS
 * process liveness.
 *
 * This sweep can never disturb healthy work: a registration is dropped only when
 * `observeProcess` proves its exact published process identity exited. A live
 * replacement at the same pid retires the stale registration without being
 * signaled. One minute keeps `gjc_sessions`/`session.get_endpoint` from
 * advertising a corpse for longer than a single poll while costing one index
 * refresh per minute on an otherwise idle broker.
 */
export const BROKER_DEAD_REGISTRATION_SWEEP_MS = 60_000;

/**
 * Dead rows processed per sweep (reaps and terminal-uncertain receipts). Each
 * receipt or reap is its own locked index transaction, so an uncapped sweep
 * over a long-lived index turns one broker into a continuous holder of the
 * shared session-index lock and starves unrelated `gjc` launches out of their
 * bounded retry budget. Surplus dead rows are handled by later sweeps.
 */
export const BROKER_DEAD_REGISTRATION_SWEEP_LIMIT = 64;

/** One reaped registration, as recorded by {@link reapDeadSessionRegistrations}. */
export interface ReapedSessionRegistration {
	sessionId: string;
	pid: number;
	endpointGeneration: number;
}

/**
 * Drops every indexed session registration whose host process is provably gone.
 *
 * Proof of death is positive, never inferred from a missing liveness proof:
 * `observeProcess` reports "exited" only on ESRCH or on a readable OS process
 * incarnation that differs from the recorded one (a reused pid). A stale or
 * missing heartbeat merely makes a session read as not-live — the host may
 * still be running ahead of the next heartbeat checkpoint pass, so it is never
 * grounds for a reap. EPERM and unreadable incarnations stay "uncertain", so an
 * alien or unreadable process is never mistaken for a dead one. Terminal
 * identities are retained; terminal-uncertain rows stay fenced and retained too,
 * but positive process-exit proof records their exact idempotent receipt.
 * Identity-level rows let the sweep retire a dead losing root without disturbing
 * the surviving authority.
 */
export async function reapDeadSessionRegistrations(
	broker: BrokerIndex,
	limit = BROKER_DEAD_REGISTRATION_SWEEP_LIMIT,
): Promise<ReapedSessionRegistration[]> {
	await broker.index.refresh();
	const dead = broker.index.listSessionIdentities().filter(session => {
		if (session.terminal) return false;
		const recordedIncarnation = session.hostIncarnation ?? session.processIncarnation;
		return (
			observeProcess(session.pid, recordedIncarnation, pid => processIncarnationForBroker(broker, pid)) === "exited"
		);
	});
	const reaped: ReapedSessionRegistration[] = [];
	const maxRows = Math.max(0, limit);
	// Receipt sidecars do not change the indexed projection, so exclude rows whose
	// exact receipt already exists before applying the per-sweep cap; otherwise a
	// capped sweep would revisit the same prefix forever and never reach later rows.
	const pendingUncertain = await broker.index.pendingTerminalUncertainExitReceipts(
		dead.filter(session => session.terminalUncertain),
		maxRows,
	);
	for (const session of pendingUncertain) {
		// Terminal-uncertain rows stay fenced from authority changes, but positive
		// process-exit proof still yields its exact idempotent receipt.
		await broker.index.recordTerminalUncertainExitReceipt(session);
	}
	// One shared per-sweep budget covers both categories so a mixed batch never
	// exceeds the documented cap (and its index-lock contention bound).
	const remainingRows = Math.max(0, maxRows - pendingUncertain.length);
	for (const session of dead.filter(session => !session.terminalUncertain).slice(0, remainingRows)) {
		if (!(await broker.index.unregisterIfCurrent(session, "process_exited"))) {
			// A process-proven dead superseded generation stays fenced from current
			// authority, but its exact exit receipt must still be recorded.
			await broker.index.recordDeadHistoricalIdentityReceipt(session);
			continue;
		}
		const record = {
			sessionId: session.sessionId,
			pid: session.pid,
			endpointGeneration: session.endpointGeneration,
		};
		reaped.push(record);
		logger.warn("sdk broker reaped a session registration whose host process is gone", record);
	}
	return reaped;
}

/**
 * Runs {@link reapDeadSessionRegistrations} on {@link BROKER_DEAD_REGISTRATION_SWEEP_MS}.
 * The timer is unref'd, so it never keeps an otherwise idle broker process alive.
 * Returns a disposer.
 */
export function startBrokerDeadRegistrationSweep(
	broker: Pick<Broker, "index">,
	intervalMs = BROKER_DEAD_REGISTRATION_SWEEP_MS,
): () => void {
	let running = false;
	const timer = setInterval(() => {
		if (running) return;
		running = true;
		void reapDeadSessionRegistrations(broker)
			.catch(error => {
				logger.warn("sdk broker dead-registration sweep failed", { error: String(error) });
			})
			.finally(() => {
				running = false;
			});
	}, intervalMs);
	timer.unref();
	return () => clearInterval(timer);
}
