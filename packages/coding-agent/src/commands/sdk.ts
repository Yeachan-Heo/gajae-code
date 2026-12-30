import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	exactRemoveDirectoryTree,
	exactUnlinkDirect,
	type NativeDirectoryTreeSnapshot,
	snapshotDirectoryTree,
} from "@gajae-code/natives";
import { getAgentDir, logger, postmortem } from "@gajae-code/utils";
import { CliParseError, Command } from "@gajae-code/utils/cli";
import { startupProjectEnvSnapshot, withoutUserFileEnv } from "@gajae-code/utils/env";
import { type ProjectEnvSnapshot, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { gjcChildInheritedEnv, projectEnvLaunchProvenanceMatches } from "@gajae-code/utils/shell-config";
import { discoverAppendSystemPromptFile, readAppendSystemPromptFile } from "../cli/append-system-prompt";
import type { Args as ParsedArgs } from "../cli/args";
import { isSafeSdkInternalAgentDir, scanPublicCommand } from "../cli/public-command-entry";
import { PublicCommandFailure } from "../cli/public-command-errors";
import { FileLockAcquireError, isFileLockAcquireTimeout } from "../config/file-lock";
import { parseModelString } from "../config/model-resolver";
import { Settings } from "../config/settings";
import { trustedCoordinatorEnv } from "../gjc-runtime/sidecar-bootstrap-env";
import { usePostmortemSignalExitAuthority } from "../lsp/client";
import { applyStartupModelProfiles, createSessionManager } from "../main";
import { initializeExtensions } from "../modes/runtime-init";
import { initTheme } from "../modes/theme/theme";
import { ACP_MCP_REQUEST_TIMEOUT_MS, ACP_MCP_STARTUP_HEADROOM_MS } from "../sdk/acp/mcp";
import { Broker } from "../sdk/broker/broker";
import {
	type BrokerStartupExitRecord,
	type BrokerStartupExitWriteStatus,
	writeBrokerStartupExitRecordBounded,
} from "../sdk/broker/broker-exit";
import {
	type BrokerRestartIntentWithIdentity,
	readBrokerDiscovery,
	readBrokerRestartIntent,
} from "../sdk/broker/discovery";
import { type EndpointFileRead, readEndpointFile } from "../sdk/broker/endpoint-authority";
import {
	BROKER_DISCOVERY_BUDGET,
	emitBrokerStartupTestSignal,
	reapBrokerTrampolineChild,
	reconcileBrokerGenerationForStartup,
	SDK_BROKER_AUTOSTART_ENV,
	withBrokerStartupLock,
} from "../sdk/broker/ensure";
import { waitForBrokerHandoffAcknowledgement, waitForBrokerHandoffDecision } from "../sdk/broker/hop";
import {
	BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG,
	type ProjectEnvLaunchProvenance,
	readBrokerLaunchEnvProvenanceFrame,
	writeBrokerLaunchEnvProvenanceFrame,
} from "../sdk/broker/launch-environment-provenance";
import {
	LifecycleFailurePublicationCleanupError,
	LifecycleReadinessCleanupError,
	type LifecycleTranscriptEvidence,
	readSessionLifecycleLaunchRequest,
	removeSessionLifecycleStartupCommit,
	type SessionLifecycleLaunchRequest,
	type SessionLifecycleTranscriptIdentity,
	sessionHostAttachedClients,
	sessionHostWorkLeaseActive,
	startBrokerDeadRegistrationSweep,
	writeSessionLifecycleFailure,
	writeSessionLifecycleReady,
	writeSessionLifecycleStartupCommit,
} from "../sdk/broker/lifecycle";
import { type BrokerLockRefusalCode, BrokerLockRefusedError } from "../sdk/broker/lock-refusal";
import { processIncarnation } from "../sdk/broker/process-incarnation";
import { resolveSdkInternalSpawnCommand } from "../sdk/broker/runtime";
import { type BrokerStartupFailure, writeBrokerStartupFailureMarker } from "../sdk/broker/startup-failure";
import { runSdkStderrDrainer } from "../sdk/broker/stderr-drainer";
import { renderSdkSearchTable, runSdkSearch, runSdkSessionCli } from "../sdk/cli";
import { renderSpawnTable, runSdkSpawn } from "../sdk/cli/master-cli";
import {
	attestationAgentDir,
	renderSpawnAnchorAttestation,
	runSpawnAnchorAttestation,
	spawnAnchorAttestationRestartNotice,
} from "../sdk/cli/spawn-anchor-attestation-cli";
import { runSdkGuidesCli } from "../sdk/guides/cli";
import { InheritedContextGate } from "../sdk/inherited-context";
import {
	type CreateLifecycleAgentSessionResult,
	createLifecycleAgentSession,
	type SdkLifecycleStartupOwner,
} from "../sdk/lifecycle-session";
import { getSecureLocalAuthority } from "../sdk/secure-local-authority";
import { listManagedSessionCandidates, resolveManagedSessionScope } from "../sdk/session-directory";
import type { ResumeSessionIdentity } from "../sdk/session-readonly/storage";
import {
	SdkStartupCapability,
	type SdkStartupFailure,
	type SdkStartupResult,
	type SdkStartupRollbackResult,
	SdkStartupRollbackTracker,
} from "../sdk/startup-capability";
import { runSdkServe, SdkServeError } from "../sdk/transport/serve-cli";
import { type AgentSession, isSessionDisposalIncompleteError } from "../session/agent-session";
import {
	HOST_SESSION_STORAGE_MODULE_ENV,
	hostStorageProbePath,
	loadHostSessionStorage,
	setBrokerLaunchHostSessionStorageEnvironment,
} from "../session/host-session-storage";
import {
	type CapturedSessionTranscriptSnapshot,
	CONFINE_LIFECYCLE_HOST_ERROR,
	SessionManager,
} from "../session/session-manager";
import { setSessionOwnerSurface } from "../session/session-ownership";
import { sessionOwnershipModeFor } from "../session/session-ownership-mode";

export { CONFINE_LIFECYCLE_HOST_ERROR };

export async function lifecycleArgs(
	request: SessionLifecycleLaunchRequest,
	cwd: string,
	agentDir: string,
): Promise<ParsedArgs> {
	const targetScope = await resolveManagedSessionScope({ cwd, agentDir });
	if (targetScope.kind !== "resolved") throw new Error(`Lifecycle session scope is invalid: ${targetScope.message}`);
	const forkSessionDir =
		request.operation === "session.fork" ? SessionManager.getDefaultSessionDir(cwd, agentDir) : undefined;
	// Bun has already copied the project dotenv into process.env. A matching or
	// dynamic declaration must not select an in-memory session. The exact "1"
	// check stays; an operator value the project does not declare is still honored.
	const inMemorySession =
		process.env.GJC_SDK_TEST_IN_MEMORY_SESSION === "1" &&
		trustedCoordinatorEnv("GJC_SDK_TEST_IN_MEMORY_SESSION", process.env, projectEnvSnapshot(cwd)) === "1";
	return {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		...(inMemorySession ? { noSession: true } : {}),
		...(request.operation === "session.resume" ? { resume: request.sessionPath } : {}),
		...(request.modelPreset ? { mpreset: request.modelPreset } : {}),
		// Explicit model pin (#4707): coordinator-resolved `provider/model`
		// selector applied exactly like CLI `--model`. createAgentSession
		// resolves it through the same staged selector resolver, and startup
		// model-profile application then overrides the activated profile with
		// this explicit selection (main.ts applyStartupModelProfilesWithPolicy),
		// matching `gjc --mpreset p --model m` precedence.
		...(request.modelId ? { model: request.modelId } : {}),
		...(request.operation === "session.fork"
			? {
					fork: request.sourceSessionPath ?? request.sourceSessionId,
					sessionDir: forkSessionDir,
				}
			: {}),
	};
}

/**
 * How long a session host tolerates losing the broker it was launched under
 * before treating itself as orphaned.
 *
 * Brokers route through the agent directory's session index and the host's
 * endpoint file, not through per-broker state, so a replacement broker for the
 * same agent directory reaches a host its predecessor launched. The window
 * therefore only runs while no live broker is published at all. It still has to
 * outlast a restart-shaped gap, because a broker that is merely slow to
 * republish must never cost a live host, but it must stay finite for an idle
 * host, or every broker that is gone for good leaks a detached
 * multi-hundred-megabyte host. A host holding its session-work lease is the one
 * exception: it never exits on broker absence, so a turn that never settles keeps
 * the host alive until it is closed or signalled.
 */
export const SESSION_HOST_BROKER_ABSENCE_GRACE_MS = 10 * 60_000;
const SESSION_HOST_BROKER_POLL_MS = 15_000;
const BROKER_STARTUP_MARKER_WRITE_TIMEOUT_MS = 1_000;
const BROKER_STARTUP_SIGNAL_EXIT_RECORD_WRITE_TIMEOUT_MS = 2_000;

async function writeBrokerStartupFailureMarkerBounded(
	agentDir: string,
	failure: BrokerStartupFailure,
): Promise<boolean> {
	const settled = Promise.withResolvers<boolean>();
	const abortController = new AbortController();
	const timer = setTimeout(() => {
		abortController.abort();
		settled.resolve(false);
	}, BROKER_STARTUP_MARKER_WRITE_TIMEOUT_MS);
	void writeBrokerStartupFailureMarker(agentDir, failure, abortController.signal).then(
		written => settled.resolve(written),
		() => settled.resolve(false),
	);
	const written = await settled.promise;
	clearTimeout(timer);
	return written;
}

async function waitForBrokerStartupTestGate(gateFile: string): Promise<void> {
	if (await Bun.file(gateFile).exists()) return;
	const directory = path.dirname(gateFile);
	const filename = path.basename(gateFile);
	await new Promise<void>((resolve, reject) => {
		let settled = false;
		let watcher: nodeFs.FSWatcher | undefined;
		const finish = (error?: unknown): void => {
			if (settled) return;
			settled = true;
			watcher?.close();
			if (error === undefined) resolve();
			else reject(error);
		};
		try {
			watcher = nodeFs.watch(directory, (_eventType, changed) => {
				if (String(changed) !== filename) return;
				void Bun.file(gateFile)
					.exists()
					.then(exists => {
						if (exists) finish();
					})
					.catch(finish);
			});
		} catch (error) {
			finish(error);
			return;
		}
		void Bun.file(gateFile)
			.exists()
			.then(exists => {
				if (exists) finish();
			})
			.catch(finish);
	});
}

/**
 * Whether a discovery observation identifies a broker at all (owner id, pid or
 * incarnation). Which broker it is does not matter to a session host: any live
 * broker for the agent directory can route to it.
 */
function isIdentifiedBrokerPublication(observation: unknown): boolean {
	if (!observation || typeof observation !== "object") return false;
	const { ownerId, pid, incarnation } = observation as {
		ownerId?: unknown;
		pid?: unknown;
		incarnation?: unknown;
	};
	return (
		(typeof ownerId === "string" && ownerId !== "") ||
		Number.isSafeInteger(pid) ||
		(typeof incarnation === "string" && incarnation !== "")
	);
}

/**
 * Resolves only once no live broker has been published for the agent directory
 * for the full grace window, and the host is not doing session work.
 *
 * Any identifiable publication resets the window, including one from a
 * replacement incarnation: the replacement routes through the shared session
 * index, so it can still reach this host. An unreadable or unidentifiable
 * publication is not proof of orphanhood but accrues against the same bound.
 *
 * `readWorkLease` reports whether the host's session-work lease is held. It
 * defaults to the lease the host's SDK runtime publishes (the AgentSession's
 * `sessionWorkLease`, registered by the notifications bus at host startup). A
 * turn in flight is never cut short by broker absence: the window keeps
 * accruing, but the host only exits once the lease is released. If the bound was
 * crossed during the turn, the host exits on the first poll after the turn ends.
 */
export async function watchSessionHostBrokerLiveness(deps: {
	agentDir: string;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	readDiscovery?: (agentDir: string) => Promise<unknown>;
	readWorkLease?: () => boolean;
	graceMs?: number;
	pollMs?: number;
}): Promise<void> {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? (async ms => await Bun.sleep(ms));
	const readDiscovery = deps.readDiscovery ?? readBrokerDiscovery;
	const readWorkLease = deps.readWorkLease ?? sessionHostWorkLeaseActive;
	const graceMs = deps.graceMs ?? SESSION_HOST_BROKER_ABSENCE_GRACE_MS;
	const pollMs = deps.pollMs ?? SESSION_HOST_BROKER_POLL_MS;
	let absentSince: number | null = null;
	for (;;) {
		let live: unknown = null;
		try {
			live = await readDiscovery(deps.agentDir);
		} catch {
			// Transient read failures are ambiguity, not proof of orphanhood.
		}
		if (isIdentifiedBrokerPublication(live)) {
			absentSince = null;
		} else {
			absentSince ??= now();
			if (now() - absentSince >= graceMs && !readWorkLease()) return;
		}
		await sleep(pollMs);
	}
}

/**
 * How long a session host that has served at least one client tolerates having
 * no client attached before treating itself as abandoned.
 *
 * This cannot fire during healthy work. "Attached" is the host's own live
 * demand count: observer-only sockets (such as an idle chat daemon) do not
 * reset the window, while an in-flight turn is reported separately. Only a
 * client that is actually demanding the host opens it, and 30 minutes is far
 * longer than any client
 * reconnect budget (ACP's is seconds), so a crashed-and-restarted client
 * reattaches long before the window closes.
 */
export const SESSION_HOST_DETACHED_IDLE_GRACE_MS = 30 * 60_000;

/**
 * How long a freshly spawned session host waits for its very first client
 * before treating itself as abandoned.
 *
 * A host is ready before its client has finished dialing, so a host that has
 * never seen an attachment must not be judged by the detached window above. One
 * hour is orders of magnitude beyond the slowest observed cold start (worktree
 * preparation, MCP server launch, model-profile application) and beyond any
 * lifecycle readiness deadline the broker will wait on, so it can only elapse
 * for a host nobody ever came for.
 */
export const SESSION_HOST_FIRST_ATTACH_GRACE_MS = 60 * 60_000;

const SESSION_HOST_ATTACHMENT_POLL_MS = 30_000;

/**
 * Resolves once the host is provably abandoned: either it has been detached
 * from every client for a full idle grace, or nobody has come for it at all
 * for a full first-attach grace.
 *
 * `readAttachedClients` reports the host's own live demanding-client count;
 * `undefined` means the SDK endpoint publishes no such evidence — before
 * startup, after teardown, or when every reader itself fails. That ambiguity is
 * never instant detachment: it cannot reap on the poll that first sees it, it
 * can only open a window. Which window depends on what was already observed. A
 * host never seen attached accrues against the first-attach bound. A host that
 * was seen attached and has since lost its evidence is in the *more* suspicious
 * state — a runtime that retracted its registration during teardown looks
 * exactly like this — so it accrues against the detached idle bound, alongside
 * an observed count of zero. Every reachable state therefore carries a finite
 * bound.
 *
 * `readWorkLease` reports whether the host's authoritative session-work lease
 * is held. A lease is positive proof a client did come for this host: a prompt
 * can only arrive over an endpoint a client dialed. Live work therefore
 * restarts both windows, which is what keeps a mid-prompt host alive whether
 * its count reads zero or stops being readable at all. That still bounds a
 * host whose SDK runtime never came up: with no transport it can never receive
 * a prompt, so it never acquires work and its window keeps running from process
 * start. Releasing the lease resumes the applicable bound.
 */
export async function watchSessionHostClientAttachment(deps: {
	readAttachedClients: () => number | undefined;
	readWorkLease?: () => boolean;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	idleGraceMs?: number;
	firstAttachGraceMs?: number;
	pollMs?: number;
}): Promise<"detached_idle"> {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? (async ms => await Bun.sleep(ms));
	const readWorkLease = deps.readWorkLease ?? (() => false);
	const idleGraceMs = deps.idleGraceMs ?? SESSION_HOST_DETACHED_IDLE_GRACE_MS;
	const firstAttachGraceMs = deps.firstAttachGraceMs ?? SESSION_HOST_FIRST_ATTACH_GRACE_MS;
	const pollMs = deps.pollMs ?? SESSION_HOST_ATTACHMENT_POLL_MS;
	let everAttached = false;
	let detachedSince: number | null = null;
	/** Start of the current window in which nobody has been shown to want this host. */
	let unattendedSince = now();
	for (;;) {
		const attached = deps.readAttachedClients();
		if (readWorkLease()) {
			unattendedSince = now();
			detachedSince = null;
		}
		if (attached !== undefined && attached > 0) {
			everAttached = true;
			detachedSince = null;
		} else if (everAttached) {
			// An observed zero and no readable evidence at all are the same
			// absence once a client has been seen: a runtime that retracted its
			// registration stops publishing a count instead of reporting zero.
			// Both accrue against the idle bound rather than running forever.
			detachedSince ??= now();
			if (now() - detachedSince >= idleGraceMs) return "detached_idle";
		} else if (now() - unattendedSince >= firstAttachGraceMs) {
			return "detached_idle";
		}
		await sleep(pollMs);
	}
}

type LifecycleTranscriptSource = {
	cwd: string;
	path: string;
	id: string;
	identity: SessionLifecycleTranscriptIdentity;
};

function sameTranscriptIdentity(
	actual: { dev: bigint; ino: bigint; size: number; mtimeMs: number; mtimeNs: bigint; sha256: string },
	expected: SessionLifecycleTranscriptIdentity,
): boolean {
	return (
		actual.dev.toString() === expected.dev &&
		actual.ino.toString() === expected.ino &&
		actual.size === expected.size &&
		actual.mtimeMs === expected.mtimeMs &&
		actual.mtimeNs.toString() === expected.mtimeNs &&
		actual.sha256 === expected.sha256
	);
}

function lifecycleTranscriptSource(request: SessionLifecycleLaunchRequest, cwd: string): LifecycleTranscriptSource {
	if (request.operation === "session.resume") {
		return {
			cwd,
			path: request.sessionPath!,
			id: request.sessionId,
			identity: request.sessionIdentity!,
		};
	}
	if (request.operation === "session.fork") {
		return {
			cwd: path.resolve(request.sourceCwd ?? cwd),
			path: request.sourceSessionPath!,
			id: request.sourceSessionId!,
			identity: request.sourceSessionIdentity!,
		};
	}
	throw new Error("A new lifecycle session has no persisted transcript authority.");
}

async function captureLifecycleTranscript(
	request: SessionLifecycleLaunchRequest,
	cwd: string,
	agentDir: string,
	migrationPolicy: "copy-retain" | "disabled",
): Promise<CapturedSessionTranscriptSnapshot> {
	const source = lifecycleTranscriptSource(request, cwd);
	const scope = await resolveManagedSessionScope({ cwd: source.cwd, agentDir });
	if (scope.kind !== "resolved")
		throw new Error("Lifecycle saved session storage could not be verified for the requested workspace.");
	const inventory = await listManagedSessionCandidates({ scope: scope.scope });
	if (inventory.kind !== "complete")
		throw new Error("Lifecycle saved session storage could not be verified for the requested workspace.");
	const captured = SessionManager.captureTranscriptStrict(source.path);
	if (
		captured.kind !== "captured" ||
		captured.snapshot.sourcePath !== path.resolve(source.path) ||
		captured.snapshot.identity.sessionId !== source.id ||
		!sameTranscriptIdentity(captured.snapshot.identity, source.identity)
	)
		throw new Error("Lifecycle saved session authority changed before the session host consumed it.");
	const matches = inventory.owned.filter(
		candidate =>
			candidate.path === captured.snapshot.sourcePath &&
			candidate.sessionId === source.id &&
			sameLifecycleTranscriptSnapshot(candidate.identity, captured.snapshot.identity),
	);
	if (matches.length !== 1)
		throw new Error("Lifecycle saved session authority changed before the session host started.");
	if (matches[0]!.provenance === "legacy" && migrationPolicy === "disabled")
		throw new Error("Lifecycle legacy session migration is disabled by policy.");
	return captured.snapshot;
}

function sameLifecycleTranscriptSnapshot(left: ResumeSessionIdentity, right: ResumeSessionIdentity): boolean {
	return (
		left.canonicalPath === right.canonicalPath &&
		left.sessionId === right.sessionId &&
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeMs === right.mtimeMs &&
		left.mtimeNs === right.mtimeNs &&
		left.sha256 === right.sha256
	);
}

async function revalidateLifecycleTranscript(snapshot: ResumeSessionIdentity): Promise<void> {
	const inspected = await SessionManager.inspectSessionTailReadOnly(snapshot.canonicalPath);
	if (inspected.kind === "error" || !sameLifecycleTranscriptSnapshot(snapshot, inspected.identity))
		throw new Error("Lifecycle saved session authority changed while the session host opened it.");
}

class LifecycleSessionManagerCleanupError extends Error {
	constructor(cause: unknown) {
		super("Lifecycle session manager cleanup could not be proven.", { cause });
		this.name = "LifecycleSessionManagerCleanupError";
	}
}

type OwnedMcpConfigDirectory = {
	path: string;
	directoryIdentity?: { dev: bigint; ino: bigint };
	parentIdentity?: { dev: bigint; ino: bigint };
	snapshot?: NativeDirectoryTreeSnapshot;
};

/** Opens lifecycle-authorized history; prompt edits use the live session.revise path. */
export async function openLifecycleSessionManager(
	request: SessionLifecycleLaunchRequest,
	cwd: string,
	agentDir: string,
): Promise<{ parsed: ParsedArgs; sessionManager: SessionManager | undefined }> {
	if ("body" in request && request.body !== undefined)
		throw new Error("Lifecycle launch body is unsupported; use session.revise for prompt edits.");
	const loadHostStorage = async () => {
		const loading = loadHostSessionStorage(undefined, {
			...(request.hostSessionStorageModule ? { brokerVerifiedModule: request.hostSessionStorageModule } : {}),
			failOnRejected: true,
		});
		const storage = loading ? await loading : undefined;
		const probeToken = request.hostStorageProbeToken;
		if (probeToken !== undefined) {
			if (!storage) throw new Error("Host session storage provider probe requires a configured host session store.");
			const probePath = hostStorageProbePath(agentDir, request.sessionId, probeToken);
			let observed: string | undefined;
			try {
				observed = storage.readTextSync(probePath);
			} catch {
				observed = undefined;
			}
			if (observed !== probeToken)
				throw new Error(
					"Host session storage does not resolve to the broker's store; refusing to split transcript storage.",
				);
		}
		return storage;
	};
	// Pure request validation runs before the confinement preflight so an invalid request is
	// reported as such rather than as a confined or unreadable transcript.
	if (
		(request.operation === "session.resume" || request.operation === "session.fork") &&
		request.ephemeral !== undefined
	) {
		throw new Error(`Ephemeral sessions cannot be created via ${request.operation} operations.`);
	}
	// Refused here, before lifecycleArgs or Settings.loadForScope read anything the confined
	// root's project files (`.env`, project settings) could shape: a bounded, read-only peek
	// at the transcript header is the only cost of catching a confined resume/fork target
	// this early. A host-store resume checks that store's authoritative transcript rather
	// than a stale filesystem file that may share the path. The post-open backstop below
	// stays as the authoritative check.
	const hostStorageForPreflight =
		request.operation === "session.resume" || request.operation === "session.fork"
			? await loadHostStorage()
			: undefined;
	if (hostStorageForPreflight && request.operation === "session.fork")
		throw new Error("A host-supplied session store supports create and resume, not fork.");
	if (request.operation === "session.resume" || request.operation === "session.fork") {
		const transcriptPath = request.operation === "session.resume" ? request.sessionPath : request.sourceSessionPath;
		if (transcriptPath) {
			const hostStorage = request.operation === "session.resume" ? hostStorageForPreflight : undefined;
			// A header read failure must refuse here as well: falling through would load
			// project settings and `.env` from the confined root before the open check.
			const confined = await SessionManager.isConfinedTranscriptHeader(transcriptPath, hostStorage).catch(
				() => true,
			);
			if (confined) throw new Error(CONFINE_LIFECYCLE_HOST_ERROR);
		}
	}
	const parsed = await lifecycleArgs(request, cwd, agentDir);
	const lifecycleSettings = await Settings.loadForScope({ cwd, agentDir });
	// A broker-launched host claims as `sdk-host`, with the mode from the settings it opens under.
	const ownership = {
		surface: "sdk-host" as const,
		mode: sessionOwnershipModeFor(lifecycleSettings.getGlobal("session.ownership.mode")),
	};
	let sessionManager: SessionManager | undefined;
	let result: { parsed: ParsedArgs; sessionManager: SessionManager | undefined } | undefined;
	let operationError: unknown;
	try {
		const migrationPolicy =
			lifecycleSettings.get("session.directoryMigration") === "disabled" ? "disabled" : "copy-retain";
		if (request.operation === "session.create") {
			if (request.ephemeral === true) {
				// Ephemeral sessions keep transcripts in memory only
				sessionManager = SessionManager.inMemory(cwd);
			} else {
				const hostStorage = await loadHostStorage();
				const spawnOptions =
					request.spawnProvenance === undefined ? undefined : { spawnProvenance: request.spawnProvenance };
				if (hostStorage) {
					sessionManager = SessionManager.create(
						cwd,
						SessionManager.explicitDestination(path.join(agentDir, "sessions")),
						hostStorage,
						ownership,
						false,
						spawnOptions,
					);
				} else {
					sessionManager = await createSessionManager(
						parsed,
						cwd,
						lifecycleSettings,
						ownership.surface,
						undefined,
						undefined,
						spawnOptions,
					);
				}
			}
		} else {
			const hostStorage = await loadHostStorage();
			if (hostStorage) {
				// The host-owned store is not a managed directory on disk, so the filesystem inventory
				// and native capture do not apply: the store itself is the authority for the transcript.
				if (request.operation !== "session.resume")
					throw new Error("A host-supplied session store supports create and resume, not fork.");
				const source = lifecycleTranscriptSource(request, cwd);
				const inspected = await SessionManager.inspectSessionTailReadOnly(source.path, hostStorage);
				if (inspected.kind === "error" || inspected.identity.sessionId !== source.id)
					throw new Error("The host-supplied session store has no resumable transcript for this session.");
				if (!source.identity || !sameTranscriptIdentity(inspected.identity, source.identity))
					throw new Error("Lifecycle saved session authority changed before the session host consumed it.");
				const opened = await SessionManager.openExistingStrict(
					inspected.identity,
					SessionManager.explicitDestination(path.join(agentDir, "sessions")),
					hostStorage,
					migrationPolicy,
					lifecycleSettings.get("sessionMemory.mode"),
					ownership,
				);
				if (opened.kind === "error")
					throw new Error("The host-supplied session store changed while the session host opened it.");
				sessionManager = opened.manager;
			} else {
				const snapshot = await captureLifecycleTranscript(request, cwd, agentDir, migrationPolicy);
				// Refused before the open or fork claims, migrates, or copies the transcript.
				if (SessionManager.inspectCapturedTranscriptScope(snapshot)?.confined)
					throw new Error(CONFINE_LIFECYCLE_HOST_ERROR);
				if (request.operation === "session.resume") {
					const opened = await SessionManager.openExistingStrict(
						snapshot.identity,
						SessionManager.managedDestination(cwd, agentDir),
						undefined,
						migrationPolicy,
						lifecycleSettings.get("sessionMemory.mode"),
						ownership,
					);
					if (opened.kind === "error")
						throw new Error("Lifecycle saved session authority changed while the session host opened it.");
					sessionManager = opened.manager;
					await revalidateLifecycleTranscript(snapshot.identity);
				} else {
					const forked = await SessionManager.forkFromCaptured(
						snapshot,
						cwd,
						SessionManager.managedDestination(cwd, agentDir),
						migrationPolicy,
						lifecycleSettings.get("sessionMemory.mode"),
						request.sourceEntryId,
						ownership,
					);
					if (forked.kind === "error")
						throw new Error("Lifecycle saved session authority changed while the session host forked it.");
					sessionManager = forked.manager;
				}
			}
		}
		// Backstop for the header check above: the opened manager is authoritative.
		if (sessionManager?.isFilesystemConfined()) throw new Error(CONFINE_LIFECYCLE_HOST_ERROR);
		result = { parsed, sessionManager };
	} catch (error) {
		operationError = error;
	}
	let cleanupError: unknown;
	try {
		await lifecycleSettings.close();
	} catch (error) {
		cleanupError = error;
	}
	let sessionManagerCloseError: unknown;
	if ((operationError !== undefined || cleanupError !== undefined) && sessionManager) {
		try {
			await sessionManager.close();
		} catch (error) {
			sessionManagerCloseError = error;
		}
	}
	if (sessionManagerCloseError !== undefined || cleanupError !== undefined) {
		throw new LifecycleSessionManagerCleanupError(
			new AggregateError(
				[operationError, cleanupError, sessionManagerCloseError].filter(error => error !== undefined),
				"Lifecycle session-manager open failed and owned cleanup did not complete.",
			),
		);
	}
	if (operationError !== undefined) throw operationError;
	if (!result) throw new Error("Lifecycle session manager result was not produced.");
	return result;
}

/**
 * Starts the memory backend a lifecycle session deferred past its readiness
 * window.
 *
 * Deliberately not awaited: the local backend summarises every queued rollout
 * through the model, so its duration scales with the backlog and would eat the
 * broker's readiness budget. The session is already published as ready here, so
 * a failure is a degraded-memory condition, not a startup failure — it is
 * logged and swallowed instead of surfacing as an unhandled rejection.
 */
export function startMemoryBackendAfterReadiness(start: () => Promise<void>): void {
	void start().catch(error => {
		logger.warn("Deferred memory backend startup failed after readiness", { error: String(error) });
	});
}

const SDK_CWD_EQUALITY_TEST_SEAMS = [
	"GJC_SDK_TEST_HANG_MODEL_PROFILE",
	"GJC_SDK_TEST_FAIL_AFTER_REGISTRATION",
	"GJC_SDK_TEST_EXIT_AFTER_READY",
	"GJC_SDK_TEST_REJECT_AFTER_READY",
] as const;

type SdkCwdEqualityTestSeam = (typeof SDK_CWD_EQUALITY_TEST_SEAMS)[number];

function isSdkCwdEqualityTestSeam(name: string): name is SdkCwdEqualityTestSeam {
	return (SDK_CWD_EQUALITY_TEST_SEAMS as readonly string[]).includes(name);
}

function sdkCwdEqualitySnapshots(cwd: string): ProjectEnvSnapshot[] {
	// The startup snapshot keeps a declaration Bun loaded before a later chdir.
	return [projectEnvSnapshot(cwd), startupProjectEnvSnapshot()];
}

/**
 * Cwd-equality test seams accept only an operator value. A project dotenv line,
 * including one Bun expands from `$PWD`, never arms the seam.
 */
export function sdkCwdEqualityTestSeamActive(
	name: string,
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
	snapshots: readonly ProjectEnvSnapshot[] = sdkCwdEqualitySnapshots(cwd),
): boolean {
	if (!isSdkCwdEqualityTestSeam(name) || env[name] !== cwd) return false;
	// Provenance only. trustedCoordinatorEnv trims, so a second compare to cwd
	// would drop a trusted path that still matches exactly, including trailing space.
	return snapshots.every(snapshot => trustedCoordinatorEnv(name, env, snapshot) !== undefined);
}

/** Copy `env` without project-dotenv values for the four cwd-equality seams. */
export function omitUntrustedSdkCwdEqualitySeams(
	env: NodeJS.ProcessEnv,
	snapshots: readonly ProjectEnvSnapshot[],
): NodeJS.ProcessEnv {
	const denied: string[] = [];
	for (const name of SDK_CWD_EQUALITY_TEST_SEAMS) {
		const raw = env[name];
		if (typeof raw !== "string" || raw.length === 0) continue;
		if (snapshots.some(snapshot => trustedCoordinatorEnv(name, env, snapshot) === undefined)) denied.push(name);
	}
	if (denied.length === 0) return env;
	const next: NodeJS.ProcessEnv = { ...env };
	for (const name of denied) delete next[name];
	return next;
}

function dropUntrustedSdkCwdEqualitySeams(env: NodeJS.ProcessEnv, snapshots: readonly ProjectEnvSnapshot[]): void {
	const next = omitUntrustedSdkCwdEqualitySeams(env, snapshots);
	if (next === env) return;
	for (const name of SDK_CWD_EQUALITY_TEST_SEAMS) {
		if (next[name] === undefined) delete env[name];
	}
}

/** Runs the same persisted AgentSession bootstrap used by the production CLI. */
export async function runSessionHost(
	timing: {
		now?: () => number;
		sleep?: (ms: number) => Promise<void>;
		cwd?: string;
		processIncarnation?: (pid: number) => string | undefined;
		applyStartupModelProfiles?: typeof applyStartupModelProfiles;
		initTheme?: typeof initTheme;
		initializeLifecycleExtensions?: typeof initializeExtensions;
		openLifecycleSessionManager?: typeof openLifecycleSessionManager;
		createLifecycleAgentSession?: typeof createLifecycleAgentSession;
		discoverAppendSystemPromptFile?: typeof discoverAppendSystemPromptFile;
		writeSessionLifecycleReady?: typeof writeSessionLifecycleReady;
		writeSessionLifecycleStartupCommit?: typeof writeSessionLifecycleStartupCommit;
		writeMcpConfig?: (filePath: string, contents: string) => Promise<number>;
	} = {},
): Promise<void> {
	// Factories this host runs without a decision (`createAgentSession`'s lifecycle create) claim as `sdk-host`.
	setSessionOwnerSurface("sdk-host");
	const now = timing.now ?? Date.now;
	const sleep = timing.sleep ?? (async ms => await Bun.sleep(ms));
	const readIncarnation = timing.processIncarnation ?? processIncarnation;
	const applyModelProfiles = timing.applyStartupModelProfiles ?? applyStartupModelProfiles;
	const initializeTheme = timing.initTheme ?? initTheme;
	const initializeSessionExtensions = timing.initializeLifecycleExtensions ?? initializeExtensions;
	const openLifecycleSession = timing.openLifecycleSessionManager ?? openLifecycleSessionManager;
	const createLifecycleSession = timing.createLifecycleAgentSession ?? createLifecycleAgentSession;
	const discoverAppendPromptFile = timing.discoverAppendSystemPromptFile ?? discoverAppendSystemPromptFile;
	const writeLifecycleReady = timing.writeSessionLifecycleReady ?? writeSessionLifecycleReady;
	const writeStartupCommit = timing.writeSessionLifecycleStartupCommit ?? writeSessionLifecycleStartupCommit;
	const writeMcpConfig = timing.writeMcpConfig ?? ((filePath, contents) => Bun.write(filePath, contents));
	const request = readSessionLifecycleLaunchRequest(process.env.GJC_SDK_LIFECYCLE_REQUEST, now());
	let constructionCleanupComplete = true;
	const agentDir = process.env.GJC_AGENT_DIR;
	if (!agentDir) throw new Error("GJC_AGENT_DIR is required for sdk session-host-internal.");
	const inheritedContext = request.inheritedContext
		? new InheritedContextGate(
				await getSecureLocalAuthority(agentDir),
				request.inheritedContext,
				agentDir,
				request.modelId!,
			)
		: undefined;
	const cwd = timing.cwd ?? process.cwd();
	const cwdSeamSnapshots = sdkCwdEqualitySnapshots(cwd);
	// Drop rejected copies before startup work can spawn a child that inherits them.
	dropUntrustedSdkCwdEqualitySeams(process.env, cwdSeamSnapshots);
	const cwdEqualitySeam = (name: SdkCwdEqualityTestSeam): boolean =>
		sdkCwdEqualityTestSeamActive(name, cwd, process.env, cwdSeamSnapshots);
	if ((await fs.realpath(request.cwd)) !== (await fs.realpath(cwd)))
		throw new Error(`Lifecycle worktree mismatch: expected ${request.cwd}, got ${cwd}.`);
	if (
		process.env.GJC_STATE_ROOT !== undefined &&
		path.resolve(process.env.GJC_STATE_ROOT) !== path.resolve(request.stateRoot)
	)
		throw new Error("Lifecycle state root does not match the broker-issued request.");
	if (request.effectMarker && process.env.GJC_LIFECYCLE_REQUEST_ID !== request.effectMarker)
		throw new Error("Lifecycle effect marker does not match the broker-issued request.");
	if (!request.effectMarker) throw new Error("Lifecycle effect marker is required.");
	const effectMarker = request.effectMarker;
	if (request.hostSessionStorageModule !== undefined) {
		// The broker verified this module for the host launch. In-process readers and broker
		// reuse checks resolve storage through the launch environment, so carry the verified
		// module there instead of the sanitized child environment.
		setBrokerLaunchHostSessionStorageEnvironment({
			[HOST_SESSION_STORAGE_MODULE_ENV]: request.hostSessionStorageModule,
		});
	}
	const markerPath = path.join(request.stateRoot, "sdk", `${request.sessionId}.lifecycle.json`);
	let marker: { pid?: unknown; effectMarker?: unknown; incarnation?: unknown } | undefined;
	do {
		try {
			const candidate = JSON.parse(await fs.readFile(markerPath, "utf8")) as {
				pid?: unknown;
				effectMarker?: unknown;
				incarnation?: unknown;
			};
			const incarnation = readIncarnation(process.pid);
			if (
				request.effectMarker &&
				Number.isSafeInteger(candidate.pid) &&
				candidate.pid === process.pid &&
				typeof candidate.effectMarker === "string" &&
				candidate.effectMarker === request.effectMarker &&
				typeof candidate.incarnation === "string" &&
				incarnation &&
				candidate.incarnation === incarnation
			)
				marker = candidate;
		} catch {
			// Marker publication may be observed between write and rename; retry until cutoff.
		}
		if (!marker && now() < request.semanticReadyDeadlineAt)
			await sleep(Math.min(10, Math.max(0, request.semanticReadyDeadlineAt - now())));
	} while (!marker && now() < request.semanticReadyDeadlineAt);
	if (!marker) throw new Error("Lifecycle owner-bound marker authority was not published before readiness cutoff.");
	const incarnation = readIncarnation(process.pid);
	if (!incarnation) throw new Error("Lifecycle owner-bound marker authority is invalid.");

	const writeFailure = async (
		failure: SdkStartupFailure,
		rollback: SdkStartupRollbackResult,
		transcript?: LifecycleTranscriptEvidence,
	): Promise<void> => {
		if (!request.effectMarker) return;
		try {
			await writeSessionLifecycleFailure(
				request.stateRoot,
				request.sessionId,
				effectMarker,
				failure,
				rollback,
				transcript,
				incarnation,
			);
		} catch (error) {
			if (error instanceof LifecycleFailurePublicationCleanupError) constructionCleanupComplete = false;
			throw error;
		}
	};

	if (now() >= request.semanticReadyDeadlineAt) {
		const absent = new SdkStartupRollbackTracker();
		absent.recordAbsent();
		await writeFailure(
			{
				phase: "startup",
				reason: "pending",
				message: "SDK startup did not complete before readiness cutoff.",
			},
			absent.result,
		);
		return;
	}

	const rollback = new SdkStartupRollbackTracker();
	const capability = new SdkStartupCapability(
		rollback,
		request.readiness ?? "immediate",
		effectMarker,
		request.hostSessionStorageModule,
	);
	const startupOwner: SdkLifecycleStartupOwner = { capability, rollback };
	let startupComplete = false;
	let readinessPublicationCleanupComplete = true;
	let revokePendingReadinessMarker: (() => Promise<boolean>) | undefined;
	let revokePublishedReadinessMarker: (() => Promise<boolean>) | undefined;
	let readinessRevocation: Promise<boolean> | undefined;
	let startupInterruption: SdkStartupFailure | undefined;
	const interrupted = Promise.withResolvers<SdkStartupFailure>();
	const startReadinessRevocation = (revoke: () => Promise<boolean>): void => {
		readinessPublicationCleanupComplete = false;
		readinessRevocation ??= Promise.resolve()
			.then(revoke)
			.then(
				revoked => {
					readinessPublicationCleanupComplete = revoked;
					if (revoked) revokePendingReadinessMarker = undefined;
					return revoked;
				},
				() => {
					readinessPublicationCleanupComplete = false;
					return false;
				},
			);
	};
	const interruptStartup = (failure: SdkStartupFailure): void => {
		if (startupComplete || startupInterruption !== undefined) return;
		startupInterruption = failure;
		capability.cancel(failure);
		if (revokePendingReadinessMarker) startReadinessRevocation(revokePendingReadinessMarker);
		interrupted.resolve(failure);
	};
	const cutoffFailure = (): SdkStartupFailure => capability.normalizeFailure("startup", "pending");
	const onStartupSignal = (): void => {
		interruptStartup(capability.normalizeFailure("startup", "failed", "SDK lifecycle host terminated."));
	};
	const removeStartupSignalHandlers = (): void => {
		process.removeListener("SIGTERM", onStartupSignal);
		process.removeListener("SIGINT", onStartupSignal);
	};
	process.on("SIGTERM", onStartupSignal);
	process.on("SIGINT", onStartupSignal);
	void sleep(Math.max(0, request.semanticReadyDeadlineAt - now())).then(
		() => {
			if (!startupComplete) interruptStartup(cutoffFailure());
		},
		error => {
			if (!startupComplete) interruptStartup(capability.normalizeFailure("startup", "failed", error));
		},
	);
	const interruptedStageCleanupGraceMs = 100;
	const throwIfStartupInterrupted = (): void => {
		if (startupComplete) return;
		if (startupInterruption !== undefined) throw startupInterruption;
		if (now() >= request.semanticReadyDeadlineAt) {
			interruptStartup(cutoffFailure());
			throw startupInterruption;
		}
	};
	const beforeCutoff = async <T>(
		stage: () => Promise<T>,
		cleanupLateResult?: (value: T) => Promise<void>,
		options: { processLocalOnly?: boolean; readinessPublication?: boolean } = {},
	): Promise<T> => {
		throwIfStartupInterrupted();
		const pending = Promise.resolve()
			.then(stage)
			.then(
				value => ({ value }) as const,
				error => ({ error }) as const,
			);
		const result = await Promise.race([
			pending.then(settlement => ({ settlement }) as const),
			interrupted.promise.then(failure => ({ failure }) as const),
		]);
		const cleanupLateStage = async (lateStage: typeof pending): Promise<void> => {
			if (options.processLocalOnly || options.readinessPublication) return;
			// Wait for the late stage to complete or timeout, even if there's no cleanup callback.
			// This ensures that stages like applyModelProfiles get a chance to finish before
			// we proceed with session disposal and rollback.
			const stageCompleted = await Promise.race([
				lateStage.then(() => true),
				Bun.sleep(interruptedStageCleanupGraceMs).then(() => false),
			]);
			if (!stageCompleted) {
				constructionCleanupComplete = false;
				return;
			}
			const cleanup = lateStage
				.then(async late => {
					if ("error" in late) {
						constructionCleanupComplete = false;
						return;
					}
					if (!cleanupLateResult) {
						return;
					}
					try {
						await cleanupLateResult(late.value);
					} catch {
						constructionCleanupComplete = false;
						logger.warn(
							"Late lifecycle stage cleanup failed after startup interruption; rollback remains incomplete.",
						);
					}
				})
				.catch(() => {
					constructionCleanupComplete = false;
				});
			await cleanup;
		};
		if ("failure" in result) {
			await cleanupLateStage(pending);
			throw result.failure;
		}
		const settlement = result.settlement;
		if (startupInterruption !== undefined || (!startupComplete && now() >= request.semanticReadyDeadlineAt)) {
			const failure = startupInterruption ?? cutoffFailure();
			interruptStartup(failure);
			await cleanupLateStage(Promise.resolve(settlement));
			throw failure;
		}
		if ("error" in settlement) throw settlement.error;
		return settlement.value;
	};
	const runBoundedStartupCleanup = async (cleanup: () => Promise<void>): Promise<boolean> => {
		const completed = await Promise.race([
			Promise.resolve()
				.then(cleanup)
				.then(
					() => true,
					() => false,
				),
			Bun.sleep(interruptedStageCleanupGraceMs).then(() => false),
		]);
		if (!completed) constructionCleanupComplete = false;
		return completed;
	};
	const constructionFailure = (error: unknown): SdkStartupFailure => {
		if (error && typeof error === "object" && "phase" in error && "reason" in error && "message" in error)
			return error as SdkStartupFailure;
		return capability.normalizeFailure("registration", "failed", error);
	};

	let opened: { parsed: ParsedArgs; sessionManager: SessionManager | undefined } | undefined;
	let sessionManagerTransferred = false;
	let created: CreateLifecycleAgentSessionResult | undefined;
	let mcpConfigDirectory: OwnedMcpConfigDirectory | undefined;
	let mcpCleanupInFlight: Promise<void> | undefined;
	let openedSessionManagerClosed = false;
	const closeSessionManager = async (manager: SessionManager | undefined): Promise<void> => {
		if (!manager || (manager === opened?.sessionManager && openedSessionManagerClosed)) return;
		if (!(await runBoundedStartupCleanup(() => manager.close())))
			throw new LifecycleSessionManagerCleanupError(
				new Error("Lifecycle session manager cleanup did not complete."),
			);
		if (manager === opened?.sessionManager) openedSessionManagerClosed = true;
	};
	const removeMcpConfigDirectory = async (): Promise<void> => {
		const directory = mcpConfigDirectory;
		if (!directory || mcpCleanupInFlight) return;
		let cleanupFailure: { error: unknown } | undefined;
		let cleanupTimedOut = false;
		const cleanup = Promise.resolve().then(async () => {
			try {
				const identity = directory.directoryIdentity;
				const parentIdentity = directory.parentIdentity;
				const snapshot = directory.snapshot;
				if (!identity || !parentIdentity || !snapshot)
					throw new Error("MCP temporary directory cleanup lacks exact creation authority.");
				const parent = await fs.lstat(path.dirname(directory.path), { bigint: true });
				if (
					!parent.isDirectory() ||
					parent.isSymbolicLink() ||
					parent.dev !== parentIdentity.dev ||
					parent.ino !== parentIdentity.ino
				)
					throw new Error("MCP temporary directory parent changed before cleanup.");
				const current = await fs.lstat(directory.path, { bigint: true }).catch(error => {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
					throw error;
				});
				if (
					current &&
					(!current.isDirectory() ||
						current.isSymbolicLink() ||
						current.dev !== identity.dev ||
						current.ino !== identity.ino)
				)
					throw new Error("MCP temporary directory identity changed before cleanup.");
				const removed = exactRemoveDirectoryTree(directory.path, snapshot, parentIdentity);
				if (removed.ok) {
					mcpConfigDirectory = undefined;
					return;
				}
				if (
					removed.code === "cleanup_pending" &&
					removed.payloadDurable === true &&
					removed.detachedPath === `${directory.path}.removing`
				) {
					const detached = await fs.lstat(removed.detachedPath, { bigint: true }).catch(error => {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
						throw error;
					});
					const originalAfter = await fs.lstat(directory.path, { bigint: true }).catch(error => {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
						throw error;
					});
					const parentAfter = await fs.lstat(path.dirname(directory.path), { bigint: true });
					const retained = snapshotDirectoryTree(removed.detachedPath);
					const originalEntries = new Map(snapshot.entries.map(entry => [entry.relativePath, entry]));
					const retainedTreeIsScrubbed =
						retained.ok &&
						retained.snapshot !== undefined &&
						retained.snapshot.entries.length === snapshot.entries.length &&
						retained.snapshot.entries.every(entry => {
							const originalEntry = originalEntries.get(entry.relativePath);
							if (
								!originalEntry ||
								entry.kind !== originalEntry.kind ||
								entry.dev !== originalEntry.dev ||
								entry.ino !== originalEntry.ino
							)
								return false;
							if (entry.kind === "directory") return true;
							return (
								entry.kind === "file" &&
								entry.size === "0" &&
								entry.sha256 === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
							);
						});
					if (
						!detached ||
						originalAfter !== undefined ||
						!detached.isDirectory() ||
						detached.isSymbolicLink() ||
						detached.dev !== identity.dev ||
						detached.ino !== identity.ino ||
						parentAfter.dev !== parentIdentity.dev ||
						parentAfter.ino !== parentIdentity.ino ||
						!retained.ok ||
						!retained.snapshot ||
						retained.snapshot.rootDev !== identity.dev.toString() ||
						retained.snapshot.rootIno !== identity.ino.toString() ||
						!retainedTreeIsScrubbed
					)
						throw new Error("MCP temporary directory retained unresolved cleanup authority.");
					mcpConfigDirectory = undefined;
					return;
				}
				throw new Error(`MCP temporary directory cleanup could not be proven: ${removed.code ?? "unknown"}.`);
			} catch (error) {
				constructionCleanupComplete = false;
				cleanupFailure = { error };
				if (cleanupTimedOut) logger.warn("Deferred lifecycle MCP configuration cleanup failed.");
				throw error;
			}
		});
		mcpCleanupInFlight = cleanup;
		void cleanup.then(
			() => {
				mcpCleanupInFlight = undefined;
			},
			() => {
				mcpCleanupInFlight = undefined;
			},
		);
		const cleanupComplete = await runBoundedStartupCleanup(() => cleanup);
		if (!cleanupComplete) {
			if (cleanupFailure) throw cleanupFailure.error;
			cleanupTimedOut = true;
			logger.warn("Lifecycle MCP configuration cleanup is continuing in the background.");
		}
	};
	const captureMcpConfigDirectoryIdentity = async (
		owned: OwnedMcpConfigDirectory,
	): Promise<{ directoryIdentity: { dev: bigint; ino: bigint } }> => {
		const [directoryStat, parentStat] = await Promise.all([
			fs.lstat(owned.path, { bigint: true }),
			fs.lstat(path.dirname(owned.path), { bigint: true }),
		]);
		if (
			!directoryStat.isDirectory() ||
			directoryStat.isSymbolicLink() ||
			!parentStat.isDirectory() ||
			parentStat.isSymbolicLink()
		)
			throw new Error("MCP temporary directory identity is unavailable.");
		if (
			(owned.directoryIdentity !== undefined &&
				(directoryStat.dev !== owned.directoryIdentity.dev || directoryStat.ino !== owned.directoryIdentity.ino)) ||
			(owned.parentIdentity !== undefined &&
				(parentStat.dev !== owned.parentIdentity.dev || parentStat.ino !== owned.parentIdentity.ino))
		)
			throw new Error("MCP temporary directory identity changed during setup.");
		const directoryIdentity = { dev: directoryStat.dev, ino: directoryStat.ino };
		owned.directoryIdentity = directoryIdentity;
		owned.parentIdentity = { dev: parentStat.dev, ino: parentStat.ino };
		return { directoryIdentity };
	};
	const captureMcpConfigDirectory = async (owned: OwnedMcpConfigDirectory): Promise<void> => {
		const { directoryIdentity } = await captureMcpConfigDirectoryIdentity(owned);
		const captured = snapshotDirectoryTree(owned.path);
		if (
			!captured.ok ||
			!captured.snapshot ||
			captured.snapshot.rootDev !== directoryIdentity.dev.toString() ||
			captured.snapshot.rootIno !== directoryIdentity.ino.toString()
		)
			throw new Error(`MCP temporary directory snapshot failed: ${captured.code ?? "identity_mismatch"}.`);
		owned.snapshot = captured.snapshot;
	};
	const disposeConstructedSession = async (session: AgentSession): Promise<void> => {
		const disposed = await runBoundedStartupCleanup(async () => {
			try {
				await session.dispose();
			} catch (error) {
				if (!isSessionDisposalIncompleteError(error)) throw error;
				await session.awaitDisposeCompletion();
			}
		});
		if (!disposed) throw new Error("Lifecycle session disposal did not complete.");
	};
	const cleanupConstructionResources = async (): Promise<unknown | undefined> => {
		let cleanupError: unknown;
		try {
			await removeMcpConfigDirectory();
		} catch (error) {
			cleanupError = error;
		}
		if (created && "failure" in created && !created.cleanupComplete) constructionCleanupComplete = false;
		let sessionDisposalComplete = false;
		if (created && !("failure" in created)) {
			try {
				await disposeConstructedSession(created.session);
				sessionDisposalComplete = true;
			} catch (error) {
				cleanupError ??= error;
			}
		}
		const managerCleanupRequired =
			!sessionManagerTransferred ||
			(created !== undefined && "failure" in created && !created.cleanupComplete) ||
			(created !== undefined && !("failure" in created) && !sessionDisposalComplete);
		if (managerCleanupRequired) {
			try {
				await closeSessionManager(opened?.sessionManager);
			} catch (error) {
				cleanupError ??= error;
			}
		}
		return cleanupError;
	};
	try {
		let mcpConfigPath: string | undefined;
		opened = await beforeCutoff(
			() => openLifecycleSession(request, cwd, agentDir),
			async late => {
				try {
					await closeSessionManager(late.sessionManager);
				} catch (error) {
					constructionCleanupComplete = false;
					throw error;
				}
			},
		);
		if (!opened) throw new Error("Lifecycle session manager was not opened.");
		throwIfStartupInterrupted();
		if (request.mcpServers && request.mcpServers.length > 0) {
			const temporaryRoot = await beforeCutoff(() => fs.realpath(os.tmpdir()));
			const ownedDirectory = await beforeCutoff(
				async () => {
					const owned: OwnedMcpConfigDirectory = {
						path: await fs.mkdtemp(path.join(temporaryRoot, "gjc-acp-mcp-")),
					};
					mcpConfigDirectory = owned;
					await captureMcpConfigDirectoryIdentity(owned);
					await captureMcpConfigDirectory(owned);
					return owned;
				},
				async late => {
					mcpConfigDirectory = late;
					await removeMcpConfigDirectory();
				},
			);
			mcpConfigDirectory = ownedDirectory;
			const resolvedMcpConfigDirectory = await beforeCutoff(
				async () => {
					try {
						return await fs.realpath(ownedDirectory.path);
					} catch (realpathError) {
						try {
							await captureMcpConfigDirectory(ownedDirectory);
						} catch (snapshotError) {
							throw new AggregateError(
								[realpathError, snapshotError],
								"MCP temporary directory resolution and cleanup snapshot both failed.",
							);
						}
						throw realpathError;
					}
				},
				async () => {
					mcpConfigDirectory = ownedDirectory;
					await removeMcpConfigDirectory();
				},
			);
			ownedDirectory.path = resolvedMcpConfigDirectory;
			await captureMcpConfigDirectory(ownedDirectory);
			const configPath = path.join(ownedDirectory.path, "mcp.json");
			mcpConfigPath = configPath;
			const configContents = JSON.stringify({
				mcpServers: Object.fromEntries(
					request.mcpServers.map(server => [
						server.name,
						"url" in server
							? {
									type: server.type,
									url: server.url,
									...(server.headers ? { headers: server.headers } : {}),
									timeout: ACP_MCP_REQUEST_TIMEOUT_MS,
								}
							: {
									type: server.type,
									command: server.command,
									args: server.args,
									...(server.env ? { env: server.env } : {}),
									noInheritEnv: true,
									timeout: ACP_MCP_REQUEST_TIMEOUT_MS,
								},
					]),
				),
			});
			const configOutcome = await beforeCutoff(
				async () => {
					let writeFailure: { error: unknown } | undefined;
					try {
						await writeMcpConfig(configPath, configContents);
					} catch (error) {
						writeFailure = { error };
					}
					let snapshotFailure: { error: unknown } | undefined;
					try {
						await captureMcpConfigDirectory(ownedDirectory);
					} catch (error) {
						snapshotFailure = { error };
					}
					return { writeFailure, snapshotFailure };
				},
				async () => {
					mcpConfigDirectory = ownedDirectory;
					await removeMcpConfigDirectory();
				},
			);
			if (configOutcome.writeFailure && configOutcome.snapshotFailure)
				throw new AggregateError(
					[configOutcome.writeFailure.error, configOutcome.snapshotFailure.error],
					"MCP configuration write and ownership snapshot both failed.",
				);
			if (configOutcome.snapshotFailure) throw configOutcome.snapshotFailure.error;
			if (configOutcome.writeFailure) throw configOutcome.writeFailure.error;
			throwIfStartupInterrupted();
		}

		await beforeCutoff(() => initializeTheme(false), undefined, { processLocalOnly: true });

		// The longer MCP startup ceiling is scoped to ACP lifecycle launches only:
		// it applies when this request actually carried `mcpServers`. Ordinary
		// CLI/SDK `mcpConfigPath` consumers keep the manager's short default.
		//
		// Session-manager open, MCP config write, and theme initialization already
		// consumed part of the budget. Refuse session construction when the remaining
		// time cannot preserve the MCP startup headroom.
		let mcpStartupTimeoutMs: number | undefined;
		if (mcpConfigPath !== undefined) {
			const remaining = request.semanticReadyDeadlineAt - now() - ACP_MCP_STARTUP_HEADROOM_MS;
			if (remaining <= 0) {
				const failure = cutoffFailure();
				interruptStartup(failure);
				throw failure;
			}
			mcpStartupTimeoutMs = remaining;
		}

		// User-level APPEND_SYSTEM.md, as the CLI appends it. The read stays inside the startup deadline.
		const resolvedAppendPrompt = await beforeCutoff(
			async () => await readAppendSystemPromptFile(await discoverAppendPromptFile()),
			undefined,
			{ processLocalOnly: true },
		);

		created = await beforeCutoff(
			async () => {
				sessionManagerTransferred = true;
				const sessionOptions: Parameters<typeof createLifecycleSession>[0] = {
					inheritedContext,
					// Hosted-child MCP discovery is deferred until the signed inherited context
					// installs. Deny managed notification delivery without disabling the SDK
					// lifecycle identity stream.
					...(inheritedContext
						? { enableMcpAutoload: inheritedContext.enableMcpAutoload, notificationHostModeSupported: false }
						: {}),
					cwd,
					agentDir,
					ephemeral: request.ephemeral,
					sessionManager: opened?.sessionManager,
					...(request.spawnProvenance === undefined ? {} : { spawnProvenance: request.spawnProvenance }),
					// Either the parent or Desktop can require opt-in; neither can relax the other.
					...(inheritedContext?.requireProjectMcpOptIn ||
					process.env.GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN === "1"
						? { requireProjectMcpOptIn: true }
						: {}),
					...(mcpConfigPath ? { mcpConfigPath, lifecycleMcpOrigin: true } : {}),
					...(mcpStartupTimeoutMs !== undefined ? { mcpStartupTimeoutMs } : {}),
					...(request.readiness ? { readiness: request.readiness } : {}),
					...(request.parentSurface ? { parentSurface: request.parentSurface } : {}),
					...(request.modelId ? { modelId: request.modelId } : {}),
					lifecycleRequestId: effectMarker,
				};
				if (resolvedAppendPrompt) {
					sessionOptions.systemPrompt = defaultPrompt => [...defaultPrompt, resolvedAppendPrompt];
				}
				return await createLifecycleSession(sessionOptions, startupOwner);
			},
			async late => {
				if ("failure" in late) {
					if (!late.cleanupComplete) constructionCleanupComplete = false;
					return;
				}
				await disposeConstructedSession(late.session);
				await closeSessionManager(opened?.sessionManager);
			},
		);
		await removeMcpConfigDirectory();
	} catch (error) {
		if (error instanceof LifecycleSessionManagerCleanupError || error instanceof LifecycleReadinessCleanupError)
			constructionCleanupComplete = false;
		const cleanupError = await cleanupConstructionResources();
		const baseFailure = startupInterruption ?? constructionFailure(error);
		const failure =
			cleanupError === undefined
				? baseFailure
				: capability.normalizeFailure(baseFailure.phase, baseFailure.reason, cleanupError);
		try {
			const settled = capability.settleFailure(failure);
			const durableFailure = settled.status === "failed" ? settled.failure : failure;
			if (rollback.generation === undefined && constructionCleanupComplete) rollback.recordAbsent();
			await writeFailure(durableFailure, rollback.result);
		} finally {
			removeStartupSignalHandlers();
		}
		throw error;
	}
	if (!opened || !created) throw new Error("Lifecycle construction did not produce a result.");
	if ("failure" in created) {
		if (created.capability !== capability || created.rollback !== rollback || !created.cleanupComplete)
			constructionCleanupComplete = false;
		let failure = startupInterruption ?? created.failure;
		try {
			await closeSessionManager(opened.sessionManager);
		} catch (error) {
			failure = capability.normalizeFailure(failure.phase, failure.reason, error);
		}
		try {
			const settled = capability.settleFailure(failure);
			const durableFailure = settled.status === "failed" ? settled.failure : failure;
			if (rollback.generation === undefined && constructionCleanupComplete) rollback.recordAbsent();
			await writeFailure(durableFailure, rollback.result);
		} finally {
			removeStartupSignalHandlers();
		}
		throw failure;
	}
	if (created.capability !== capability || created.rollback !== rollback) {
		const cleanupError = await cleanupConstructionResources();
		const failure = cleanupError
			? capability.normalizeFailure("registration", "failed", cleanupError)
			: capability.normalizeFailure(
					"registration",
					"failed",
					"Lifecycle startup owner changed during construction.",
				);
		try {
			if (rollback.generation === undefined && constructionCleanupComplete) rollback.recordAbsent();
			await writeFailure(failure, rollback.result);
		} finally {
			removeStartupSignalHandlers();
		}
		throw failure;
	}
	const { parsed } = opened;
	const { session, startDeferredMemoryBackend, startDeferredMcpConfig } = created;
	let lifecycleTranscriptPath: string | undefined;
	session.registerToolSessionTransitionCleanup(async () => {
		await session.sessionManager.ensureOnDisk();
		lifecycleTranscriptPath = session.sessionManager.getSessionFile();
	});
	let sessionDisposal: Promise<void> | undefined;
	const disposeSession = (reason?: "detached_idle"): Promise<void> => {
		sessionDisposal ??= (async () => {
			try {
				await session.dispose(reason === undefined ? {} : { sessionShutdownReason: reason });
			} catch (error) {
				if (!isSessionDisposalIncompleteError(error)) throw error;
				await session.awaitDisposeCompletion();
			}
		})();
		return sessionDisposal;
	};
	let disposal: Promise<LifecycleTranscriptEvidence | undefined> | undefined;
	const disposeAndCapture = (): Promise<LifecycleTranscriptEvidence | undefined> => {
		disposal ??= (async () => {
			await disposeSession();
			if (!lifecycleTranscriptPath) return undefined;
			try {
				const [bytes, stat] = await Promise.all([
					fs.readFile(lifecycleTranscriptPath),
					fs.stat(lifecycleTranscriptPath, { bigint: true }),
				]);
				const digest = createHash("sha256").update(bytes).digest("hex");
				return {
					digest,
					identity: {
						dev: stat.dev.toString(),
						ino: stat.ino.toString(),
						size: Number(stat.size),
						mtimeMs: Number(stat.mtimeMs),
						mtimeNs: stat.mtimeNs.toString(),
						sha256: digest,
					},
				};
			} catch {
				return undefined;
			}
		})();
		return disposal ?? Promise.resolve(undefined);
	};
	let failureRollback: Promise<void> | undefined;
	const failAfterRollback = (failure: SdkStartupFailure): Promise<void> => {
		failureRollback ??= (async () => {
			if (readinessRevocation) {
				const revoked = await Promise.race([
					readinessRevocation,
					Bun.sleep(interruptedStageCleanupGraceMs).then(() => false),
				]);
				if (!revoked) readinessPublicationCleanupComplete = false;
			}
			if (!readinessPublicationCleanupComplete) constructionCleanupComplete = false;
			const transcript = await disposeAndCapture();
			if (rollback.generation === undefined && constructionCleanupComplete) rollback.recordAbsent();
			await writeFailure(failure, rollback.result, transcript);
		})();
		return failureRollback;
	};
	const sessionEndpointPath = path.join(request.stateRoot, "sdk", `${request.sessionId}.json`);
	const removeOwnedSessionEndpoint = async (): Promise<boolean> => {
		try {
			await fs.stat(sessionEndpointPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
			return false;
		}
		const endpoint: EndpointFileRead | undefined = await readEndpointFile(sessionEndpointPath);
		if (!endpoint) return false;
		let parsed: { pid?: unknown; sessionId?: unknown };
		try {
			parsed = JSON.parse(endpoint.source) as { pid?: unknown; sessionId?: unknown };
		} catch {
			return false;
		}
		if (parsed.pid !== process.pid || parsed.sessionId !== request.sessionId) {
			return false;
		}
		const removal = (() => {
			try {
				return exactUnlinkDirect(sessionEndpointPath, {
					dev: endpoint.dev,
					ino: endpoint.ino,
					nlink: endpoint.nlink,
					size: endpoint.size,
					mtimeNs: endpoint.mtimeNs,
					quarantineName: `.gjc-delete-endpoint-${request.sessionId}-${randomUUID()}`,
					sha256: createHash("sha256").update(endpoint.source).digest("hex"),
					allowHardLink: true,
				});
			} catch (error) {
				logger.warn("SDK host endpoint cleanup failed", { error: String(error) });
				return undefined;
			}
		})();
		if (!removal) return false;
		return (
			removal.ok ||
			removal.code === "not_found" ||
			(removal.code === "cleanup_pending" &&
				removal.payloadDurable === true &&
				!removal.retainedSuccessorPath &&
				!removal.retainedUnknownPath)
		);
	};
	let unregisterHostPostmortem: (() => void) | undefined;
	let sessionDisposalExit: Promise<void> | undefined;
	let startupCommitWrite: Promise<void> | undefined;
	const exitAfterSessionDisposal = async (reason?: "detached_idle", exitProcess = true): Promise<void> => {
		let failure: SdkStartupFailure | undefined;
		let ownsEndpoint = false;
		if (startupCommitWrite) {
			// Withdraw the commit only after it landed, so a stop that races the
			// write cannot leave a record behind for a host that is going away.
			await startupCommitWrite;
			if (!removeSessionLifecycleStartupCommit(request.stateRoot, request.sessionId, effectMarker))
				logger.warn("SDK host startup commit could not be withdrawn", { sessionId: request.sessionId });
		}
		const endpointCleanup = (async (): Promise<boolean> => {
			let complete = await removeOwnedSessionEndpoint();
			for (let attempt = 0; !complete && attempt < 20; attempt += 1) {
				await Bun.sleep(25);
				complete = await removeOwnedSessionEndpoint();
			}
			return complete;
		})();
		let [endpointCleanupComplete, readinessRevoked] = await Promise.all([
			endpointCleanup,
			revokePublishedReadinessMarker?.() ?? Promise.resolve(true),
		]);
		await disposeSession(reason);
		endpointCleanupComplete = await removeOwnedSessionEndpoint();
		try {
			const endpoint = JSON.parse(await fs.readFile(sessionEndpointPath, "utf8")) as {
				pid?: unknown;
				sessionId?: unknown;
			};
			ownsEndpoint = endpoint.pid === process.pid && endpoint.sessionId === request.sessionId;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				failure = {
					phase: "startup",
					reason: "failed",
					message: `SDK host endpoint cleanup could not be verified: ${request.sessionId}`,
				};
			} else endpointCleanupComplete = true;
		}
		if (!ownsEndpoint && !failure && !readinessRevoked && revokePublishedReadinessMarker) {
			failure = {
				phase: "startup",
				reason: "failed",
				message: `SDK host readiness marker cleanup could not be verified: ${request.sessionId}`,
			};
		}
		if (ownsEndpoint && !endpointCleanupComplete && !failure)
			failure = {
				phase: "startup",
				reason: "failed",
				message: `SDK host endpoint remained after graceful shutdown: ${request.sessionId}`,
			};
		if (failure) {
			process.exitCode = 1;
			process.stderr.write(`${failure.message}\n`);
			await writeFailure(failure, rollback.result).catch(() => {});
		}
		unregisterHostPostmortem?.();
		unregisterHostPostmortem = undefined;
		if (exitProcess) process.exit(process.exitCode ?? 0);
	};
	let stopping = false;
	const requestSessionStop = (reason?: "detached_idle", exitProcess = true): Promise<void> => {
		if (stopping) return sessionDisposalExit ?? Promise.resolve();
		stopping = true;
		sessionDisposalExit = exitAfterSessionDisposal(reason, exitProcess);
		return sessionDisposalExit;
	};
	const stop = (reason?: "detached_idle") => {
		if (startupComplete) {
			void requestSessionStop(reason);
			return;
		}
		const failure = capability.normalizeFailure("startup", "failed", "SDK lifecycle host terminated.");
		interruptStartup(failure);
	};
	const registerHostPostmortem = (): void => {
		if (unregisterHostPostmortem) return;
		unregisterHostPostmortem = postmortem.register("sdk-session-host:exit", async reason => {
			if (reason !== postmortem.Reason.SIGTERM && reason !== postmortem.Reason.SIGINT) return;
			// The postmortem signal authority defaults to 143/130; a session host
			// signal is graceful and must preserve its cleanup result instead.
			await requestSessionStop(undefined, false);
			process.exitCode = 0;
			process.exit(0);
		});
	};
	registerHostPostmortem();

	try {
		const startupThinkingLevel = request.modelId ? parseModelString(request.modelId)?.thinkingLevel : undefined;
		await beforeCutoff(() =>
			cwdEqualitySeam("GJC_SDK_TEST_HANG_MODEL_PROFILE")
				? new Promise<void>(() => {})
				: applyModelProfiles({
						session,
						settings: session.settings,
						modelRegistry: session.modelRegistry,
						parsedArgs: parsed,
						startupThinkingLevel,
						preferCachedModels: true,
						preferCachedDefaultProfile: true,
					}),
		);
		await beforeCutoff(() =>
			initializeSessionExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: () => {},
				onShutdown: stop,
			}),
		);
		throwIfStartupInterrupted();
		if (session.sessionManager.getSessionId() !== request.sessionId)
			throw new Error(
				`Lifecycle session id mismatch: expected ${request.sessionId}, got ${session.sessionManager.getSessionId()}.`,
			);
		const startup = await beforeCutoff<SdkStartupResult>(() => capability.promise);
		if (startup.status !== "started") throw startup.failure;
		throwIfStartupInterrupted();
		if (cwdEqualitySeam("GJC_SDK_TEST_FAIL_AFTER_REGISTRATION"))
			throw new Error("Lifecycle test failure after SDK host registration.");

		await beforeCutoff(() => session.sessionManager.ensureOnDisk());
		throwIfStartupInterrupted();
		let readinessPublished = false;
		readinessPublicationCleanupComplete = false;
		const readinessOutcome = await beforeCutoff(
			async () => {
				try {
					await writeLifecycleReady(
						request.stateRoot,
						request.sessionId,
						effectMarker,
						() => startupInterruption === undefined && now() < request.semanticReadyDeadlineAt,
						revoke => {
							revokePublishedReadinessMarker = revoke;
							revokePendingReadinessMarker = revoke;
							if (startupInterruption !== undefined) startReadinessRevocation(revoke);
							else if (now() >= request.semanticReadyDeadlineAt) {
								interruptStartup(cutoffFailure());
							}
						},
						() => {
							readinessPublished = true;
						},
					);
					return { published: true } as const;
				} catch (error) {
					return { published: false, error } as const;
				}
			},
			async outcome => {
				readinessPublicationCleanupComplete =
					!outcome.published && !(outcome.error instanceof LifecycleReadinessCleanupError);
			},
			{ readinessPublication: true },
		);
		if (!readinessOutcome.published) {
			readinessPublicationCleanupComplete = !(readinessOutcome.error instanceof LifecycleReadinessCleanupError);
			throw readinessOutcome.error;
		}
		if (!readinessPublished) {
			readinessPublicationCleanupComplete = false;
			throw new Error("Lifecycle readiness publication completed without its commit callback.");
		}
		readinessPublicationCleanupComplete = true;
		startupComplete = true;
		revokePendingReadinessMarker = undefined;
		readinessRevocation = undefined;
		removeStartupSignalHandlers();
	} catch (error) {
		if (error instanceof LifecycleReadinessCleanupError) constructionCleanupComplete = false;
		const failure =
			error && typeof error === "object" && "phase" in error && "reason" in error && "message" in error
				? (error as SdkStartupFailure)
				: capability.normalizeFailure("startup", "failed", error);
		try {
			const settled = capability.settleFailure(failure);
			const durableFailure = settled.status === "failed" ? settled.failure : failure;
			await failAfterRollback(durableFailure);
		} finally {
			removeStartupSignalHandlers();
		}
		throw error;
	}
	// Startup is committed: with `startupComplete` set, every startup rollback
	// path is a no-op. Only now may the host say so durably. The broker requires
	// this record before it admits a child it observed after the semantic
	// deadline, because the readiness marker alone can still be revoked.
	startupCommitWrite = writeStartupCommit(request.stateRoot, request.sessionId, effectMarker).catch(error => {
		logger.warn("SDK host startup commit could not be published", {
			sessionId: request.sessionId,
			error: String(error),
		});
	});
	await startupCommitWrite;
	if (inheritedContext) {
		if (!(await inheritedContext.awaitInstallation(10_000))) {
			await requestSessionStop();
			return;
		}
		if (startDeferredMcpConfig) {
			try {
				await startDeferredMcpConfig();
			} catch (error) {
				logger.warn("Hosted child MCP startup failed", { error: String(error) });
			}
		}
	}
	// Readiness is published; the session is live. Memory startup issues one LLM
	// request per queued rollout, so it must run outside the readiness window and
	// its failure must never take the session down.
	if (cwdEqualitySeam("GJC_SDK_TEST_EXIT_AFTER_READY")) {
		process.stderr.write("GJC_SDK_TEST_EXIT_AFTER_READY\n");
		process.exit(7);
	}
	if (cwdEqualitySeam("GJC_SDK_TEST_REJECT_AFTER_READY")) {
		// Simulates the post-readiness liveness watcher rejecting. With the
		// post-ready startup receipt removed, this unhandled rejection kills the
		// host without writing any startup receipt; the broker must classify the
		// death from published ready authority plus proven exit.
		void Promise.reject(new Error("GJC_SDK_TEST_REJECT_AFTER_READY"));
		await Bun.sleep(5_000);
	}
	startMemoryBackendAfterReadiness(startDeferredMemoryBackend);
	// Two independent bounds, either of which reaps this detached host through
	// the same graceful teardown a SIGTERM would take. The first covers a broker
	// that is gone for good; the second covers the opposite case, a perfectly
	// healthy broker whose host nobody is attached to any more and for which no
	// `session.close` will ever arrive.
	const reapReason = await Promise.race([
		watchSessionHostBrokerLiveness({ agentDir }).then(() => undefined),
		watchSessionHostClientAttachment({
			readAttachedClients: sessionHostAttachedClients,
			readWorkLease: sessionHostWorkLeaseActive,
		}),
	]);
	stop(reapReason);
	await new Promise<void>(() => {});
}

export type SdkInternalArgv =
	| { action: "broker-internal"; agentDir: string; launchEnvProvenanceStdin?: true }
	| { action: "broker-trampoline-internal"; agentDir: string }
	| { action: "session-host-internal" }
	| { action: "stderr-drain-internal"; logPath: string; maxBytes: number };

/** Parses the exact private argv contracts used by SDK child-process spawns. */
export function parseSdkInternalArgv(argv: readonly string[]): SdkInternalArgv {
	if (argv[0] === "session-host-internal" && argv.length === 1) return { action: "session-host-internal" };
	if (
		argv[0] === "broker-internal" &&
		(argv.length === 3 || (argv.length === 4 && argv[3] === BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG)) &&
		argv[1] === "--agent-dir" &&
		typeof argv[2] === "string" &&
		isSafeSdkInternalAgentDir(argv[2])
	)
		return {
			action: "broker-internal",
			agentDir: argv[2],
			...(argv.length === 4 ? { launchEnvProvenanceStdin: true as const } : {}),
		};
	if (
		argv[0] === "broker-trampoline-internal" &&
		argv.length === 3 &&
		argv[1] === "--agent-dir" &&
		typeof argv[2] === "string" &&
		isSafeSdkInternalAgentDir(argv[2])
	)
		return { action: "broker-trampoline-internal", agentDir: argv[2] };
	if (
		argv[0] === "stderr-drain-internal" &&
		argv.length === 5 &&
		argv[1] === "--path" &&
		argv[2] &&
		path.isAbsolute(argv[2]) &&
		argv[3] === "--max-bytes"
	) {
		const maxBytes = parsePositiveTimeout(argv[4], "--max-bytes");
		if (maxBytes !== undefined && maxBytes <= 64 * 1024) {
			return { action: "stderr-drain-internal", logPath: argv[2], maxBytes };
		}
	}
	throw new CliParseError("Invalid internal SDK invocation.");
}

function parsePositiveTimeout(raw: string | undefined, flagName: string): number | undefined {
	if (raw === undefined) return undefined;
	if (!/^[0-9]+$/.test(raw)) {
		throw new CliParseError(`Expected ${flagName} to be a positive safe integer, got "${raw}"`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new CliParseError(`Expected ${flagName} to be a positive safe integer, got "${raw}"`);
	}
	return value;
}

// Unused Command scaffolding classes removed - all logic moved to Sdk.run() dispatcher

// SdkGuidesHelp and SdkGuidesCommand unused; guides logic moved to Sdk.run() dispatcher

export default class Sdk extends Command {
	static description = "SDK command runtime; public grammar and help are registry-owned.";
	static hidden = false;
	static delegateHelp = true;
	async run(): Promise<void> {
		if (
			this.argv[0] !== "broker-internal" &&
			this.argv[0] !== "broker-trampoline-internal" &&
			this.argv[0] !== "session-host-internal" &&
			this.argv[0] !== "stderr-drain-internal"
		) {
			const scan = scanPublicCommand("sdk", this.argv);
			if (scan.kind !== "operation") throw new PublicCommandFailure({ kind: "usage", proof: "pre-effect" });
			const { args, flags } = scan;
			// `--attach-only` is the flag form of GJC_SDK_BROKER_AUTOSTART=0 for this invocation.
			if (flags["attach-only"] === true) process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
			const operation = scan.descriptor.command[1];
			if (operation === "broker") {
				if (scan.descriptor.command[2] === "attest-spawn-anchors") {
					const result = await runSpawnAnchorAttestation({
						agentDir: flags["agent-dir"] as string | undefined,
						evidence: flags.evidence as string[],
						write: flags.write === true,
					});
					try {
						process.stdout.write(renderSpawnAnchorAttestation(result, flags.json === true));
						if (flags.json && result.written)
							process.stderr.write(`${spawnAnchorAttestationRestartNotice(attestationAgentDir(result))}\n`);
					} catch {
						throw new PublicCommandFailure({
							kind: "operation_failed",
							proof: result.written ? "completed" : "pre-effect",
							diagnostics: ["spawn_anchor_output_failed"],
						});
					}
					return;
				}
				const brokerAgentDir = path.resolve((flags["agent-dir"] as string | undefined) ?? getAgentDir());
				if (!isSafeSdkInternalAgentDir(brokerAgentDir))
					throw new PublicCommandFailure({ kind: "usage", proof: "pre-effect" });
				await runSdkInternal({ action: "broker-internal", agentDir: brokerAgentDir }, true);
				return;
			}
			const stringFlag = (name: string): string | undefined => flags[name] as string | undefined;
			const timeoutMs = flags["timeout-ms"] === undefined ? undefined : Number(flags["timeout-ms"]);
			if (operation === "spawn") {
				const spawn = await runSdkSpawn({
					cwd: stringFlag("cwd"),
					prompt: stringFlag("prompt"),
					model: stringFlag("model"),
					profile: stringFlag("profile"),
					agentDir: stringFlag("agent-dir"),
					idempotencyKey: stringFlag("idempotency-key"),
				});
				process.stdout.write(`${flags.json ? JSON.stringify(spawn.rendered) : renderSpawnTable(spawn.rendered)}\n`);
				return;
			}
			if (operation === "search") {
				const search = await runSdkSearch({
					agentDir: stringFlag("agent-dir"),
					repo: stringFlag("repo"),
					scope: stringFlag("scope"),
					limit: flags.limit as number | undefined,
					cursor: stringFlag("cursor"),
				});
				process.stdout.write(
					`${flags.json ? JSON.stringify(search.result) : renderSdkSearchTable(search.result)}\n`,
				);
				return;
			}
			if (operation === "session") {
				await runSdkSessionCli({
					action: scan.descriptor.command[2],
					rawAction: scan.descriptor.command[3],
					sessionId: args.sessionId as string | undefined,
					opRef: (args.opRef as string | undefined) ?? stringFlag("op-ref"),
					operation: stringFlag("op"),
					query: stringFlag("query"),
					text: stringFlag("text"),
					jsonInput: stringFlag("json-input"),
					jsonInputFile: stringFlag("json-input-file"),
					jsonInputStdin: Boolean(flags["json-input-stdin"]),
					confirm: Boolean(flags.confirm),
					idempotencyKey: stringFlag("idempotency-key"),
					cursor: stringFlag("cursor"),
					afterTranscriptId: stringFlag("after-transcript-id"),
					wait: Boolean(flags.wait),
					timeoutMs,
					strict: Boolean(flags.strict),
					untilIdle: Boolean(flags["until-idle"]),
					ifIdle: Boolean(flags["if-idle"]),
					allEvents: Boolean(flags["all-events"]),
					page: Boolean(flags.page),
					limit: flags.limit as number | undefined,
					agentDir: stringFlag("agent-dir"),
					repo: stringFlag("repo"),
					scope: stringFlag("scope"),
					json: flags.json === true,
				});
				return;
			}
			if (operation === "guides") {
				await runSdkGuidesCli({
					action: scan.descriptor.command[2],
					guideId: args.guideId as string | undefined,
					url: stringFlag("url"),
					agentDir: stringFlag("agent-dir"),
					timeoutMs,
				});
				return;
			}
			if (operation === "serve") {
				try {
					await runSdkServe(scan.operationArgv.slice(1));
				} catch (error) {
					if (!(error instanceof SdkServeError)) throw error;
					// A command invoked outside the public family dispatcher still owns its
					// stderr envelope. The dispatcher itself keeps the typed failure for the
					// shared JSON/text boundary so it can render the full contract.
					if (this.config?.commands instanceof Map && this.config.commands.has("sdk")) throw error;
					process.stderr.write(
						`${JSON.stringify({
							ok: false,
							error: {
								code: error.code,
								message: error.message,
								...(error.details === undefined ? {} : { details: error.details }),
								...(error.cleanupError === undefined ? {} : { cleanupError: error.cleanupError }),
							},
						})}\n`,
					);
					process.exitCode = error.exitCode;
				}
				return;
			}
			throw new PublicCommandFailure({ kind: "usage", proof: "pre-effect" });
		}

		await runSdkInternal(parseSdkInternalArgv(this.argv));
	}
}

/** Captures and removes one-shot restart credentials before the broker forks descendants. */
export function consumeBrokerRestartEnvironment(environment: NodeJS.ProcessEnv): {
	requestIdEnv: string | undefined;
	restartDeadlineAt: number | undefined;
} {
	const restartRequestEnv = environment.GJC_BROKER_RESTART_REQUEST;
	const restartDeadlineEnv = environment.GJC_BROKER_RESTART_DEADLINE;
	delete environment.GJC_BROKER_RESTART_REQUEST;
	delete environment.GJC_BROKER_RESTART_DEADLINE;
	const requestIdEnv =
		typeof restartRequestEnv === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(restartRequestEnv)
			? restartRequestEnv
			: undefined;
	let restartDeadlineAt: number | undefined;
	if (restartDeadlineEnv !== undefined) {
		const parsedDeadlineAt = Number(restartDeadlineEnv);
		if (
			requestIdEnv === undefined ||
			!/^[0-9]{1,16}$/.test(restartDeadlineEnv) ||
			!Number.isSafeInteger(parsedDeadlineAt) ||
			parsedDeadlineAt <= Date.now()
		)
			throw new Error("Invalid SDK broker restart deadline; refusing successor startup.");
		restartDeadlineAt = parsedDeadlineAt;
	}
	return { requestIdEnv, restartDeadlineAt };
}

/**
 * Runs one parsed SDK internal entry point. `publicBrokerRun` is set only by
 * the stable `gjc sdk broker run` contract, which must report a lost ownership
 * race as a failure so its supervisor sees it, instead of the quiet exit 0 that
 * the detached autostart entry uses.
 */
async function runSdkInternal(internal: SdkInternalArgv, publicBrokerRun = false): Promise<void> {
	if (internal.action === "broker-trampoline-internal") {
		if (process.platform === "win32") throw new CliParseError("Broker trampoline is unavailable on Windows.");
		const retainChildUntilPublication = process.env.GJC_BROKER_TRAMPOLINE_RETAIN_UNTIL_PUBLICATION === "1";
		const launchProvenance = await readBrokerLaunchEnvProvenanceFrame(process.stdin);
		const command = resolveSdkInternalSpawnCommand("broker-internal");
		const brokerEnvironment = gjcChildInheritedEnv(command.env);
		delete brokerEnvironment.GJC_BROKER_TRAMPOLINE_RETAIN_UNTIL_PUBLICATION;
		dropUntrustedSdkCwdEqualitySeams(brokerEnvironment, sdkCwdEqualitySnapshots(process.cwd()));
		let child: ChildProcess;
		try {
			child = spawn(
				command.file,
				[...command.args, "--agent-dir", internal.agentDir, BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG],
				{
					detached: true,
					stdio: ["pipe", "ignore", "inherit"],
					env: brokerEnvironment,
					...(command.kind === "bun-source" ? { cwd: command.cwd } : {}),
				},
			);
			child.stdin?.on("error", () => {});
			writeBrokerLaunchEnvProvenanceFrame(child.stdin, launchProvenance.frame, { end: true });
		} catch (error) {
			throw new Error("Broker trampoline could not start broker.", { cause: error });
		}
		let spawnError: Error | undefined;
		child.once("error", error => {
			spawnError = error;
		});
		if (child.pid === undefined) throw new Error("Broker trampoline could not start broker.");
		const incarnation = processIncarnation(child.pid);
		if (!incarnation) {
			await reapBrokerTrampolineChild(child, child.pid);
			throw new Error("Broker trampoline could not observe broker identity.");
		}
		if (spawnError) throw new Error("Broker trampoline could not start broker.", { cause: spawnError });
		const stdoutWrite = Promise.withResolvers<void>();
		process.stdout.write(`${child.pid}\t${incarnation}\n`, error => {
			if (error) stdoutWrite.reject(error);
			else stdoutWrite.resolve();
		});
		try {
			await stdoutWrite.promise;
		} catch (error) {
			await reapBrokerTrampolineChild(child, child.pid, incarnation);
			throw error;
		}
		if (retainChildUntilPublication) {
			const decision = await waitForBrokerHandoffDecision(process.stdin, undefined, launchProvenance.remainder);
			if (decision === "abort") {
				await reapBrokerTrampolineChild(child, child.pid, incarnation);
				return;
			}
		} else if (!(await waitForBrokerHandoffAcknowledgement(process.stdin, launchProvenance.remainder))) {
			await reapBrokerTrampolineChild(child, child.pid, incarnation);
			throw new Error("Broker trampoline handoff was not acknowledged; its direct child was reaped.");
		}
		child.unref();
		return;
	}
	if (internal.action === "broker-internal" || internal.action === "session-host-internal")
		usePostmortemSignalExitAuthority();
	if (internal.action === "session-host-internal") {
		try {
			await runSessionHost();
		} catch {
			// runSessionHost publishes its startup failure receipt when it has authority.
			// The private SDK dispatcher does not have the public command error boundary.
			logger.error("SDK session host failed.");
			process.stderr.write("SDK session host failed.\n");
			process.exitCode = 1;
		}
		return;
	}
	if (internal.action === "stderr-drain-internal") {
		await runSdkStderrDrainer(internal.logPath, internal.maxBytes);
		return;
	}
	const agentDir = path.resolve(internal.agentDir);
	let launchEnvProvenance: ProjectEnvLaunchProvenance | undefined;
	if (!publicBrokerRun && internal.launchEnvProvenanceStdin === true) {
		const launchProvenance = await readBrokerLaunchEnvProvenanceFrame(process.stdin);
		launchEnvProvenance = launchProvenance.provenance;
		process.stdin.destroy();
	}
	// Values this process read from the user's own files were not passed on by the launcher, even
	// when a project file declares the same ones. In the home directory, `~/.env` is both.
	const embeddedLaunchEnvVerified =
		publicBrokerRun ||
		(launchEnvProvenance !== undefined &&
			projectEnvLaunchProvenanceMatches(withoutUserFileEnv(process.env), launchEnvProvenance));
	const spawnAttemptNonce = process.env.GJC_SDK_BROKER_SPAWN_ATTEMPT_NONCE;
	let broker: Broker | undefined;
	let runningBroker: Broker | undefined;
	let stopSweep: (() => void) | undefined;
	let startupExitRequested = false;
	let startupExitReason: BrokerStartupExitRecord["reason"] | undefined;
	let startupExitLogged = false;
	let pendingShutdownSignal: "SIGTERM" | "SIGINT" | undefined;
	let startupExitTask: Promise<boolean> | undefined;
	const startupStartedAt = process.hrtime.bigint();
	let startupExitWrite: Promise<BrokerStartupExitWriteStatus> | undefined;
	const startupAbortController = new AbortController();
	let candidateStartTask: Promise<unknown> | undefined;
	const waitForStartupAbortCleanup = async (): Promise<void> => {
		const task = candidateStartTask;
		if (!task) return;
		await Promise.race([
			task.then(
				() => undefined,
				() => undefined,
			),
			Bun.sleep(BROKER_STARTUP_MARKER_WRITE_TIMEOUT_MS),
		]);
	};
	const startupSignalExitCode = (signal: "SIGTERM" | "SIGINT"): 130 | 143 => (signal === "SIGINT" ? 130 : 143);
	const makeStartupExitRecord = (
		reason: BrokerStartupExitRecord["reason"],
		exitCode: 1 | 130 | 143,
		signal: "SIGTERM" | "SIGINT" | null,
		timeoutMs?: number,
		blockingLockPath?: string,
		refusalCode?: BrokerLockRefusalCode,
		spawnAttemptNonce?: string,
	): BrokerStartupExitRecord & Record<string, unknown> => ({
		version: 1,
		reason,
		mode: "startup",
		fenceReason: null,
		fencedForMs: 0,
		uptimeMs: Math.max(0, Number((process.hrtime.bigint() - startupStartedAt) / 1_000_000n)),
		pid: process.pid,
		signal,
		exitCode,
		timeoutMs: timeoutMs ?? null,
		writtenAt: Date.now(),
		...(blockingLockPath === undefined ? {} : { blockingLockPath }),
		...(refusalCode === undefined ? {} : { refusalCode }),
		...(spawnAttemptNonce === undefined ? {} : { spawnAttemptNonce }),
	});
	const beginStartupExitRecordWrite = (record: BrokerStartupExitRecord): Promise<BrokerStartupExitWriteStatus> => {
		const testDelayMs = Number(process.env.GJC_SDK_TEST_BROKER_STARTUP_EXIT_RECORD_DELAY_MS ?? 0);
		const beforeWriteForTest =
			Number.isSafeInteger(testDelayMs) && testDelayMs > 0 && testDelayMs <= 10_000
				? async () => {
						await emitBrokerStartupTestSignal("startup-exit-record-fallback-waiting");
						await Bun.sleep(testDelayMs);
					}
				: undefined;
		startupExitWrite ??= writeBrokerStartupExitRecordBounded(
			agentDir,
			record,
			record.reason === "startup-signal"
				? BROKER_STARTUP_SIGNAL_EXIT_RECORD_WRITE_TIMEOUT_MS
				: BROKER_STARTUP_MARKER_WRITE_TIMEOUT_MS,
			beforeWriteForTest,
		);
		return startupExitWrite;
	};
	const brokerReadyForSignal = (): Broker | undefined => runningBroker ?? (broker?.ownsDiscovery ? broker : undefined);
	const writeStartupExitLog = (record: BrokerStartupExitRecord & Record<string, unknown>, message: string): void => {
		if (startupExitLogged) return;
		startupExitLogged = true;
		const level = record.exitCode === 1 ? "error" : "warn";
		if (record.exitCode === 1)
			logger.error(
				record.reason === "startup-deadline"
					? "sdk broker: startup watchdog forcing exit"
					: "sdk broker: startup refused",
				record,
			);
		else logger.warn("sdk broker: startup interrupted", record);
		process.stderr.write(`${JSON.stringify({ level, message, ...record })}\n`);
	};
	const exitDuringStartup = (
		reason: BrokerStartupExitRecord["reason"],
		exitCode: 1 | 130 | 143,
		signal: "SIGTERM" | "SIGINT" | null,
		timeoutMs?: number,
		blockingLockPath?: string,
		refusalCode?: BrokerLockRefusalCode,
		spawnAttemptNonce?: string,
	): Promise<boolean> => {
		// The first startup exit cause owns both the persisted reason and the process exit code.
		if (startupExitTask) return startupExitReason === reason ? startupExitTask : Promise.resolve(false);
		if (startupExitRequested) return Promise.resolve(false);
		startupExitRequested = true;
		startupExitReason = reason;
		const exitRecord = makeStartupExitRecord(
			reason,
			exitCode,
			signal,
			timeoutMs,
			blockingLockPath,
			refusalCode,
			spawnAttemptNonce,
		);
		const message =
			reason === "startup-lock-blocked" && blockingLockPath
				? `SDK broker startup blocked by retained removal transition ${blockingLockPath}.`
				: reason === "startup-lock-refused"
					? `SDK broker startup refused existing lock ${blockingLockPath} (${refusalCode}).`
					: reason === "startup-lock-unavailable"
						? `SDK broker startup could not acquire ${blockingLockPath ?? "a required lock"}.`
						: reason === "startup-deadline"
							? `SDK broker startup exceeded its ${timeoutMs}ms fence deadline.`
							: `SDK broker startup interrupted by ${signal} before readiness.`;
		writeStartupExitLog(exitRecord, message);
		startupExitTask = (async () => {
			const exitRecordWrite = await beginStartupExitRecordWrite(exitRecord);
			const exitRecordWritten = exitRecordWrite.kind === "written";
			if (!exitRecordWritten)
				logger.error("sdk broker: startup exit record write timed out", {
					reason: "startup-exit-record-write-failed-or-timed-out",
					exitReason: reason,
					exitRecordWriteStatus: exitRecordWrite.kind,
					...(exitRecordWrite.kind === "failed" && exitRecordWrite.code
						? { exitRecordWriteErrorCode: exitRecordWrite.code }
						: {}),
					pid: process.pid,
					exitCode,
				});
			return true;
		})();
		return startupExitTask;
	};
	const unregisterPostmortem = postmortem.register("sdk-broker:exit", async reason => {
		const signal =
			reason === postmortem.Reason.SIGTERM
				? "SIGTERM"
				: reason === postmortem.Reason.SIGINT
					? "SIGINT"
					: pendingShutdownSignal;
		if (!signal) return;
		pendingShutdownSignal = signal;
		if (startupExitTask && startupExitReason !== "startup-signal") {
			await startupExitTask;
			await waitForStartupAbortCleanup();
			process.exit(1);
			return;
		}
		const activeBroker = brokerReadyForSignal();
		if (activeBroker) {
			runningBroker = activeBroker;
			stopSweep?.();
			await activeBroker.stop({ kind: "signal", signal });
			return;
		}
		startupAbortController.abort();
		await exitDuringStartup(
			"startup-signal",
			startupSignalExitCode(signal),
			signal,
			undefined,
			undefined,
			undefined,
			spawnAttemptNonce,
		);
		// Startup may remain blocked in awaited I/O after abort. Bound best-effort
		// rollback so shared postmortem can exit with the original signal status.
		await waitForStartupAbortCleanup();
	});
	const finishPendingStartupSignal = async (): Promise<boolean> => {
		const signal = pendingShutdownSignal;
		if (!signal) return false;
		await exitDuringStartup(
			"startup-signal",
			startupSignalExitCode(signal),
			signal,
			undefined,
			undefined,
			undefined,
			spawnAttemptNonce,
		);
		return true;
	};
	let startupFenceAcquired = false;
	try {
		const { requestIdEnv, restartDeadlineAt } = consumeBrokerRestartEnvironment(process.env);
		const MAX_SESSION_INDEX_TIMEOUT_RETRIES = 2;
		let sessionIndexTimeoutRetries = 0;
		let activeStartupDeadlineAt = 0;
		const startupOperation = async (deadline: number): Promise<Broker | undefined> => {
			for (;;) {
				activeStartupDeadlineAt = deadline;
				try {
					return await singleStartupAttempt(deadline);
				} catch (error) {
					if (
						!isFileLockAcquireTimeout(error) ||
						!startupFenceAcquired ||
						path.resolve(error.filePath) !==
							path.resolve(path.join(agentDir, "sdk", "sessions", "index.jsonl")) ||
						sessionIndexTimeoutRetries >= MAX_SESSION_INDEX_TIMEOUT_RETRIES
					)
						throw error;
					sessionIndexTimeoutRetries++;
					const backoffMs = 100 * 2 ** (sessionIndexTimeoutRetries - 1);
					if (Date.now() + backoffMs >= activeStartupDeadlineAt) throw error;
					const failedBroker = broker;
					if (failedBroker) {
						try {
							await failedBroker.stop({ kind: "startup-failure" });
						} catch (cleanupError) {
							throw new AggregateError(
								[error, cleanupError],
								"Session-index startup retry could not clean up the failed broker candidate.",
							);
						}
						if (broker === failedBroker) broker = undefined;
						if (runningBroker === failedBroker) runningBroker = undefined;
					}
					candidateStartTask = undefined;
					logger.debug("sdk broker: session-index lock timeout, retrying startup", {
						reason: "session-index-timeout-retry",
						attempt: sessionIndexTimeoutRetries,
						backoffMs,
					});
					await Bun.sleep(backoffMs);
				}
			}
		};
		const singleStartupAttempt = async (deadline: number): Promise<Broker | undefined> => {
			const remainingMs = Math.max(1, deadline - Date.now());
			const testWatchdogMs = Number(process.env.GJC_SDK_TEST_BROKER_STARTUP_WATCHDOG_MS ?? 0);
			const ordinaryWatchdogMs =
				Number.isSafeInteger(testWatchdogMs) && testWatchdogMs > 0 && testWatchdogMs <= remainingMs
					? testWatchdogMs
					: remainingMs;
			let restartRequestId: string | undefined;
			let startupDeadlineAt = deadline;
			let effectiveWatchdogMs = ordinaryWatchdogMs;
			let startupCheckpointDeadline = performance.now() + Math.max(1, effectiveWatchdogMs - 1_000);
			const armStartupWatchdog = (): NodeJS.Timeout =>
				setTimeout(() => {
					startupAbortController.abort();
					void exitDuringStartup(
						"startup-deadline",
						1,
						null,
						effectiveWatchdogMs,
						undefined,
						undefined,
						spawnAttemptNonce,
					).then(async started => {
						if (!started) {
							// A prior startup signal owns the exit cause; its postmortem callback
							// returns after bounded cleanup and preserves the signal status.
							return;
						}
						await waitForStartupAbortCleanup();
						process.exit(1);
					});
				}, effectiveWatchdogMs);
			let startupWatchdog = armStartupWatchdog();
			try {
				let restartIntent: BrokerRestartIntentWithIdentity | null;
				try {
					restartIntent = await readBrokerRestartIntent(agentDir);
				} catch (error) {
					throw new Error("Could not validate SDK broker restart intent; refusing untagged startup.", {
						cause: error,
					});
				}
				// A committed request survives the prior owner's exit. Ordinary or
				// mismatched starts must not publish ahead of its exact successor.
				if (
					restartIntent?.phase === "committed" &&
					restartIntent.expiresAt > Date.now() &&
					restartIntent.requestId !== requestIdEnv
				)
					throw new Error("A committed SDK broker restart is active; startup requires its exact request ID.");
				if (
					restartDeadlineAt !== undefined &&
					(restartIntent?.phase !== "committed" ||
						restartIntent.requestId !== requestIdEnv ||
						restartIntent.expiresAt !== restartDeadlineAt)
				)
					throw new Error("Could not validate SDK broker restart deadline; refusing successor startup.");
				if (requestIdEnv !== undefined && restartIntent?.requestId === requestIdEnv) {
					if (restartIntent.phase !== "committed")
						throw new Error("SDK broker restart intent is not committed; refusing successor startup.");
					const remainingSuccessorMs = restartIntent.expiresAt - Date.now();
					if (remainingSuccessorMs <= 0)
						throw new Error("SDK broker restart intent expired; refusing untagged startup.");
					restartRequestId = requestIdEnv;
					startupDeadlineAt = restartDeadlineAt ?? restartIntent.expiresAt;
					activeStartupDeadlineAt = startupDeadlineAt;
					effectiveWatchdogMs =
						Number.isSafeInteger(testWatchdogMs) && testWatchdogMs > 0 && testWatchdogMs <= remainingSuccessorMs
							? testWatchdogMs
							: remainingSuccessorMs;
					clearTimeout(startupWatchdog);
					startupCheckpointDeadline = performance.now() + Math.max(1, effectiveWatchdogMs - 1_000);
					startupWatchdog = armStartupWatchdog();
				}
				if (startupAbortController.signal.aborted) return undefined;
				// `gjc sdk broker run` never retires another owner, even one this generation cannot
				// reuse: any live incumbent is a refusal. Autostart repairs unusable generations.
				const existing = publicBrokerRun
					? ((await readBrokerDiscovery(agentDir)) ?? undefined)
					: await reconcileBrokerGenerationForStartup({ agentDir }, startupDeadlineAt);
				if (startupAbortController.signal.aborted) return undefined;
				if (existing) {
					logger.info("sdk broker: startup reused an existing owner", {
						reason: "existing-owner-reused",
						ownerId: existing.ownerId,
						pid: existing.pid,
						exitCode: 0,
					});
					return undefined;
				}
				if (process.env.GJC_SDK_TEST_BROKER_STARTUP_STALL === "1") {
					const stalled = Promise.withResolvers<void>();
					await stalled.promise;
				}
				const testStartupSignal = process.env.GJC_SDK_TEST_BROKER_STARTUP_SIGNAL;
				if (testStartupSignal === "SIGTERM" || testStartupSignal === "SIGINT") {
					await emitBrokerStartupTestSignal("startup-signal-ready");
					process.kill(process.pid, testStartupSignal);
					const waiting = Promise.withResolvers<void>();
					await waiting.promise;
				}
				const startupGateFile = process.env.GJC_SDK_TEST_BROKER_STARTUP_GATE_FILE;
				if (startupGateFile) {
					await emitBrokerStartupTestSignal("startup-gate-waiting");
					await waitForBrokerStartupTestGate(startupGateFile);
					await emitBrokerStartupTestSignal("startup-gate-released");
				}
				const startupDelayMs = Number(process.env.GJC_SDK_TEST_BROKER_STARTUP_DELAY_MS ?? 0);
				if (Number.isSafeInteger(startupDelayMs) && startupDelayMs > 0 && startupDelayMs <= 10_000) {
					await Bun.sleep(startupDelayMs);
				}
				if (startupAbortController.signal.aborted) return undefined;
				// The real broker-internal entry point is the only place that reads this
				// launcher-supplied environment variable; it is validated here and handed
				// to Broker as a typed setting, never read a second time inside broker.ts
				// from process.env directly.
				// Restart authorization is revalidated before constructing the broker; the
				// watchdog was already armed before any intent-file I/O.
				const effectiveCheckpointDeadline = startupCheckpointDeadline;
				const testPostPublicationDelayMs = Number(process.env.GJC_SDK_TEST_BROKER_POST_PUBLICATION_DELAY_MS ?? 0);
				const startupPostPublicationDelayMs =
					Number.isSafeInteger(testPostPublicationDelayMs) &&
					testPostPublicationDelayMs > 0 &&
					testPostPublicationDelayMs <= 10_000
						? testPostPublicationDelayMs
						: undefined;
				const testPrePublicationDelayMs = Number(process.env.GJC_SDK_TEST_BROKER_PRE_PUBLICATION_DELAY_MS ?? 0);
				const startupPrePublicationDelayMs =
					Number.isSafeInteger(testPrePublicationDelayMs) &&
					testPrePublicationDelayMs > 0 &&
					testPrePublicationDelayMs <= 10_000
						? testPrePublicationDelayMs
						: undefined;
				const testAfterDiscoveryWriteDelayMs = Number(
					process.env.GJC_SDK_TEST_BROKER_AFTER_DISCOVERY_WRITE_DELAY_MS ?? 0,
				);
				const startupAfterDiscoveryWriteTestHook =
					Number.isSafeInteger(testAfterDiscoveryWriteDelayMs) &&
					testAfterDiscoveryWriteDelayMs > 0 &&
					testAfterDiscoveryWriteDelayMs <= 10_000
						? async () => {
								await emitBrokerStartupTestSignal("discovery-written-before-retain");
								const signal = startupAbortController.signal;
								if (signal.aborted) return;
								const wait = Promise.withResolvers<void>();
								const timer = setTimeout(wait.resolve, testAfterDiscoveryWriteDelayMs);
								const onAbort = (): void => wait.resolve();
								signal.addEventListener("abort", onAbort, { once: true });
								try {
									await wait.promise;
								} finally {
									clearTimeout(timer);
									signal.removeEventListener("abort", onAbort);
								}
							}
						: undefined;
				const brokerSettings = await Settings.loadForScope({ cwd: process.cwd(), agentDir });
				const candidate = new Broker({
					agentDir,
					embeddedLaunchEnvVerified,
					startupAbortSignal: startupAbortController.signal,
					startupCheckpointDeadline: effectiveCheckpointDeadline,
					onStartupReady: () => clearTimeout(startupWatchdog),
					masterOrphanGraceMs: brokerSettings.get("sdk.masterOrphanGraceMs"),
					abandonedGraceMs: brokerSettings.get("sdk.brokerAbandonedGraceMs"),
					// Only the detached autostart entry retires itself when nobody is left to
					// use it. A supervised `gjc sdk broker run` service is owned by its
					// operator's process manager, which reads an owned-root completion as a
					// clean exit and would not restart it.
					reapWhenAbandoned: !publicBrokerRun,
					resolveDirectoryMigration: async cwd => {
						const settings = await Settings.loadForScope({ cwd, agentDir });
						try {
							const policy = settings.get("session.directoryMigration");
							return policy === "disabled" ? "disabled" : "copy-retain";
						} finally {
							await settings.close();
						}
					},
					...(startupPrePublicationDelayMs === undefined
						? {}
						: {
								startupPrePublicationDelayMs,
								startupPrePublicationTestHook: async () => {
									await emitBrokerStartupTestSignal("pre-publication-ready");
								},
							}),
					...(startupAfterDiscoveryWriteTestHook === undefined ? {} : { startupAfterDiscoveryWriteTestHook }),
					...(startupPostPublicationDelayMs === undefined ? {} : { startupPostPublicationDelayMs }),
					...(restartRequestId === undefined ? {} : { restartRequestId }),
				});
				broker = candidate;
				candidateStartTask = candidate.start();
				await candidateStartTask;
				if (candidate.ownsDiscovery) runningBroker = candidate;
				return candidate;
			} finally {
				clearTimeout(startupWatchdog);
			}
		};
		broker = await withBrokerStartupLock(agentDir, startupOperation, {
			...(restartDeadlineAt === undefined ? {} : { deadlineAt: restartDeadlineAt }),
			onAcquired: () => {
				startupFenceAcquired = true;
				void emitBrokerStartupTestSignal("fence-acquired");
			},
			onContended: () => void emitBrokerStartupTestSignal("fence-contended"),
		});
	} catch (error) {
		if (pendingShutdownSignal) {
			await finishPendingStartupSignal();
			return;
		}
		// Only a retained transition on the outer startup fence gets its own
		// blocked reason. Nested resource-lock failures are retryable unavailability.
		if (
			error instanceof FileLockAcquireError &&
			!startupFenceAcquired &&
			error.code === "orphan_transition" &&
			error.orphanPath
		) {
			await exitDuringStartup(
				"startup-lock-blocked",
				1,
				null,
				BROKER_DISCOVERY_BUDGET.startupLockWaitMs,
				error.orphanPath,
				undefined,
				spawnAttemptNonce,
			);
		} else if (error instanceof FileLockAcquireError) {
			// Nested lock failures or non-orphan-transition errors
			await exitDuringStartup(
				"startup-lock-unavailable",
				1,
				null,
				undefined,
				error.orphanPath ?? error.lockPath,
				undefined,
				spawnAttemptNonce,
			);
		} else if (error instanceof BrokerLockRefusedError) {
			// A live, foreign-host or host-unqualified broker.lock is never displaced; the
			// typed record lets the spawning client report the refusal instead of a bare exit.
			await exitDuringStartup(
				"startup-lock-refused",
				1,
				null,
				undefined,
				error.lockPath,
				error.code,
				spawnAttemptNonce,
			);
		}
		if (broker) {
			try {
				await broker.stop({ kind: "startup-failure" });
			} catch {
				// Preserve the startup/fence failure that made this bootstrap unusable.
			}
		}
		// This process spawns detached with stdio ignored (see ensure.ts), so the
		// durable marker is the only channel the caller has to see why start()
		// failed instead of a bare exit code (#3963).
		const startupFailureIncarnation = processIncarnation(process.pid);
		const markerWritten = await writeBrokerStartupFailureMarkerBounded(agentDir, {
			reason: error instanceof Error ? error.message : String(error),
			exitCode: 1,
			signal: null,
			pid: process.pid,
			...(startupFailureIncarnation === undefined ? {} : { incarnation: startupFailureIncarnation }),
			...(error instanceof BrokerLockRefusedError ? { lockRefusalCode: error.code } : {}),
			...(error instanceof FileLockAcquireError ? { lockTargetPath: error.filePath } : {}),
			...(spawnAttemptNonce === undefined ? {} : { spawnAttemptNonce }),
		});
		logger.error("sdk broker: startup failed", {
			reason: "startup-failure",
			pid: process.pid,
			exitCode: 1,
			markerWritten,
		});
		unregisterPostmortem();
		if (error instanceof BrokerLockRefusedError) {
			// An operator condition, not a crash: report the lock on stderr, with no uncaught-exception record.
			process.stderr.write(brokerLockRefusalReport(error));
			// `gjc sdk broker run` keeps failing through the public failure boundary like every other startup failure.
			if (publicBrokerRun)
				throw new PublicCommandFailure({
					kind: "broker_unavailable",
					proof: "pre-effect",
					diagnostics: ["lock_refused"],
				});
			process.exitCode = 1;
			return;
		}
		throw error;
	}
	if (!broker) {
		if (pendingShutdownSignal) {
			await finishPendingStartupSignal();
			return;
		}
		unregisterPostmortem();
		if (publicBrokerRun) failPublicBrokerRun(agentDir);
		return;
	}
	if (!broker.ownsDiscovery) {
		if (pendingShutdownSignal) {
			if (runningBroker) await runningBroker.completion;
			else await finishPendingStartupSignal();
			return;
		}
		// Another broker owns discovery. The detached autostart entry exits cleanly
		// (code 0) as the race loser; `gjc sdk broker run` fails instead, because
		// its supervisor must not mistake a competing owner for its own broker.
		// Record why so a caller polling for a winner that never appears can
		// diagnose the loss instead of seeing only a bare exit code.
		const losingIncarnation = processIncarnation(process.pid);
		const losingSpawnAttemptNonce = process.env.GJC_SDK_BROKER_SPAWN_ATTEMPT_NONCE;
		await writeBrokerStartupFailureMarkerBounded(agentDir, {
			reason: "Another broker owns the lock/discovery; this broker exited as the race loser.",
			exitCode: publicBrokerRun ? 1 : 0,
			signal: null,
			pid: process.pid,
			...(losingIncarnation === undefined ? {} : { incarnation: losingIncarnation }),
			...(losingSpawnAttemptNonce === undefined ? {} : { spawnAttemptNonce: losingSpawnAttemptNonce }),
		});
		unregisterPostmortem();
		if (publicBrokerRun) failPublicBrokerRun(agentDir);
		return;
	}
	runningBroker = broker;
	// A live broker must not keep advertising sessions whose host process is
	// gone; the sweep is the broker-side half of the host reaping bound.
	stopSweep = startBrokerDeadRegistrationSweep(runningBroker);
	try {
		await runningBroker.completion;
	} finally {
		stopSweep?.();
		if (!pendingShutdownSignal) unregisterPostmortem();
	}
	if (pendingShutdownSignal) return;
	// A supervised broker that lost its root or could not renew its heartbeat
	// must exit as a failure, so the supervisor restarts it. A requested
	// shutdown or a committed restart handoff is a clean stop.
	const terminal = runningBroker.terminalExit;
	if (publicBrokerRun && (terminal?.mode !== "owned-root" || terminal.reason === "heartbeat-renewal-blocked")) {
		process.stderr.write(
			`gjc sdk broker run: SDK broker stopped abnormally (${terminal?.mode ?? "unknown"}: ${terminal?.reason ?? "unknown"}).\n`,
		);
		process.exit(1);
	}
	process.exit(0);
}

/** `gjc sdk broker run` did not become the owner: another broker already serves this agent dir. */
function failPublicBrokerRun(agentDir: string): void {
	process.stderr.write(`gjc sdk broker run: another SDK broker already owns ${agentDir}.\n`);
	process.exitCode = 1;
}

/** Operator report for a refused `broker.lock`: the lock, the refusal code, and a recovery step that never displaces the lock. */
function brokerLockRefusalReport(error: BrokerLockRefusedError): string {
	const recovery =
		error.code === "host_unqualified"
			? "follow https://github.com/Yeachan-Heo/gajae-code/blob/dev/docs/sdk.md#recovering-legacy-broker-locks after every broker using this agent directory has stopped."
			: error.code === "foreign_host"
				? "stop the broker on the host that owns this lock; its liveness cannot be verified from this host."
				: `wait for broker pid ${error.ownerPid} to publish discovery, or stop it, then retry.`;
	return `SDK broker startup refused an existing lock.\nLock: ${error.lockPath}\nCode: ${error.code}\nRecovery: ${recovery}\n`;
}
