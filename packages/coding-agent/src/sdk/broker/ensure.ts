import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { HOST_SESSION_STORAGE_MODULE_REJECTED_ENV } from "@gajae-code/utils/env";
import {
	canonicalEnvKey,
	type ProjectEnvSnapshot,
	projectEnvSnapshot,
	savedEnvValue,
} from "@gajae-code/utils/env-file";
import { exportedEnvValue } from "@gajae-code/utils/exported-env";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import {
	gjcChildInheritedEnv,
	type ProjectEnvLaunchProvenance,
	projectEnvLaunchProvenance,
	withAbsoluteAgentDir,
	withoutProjectEnv,
} from "@gajae-code/utils/shell-config";
import packageJson from "../../../package.json" with { type: "json" };
import {
	acquireFileLock,
	FILE_LOCK_CLOUD_SYNC_HINT,
	FILE_LOCK_ORPHAN_TRANSITION_ADOPTION_AGE_MS,
	type FileLockOptions,
	isFileLockAcquireFailureMessageForPath,
	withFileLock,
} from "../../config/file-lock";
import { trustedCoordinatorEnv } from "../../gjc-runtime/sidecar-bootstrap-env";
import {
	ensureHostSessionStorageIdentity,
	HOST_SESSION_STORAGE_MODULE_ENV,
	hostSessionStorageBindingsMatch,
	loadHostSessionStorage,
	normalizeHostSessionStorageModuleSpecifier,
	resolveConfiguredHostSessionStorageModule,
	setBrokerLaunchHostSessionStorageEnvironment,
} from "../../session/host-session-storage";
import { SdkClient, SdkClientError } from "../client/client";
import { type BrokerStartupExitRecord, clearBrokerStartupExitRecord, readBrokerStartupExitRecord } from "./broker-exit";
import {
	type BrokerDiscovery,
	brokerProcessIncarnation,
	readBrokerDiscovery,
	readBrokerRestartIntent,
} from "./discovery";
import { BROKER_HANDOFF_ABORT, BROKER_HANDOFF_ACKNOWLEDGEMENT, BROKER_HANDOFF_COMMIT } from "./hop";
import {
	BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG,
	brokerLaunchEnvProvenanceFrame,
	writeBrokerLaunchEnvProvenanceFrame,
} from "./launch-environment-provenance";
import { brokerLockHostIdentity } from "./lock-host-identity";
import {
	isProcessIncarnation,
	observeProcessIncarnation,
	type ProcessIncarnationObservation,
} from "./process-incarnation";
import {
	isSdkInternalRuntimeImagePresent,
	resolveSdkInternalSpawnCommand,
	type SdkInternalSpawnCommand,
	sdkInternalEnvironment,
} from "./runtime";
import {
	BrokerStartupError,
	type BrokerStartupFailureMarker,
	brokerStartupFailureCleanupTargetsLock,
	clearBrokerStartupFailureMarker,
	readBrokerStartupFailureMarker,
} from "./startup-failure";
import { SESSION_INDEX_EVENT_VERSION } from "./state-version";

/** Result of launching a broker through a hop/trampoline or as an exact fixture child. */
export interface BrokerSpawnResult {
	/** The launcher process, or the exact broker process for fixture leases. */
	process: ChildProcess;
	/** The real broker's pid (from the launcher reply or exact child). */
	realBrokerPid: number | undefined;
	/** Kernel identity returned by the POSIX trampoline when available. */
	realBrokerIncarnation?: string;
	handoff?: BrokerLaunchHandoff;
}

export interface BrokerLaunchHandoff {
	release(): Promise<void>;
	terminate(): Promise<void>;
}

/**
 * Typed error returned when a Windows broker hop fails.
 * The hop is mandatory on Windows for broker detachment; failure is unrecoverable.
 */
export class BrokerHopError extends Error {
	readonly code = "broker_hop_failed";
	readonly hopExitCode: number | null;
	readonly hopStdout: string;
	readonly hopStderr: string;
	readonly reason: string;

	constructor(fields: { exitCode: number | null; stdout: string; stderr: string; reason: string }) {
		const stderr = fields.stderr.trim();
		super(`Windows broker hop failed: ${fields.reason}${stderr ? `; ${stderr}` : ""}`);
		this.name = "BrokerHopError";
		this.hopExitCode = fields.exitCode;
		this.hopStdout = fields.stdout;
		this.hopStderr = fields.stderr;
		this.reason = fields.reason;
	}
}

export function resolveBrokerLaunchMode(
	platform: NodeJS.Platform,
	initiator: "discovery" | "fixture-lease",
): "windows-hop" | "posix-trampoline" | "darwin-trampoline" | "direct" {
	if (initiator === "fixture-lease") return "direct";
	if (platform === "win32") return "windows-hop";
	return platform === "darwin" ? "darwin-trampoline" : "posix-trampoline";
}

/**
 * Resolve the hop invocation command for the current runtime (source or compiled).
 * Returns the executable path and arguments to spawn the hop process.
 */
function resolveHopInvocation(hopMessage: string): { file: string; args: string[] } {
	const brokerCmd = resolveSdkInternalSpawnCommand("broker-internal");
	if (brokerCmd.kind === "bun-source") {
		// Source mode: args are ["--no-env-file", "--config=...", cli.ts, "sdk", "broker-internal"]
		// Replace the last two with ["internal", "broker-hop", hopMessage]
		const args = [...brokerCmd.args.slice(0, -2), "internal", "broker-hop", hopMessage];
		return { file: brokerCmd.file, args };
	} else {
		// Compiled mode: file is gjc executable
		return { file: brokerCmd.file, args: ["internal", "broker-hop", hopMessage] };
	}
}

/** Spawn a broker as an exact child so its process handle can be retained for cleanup. */
function spawnBrokerDirect(
	brokerFile: string,
	brokerArgs: readonly string[],
	options: {
		stdioFd?: number;
		env: NodeJS.ProcessEnv;
		cwd?: string;
		detached: boolean;
		provenance?: ProjectEnvLaunchProvenance;
	},
): BrokerSpawnResult {
	const frame = brokerLaunchEnvProvenanceFrame(options.provenance);
	const child = spawn(brokerFile, Array.from(brokerArgs), {
		detached: options.detached,
		stdio: ["pipe", "ignore", options.stdioFd ?? "ignore"],
		env: options.env,
		...(options.cwd ? { cwd: options.cwd } : {}),
	});
	child.stdin?.on("error", () => {});
	writeBrokerLaunchEnvProvenanceFrame(child.stdin, frame, { end: true });
	return { process: child, realBrokerPid: child.pid };
}

/** What the parent sends the Windows hop. The broker environment is never serialized here. */
export interface BrokerHopMessage {
	command: { file: string; args: string[] };
	cwd?: string;
	/** Path (never an inherited fd number) the hop opens for the broker's stderr. */
	stderrLogPath?: string;
}

export interface BrokerLaunchResult {
	process: ChildProcess;
	realBrokerPid: number | undefined;
	realBrokerIncarnation?: string;
	error: Error | undefined;
	handoff?: BrokerLaunchHandoff;
}

const MAX_LAUNCHER_OUTPUT_CHARS = 4_096;
const DEFAULT_LAUNCHER_TIMEOUT_MS = 30_000;
const HOP_HANDOFF_CLEANUP_TIMEOUT_MS = 1_000;

function appendBoundedOutput(current: string, chunk: Buffer | string): string {
	const next = current + chunk.toString();
	return next.length <= MAX_LAUNCHER_OUTPUT_CHARS ? next : next.slice(-MAX_LAUNCHER_OUTPUT_CHARS);
}

function endBrokerLauncherInput(child: ChildProcess, chunk?: string): void {
	const input = child.stdin;
	if (!input || input.destroyed || input.writableEnded) return;
	try {
		input.end(chunk);
	} catch {
		// The launcher treats an ended acknowledgement pipe as a failed handoff.
	}
}

function writeBrokerLauncherInput(child: ChildProcess, chunk: string): Promise<void> {
	const input = child.stdin;
	if (!input || input.destroyed || input.writableEnded)
		return Promise.reject(new Error("Broker trampoline control pipe is closed."));
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	try {
		input.write(chunk, error => (error ? reject(error) : resolve()));
	} catch (error) {
		reject(error instanceof Error ? error : new Error(String(error)));
	}
	return promise;
}

function awaitLauncherClose(child: ChildProcess): Promise<{ code: number | null; spawnError?: Error }> {
	const { promise, resolve } = Promise.withResolvers<{ code: number | null; spawnError?: Error }>();
	let spawnError: Error | undefined;
	child.once("error", error => {
		spawnError = error;
		resolve({ code: null, spawnError });
	});
	child.once("close", code => resolve({ code, ...(spawnError ? { spawnError } : {}) }));
	return promise;
}

async function terminateLauncher(child: ChildProcess): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	const exited = Promise.withResolvers<void>();
	child.once("exit", exited.resolve);
	child.once("close", exited.resolve);
	child.on("error", () => {});
	try {
		child.kill("SIGKILL");
	} catch {
		// The exit events below still distinguish a launcher that already exited.
	}
	await Promise.race([exited.promise, Bun.sleep(1_000)]);
	return child.exitCode !== null || child.signalCode !== null;
}

async function awaitLauncherCloseBeforeDeadline(
	child: ChildProcess,
	timeoutMs: number,
	onTimeout?: () => void,
): Promise<
	{ kind: "closed"; outcome: { code: number | null; spawnError?: Error } } | { kind: "timeout"; terminated: boolean }
> {
	const closed = awaitLauncherClose(child);
	const result = await Promise.race([
		closed.then(outcome => ({ kind: "closed" as const, outcome })),
		Bun.sleep(timeoutMs).then(() => ({ kind: "timeout" as const })),
	]);
	if (result.kind === "closed") return result;
	if (onTimeout) {
		onTimeout();
		const cleanupFinished = await Promise.race([
			closed.then(() => true),
			Bun.sleep(HOP_HANDOFF_CLEANUP_TIMEOUT_MS).then(() => false),
		]);
		if (cleanupFinished) return { kind: "timeout", terminated: true };
	}
	return { kind: "timeout", terminated: await terminateLauncher(child) };
}

/** Test hook: proves a stuck launcher is terminated at its deadline. */
export async function awaitBrokerLauncherForTest(
	child: ChildProcess,
	timeoutMs: number,
	onTimeout?: () => void,
): Promise<{ kind: "closed" } | { kind: "timeout"; terminated: boolean }> {
	const result = await awaitLauncherCloseBeforeDeadline(child, timeoutMs, onTimeout);
	return result.kind === "closed" ? { kind: "closed" } : result;
}

/**
 * Windows only: launch the broker through the internal hop and await its reply.
 *
 * `taskkill /T /F` walks ParentProcessId, so a broker spawned directly by the client
 * dies with it even when detached. The hop spawns the broker and exits after
 * the parent acknowledges the complete reply, leaving the broker without a
 * live parent in the client's tree. The broker inherits the environment set on
 * the hop, never passed on the command line; stderr is passed as a path because
 * a parent fd number does not exist inside the hop.
 */
export async function launchBrokerViaHop(
	message: BrokerHopMessage,
	options: {
		env: NodeJS.ProcessEnv;
		cwd?: string;
		timeoutMs?: number;
		provenance?: ProjectEnvLaunchProvenance;
	},
): Promise<BrokerLaunchResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_LAUNCHER_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Windows broker hop startup deadline elapsed.");
	const frame = brokerLaunchEnvProvenanceFrame(options.provenance);
	const hopCmd = resolveHopInvocation(JSON.stringify(message));
	const hop = spawn(hopCmd.file, hopCmd.args, {
		detached: false,
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		env: options.env,
		...(options.cwd ? { cwd: options.cwd } : {}),
	});
	hop.stdin?.on("error", () => {});
	writeBrokerLaunchEnvProvenanceFrame(hop.stdin, frame);
	let stdout = "";
	let stderr = "";
	let acknowledgementSent = false;
	hop.stdout?.on("data", chunk => {
		stdout = appendBoundedOutput(stdout, chunk);
		if (acknowledgementSent) return;
		// A successful hop write callback does not prove this parent received the
		// record. Keep the hop's pinned broker until this complete identity parses.
		const newlineIndex = stdout.indexOf("\n");
		if (newlineIndex < 0) return;
		acknowledgementSent = true;
		const replyText = stdout.slice(0, newlineIndex + 1);
		const trailingOutput = stdout.slice(newlineIndex + 1);
		const parsed = parseBrokerHopReply(0, replyText);
		if (parsed.error === undefined && trailingOutput.length === 0)
			endBrokerLauncherInput(hop, BROKER_HANDOFF_ACKNOWLEDGEMENT);
		else endBrokerLauncherInput(hop);
	});
	hop.stderr?.on("data", chunk => {
		stderr = appendBoundedOutput(stderr, chunk);
	});
	const wait = await awaitLauncherCloseBeforeDeadline(hop, timeoutMs, () => {
		hop.stdout?.destroy();
		endBrokerLauncherInput(hop);
	});
	if (wait.kind === "timeout") {
		return await brokerHopTimeoutResult(hop, stdout, stderr, timeoutMs, wait.terminated);
	}
	return { process: hop, ...parseBrokerHopReply(wait.outcome.code, stdout, wait.outcome.spawnError, stderr) };
}

async function brokerHopTimeoutResult(
	hop: ChildProcess,
	stdout: string,
	stderr: string,
	timeoutMs: number,
	launcherTerminated: boolean,
): Promise<BrokerLaunchResult> {
	// A complete reply can arrive before the hop's close event. Preserve its
	// incarnation and reap that exact broker instead of leaving it detached after
	// reporting a timeout to the caller.
	const handoff = parseBrokerHopReply(0, stdout, undefined, stderr);
	const brokerDetail = await reapTimedOutBrokerHandoff(handoff.realBrokerPid, handoff.realBrokerIncarnation);
	const launcherDetail = launcherTerminated
		? "hop exited after handoff cleanup"
		: "hop did not exit after termination";
	return {
		process: hop,
		realBrokerPid: handoff.realBrokerPid,
		...(handoff.realBrokerIncarnation !== undefined ? { realBrokerIncarnation: handoff.realBrokerIncarnation } : {}),
		error: new BrokerHopError({
			exitCode: hop.exitCode,
			stdout,
			stderr,
			reason: `hop exceeded its ${timeoutMs}ms startup deadline; ${launcherDetail}${brokerDetail}`,
		}),
	};
}

async function reapTimedOutBrokerHandoff(
	realBrokerPid: number | undefined,
	realBrokerIncarnation: string | undefined,
): Promise<string> {
	if (realBrokerPid === undefined || realBrokerIncarnation === undefined) return "";
	try {
		await reapDetachedBrokerPid(realBrokerPid, realBrokerIncarnation, {
			gracefulMs: HOP_HANDOFF_CLEANUP_TIMEOUT_MS,
			killVerifyMs: HOP_HANDOFF_CLEANUP_TIMEOUT_MS,
		});
		return "; captured broker handoff was reaped";
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return `; exact broker cleanup failed: ${detail}`;
	}
}

/** Parses the hop's single-line pid/incarnation reply into broker identity or a typed error. */
export function parseBrokerHopReply(
	code: number | null,
	stdout: string,
	spawnError?: Error,
	stderr = "",
): { realBrokerPid: number | undefined; realBrokerIncarnation?: string; error: Error | undefined } {
	const fail = (reason: string) => ({
		realBrokerPid: undefined,
		error: new BrokerHopError({ exitCode: code, stdout, stderr, reason }),
	});
	if (spawnError) return fail(`hop could not be spawned: ${spawnError.message}`);
	if (code !== 0) return fail(`hop process exited with non-zero code ${code}`);
	const line = stdout.trim();
	if (!line) return fail("hop exited with code 0 but no response on stdout");
	let reply: unknown;
	try {
		reply = JSON.parse(line);
	} catch (error) {
		return fail(`failed to parse hop JSON response: ${error instanceof Error ? error.message : String(error)}`);
	}
	const pid = (reply as { pid?: unknown } | null)?.pid;
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
		return fail(`hop response missing or invalid pid: ${String(pid)}`);
	const incarnation = (reply as { incarnation?: unknown } | null)?.incarnation;
	if (!isProcessIncarnation(incarnation)) return fail("hop response missing or invalid process incarnation");
	return { realBrokerPid: pid, realBrokerIncarnation: incarnation, error: undefined };
}

/** POSIX only: the trampoline holds its exact broker child until the publication decision. */
export async function launchBrokerViaPosixTrampoline(
	agentDir: string,
	options: {
		env: NodeJS.ProcessEnv;
		cwd?: string;
		stderrFd?: number;
		timeoutMs?: number;
		retainChildUntilPublication?: boolean;
		provenance?: ProjectEnvLaunchProvenance;
	},
): Promise<BrokerLaunchResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_LAUNCHER_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
		throw new Error("POSIX broker trampoline startup deadline elapsed.");
	const frame = brokerLaunchEnvProvenanceFrame(options.provenance);
	const command = resolveSdkInternalSpawnCommand("broker-trampoline-internal");
	const trampolineEnvironment = { ...options.env };
	if (options.retainChildUntilPublication) trampolineEnvironment.GJC_BROKER_TRAMPOLINE_RETAIN_UNTIL_PUBLICATION = "1";
	else delete trampolineEnvironment.GJC_BROKER_TRAMPOLINE_RETAIN_UNTIL_PUBLICATION;
	const child = spawn(command.file, [...command.args, "--agent-dir", agentDir], {
		detached: true,
		stdio: ["pipe", "pipe", options.stderrFd ?? "ignore"],
		env: trampolineEnvironment,
		...(options.cwd ? { cwd: options.cwd } : {}),
	});
	child.stdin?.on("error", () => {});
	writeBrokerLaunchEnvProvenanceFrame(child.stdin, frame);
	if (options.retainChildUntilPublication) return await launchBrokerViaRetainedPosixTrampoline(child, timeoutMs);
	let stdout = "";
	let acknowledgementSent = false;
	child.stdout?.on("data", chunk => {
		stdout = appendBoundedOutput(stdout, chunk);
		if (acknowledgementSent) return;
		const newlineIndex = stdout.indexOf("\n");
		if (newlineIndex < 0) return;
		acknowledgementSent = true;
		const replyText = stdout.slice(0, newlineIndex + 1);
		const trailingOutput = stdout.slice(newlineIndex + 1);
		const parsed = parseBrokerTrampolineReply(0, replyText);
		if (parsed.error === undefined && trailingOutput.length === 0)
			endBrokerLauncherInput(child, BROKER_HANDOFF_ACKNOWLEDGEMENT);
		else endBrokerLauncherInput(child);
	});
	child.stdin?.on("error", () => {});
	const wait = await awaitLauncherCloseBeforeDeadline(child, timeoutMs, () => {
		child.stdout?.destroy();
		endBrokerLauncherInput(child);
	});
	if (wait.kind === "timeout") {
		return await brokerTrampolineTimeoutResult(child, stdout, timeoutMs, wait.terminated);
	}
	const parsed = parseBrokerTrampolineReply(wait.outcome.code, stdout, wait.outcome.spawnError);
	return { process: child, ...parsed };
}

const RETAINED_TRAMPOLINE_CLEANUP_TIMEOUT_MS = 5_000;

function createBrokerLaunchHandoff(
	trampoline: ChildProcess,
	brokerPid: number,
	brokerIncarnation: string,
): BrokerLaunchHandoff {
	const closed = awaitLauncherClose(trampoline);
	let disposition: "release" | "terminate" | undefined;
	let completion: Promise<void> | undefined;
	const finish = (requested: "release" | "terminate"): Promise<void> => {
		if (completion) {
			if (disposition !== requested)
				return Promise.reject(new Error(`Broker trampoline already received ${disposition}.`));
			return completion;
		}
		disposition = requested;
		completion = (async () => {
			const message = requested === "release" ? BROKER_HANDOFF_COMMIT : BROKER_HANDOFF_ABORT;
			let inputError: unknown;
			if (!trampoline.stdin?.destroyed && !trampoline.stdin?.writableEnded) {
				try {
					await writeBrokerLauncherInput(trampoline, message);
				} catch (error) {
					inputError = error;
				} finally {
					endBrokerLauncherInput(trampoline);
				}
			} else if (requested === "release") {
				inputError = new Error("POSIX broker trampoline control pipe closed before publication commit.");
			}
			const outcome = await Promise.race([
				closed,
				Bun.sleep(RETAINED_TRAMPOLINE_CLEANUP_TIMEOUT_MS).then(() => undefined),
			]);
			if (!outcome) throw new Error("POSIX broker trampoline did not complete its publication decision.");
			if (outcome.spawnError) throw outcome.spawnError;
			if (requested === "release") {
				if (inputError)
					throw new Error("Could not commit the POSIX broker handoff after publication.", { cause: inputError });
				if (outcome.code !== 0)
					throw new Error(`POSIX broker trampoline exited with code ${outcome.code} before release completed.`);
				return;
			}
			const observation = observeProcessIncarnation(brokerPid);
			if (
				observation.status !== "absent" &&
				!(observation.status === "present" && observation.incarnation !== brokerIncarnation)
			)
				throw new Error(`POSIX broker trampoline did not verify cleanup of broker ${brokerPid}.`);
		})();
		return completion;
	};
	return { release: () => finish("release"), terminate: () => finish("terminate") };
}

async function launchBrokerViaRetainedPosixTrampoline(
	trampoline: ChildProcess,
	timeoutMs: number,
): Promise<BrokerLaunchResult> {
	let stdout = "";
	let parsed: ReturnType<typeof parseBrokerTrampolineReply> | undefined;
	let failure: Error | undefined;
	let settled = false;
	const reply = Promise.withResolvers<void>();
	const finish = (error?: Error): void => {
		if (settled) return;
		settled = true;
		failure = error;
		reply.resolve();
	};
	const closed = awaitLauncherClose(trampoline);
	void closed.then(outcome => {
		if (settled) return;
		const result = parseBrokerTrampolineReply(outcome.code, stdout, outcome.spawnError);
		parsed = result;
		finish(result.error ?? new Error("POSIX broker trampoline exited before publication was confirmed."));
	});
	trampoline.stdout?.on("data", chunk => {
		stdout = appendBoundedOutput(stdout, chunk);
		if (settled) return;
		const newlineIndex = stdout.indexOf("\n");
		if (newlineIndex < 0) return;
		const replyText = stdout.slice(0, newlineIndex + 1);
		const trailingOutput = stdout.slice(newlineIndex + 1);
		const result = parseBrokerTrampolineReply(0, replyText);
		if (result.error || trailingOutput.length > 0) {
			parsed = result;
			endBrokerLauncherInput(trampoline);
			finish(result.error ?? new Error("POSIX broker trampoline wrote unexpected output."));
			return;
		}
		parsed = result;
		void writeBrokerLauncherInput(trampoline, BROKER_HANDOFF_ACKNOWLEDGEMENT).then(
			() => finish(),
			error => {
				endBrokerLauncherInput(trampoline);
				finish(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
	trampoline.stdin?.on("error", () => {});
	const wait = await Promise.race([
		reply.promise.then(() => ({ kind: "reply" as const })),
		Bun.sleep(timeoutMs).then(() => ({ kind: "timeout" as const })),
	]);
	const identity = {
		realBrokerPid: parsed?.realBrokerPid,
		...(parsed?.realBrokerIncarnation === undefined ? {} : { realBrokerIncarnation: parsed.realBrokerIncarnation }),
	};
	if (wait.kind === "timeout") {
		endBrokerLauncherInput(trampoline);
		return {
			process: trampoline,
			...identity,
			...(identity.realBrokerPid !== undefined && identity.realBrokerIncarnation !== undefined
				? { handoff: createBrokerLaunchHandoff(trampoline, identity.realBrokerPid, identity.realBrokerIncarnation) }
				: {}),
			error: new Error(`POSIX broker trampoline did not report a verified identity within ${timeoutMs}ms.`),
		};
	}
	if (failure) {
		endBrokerLauncherInput(trampoline);
		return {
			process: trampoline,
			...identity,
			...(identity.realBrokerPid !== undefined && identity.realBrokerIncarnation !== undefined
				? { handoff: createBrokerLaunchHandoff(trampoline, identity.realBrokerPid, identity.realBrokerIncarnation) }
				: {}),
			error: failure,
		};
	}
	if (identity.realBrokerPid === undefined || identity.realBrokerIncarnation === undefined)
		return {
			process: trampoline,
			...identity,
			error: new Error("POSIX broker trampoline returned no verified process identity."),
		};
	return {
		process: trampoline,
		...identity,
		error: undefined,
		handoff: createBrokerLaunchHandoff(trampoline, identity.realBrokerPid, identity.realBrokerIncarnation),
	};
}

async function brokerTrampolineTimeoutResult(
	trampoline: ChildProcess,
	stdout: string,
	timeoutMs: number,
	trampolineTerminated: boolean,
): Promise<BrokerLaunchResult> {
	const handoff = parseBrokerTrampolineReply(0, stdout);
	const brokerDetail = await reapTimedOutBrokerHandoff(handoff.realBrokerPid, handoff.realBrokerIncarnation);
	const trampolineDetail = trampolineTerminated
		? "trampoline was terminated"
		: "trampoline did not exit after termination";
	const handoffFailure = handoff.realBrokerPid === undefined && handoff.error ? `; ${handoff.error.message}` : "";
	return {
		process: trampoline,
		realBrokerPid: handoff.realBrokerPid,
		...(handoff.realBrokerIncarnation !== undefined ? { realBrokerIncarnation: handoff.realBrokerIncarnation } : {}),
		error: new Error(
			`POSIX broker trampoline exceeded its ${timeoutMs}ms startup deadline; ${trampolineDetail}${brokerDetail}${handoffFailure}`,
		),
	};
}

export function parseBrokerTrampolineReply(
	code: number | null,
	stdout: string,
	spawnError?: Error,
): { realBrokerPid: number | undefined; realBrokerIncarnation?: string; error: Error | undefined } {
	const fail = (reason: string) => ({
		realBrokerPid: undefined,
		error: new Error(`POSIX broker trampoline failed: ${reason}`),
	});
	if (spawnError) return fail(`could not be spawned: ${spawnError.message}`);
	if (code !== 0) return fail(`exited with non-zero code ${code}: ${stdout.trim()}`);
	const match = /^(\d+)\t([^\t\r\n]+)$/.exec(stdout.trim());
	const pid = match ? Number(match[1]) : Number.NaN;
	const incarnation = match?.[2];
	if (!Number.isSafeInteger(pid) || pid <= 0 || !isProcessIncarnation(incarnation))
		return fail("reply did not contain a valid pid and process incarnation");
	return { realBrokerPid: pid, realBrokerIncarnation: incarnation, error: undefined };
}

function resolveExpectedBrokerGeneration(): string {
	const v = (packageJson as { version?: unknown }).version;
	return typeof v === "string" && v.length > 0 ? v : "unknown";
}

function withCloudSyncHint(marker: BrokerStartupFailureMarker | undefined, reason: string): string {
	return marker?.cloudSyncHint === true && !reason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)
		? `${FILE_LOCK_CLOUD_SYNC_HINT}${reason}`
		: reason;
}

function brokerStartupFailureReason(marker: BrokerStartupFailureMarker | undefined): string {
	if (!marker) return "Detached SDK broker exited before publishing discovery.";
	const reason =
		marker.cleanupCommand && marker.reason.endsWith(": ")
			? `${marker.reason}${marker.cleanupCommand}`
			: marker.reason;
	return withCloudSyncHint(marker, reason);
}

function brokerStartupFailureIndicatesStartupFence(
	marker: BrokerStartupFailureMarker | undefined,
	startupLockPath: string,
): boolean {
	return (
		(marker !== undefined && marker.lockTargetPath === startupLockPath) ||
		(marker !== undefined && isFileLockAcquireFailureMessageForPath(marker.reason, startupLockPath)) ||
		brokerStartupFailureCleanupTargetsLock(marker, `${startupLockPath}.lock`)
	);
}

function brokerStartupFailureReasons(
	trustedStartupExitRecord: BrokerStartupExitRecord | undefined,
	trustedMarker: BrokerStartupFailureMarker | undefined,
): { reason: string; detailedReason: string } {
	const recordReason = brokerStartupExitReason(trustedStartupExitRecord);
	if (trustedStartupExitRecord !== undefined && recordReason !== undefined) {
		const keepCloudSyncHint =
			trustedStartupExitRecord.reason === "startup-lock-unavailable" &&
			(trustedMarker?.reason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT) === true ||
				trustedMarker?.cloudSyncHint === true);
		const hint = keepCloudSyncHint ? FILE_LOCK_CLOUD_SYNC_HINT : "";
		return {
			reason: `${hint}${brokerStartupExitReasonForApi(trustedStartupExitRecord) ?? recordReason}`,
			detailedReason: `${hint}${recordReason}`,
		};
	}
	return {
		reason: brokerStartupFailureReasonForApi(trustedMarker),
		detailedReason: brokerStartupFailureReason(trustedMarker),
	};
}

/** Returns a path-free version of the startup failure reason for API contexts. */
function brokerStartupFailureReasonForApi(marker: BrokerStartupFailureMarker | undefined): string {
	if (!marker) return "Detached SDK broker exited before publishing discovery.";
	return withCloudSyncHint(marker, marker.reason);
}

function brokerSpawnFailureError(spawnError: Error): Error {
	return spawnError instanceof BrokerHopError
		? spawnError
		: new Error(`Failed to spawn detached SDK broker: ${spawnError.message}`);
}

function brokerStartupExitReason(record: BrokerStartupExitRecord | undefined): string | undefined {
	if (!record) return undefined;
	if (record.reason === "startup-lock-blocked")
		return `SDK broker startup blocked by retained removal transition ${record.blockingLockPath}.`;
	if (record.reason === "startup-lock-unavailable")
		return `SDK broker startup could not acquire required lock ${record.blockingLockPath}.`;
	if (record.reason === "startup-lock-refused")
		return `SDK broker startup refused existing lock ${record.blockingLockPath} (${record.refusalCode}).`;
	if (record.reason === "startup-deadline")
		return `SDK broker startup exceeded its ${record.timeoutMs}ms fence deadline.`;
	return `SDK broker startup interrupted by ${record.signal} before readiness.`;
}

/** Returns a path-free version of the exit reason for API contexts. */
function brokerStartupExitReasonForApi(record: BrokerStartupExitRecord | undefined): string | undefined {
	if (!record) return undefined;
	if (record.reason === "startup-lock-blocked") return `SDK broker startup blocked by retained removal transition.`;
	if (record.reason === "startup-lock-unavailable") return `SDK broker startup could not acquire required lock.`;
	if (record.reason === "startup-lock-refused")
		return `SDK broker startup refused existing lock (${record.refusalCode}).`;
	if (record.reason === "startup-deadline")
		return `SDK broker startup exceeded its ${record.timeoutMs}ms fence deadline.`;
	return `SDK broker startup interrupted by ${record.signal} before readiness.`;
}

function brokerStartupExitStatus(
	childExitCode: number | null,
	childSignal: NodeJS.Signals | null,
	startupExitRecord: Pick<BrokerStartupExitRecord, "exitCode" | "signal"> | undefined,
	startupFailureMarker: Pick<BrokerStartupFailureMarker, "exitCode" | "signal"> | undefined,
): { exitCode: number | null; signal: string | null } {
	const brokerExitEvidence = startupExitRecord ?? startupFailureMarker;
	return {
		exitCode: brokerExitEvidence ? brokerExitEvidence.exitCode : childExitCode,
		signal: brokerExitEvidence ? brokerExitEvidence.signal : childSignal,
	};
}

export function isBrokerGenerationCompatible(discovery: BrokerDiscovery | null): boolean {
	if (!discovery) return false;
	if (discovery.filtersSessionEnv !== 1) return false;
	if (discovery.filtersEmbeddedLaunchEnv !== 1) return false;
	if (discovery.exitReceipts !== 1) return false;
	if (discovery.acpParentEnrollment !== 1) return false;
	if (discovery.subsessions !== 1) return false;
	return (
		discovery.packageGeneration === resolveExpectedBrokerGeneration() &&
		discovery.sessionIndexVersion === SESSION_INDEX_EVENT_VERSION
	);
}

/** Host storage configuration a caller requires the reused broker to have been launched with. */
export interface BrokerHostSessionStorageExpectation {
	specifier?: string;
	/** Effective-store identity marker resolved through the caller's configured store. */
	identity?: string;
	rejected: boolean;
}

function brokerMatchesHostStorageExpectation(
	discovery: BrokerDiscovery,
	expected: BrokerHostSessionStorageExpectation | undefined,
): boolean {
	if (!expected) return true;
	// A rejected selection fails closed: only a broker launched with the same rejection matches. A broker
	// bound to a trusted provider must never serve a caller whose own selection was refused.
	if (expected.rejected) return discovery.hostSessionStorageRejected === 1;
	if (expected.specifier === undefined)
		return (
			discovery.hostSessionStorageModule === undefined &&
			discovery.hostSessionStorageIdentity === undefined &&
			discovery.hostSessionStorageRejected !== 1
		);
	if (discovery.hostSessionStorageModule === undefined || discovery.hostSessionStorageRejected === 1) return false;
	return hostSessionStorageBindingsMatch(
		{ module: discovery.hostSessionStorageModule, identity: discovery.hostSessionStorageIdentity },
		{ module: expected.specifier, identity: expected.identity },
	);
}

/**
 * A live incumbent stops being reusable once the runtime image it launches
 * internal processes with is provably gone. A broker outlives its own executable
 * (a package manager replacing the interpreter it was started from, an install
 * directory swapped underneath it): it keeps heartbeating and answering
 * requests, but every `session.create` it accepts is refused at spawn time.
 * Retiring it here repairs the endpoint before a caller reaches session
 * creation. Absent runtime evidence -- a record predating the field, or a
 * publisher that could not classify its own runtime at all -- and evidence this
 * caller merely cannot inspect both keep the incumbent reusable.
 *
 * A caller that configures host session storage must not reuse a broker published
 * without that same configuration: the broker carries the setting process-locally
 * and hands it to every session host it launches.
 */
export async function isBrokerReusable(
	discovery: BrokerDiscovery | null,
	expectedHostStorage?: BrokerHostSessionStorageExpectation,
): Promise<boolean> {
	if (!isBrokerGenerationCompatible(discovery)) return false;
	if (!brokerMatchesHostStorageExpectation(discovery!, expectedHostStorage)) return false;
	const runtime = discovery?.runtime;
	return runtime === undefined || (await isSdkInternalRuntimeImagePresent(runtime));
}
export interface EnsureBrokerSettings {
	agentDir: string;
	/** Only an authorized doctor successor may consume a restart-intent publication. */
	restartRequestId?: string;
	heartbeatTtlMs?: number;
	/**
	 * Environment for the spawned detached broker. Defaults to `process.env`; tests
	 * that pre-start an isolated broker pass the same sanitized child env so the
	 * broker and the child that attaches to it share one owned root.
	 */
	env?: NodeJS.ProcessEnv;
	/**
	 * Host session storage module already verified by the broker that launched this
	 * session host. The lifecycle request carries it instead of the host environment,
	 * so reuse must compare the incumbent broker against this provider.
	 */
	verifiedHostSessionStorageModule?: string;
}

const BROKER_PUBLICATION_TIMEOUT_MS = 15_000;
const STALE_BROKER_RETIREMENT_TIMEOUT_MS = 5_000;
const SPAWN_LOCK_RETRY_DELAY_MS = 50;
/** Keep the startup fence alive long enough to adopt an ownerless removal transition. */
const STARTUP_LOCK_WAIT_MS = Math.max(
	9_000,
	FILE_LOCK_ORPHAN_TRANSITION_ADOPTION_AGE_MS + SPAWN_LOCK_RETRY_DELAY_MS * 2,
);
/** Parent budget covers stale retirement, a full child-fence wait, and one publication attempt. */
const DISCOVERY_TIMEOUT_MS = STALE_BROKER_RETIREMENT_TIMEOUT_MS + STARTUP_LOCK_WAIT_MS + BROKER_PUBLICATION_TIMEOUT_MS;
/** A process that loses the spawn lock waits this long for the winner's discovery before giving up. */
const SPAWN_LOCK_WAIT_MS = STALE_BROKER_RETIREMENT_TIMEOUT_MS + DISCOVERY_TIMEOUT_MS + 5_000;
const SPAWN_LOCK_TARGET_NAME = "broker.spawn";
const STARTUP_LOCK_TARGET_NAME = "broker.startup";
const BROKER_SESSION_ENV_NAMES = new Set([
	"GJC_SESSION_FILE",
	"GJC_SESSION_ID",
	"GJC_SESSION_CWD",
	"GJC_SESSION_PROMPT_ACCEPTED_JSON",
	"GJC_SESSION_WORKTREE_BASELINE_DIRTY",
	"GJC_TMUX_ACTIVE_SESSION",
	"GJC_TMUX_LAUNCHED",
	"TMUX",
	"TMUX_PANE",
	"GJC_LIFECYCLE_REQUEST_ID",
	"GJC_SDK_LIFECYCLE_REQUEST",
	"GJC_STATE_ROOT",
	"GJC_MASTER_CAPABILITY",
	"GJC_MASTER_OWNER_SESSION_ID",
]);
const BROKER_SESSION_ENV_PRESERVED_NAMES = new Set([
	"GJC_SESSION_CONTEXT_BUDGET_BYTES",
	"GJC_SESSION_MEMORY_GC_STRATEGY",
	"GJC_SESSION_MEMORY_SECONDARY_ARTIFACT_MODE",
]);
const BROKER_SESSION_ENV_PREFIXES = [
	"GJC_SESSION_",
	"GJC_COORDINATOR_SESSION_",
	"GJC_COORDINATOR_SIDECAR_",
	"GJC_TMUX_OWNER_",
	"GJC_MANAGED_OWNER_",
] as const;

export interface BrokerStartupLockOptions {
	/** Stop waiting for the startup lock at this absolute wall-clock deadline. */
	deadlineAt?: number;
	onAcquired?: () => void;
	onContended?: () => void;
}

const BROKER_TEST_SIGNAL_DIR_ENV = "GJC_SDK_TEST_BROKER_SIGNAL_DIR";
const BROKER_SPAWN_ATTEMPT_NONCE_ENV = "GJC_SDK_BROKER_SPAWN_ATTEMPT_NONCE";
/** Bound the project dotenv read. A FIFO or a larger file is incomplete and rejected. */
const BROKER_SIGNAL_DOTENV_MAX_BYTES = 64 * 1024;

/**
 * Dotenv from the cwd that first loaded this module. `launch --worktree` changes
 * cwd after Bun has already copied that file into `process.env`.
 */
const startupBrokerSignalSnapshot = projectEnvSnapshot(process.cwd(), {
	maxFileBytes: BROKER_SIGNAL_DOTENV_MAX_BYTES,
});

function brokerSignalSnapshots(override?: readonly ProjectEnvSnapshot[]): readonly ProjectEnvSnapshot[] {
	if (override) return override;
	return [
		projectEnvSnapshot(process.cwd(), { maxFileBytes: BROKER_SIGNAL_DOTENV_MAX_BYTES }),
		startupBrokerSignalSnapshot,
	];
}

/**
 * Operator environment only. A directory declared by the project dotenv is
 * ignored so startup cannot create a path the repository chose.
 * No signal value means no later dotenv read, so an unused seam cannot stall startup.
 * An incomplete startup or cwd snapshot rejects the value.
 */
function trustedBrokerTestSignalDirectory(
	env: NodeJS.ProcessEnv,
	snapshots?: readonly ProjectEnvSnapshot[],
): string | undefined {
	const raw = env[BROKER_TEST_SIGNAL_DIR_ENV];
	if (!raw) return undefined;
	let accepted: string | undefined;
	for (const snapshot of brokerSignalSnapshots(snapshots)) {
		if (snapshot.incomplete) return undefined;
		const trusted = trustedCoordinatorEnv(BROKER_TEST_SIGNAL_DIR_ENV, env, snapshot);
		if (trusted === undefined) return undefined;
		accepted = trusted;
	}
	return accepted;
}

/**
 * The host session storage module path from operator configuration only. A value a project
 * dotenv supplied is rejected; an incomplete snapshot cannot prove provenance, so starting
 * the broker with a configured module fails instead of silently dropping it and falling back
 * to plaintext file storage. Provenance is checked under the original key spelling (POSIX
 * environment names are case-sensitive) before the accepted value is normalized.
 */
function hasConfiguredHostSessionStorageModule(environment: NodeJS.ProcessEnv): boolean {
	for (const name of Object.keys(environment)) {
		if (canonicalEnvKey(name) !== HOST_SESSION_STORAGE_MODULE_ENV) continue;
		if (environment[name]) return true;
	}
	return false;
}

function hostSessionStorageModuleRejectionMarkers(environment: NodeJS.ProcessEnv): string[] {
	const markers: string[] = [];
	for (const name of Object.keys(environment)) {
		if (canonicalEnvKey(name) === HOST_SESSION_STORAGE_MODULE_REJECTED_ENV && environment[name]) markers.push(name);
	}
	return markers;
}

function hasTrustedHostSessionStorageModuleRejection(
	environment: NodeJS.ProcessEnv,
	snapshots: readonly ProjectEnvSnapshot[],
	markers: readonly string[],
): boolean {
	for (const marker of markers) {
		let trustedValue: string | undefined;
		let rejected = false;
		for (const snapshot of snapshots) {
			const trusted = trustedCoordinatorEnv(marker, environment, snapshot);
			if (trusted === undefined || (trustedValue !== undefined && trustedValue !== trusted)) {
				rejected = true;
				break;
			}
			trustedValue = trusted;
		}
		if (!rejected && trustedValue !== undefined) return true;
	}
	return false;
}

function hostSessionStorageModuleLaunchState(
	environment: NodeJS.ProcessEnv,
	sourceEnvironment?: NodeJS.ProcessEnv,
): {
	specifier?: string;
	rejected: boolean;
} {
	let snapshots: readonly ProjectEnvSnapshot[] | undefined;
	const getSnapshots = (): readonly ProjectEnvSnapshot[] => {
		snapshots ??= brokerSignalSnapshots();
		if (snapshots.some(snapshot => snapshot.incomplete))
			throw new Error("Host session storage module provenance is incomplete; refusing to start the SDK broker.");
		return snapshots;
	};
	// process.env is sanitized by the startup env module: any canonical marker there came from
	// the launcher or from scrubbing a rejected operator module. Other launch environments must
	// prove the marker was not supplied by a project dotenv.
	if (hostSessionStorageModuleRejectionMarkers(process.env).length > 0) return { rejected: true };
	const environmentMarkers = hostSessionStorageModuleRejectionMarkers(environment);
	if (
		environmentMarkers.length > 0 &&
		hasTrustedHostSessionStorageModuleRejection(environment, getSnapshots(), environmentMarkers)
	)
		return { rejected: true };
	const candidates: Array<{ name: string; value: string }> = [];
	for (const name of Object.keys(environment)) {
		if (canonicalEnvKey(name) !== HOST_SESSION_STORAGE_MODULE_ENV) continue;
		const value = environment[name];
		if (value) candidates.push({ name, value });
	}
	if (candidates.length === 0) {
		// The inherited-environment filter drops a module it cannot prove operator-supplied. With
		// incomplete dotenv provenance the removal may hide an operator value, and an unset module
		// would let session.create fall back to file storage: fail closed.
		if (sourceEnvironment !== undefined && hasConfiguredHostSessionStorageModule(sourceEnvironment)) getSnapshots();
		return { rejected: false };
	}
	const trustedValues = new Set<string>();
	for (const candidate of candidates) {
		let trustedValue: string | undefined;
		let rejected = false;
		for (const snapshot of getSnapshots()) {
			const trusted = trustedCoordinatorEnv(candidate.name, environment, snapshot);
			if (trusted === undefined || (trustedValue !== undefined && trustedValue !== trusted)) {
				rejected = true;
				break;
			}
			trustedValue = trusted;
		}
		if (!rejected && trustedValue !== undefined)
			trustedValues.add(normalizeHostSessionStorageModuleSpecifier(trustedValue));
	}
	if (trustedValues.size === 0) return { rejected: true };
	if (trustedValues.size > 1)
		throw new Error("Host session storage module configuration is ambiguous; refusing to start the SDK broker.");
	return { specifier: [...trustedValues][0], rejected: false };
}

function brokerSpawnBaseEnvironment(command: SdkInternalSpawnCommand, override?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const named = override ?? defaultBrokerLaunchEnvironment?.environment;
	return sdkInternalEnvironment(
		named ? withAbsoluteAgentDir(named) : gjcChildInheritedEnv(command.env),
		command.kind === "bun-source",
	);
}

async function expectedHostSessionStorageIdentity(agentDir: string, specifier: string): Promise<string | undefined> {
	try {
		const loading = loadHostSessionStorage(undefined, { brokerVerifiedModule: specifier });
		if (!loading) return undefined;
		return ensureHostSessionStorageIdentity(await loading, agentDir);
	} catch {
		return undefined;
	}
}

async function hostSessionStorageExpectation(
	settings: EnsureBrokerSettings,
): Promise<BrokerHostSessionStorageExpectation> {
	let expected: BrokerHostSessionStorageExpectation | undefined;
	if (settings.verifiedHostSessionStorageModule !== undefined)
		expected = { specifier: settings.verifiedHostSessionStorageModule, rejected: false };
	else if (settings.env === undefined) {
		// In-process readers resolve the store through `brokerLaunchEnvironment` first, so a
		// launch environment set by the application demands the same store from a reused broker
		// even when the broker spawn filter later drops the module.
		const configured = resolveConfiguredHostSessionStorageModule();
		if (configured.kind === "trusted") expected = { specifier: configured.specifier, rejected: false };
		else if (configured.kind === "rejected") expected = { rejected: true };
		else if (configured.kind === "unset") expected = { rejected: false };
	}
	if (expected === undefined) {
		const command = resolveSdkInternalSpawnCommand("broker-internal");
		expected = hostSessionStorageModuleLaunchState(brokerSpawnBaseEnvironment(command, settings.env));
	}
	if (expected.rejected || expected.specifier === undefined) return expected;
	const identity = await expectedHostSessionStorageIdentity(settings.agentDir, expected.specifier);
	return { ...expected, ...(identity === undefined ? {} : { identity }) };
}

/** Drop a project-dotenv signal directory. Keep a trusted directory as the value that was accepted. */
function scrubUntrustedBrokerTestSignalDirectory(environment: NodeJS.ProcessEnv): void {
	const trusted = trustedBrokerTestSignalDirectory(environment);
	for (const name of Object.keys(environment)) {
		if (name.toUpperCase() === BROKER_TEST_SIGNAL_DIR_ENV) delete environment[name];
	}
	if (trusted !== undefined) environment[BROKER_TEST_SIGNAL_DIR_ENV] = trusted;
}

/**
 * Test-only phase observation for detached broker startup regressions. The
 * directory is opt-in through a trusted operator environment and never affects
 * broker ownership or error handling when the seam is absent.
 */
export async function emitBrokerStartupTestSignal(signal: string): Promise<void> {
	const directory = trustedBrokerTestSignalDirectory(process.env);
	if (!directory || !/^[a-z0-9-]+$/.test(signal)) return;
	try {
		await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(directory, signal), `${process.pid}\n`);
	} catch {
		// Test observability must never change broker startup semantics.
	}
}

/**
 * The parent discovery budget published as a composition rather than a number.
 * A test that stages a fence contention has to time itself against these legs,
 * and retyping the sum makes it win or lose on scheduler noise while letting a
 * change to any single leg silently re-tune it (#5604). This is the one source
 * of truth for how the budget is built; nothing may restate the arithmetic.
 */
export const BROKER_DISCOVERY_BUDGET = {
	staleRetirementMs: STALE_BROKER_RETIREMENT_TIMEOUT_MS,
	startupLockWaitMs: STARTUP_LOCK_WAIT_MS,
	publicationMs: BROKER_PUBLICATION_TIMEOUT_MS,
	/** What the startup fence grants its holder: retirement plus one publication attempt. */
	fenceOperationMs: STALE_BROKER_RETIREMENT_TIMEOUT_MS + BROKER_PUBLICATION_TIMEOUT_MS,
	/**
	 * When a child spawned under the parent's spawn lock gives up on the fence,
	 * measured from that lock acquisition: the parent retires the stale incumbent
	 * first, then the child exhausts its own fence wait. Not a production
	 * constant -- an emergent property of the two legs that precede publication.
	 */
	childFenceWaitMs: STALE_BROKER_RETIREMENT_TIMEOUT_MS + STARTUP_LOCK_WAIT_MS,
	discoveryMs: DISCOVERY_TIMEOUT_MS,
} as const;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Clock the discovery budget is measured on. The default is the real one; a test
 * installs a virtual clock to assert the composition order -- stale retirement,
 * then the child fence, then startup and publication -- in-process instead of
 * racing three wall clocks against each other (#5604). Reaping keeps its own
 * {@link ReapTiming} seam and is deliberately not driven from here.
 */
export interface EnsureBrokerTiming {
	now(): number;
	sleep(ms: number): Promise<void>;
}

const REAL_ENSURE_BROKER_TIMING: EnsureBrokerTiming = { now: Date.now, sleep };
let ensureBrokerTiming: EnsureBrokerTiming = REAL_ENSURE_BROKER_TIMING;

/** Test hook: drives the discovery budget on a controllable clock. */
export function setEnsureBrokerTimingForTest(timing: EnsureBrokerTiming | undefined): void {
	ensureBrokerTiming = timing ?? REAL_ENSURE_BROKER_TIMING;
}

type SpawnLockOptions = Pick<FileLockOptions, "retries" | "retryDelayMs" | "signal">;

async function readBrokerDiscoveryBeforeDeadline(
	agentDir: string,
	heartbeatTtlMs: number | undefined,
	deadline: number,
): Promise<BrokerDiscovery | null> {
	const remainingMs = deadline - ensureBrokerTiming.now();
	if (!Number.isFinite(remainingMs)) return await readBrokerDiscovery(agentDir, heartbeatTtlMs);
	if (remainingMs <= 0) throw new Error("Timed out reading SDK broker discovery.");
	const read = readBrokerDiscovery(agentDir, heartbeatTtlMs);
	void read.catch(() => undefined);
	const timeout = Promise.withResolvers<BrokerDiscovery | null>();
	const timer: NodeJS.Timeout = setTimeout(
		() => timeout.reject(new Error("Timed out reading SDK broker discovery.")),
		remainingMs,
	);
	try {
		return await Promise.race([read, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Cross-process single-flight for the detached broker spawn (#5198).
 *
 * `ensureInFlight` only dedupes within one process. Every CLI invocation is
 * its own process, so N concurrent invocations that all miss discovery each
 * spawn a broker; the losers of the runtime's ownership lock then leave
 * quarantine tombstones behind and the next start fails with
 * `quarantine_collision`. The spawn itself must be exclusive across process
 * death and PID reuse, so it uses the shared identity-bound file-lock protocol:
 * complete owner metadata is published atomically, stale removal is bound to
 * the exact directory generation, and ownership includes the OS incarnation.
 */
async function acquireSpawnLock(agentDir: string, options: SpawnLockOptions = {}): Promise<() => Promise<void>> {
	const hostIdentity = await brokerLockHostIdentity(agentDir);
	return acquireFileLock(path.join(agentDir, "sdk", SPAWN_LOCK_TARGET_NAME), {
		retries: Math.ceil(SPAWN_LOCK_WAIT_MS / SPAWN_LOCK_RETRY_DELAY_MS),
		retryDelayMs: SPAWN_LOCK_RETRY_DELAY_MS,
		...hostIdentity,
		...options,
	});
}

/**
 * Child-owned fence for the interval from bootstrap through discovery publication.
 * The parent-held spawn lock prevents ordinary stampedes; this second fence keeps
 * startup single-flight if that detached child's launcher dies and its lock is reclaimed.
 */
export async function withBrokerStartupLock<T>(
	agentDir: string,
	operation: (deadline: number) => Promise<T>,
	options: BrokerStartupLockOptions = {},
): Promise<T> {
	if (options.deadlineAt !== undefined && !Number.isFinite(options.deadlineAt))
		throw new TypeError("Broker startup-lock deadline must be finite.");
	const hostIdentity = await brokerLockHostIdentity(agentDir);
	const now = ensureBrokerTiming.now();
	const lockWaitMs =
		options.deadlineAt === undefined
			? STARTUP_LOCK_WAIT_MS
			: Math.max(0, Math.min(STARTUP_LOCK_WAIT_MS, options.deadlineAt - now));
	return withFileLock(
		path.join(agentDir, "sdk", STARTUP_LOCK_TARGET_NAME),
		() => {
			const operationDeadline = ensureBrokerTiming.now() + BROKER_DISCOVERY_BUDGET.fenceOperationMs;
			return operation(
				options.deadlineAt === undefined ? operationDeadline : Math.min(operationDeadline, options.deadlineAt),
			);
		},
		{
			retries: Math.ceil(lockWaitMs / SPAWN_LOCK_RETRY_DELAY_MS),
			retryDelayMs: SPAWN_LOCK_RETRY_DELAY_MS,
			orphanTransitionAgeMs: FILE_LOCK_ORPHAN_TRANSITION_ADOPTION_AGE_MS,
			onAcquired: options.onAcquired,
			onContended: options.onContended,
			...hostIdentity,
		},
	);
}
const FIXTURE_DISCOVERY_TIMEOUT_MS = 30_000;
// Bounded grace windows for reaping a spawned broker on failure, mirroring the
// owned-process teardown convention (SIGTERM -> grace -> SIGKILL -> hard cap).
const REAP_GRACEFUL_MS = 2_000;
const REAP_SIGKILL_CAP_MS = 2_000;

/**
 * Tail of the detached broker's stderr folded into a discovery failure.
 *
 * The broker used to spawn with `stdio: "ignore"`, so a broker that exited
 * cleanly told the caller nothing beyond `code=0` (#3963). Its stderr goes to a
 * file instead of a pipe because the child is detached and outlives this
 * process: a pipe would break under it the moment the parent exits.
 */
export const BROKER_SPAWN_LOG_TAIL_BYTES = 4_096;

export interface BrokerSpawnLog {
	path: string;
	handle: FileHandle;
}

function brokerSpawnLogPath(agentDir: string): string {
	return path.join(agentDir, "sdk", `broker-spawn.${randomUUID()}.log`);
}

function brokerStderrLogPath(agentDir: string, pid: number): string {
	return path.join(agentDir, "sdk", `broker-${pid}.log`);
}

/** Opens an isolated, bounded-lifetime diagnostic sink for one broker spawn. */
export async function openBrokerSpawnLog(agentDir: string): Promise<BrokerSpawnLog | undefined> {
	try {
		await fs.mkdir(path.join(agentDir, "sdk"), { recursive: true, mode: 0o700 });
		const spawnLogPath = brokerSpawnLogPath(agentDir);
		return { path: spawnLogPath, handle: await fs.open(spawnLogPath, "w", 0o600) };
	} catch {
		// Diagnostics are never allowed to block a broker spawn.
		return undefined;
	}
}

export async function readBrokerSpawnLogTail(spawnLogPath: string): Promise<string> {
	try {
		const file = Bun.file(spawnLogPath);
		const size = file.size;
		if (!Number.isFinite(size) || size <= 0) return "";
		const tail = size > BROKER_SPAWN_LOG_TAIL_BYTES ? file.slice(size - BROKER_SPAWN_LOG_TAIL_BYTES) : file;
		return (await tail.text()).trim();
	} catch {
		return "";
	}
}

/**
 * A startup-failure marker can be published before the broker finishes writing
 * its final stderr diagnostics. Wait for that exact process to exit before
 * sampling the inherited log descriptor; cleanup reaps it if the bounded wait
 * expires.
 */
async function waitForBrokerExitBeforeReadingSpawnLog(
	pid: number | undefined,
	incarnation: string | undefined,
	timeoutMs: number,
): Promise<void> {
	if (pid === undefined || incarnation === undefined || timeoutMs <= 0) return;
	try {
		const brokerProcess = nativeProcessBindings().Process.fromPid(pid);
		if (!brokerProcess || brokerProcess.incarnation !== incarnation) return;
		await brokerProcess.waitForExit({ timeoutMs });
	} catch {
		// Diagnostic draining must not prevent the owned broker from being reaped.
	}
}

async function removeBrokerSpawnLog(spawnLogPath: string): Promise<void> {
	try {
		await fs.unlink(spawnLogPath);
	} catch {
		// Diagnostics are best-effort and must not affect broker ownership.
	}
}

async function retainBrokerSpawnLog(spawnLogPath: string, agentDir: string, pid: number): Promise<void> {
	try {
		await fs.rename(spawnLogPath, brokerStderrLogPath(agentDir, pid));
	} catch {
		// Diagnostics are best-effort and must not affect broker ownership.
	}
}
export interface FixtureBrokerLease {
	/** Backward-compatible fixture cleanup alias for exact child termination. */
	close(): Promise<void>;
}

export interface ExactFixtureBrokerLease extends FixtureBrokerLease {
	/** Observes the retained child only; it never signals a process. */
	waitForExit(timeoutMs: number): Promise<boolean>;
	/** Signals only the retained ChildProcess, never a discovery-derived PID. */
	terminateExactChild(): Promise<void>;
}

export interface FixtureBrokerCommand {
	file: string;
	args: readonly string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

export interface StartedFixtureBrokerCommand {
	lease: ExactFixtureBrokerLease;
	control: NodeJS.WritableStream;
}

export interface StartedFixtureBroker {
	discovery: BrokerDiscovery;
	lease: ExactFixtureBrokerLease;
}

interface BrokerOwner {
	stop(): Promise<void>;
	canReuse(discovery: BrokerDiscovery | null): boolean;
	markReady(discovery: BrokerDiscovery): Promise<boolean>;
}
type EnsureInitiator = "discovery" | "fixture-lease";
type EnsureOutcome =
	| { kind: "external-discovery"; discovery: BrokerDiscovery }
	| { kind: "prior-local-owner"; discovery: BrokerDiscovery; owner: BrokerOwner }
	| { kind: "local-started-discovery"; discovery: BrokerDiscovery }
	| { kind: "local-started-fixture"; discovery: BrokerDiscovery; owner: BrokerOwner; child: ChildProcess };
interface EnsureInFlight {
	initiator: EnsureInitiator;
	promise: Promise<EnsureOutcome>;
	discovery: Promise<BrokerDiscovery>;
}
const owners = new Map<string, BrokerOwner>();
const ensureInFlight = new Map<string, EnsureInFlight>();
const reapErrorGuards = new WeakSet<ChildProcess>();
interface ReapTiming {
	gracefulMs: number;
	killVerifyMs: number;
}
type DetachedBrokerSignal = (pid: number, brokerIncarnation: string, signal: NodeJS.Signals) => boolean;
const DEFAULT_REAP_TIMING: ReapTiming = {
	gracefulMs: REAP_GRACEFUL_MS,
	killVerifyMs: REAP_SIGKILL_CAP_MS,
};

/**
 * Terminate and reap a detached broker this process spawned, targeting the exact
 * owned {@link ChildProcess} (never by name). SIGTERM escalates to SIGKILL after
 * a bounded grace window; a child still alive after SIGKILL is surfaced rather
 * than silently orphaned. Reaping is idempotent once the child has exited.
 *
 * Termination is proven only by an observed exit — an `exit`/`close` event or a
 * non-null `exitCode`/`signalCode`. A still-live child can emit `error` during
 * teardown (e.g. a transient signal-delivery failure); that is diagnostic only
 * and never counts as exit, so the escalation cannot be skipped mid-shutdown.
 */
async function reapSpawnedBroker(
	child: ChildProcess,
	realBrokerPid?: number,
	brokerIncarnation?: string,
	timing: ReapTiming = DEFAULT_REAP_TIMING,
): Promise<void> {
	// `child` is the actual broker only for direct fixture launches; hop and
	// trampoline launches keep the broker identity separate from the launcher.
	const pidToReap = realBrokerPid ?? child.pid;
	// A spawn failure (e.g. ENOENT) never created a kernel process: pid is
	// undefined and there is nothing to signal or await. The `error` event is the
	// only signal and is diagnostic here — termination trivially holds, so do not
	// run out the TERM/KILL windows or report a stuck child that never existed.
	if (pidToReap === undefined) return;
	if (pidToReap !== child.pid) {
		// The retained ChildProcess is a hop/trampoline, not the broker itself.
		await reapDetachedBrokerPid(pidToReap, brokerIncarnation, timing);
		return;
	}
	// Reaping owns repeated teardown diagnostics too. Keep exactly one error
	// listener for the retained child so a later signal-delivery error cannot
	// become an unhandled EventEmitter error after the spawn listener is consumed.
	if (!reapErrorGuards.has(child)) {
		child.on("error", () => {});
		reapErrorGuards.add(child);
	}

	// Awaits an authoritative exit signal, never a transient `error`. Resolves on
	// an `exit`/`close` event or when the codes are already set; the caller
	// re-checks the codes after the race, so resolution alone is never proof.
	const awaitVerifiedExit = (): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		if (child.exitCode !== null || child.signalCode !== null) resolve();
		else {
			child.once("exit", () => resolve());
			child.once("close", () => resolve());
		}
		return promise;
	};
	// Observed exit is authoritative: only non-null exit/signal codes prove the
	// child is gone, regardless of which event (if any) resolved the wait.
	const hasExited = (): boolean => child.exitCode !== null || child.signalCode !== null;
	const signal = (sig: NodeJS.Signals): void => {
		if (hasExited()) return;
		try {
			child.kill(sig);
		} catch {
			// already exited between the liveness check and the kill
		}
	};
	if (hasExited()) return;
	signal("SIGTERM");
	await Promise.race([awaitVerifiedExit(), sleep(timing.gracefulMs)]);
	if (hasExited()) return;
	signal("SIGKILL");
	await Promise.race([awaitVerifiedExit(), sleep(timing.killVerifyMs)]);
	if (hasExited()) return;
	// SIGKILL is uninterruptible; a child still alive past this bounded wait is a
	// kernel-level stuck state. Surface it rather than silently orphaning the spawn.
	throw new Error(`Detached SDK broker (pid ${pidToReap}) did not exit after SIGKILL during reap.`);
}

/**
 * Reap a broker launched by a short-lived hop or trampoline. The launcher has
 * already exited, so its ChildProcess carries no signal to await: the real broker
 * is targeted by the reported pid, and every poll is fenced by incarnation.
 * Signals use a pinned OS process handle; unsupported platforms fail closed.
 */
interface PinnedBrokerProcess {
	readonly incarnation: string;
	signalRoot(signal: number): boolean;
}

function signalPinnedBrokerProcess(
	reference: PinnedBrokerProcess | null,
	expectedIncarnation: string,
	signal: NodeJS.Signals,
): boolean {
	if (!reference || reference.incarnation !== expectedIncarnation) return false;
	const signalNumber = os.constants.signals[signal];
	return signalNumber !== undefined && reference.signalRoot(signalNumber);
}

function signalDetachedBrokerProcess(
	pid: number,
	brokerIncarnation: string,
	signal: NodeJS.Signals,
	platform: NodeJS.Platform = process.platform,
): boolean {
	// Darwin has no atomic identity-bound signal primitive. A separate
	// incarnation check cannot close the PID-reuse window before process.kill.
	if (platform === "darwin") return false;
	const reference = nativeProcessBindings().Process.fromPid(pid);
	return signalPinnedBrokerProcess(reference, brokerIncarnation, signal);
}

async function reapDetachedBrokerPid(
	pid: number,
	brokerIncarnation?: string,
	timing: ReapTiming = DEFAULT_REAP_TIMING,
	observe: (pid: number) => ProcessIncarnationObservation = observeProcessIncarnation,
	signalProcess: DetachedBrokerSignal = signalDetachedBrokerProcess,
): Promise<void> {
	const inspect = (): "owned" | "gone" | "unknown" => {
		const observation = observe(pid);
		if (observation.status === "absent") return "gone";
		if (observation.status !== "present" || !brokerIncarnation) return "unknown";
		return observation.incarnation === brokerIncarnation ? "owned" : "gone";
	};
	const awaitGone = async (windowMs: number): Promise<boolean> => {
		const deadline = Date.now() + windowMs;
		for (;;) {
			const state = inspect();
			if (state === "gone") return true;
			if (Date.now() >= deadline) return false;
			await sleep(Math.min(20, Math.max(1, deadline - Date.now())));
		}
	};
	const signal = (sig: NodeJS.Signals): boolean => {
		const state = inspect();
		if (state === "gone") return false;
		if (state === "unknown") {
			throw new Error(`Detached SDK broker (pid ${pid}) cannot be signaled without a verified process incarnation.`);
		}
		if (!brokerIncarnation) {
			throw new Error(`Detached SDK broker (pid ${pid}) cannot be signaled without a verified process incarnation.`);
		}
		let delivered = false;
		try {
			delivered = signalProcess(pid, brokerIncarnation, sig);
		} catch {
			// Re-inspect below; only a confirmed gone/replaced process settles cleanup.
		}
		if (!delivered && inspect() !== "gone")
			throw new Error(`Detached SDK broker (pid ${pid}) could not be signaled under its pinned incarnation.`);
		return true;
	};
	const beforeTermination = inspect();
	if (beforeTermination === "gone") return;
	if (beforeTermination === "unknown") {
		throw new Error(`Detached SDK broker (pid ${pid}) cannot be reaped without a verified process incarnation.`);
	}
	if (!signal("SIGTERM")) return;
	if (await awaitGone(timing.gracefulMs)) return;
	if (!signal("SIGKILL")) return;
	if (await awaitGone(timing.killVerifyMs)) return;
	throw new Error(`Detached SDK broker (pid ${pid}) did not exit after SIGKILL during reap.`);
}

/** Reap a failed launch through its pending trampoline lease or retained broker handle. */
export async function reapFailedBrokerLaunch(
	launch: Pick<BrokerLaunchResult, "process" | "realBrokerPid" | "realBrokerIncarnation" | "handoff">,
): Promise<void> {
	if (launch.handoff) {
		await launch.handoff.terminate();
		return;
	}
	if (launch.realBrokerPid === undefined) return;
	if (launch.realBrokerPid === launch.process.pid) {
		await reapSpawnedBroker(launch.process, launch.realBrokerPid, launch.realBrokerIncarnation);
		return;
	}
	await reapDetachedBrokerPid(launch.realBrokerPid, launch.realBrokerIncarnation);
}

/** Reap the direct broker child held by the startup trampoline before publication. */
export async function reapBrokerTrampolineChild(
	child: ChildProcess,
	brokerPid: number | undefined,
	brokerIncarnation?: string,
): Promise<void> {
	await reapSpawnedBroker(child, brokerPid, brokerIncarnation);
}

function registerBrokerOwner(
	agentDir: string,
	child: ChildProcess,
	realBrokerPid: number | undefined,
	brokerIncarnation: string | undefined,
	timing: ReapTiming = DEFAULT_REAP_TIMING,
	launchHandoff?: BrokerLaunchHandoff,
): BrokerOwner {
	// Windows retains the hop process handle; POSIX retains the trampoline until publication
	// when requested. `realBrokerPid` and incarnation always identify the broker itself.
	const expectedBrokerPid = realBrokerPid ?? child.pid;
	const expectedBrokerIncarnation = brokerIncarnation;
	let handoff = launchHandoff;
	let publishedDiscovery: BrokerDiscovery | undefined;
	let state: "starting" | "ready" | "cleanup-unverified" = "starting";
	const matches = (discovery: BrokerDiscovery | null): boolean => {
		if (!discovery) return false;
		// Match discovery to the exact broker identity captured by the launch protocol.
		return Boolean(
			expectedBrokerPid !== undefined &&
				expectedBrokerIncarnation &&
				discovery.pid === expectedBrokerPid &&
				discovery.incarnation === expectedBrokerIncarnation,
		);
	};
	let stopTask: Promise<void> | undefined;
	const stop = (): Promise<void> => {
		if (stopTask) return stopTask;
		const task = (async () => {
			try {
				if (handoff) {
					await handoff.terminate();
					handoff = undefined;
				} else if (publishedDiscovery) {
					try {
						await shutdownBrokerViaRpc(
							publishedDiscovery,
							Date.now() +
								Math.max(BROKER_DISCOVERY_BUDGET.staleRetirementMs, timing.gracefulMs + timing.killVerifyMs),
							agentDir,
						);
					} catch (error) {
						if (process.platform === "darwin" && expectedBrokerPid !== child.pid) throw error;
						await reapSpawnedBroker(child, expectedBrokerPid, expectedBrokerIncarnation, timing);
					}
				} else {
					await reapSpawnedBroker(child, expectedBrokerPid, expectedBrokerIncarnation, timing);
				}
			} catch (error) {
				state = "cleanup-unverified";
				throw error;
			}
			if (owners.get(agentDir) === owner) owners.delete(agentDir);
		})();
		stopTask = task;
		void task.catch(() => {
			if (stopTask === task) stopTask = undefined;
		});
		return task;
	};
	const owner: BrokerOwner = {
		stop,
		canReuse(discovery): boolean {
			return state === "ready" && matches(discovery);
		},
		async markReady(discovery): Promise<boolean> {
			if (!matches(discovery)) return false;
			if (handoff) {
				await handoff.release();
				handoff = undefined;
			}
			publishedDiscovery = discovery;
			state = "ready";
			return true;
		},
	};
	owners.set(agentDir, owner);
	return owner;
}
interface BrokerSpawnLaunchEnvironment {
	environment: NodeJS.ProcessEnv;
	provenance: ProjectEnvLaunchProvenance;
}

interface BrokerLaunchEnvironmentConfig extends BrokerSpawnLaunchEnvironment {
	hostStorageModuleRejected: boolean;
}

/** The environment a broker this process launches starts from, when the caller passes none. */
let defaultBrokerLaunchEnvironment: BrokerLaunchEnvironmentConfig | undefined;

/**
 * Whether a removed host-store module setting is positively attributable to the project dotenv
 * rather than an operator export or ambiguous provenance. An embedding may pass a process.env
 * snapshot taken after Bun loaded project dotenv; a non-dynamic declaration whose value matches
 * that snapshot, with no launching-shell export, is project-only and must not poison the launch
 * with a rejection marker.
 */
function hostStorageModuleRemovalWasProjectOnly(
	environment: NodeJS.ProcessEnv,
	provenance: ProjectEnvLaunchProvenance,
): boolean {
	if (provenance.kind !== "filtered") return false;
	const declarations = provenance.declarations;
	if (!declarations || declarations.incomplete) return false;
	const key = canonicalEnvKey(HOST_SESSION_STORAGE_MODULE_ENV);
	if (declarations.dynamic.some(name => canonicalEnvKey(name) === key)) return false;
	const configured = savedEnvValue(environment, HOST_SESSION_STORAGE_MODULE_ENV);
	const declared = savedEnvValue(declarations.values, HOST_SESSION_STORAGE_MODULE_ENV);
	if (!configured || declared !== configured) return false;
	return exportedEnvValue(HOST_SESSION_STORAGE_MODULE_ENV) === undefined;
}

/**
 * Sets the environment a broker this process launches starts from, for a process whose own
 * `process.env` is not the user's: an application that sanitizes its environment for itself. The
 * broker outlives that process and launches hosts for other sessions, which must see the user's
 * environment (provider keys, PATH) as a terminal-launched broker's hosts do. Filter project
 * dotenv values from the snapshot before the application can change directories. The usual broker
 * scrubbing (session identity, `BUN_OPTIONS`, `BUN_INSPECT_PRELOAD`) still applies.
 */
export function setBrokerLaunchEnvironment(environment: NodeJS.ProcessEnv | undefined): void {
	if (environment === undefined) {
		defaultBrokerLaunchEnvironment = undefined;
		setBrokerLaunchHostSessionStorageEnvironment(undefined);
		return;
	}
	const provenance = projectEnvLaunchProvenance(environment, "startup");
	const filtered = withoutProjectEnv(
		environment,
		process.platform,
		"startup",
		environment,
		provenance.kind === "filtered"
			? {
					dirs: provenance.dirs,
					skippedAutoloadMode: provenance.skippedAutoloadMode ?? null,
					declarations: provenance.declarations,
				}
			: undefined,
	);
	// A nonempty host-store module the embedding snapshot configured from project dotenv must not
	// silently disappear into file storage, but a positively project-only value should simply be
	// filtered. Preserve operator-originated and ambiguous removals as a trusted rejection so the
	// broker and session hosts fail closed instead of falling back.
	const hostStorageModuleRejected =
		hasConfiguredHostSessionStorageModule(environment) &&
		!hasConfiguredHostSessionStorageModule(filtered) &&
		!hostStorageModuleRemovalWasProjectOnly(environment, provenance);
	if (hostStorageModuleRejected) filtered[HOST_SESSION_STORAGE_MODULE_REJECTED_ENV] = "1";
	defaultBrokerLaunchEnvironment = { environment: filtered, provenance, hostStorageModuleRejected };
	setBrokerLaunchHostSessionStorageEnvironment(filtered, { rejected: hostStorageModuleRejected });
}

/**
 * Whether the broker for `agentDir` (started on demand) closes a session whose owner closes it in
 * place only through that session's endpoint, never by signalling the owner's process. An owner
 * that serves several sessions from one process publishes endpoints only to such a broker.
 */
export async function brokerSupportsOwnerSessionClose(agentDir: string): Promise<boolean> {
	return (await ensureBroker({ agentDir })).ownerSessionClose === 1;
}

/**
 * Where a broker runs. A compiled runtime names no directory of its own, and in the
 * launcher's the broker would load that project's `.env` again. It would also stay there
 * for as long as it lives.
 */
export function brokerWorkingDirectory(command: SdkInternalSpawnCommand, agentDir: string): string {
	if (command.kind === "bun-source") return command.cwd;
	const directory = path.join(agentDir, "sdk");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	return directory;
}

/**
 * The application snapshot is already filtered. An explicit per-launch override is trusted.
 * A relative agent directory in either starts from this process's directory.
 */
function brokerSpawnLaunch(
	command: SdkInternalSpawnCommand,
	override?: NodeJS.ProcessEnv,
	verifiedHostSessionStorageModule?: string,
): BrokerSpawnLaunchEnvironment {
	const provenance: ProjectEnvLaunchProvenance =
		override !== undefined || verifiedHostSessionStorageModule !== undefined
			? { kind: "trusted" }
			: (defaultBrokerLaunchEnvironment?.provenance ?? projectEnvLaunchProvenance(command.env, "live"));
	const environment = brokerSpawnBaseEnvironment(command, override);
	// Master capability and owner-session markers are matched by the normalized
	// identity-name set below, including differently-cased Windows environment keys.
	// The broker outlives the TUI session that happened to start it. Never let
	// that session's identity or coordinator/tmux ownership markers flow through
	// the broker's process.env into unrelated session hosts. Keep user tmux
	// configuration (for example GJC_TMUX_SESSION, GJC_TMUX_COMMAND, GJC_MOUSE,
	// and GJC_TMUX_PROFILE) intact. Windows environment names are case-insensitive.
	// The process-wide host storage module is preserved only from trusted operator
	// configuration, never from a project dotenv. A configured-but-rejected module keeps
	// explicit rejection state instead of becoming indistinguishable from unset.
	const hostStorageModule =
		verifiedHostSessionStorageModule !== undefined
			? { specifier: verifiedHostSessionStorageModule, rejected: false }
			: override === undefined && defaultBrokerLaunchEnvironment?.hostStorageModuleRejected
				? { rejected: true }
				: hostSessionStorageModuleLaunchState(environment, override === undefined ? command.env : undefined);
	for (const name of Object.keys(environment)) {
		const normalizedName = name.toUpperCase();
		if (
			normalizedName === HOST_SESSION_STORAGE_MODULE_ENV ||
			normalizedName === HOST_SESSION_STORAGE_MODULE_REJECTED_ENV
		) {
			delete environment[name];
			continue;
		}
		if (BROKER_SESSION_ENV_PRESERVED_NAMES.has(normalizedName)) continue;
		if (
			BROKER_SESSION_ENV_NAMES.has(normalizedName) ||
			BROKER_SESSION_ENV_PREFIXES.some(prefix => normalizedName.startsWith(prefix))
		)
			delete environment[name];
	}
	if (hostStorageModule.specifier !== undefined)
		environment[HOST_SESSION_STORAGE_MODULE_ENV] = hostStorageModule.specifier;
	if (hostStorageModule.rejected) environment[HOST_SESSION_STORAGE_MODULE_REJECTED_ENV] = "1";
	scrubUntrustedBrokerTestSignalDirectory(environment);
	return { environment, provenance };
}

function brokerSpawnEnvironment(command: SdkInternalSpawnCommand, override?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return brokerSpawnLaunch(command, override).environment;
}

function fixtureLeaseUnavailable(): Error {
	return new Error("fixture_broker_lease_unavailable");
}

const STALE_BROKER_POLL_MS = 50;

type BrokerOwnerIdentity = Pick<BrokerDiscovery, "ownerId" | "pid" | "incarnation">;

function sameBrokerOwner(left: BrokerOwnerIdentity | null, right: BrokerOwnerIdentity): boolean {
	return Boolean(
		left && left.ownerId === right.ownerId && left.pid === right.pid && left.incarnation === right.incarnation,
	);
}

/** Start client teardown, but never await it past the retirement operation's absolute deadline. */
export async function closeBrokerClientBeforeDeadline(
	client: { close(): Promise<void> },
	deadline: number,
): Promise<void> {
	const close = client.close();
	void close.catch(() => undefined);
	const remainingMs = deadline - ensureBrokerTiming.now();
	if (remainingMs <= 0) return;
	await Promise.race([close, ensureBrokerTiming.sleep(remainingMs)]);
}

function brokerIdentityIsGone(discovery: BrokerDiscovery): boolean {
	const observation = observeProcessIncarnation(discovery.pid);
	return (
		observation.status === "absent" ||
		(observation.status === "present" && observation.incarnation !== discovery.incarnation)
	);
}

async function waitForBrokerIdentityGone(discovery: BrokerDiscovery, deadline: number): Promise<void> {
	for (;;) {
		if (brokerIdentityIsGone(discovery)) return;
		const remainingMs = deadline - ensureBrokerTiming.now();
		if (remainingMs <= 0) throw new Error(`SDK broker ${discovery.pid} did not exit after authenticated shutdown.`);
		await ensureBrokerTiming.sleep(Math.min(STALE_BROKER_POLL_MS, remainingMs));
	}
}

async function waitForBrokerDiscoveryOwnerGone(
	agentDir: string,
	discovery: BrokerDiscovery,
	deadline: number,
): Promise<void> {
	for (;;) {
		// Heartbeat expiry is not proof that this owner removed its publication.
		const current = await readBrokerDiscoveryBeforeDeadline(agentDir, Number.POSITIVE_INFINITY, deadline);
		if (!current || !sameBrokerOwner(current, discovery)) return;
		const remainingMs = deadline - ensureBrokerTiming.now();
		if (remainingMs <= 0) throw new Error(`SDK broker ${discovery.pid} retained discovery during retirement.`);
		await ensureBrokerTiming.sleep(Math.min(STALE_BROKER_POLL_MS, remainingMs));
	}
}

async function shutdownPublishedBrokerViaRpc(
	agentDir: string,
	discovery: BrokerDiscovery,
	deadline: number,
): Promise<void> {
	if (brokerIdentityIsGone(discovery)) return;
	const current = await readBrokerDiscovery(agentDir);
	if (!current || !sameBrokerOwner(current, discovery)) {
		if (discovery.pid === process.pid) await waitForBrokerDiscoveryOwnerGone(agentDir, discovery, deadline);
		else await waitForBrokerIdentityGone(discovery, deadline);
		return;
	}
	await shutdownBrokerViaRpc(current, deadline, agentDir);
}

/** Stop a broker whose authenticated discovery was retained by its local owner. */
async function shutdownBrokerViaRpc(discovery: BrokerDiscovery, deadline: number, agentDir: string): Promise<void> {
	if (brokerIdentityIsGone(discovery)) return;
	const remainingMs = deadline - ensureBrokerTiming.now();
	if (remainingMs <= 0) throw new Error("SDK broker shutdown deadline elapsed before RPC connection.");
	const client = await SdkClient.connect(discovery.url, discovery.token, {
		timeoutMs: Math.max(1, Math.min(2_000, remainingMs)),
	});
	try {
		await client.global("broker.shutdown", {}, { timeoutMs: Math.max(1, deadline - ensureBrokerTiming.now()) });
	} finally {
		await closeBrokerClientBeforeDeadline(client, deadline).catch(() => undefined);
	}
	if (discovery.pid === process.pid) await waitForBrokerDiscoveryOwnerGone(agentDir, discovery, deadline);
	else await waitForBrokerIdentityGone(discovery, deadline);
}

async function retireUnusableBroker(
	stale: BrokerDiscovery,
	settings: EnsureBrokerSettings,
	outerDeadline = Number.POSITIVE_INFINITY,
): Promise<void> {
	const deadline = Math.min(outerDeadline, ensureBrokerTiming.now() + BROKER_DISCOVERY_BUDGET.staleRetirementMs);
	const current = await readBrokerDiscoveryBeforeDeadline(settings.agentDir, settings.heartbeatTtlMs, deadline);
	if (!current || !sameBrokerOwner(current, stale)) {
		if (stale.pid === process.pid) {
			await waitForBrokerDiscoveryOwnerGone(settings.agentDir, stale, deadline);
			return;
		}
		await reapDetachedBrokerPid(stale.pid, stale.incarnation);
		await waitForBrokerIdentityGone(stale, deadline);
		return;
	}
	try {
		await shutdownPublishedBrokerViaRpc(settings.agentDir, current, deadline);
		return;
	} catch (rpcError) {
		if (stale.pid !== process.pid) {
			try {
				await reapDetachedBrokerPid(stale.pid, stale.incarnation);
			} catch (cleanupError) {
				throw new AggregateError(
					[rpcError, cleanupError],
					`SDK broker ${stale.pid} shutdown and identity-bound cleanup both failed.`,
				);
			}
		} else {
			try {
				await waitForBrokerDiscoveryOwnerGone(settings.agentDir, stale, deadline);
			} catch (retirementError) {
				throw new AggregateError(
					[rpcError, retirementError],
					`SDK broker ${stale.pid} shutdown RPC and discovery retirement both failed.`,
				);
			}
			return;
		}
		// If pid === process.pid, fall through to wait on identity
	}
	await waitForBrokerIdentityGone(stale, deadline);
}

async function assertNoActiveRestart(agentDir: string): Promise<void> {
	const intent = await readBrokerRestartIntent(agentDir);
	if (intent && intent.expiresAt > ensureBrokerTiming.now()) throw new Error("broker_restart_in_progress");
}

/** Caller holds the startup fence, shared with doctor through durable prepare. */
export async function reconcileBrokerGenerationForStartup(
	settings: EnsureBrokerSettings,
	deadline = Number.POSITIVE_INFINITY,
): Promise<BrokerDiscovery | undefined> {
	const expectedHostStorage = await hostSessionStorageExpectation(settings);
	const current = await readBrokerDiscoveryBeforeDeadline(settings.agentDir, settings.heartbeatTtlMs, deadline);
	if (!current) return undefined;
	if (await isBrokerReusable(current, expectedHostStorage)) return current;
	await assertNoActiveRestart(settings.agentDir);
	await retireUnusableBroker(current, settings, deadline);
	// Legacy doctors can publish during shutdown without taking this fence.
	// Leave a live lease intact; after expiry ordinary startup can reclaim it.
	await assertNoActiveRestart(settings.agentDir);
	await emitBrokerStartupTestSignal("retirement-finished");
	const replacement = await readBrokerDiscoveryBeforeDeadline(settings.agentDir, settings.heartbeatTtlMs, deadline);
	return replacement && (await isBrokerReusable(replacement, expectedHostStorage)) ? replacement : undefined;
}
function createFixtureLeaseFromChild(child: ChildProcess, terminate: () => Promise<void>): ExactFixtureBrokerLease {
	let termination: Promise<void> | undefined;
	const hasExited = (): boolean => child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
	const waitForExit = (timeoutMs: number): Promise<boolean> => {
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)
			return Promise.reject(new Error("Invalid fixture broker exit timeout."));
		if (hasExited()) return Promise.resolve(true);
		return new Promise(resolve => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onExit = (): void => finish(true);
			const finish = (exited: boolean): void => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				child.off("exit", onExit);
				child.off("close", onExit);
				resolve(exited && hasExited());
			};
			timer = setTimeout(() => finish(false), timeoutMs);
			child.once("exit", onExit);
			child.once("close", onExit);
			if (hasExited()) finish(true);
		});
	};
	return {
		waitForExit,
		terminateExactChild(): Promise<void> {
			if (!termination) termination = terminate();
			return termination;
		},
		close(): Promise<void> {
			if (!termination) termination = terminate();
			return termination;
		},
	};
}

function createFixtureLease(owner: BrokerOwner, child: ChildProcess): ExactFixtureBrokerLease {
	return createFixtureLeaseFromChild(child, () => owner.stop());
}

async function ensureBrokerOnce(
	settings: EnsureBrokerSettings,
	initiator: EnsureInitiator,
	retriedStartupLockUnavailable = false,
): Promise<EnsureOutcome> {
	const initialDiscoveryDeadline =
		ensureBrokerTiming.now() + (initiator === "fixture-lease" ? FIXTURE_DISCOVERY_TIMEOUT_MS : DISCOVERY_TIMEOUT_MS);
	const priorOwner = owners.get(settings.agentDir);
	const existing = await readBrokerDiscoveryBeforeDeadline(
		settings.agentDir,
		settings.heartbeatTtlMs,
		initialDiscoveryDeadline,
	);
	const restartIntent = await readBrokerRestartIntent(settings.agentDir);
	if (
		restartIntent &&
		restartIntent.expiresAt > ensureBrokerTiming.now() &&
		restartIntent.requestId !== settings.restartRequestId
	)
		throw new Error("broker_restart_in_progress");
	if (initiator === "fixture-lease" && (priorOwner || existing)) throw fixtureLeaseUnavailable();
	const expectedHostStorage = await hostSessionStorageExpectation(settings);
	if (priorOwner) {
		// A retained cleanup failure fences every discovery record. Only a ready
		// record bound to this exact child incarnation may be reused.
		if (priorOwner.canReuse(existing) && (await isBrokerReusable(existing, expectedHostStorage)))
			return { kind: "prior-local-owner", discovery: existing!, owner: priorOwner };
		await priorOwner.stop();
		const discoveredAfterCleanup = await readBrokerDiscoveryBeforeDeadline(
			settings.agentDir,
			settings.heartbeatTtlMs,
			initialDiscoveryDeadline,
		);
		if (discoveredAfterCleanup && (await isBrokerReusable(discoveredAfterCleanup, expectedHostStorage)))
			return { kind: "external-discovery", discovery: discoveredAfterCleanup };
		// Unusable-incumbent retirement is serialized under the spawn lock below.
	} else if (existing) {
		if (await isBrokerReusable(existing, expectedHostStorage))
			return { kind: "external-discovery", discovery: existing };
		// Unusable-incumbent retirement is serialized under the spawn lock below.
	}

	// Only one process may spawn for this agent dir at a time; everyone else
	// waits for the exact lock generation to release, then rechecks discovery.
	// Fixture leases always spawn their own.
	let spawnLog: BrokerSpawnLog | undefined;
	let retainedBrokerPid: number | undefined;
	const releaseSpawnLock = initiator === "fixture-lease" ? async () => {} : await acquireSpawnLock(settings.agentDir);
	let spawnLockReleased = false;
	try {
		const deadline =
			ensureBrokerTiming.now() +
			(initiator === "fixture-lease" ? FIXTURE_DISCOVERY_TIMEOUT_MS : DISCOVERY_TIMEOUT_MS);
		const lockedIntent = await readBrokerRestartIntent(settings.agentDir);
		if (
			lockedIntent &&
			lockedIntent.expiresAt > ensureBrokerTiming.now() &&
			lockedIntent.requestId !== settings.restartRequestId
		)
			throw new Error("broker_restart_in_progress");
		// The lock winner may still find a discovery published by an earlier winner
		// that finished between our first read and the lock acquisition.
		const observed = await readBrokerDiscoveryBeforeDeadline(settings.agentDir, settings.heartbeatTtlMs, deadline);
		const discoveredUnderLock =
			observed && !(await isBrokerReusable(observed, expectedHostStorage))
				? await withBrokerStartupLock(
						settings.agentDir,
						fenceDeadline => reconcileBrokerGenerationForStartup(settings, fenceDeadline),
						{
							deadlineAt: deadline,
							onContended: () => void emitBrokerStartupTestSignal("retirement-fence-contended"),
						},
					)
				: observed;
		if (discoveredUnderLock) return { kind: "external-discovery", discovery: discoveredUnderLock };
		const command = resolveSdkInternalSpawnCommand("broker-internal");
		spawnLog = await openBrokerSpawnLog(settings.agentDir);
		// A stale marker must never be misattributed to this spawn; clear it first.
		await clearBrokerStartupExitRecord(settings.agentDir);
		await clearBrokerStartupFailureMarker(settings.agentDir);
		const childSpawnedAt = Date.now();
		// Generate a nonce to bind refusal records to this specific spawn attempt,
		// preventing false attribution from foreign brokers with colliding PIDs.
		const spawnAttemptNonce = (await import("node:crypto")).randomUUID();
		const launch = brokerSpawnLaunch(command, settings.env, settings.verifiedHostSessionStorageModule);
		const brokerArgs = [...command.args, "--agent-dir", settings.agentDir, BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG];
		const env = launch.environment;
		const cwd = brokerWorkingDirectory(command, settings.agentDir);
		env[BROKER_SPAWN_ATTEMPT_NONCE_ENV] = spawnAttemptNonce;
		let spawnResult: BrokerSpawnResult;
		let spawnError: Error | undefined;
		const launchMode = resolveBrokerLaunchMode(process.platform, initiator);
		if (launchMode === "windows-hop") {
			const launched = await launchBrokerViaHop(
				{
					command: { file: command.file, args: brokerArgs },
					cwd,
					...(spawnLog ? { stderrLogPath: spawnLog.path } : {}),
				},
				{
					env,
					cwd,
					provenance: launch.provenance,
					timeoutMs: Math.max(0, deadline - ensureBrokerTiming.now()),
				},
			);
			spawnResult = {
				process: launched.process,
				realBrokerPid: launched.realBrokerPid,
				realBrokerIncarnation: launched.realBrokerIncarnation,
			};
			spawnError = launched.error;
		} else if (launchMode === "posix-trampoline" || launchMode === "darwin-trampoline") {
			const launched = await launchBrokerViaPosixTrampoline(settings.agentDir, {
				env,
				cwd,
				provenance: launch.provenance,
				...(spawnLog ? { stderrFd: spawnLog.handle.fd } : {}),
				timeoutMs: Math.max(0, deadline - ensureBrokerTiming.now()),
				retainChildUntilPublication: launchMode === "darwin-trampoline",
			});
			spawnResult = {
				process: launched.process,
				realBrokerPid: launched.realBrokerPid,
				realBrokerIncarnation: launched.realBrokerIncarnation,
				handoff: launched.handoff,
			};
			spawnError = launched.error;
		} else {
			spawnResult = spawnBrokerDirect(command.file, brokerArgs, {
				stdioFd: spawnLog?.handle.fd,
				env,
				cwd,
				detached: process.platform !== "win32",
				provenance: launch.provenance,
			});
			spawnResult.process.once("error", error => {
				spawnError = error;
			});
		}

		const child = spawnResult.process;
		const realBrokerPid = spawnResult.realBrokerPid;
		let childIncarnation =
			spawnResult.realBrokerIncarnation ??
			(launchMode === "direct" && realBrokerPid !== undefined ? brokerProcessIncarnation(realBrokerPid) : undefined);
		let owner = registerBrokerOwner(
			settings.agentDir,
			child,
			realBrokerPid,
			childIncarnation,
			DEFAULT_REAP_TIMING,
			spawnResult.handoff,
		);
		if (!spawnResult.handoff) child.unref();
		// The child holds its own duplicate of the descriptor. Failure to close the
		// parent's diagnostic handle must not discard exact ownership of a live child.
		await spawnLog?.handle.close().catch(() => undefined);
		let discoveryError: unknown;
		let brokerExitedBeforeDiscovery = false;
		const observeDiscovery = async (): Promise<EnsureOutcome | undefined> => {
			try {
				const discovered = await readBrokerDiscoveryBeforeDeadline(
					settings.agentDir,
					settings.heartbeatTtlMs,
					deadline,
				);
				if (!discovered || !(await isBrokerReusable(discovered, expectedHostStorage))) return undefined;
				if (
					childIncarnation === undefined &&
					realBrokerPid !== undefined &&
					realBrokerPid === child.pid &&
					discovered.pid === realBrokerPid
				) {
					const verifiedIncarnation = brokerProcessIncarnation(realBrokerPid);
					if (verifiedIncarnation === discovered.incarnation) {
						childIncarnation = verifiedIncarnation;
						owner = registerBrokerOwner(
							settings.agentDir,
							child,
							realBrokerPid,
							childIncarnation,
							DEFAULT_REAP_TIMING,
							spawnResult.handoff,
						);
					}
				}
				if (await owner.markReady(discovered)) {
					retainedBrokerPid = discovered.pid;
					return initiator === "fixture-lease"
						? { kind: "local-started-fixture", discovery: discovered, owner, child }
						: { kind: "local-started-discovery", discovery: discovered };
				}
				await owner.stop();
				return { kind: "external-discovery", discovery: discovered };
			} catch (error) {
				discoveryError = error;
				return undefined;
			}
		};
		while (ensureBrokerTiming.now() < deadline) {
			const failedSpawn =
				spawnError || child.signalCode !== null || (child.exitCode !== null && child.exitCode !== 0);
			if (failedSpawn) {
				const discovered = await observeDiscovery();
				if (discovered) return discovered;
				brokerExitedBeforeDiscovery = true;
				break;
			}
			let brokerObservation: ProcessIncarnationObservation | undefined;
			if (realBrokerPid !== undefined) {
				brokerObservation = observeProcessIncarnation(realBrokerPid);
				if (brokerObservation.status === "absent") {
					const discovered = await observeDiscovery();
					if (discovered) return discovered;
					brokerExitedBeforeDiscovery = true;
					break;
				}
				if (
					brokerObservation.status === "present" &&
					childIncarnation !== undefined &&
					brokerObservation.incarnation !== childIncarnation
				) {
					const discovered = await observeDiscovery();
					if (discovered) return discovered;
					brokerExitedBeforeDiscovery = true;
					break;
				}
				if (
					brokerObservation.status === "present" &&
					childIncarnation === undefined &&
					realBrokerPid === child.pid
				) {
					childIncarnation = brokerObservation.incarnation;
					owner = registerBrokerOwner(settings.agentDir, child, realBrokerPid, childIncarnation);
				}
				const startupExitRecord = await readBrokerStartupExitRecord(settings.agentDir);
				if (
					startupExitRecord?.pid === realBrokerPid &&
					startupExitRecord.spawnAttemptNonce === spawnAttemptNonce &&
					startupExitRecord.writtenAt >= childSpawnedAt
				) {
					const discovered = await observeDiscovery();
					if (discovered) return discovered;
					brokerExitedBeforeDiscovery = true;
					break;
				}
				if (brokerObservation.status === "present" && childIncarnation === brokerObservation.incarnation) {
					const marker = await readBrokerStartupFailureMarker(settings.agentDir);
					if (
						marker?.pid === realBrokerPid &&
						marker?.incarnation === childIncarnation &&
						marker?.spawnAttemptNonce === spawnAttemptNonce &&
						marker.writtenAt >= childSpawnedAt
					) {
						const discovered = await observeDiscovery();
						if (discovered) return discovered;
						brokerExitedBeforeDiscovery = true;
						break;
					}
				}
			}
			const discovered = await observeDiscovery();
			if (discovered) return discovered;
			await ensureBrokerTiming.sleep(50);
		}
		const exitedBeforeDiscovery = brokerExitedBeforeDiscovery;
		const marker = await readBrokerStartupFailureMarker(settings.agentDir);
		const startupExitRecord = await readBrokerStartupExitRecord(settings.agentDir);
		// Hops and committed trampolines may exit before the parent finishes polling.
		// Failure records are attributed to the real broker pid, not the launcher.
		// A marker only wins when it matches the exact spawned child's nonce, pid,
		// incarnation, and time. This prevents false attribution from foreign brokers
		// in shared agent directories with colliding PIDs.
		const trustedMarker =
			marker &&
			childIncarnation !== undefined &&
			realBrokerPid !== undefined &&
			marker.pid === realBrokerPid &&
			marker.incarnation === childIncarnation &&
			marker.spawnAttemptNonce === spawnAttemptNonce &&
			marker.writtenAt >= childSpawnedAt
				? marker
				: undefined;
		const trustedStartupExitRecord =
			startupExitRecord &&
			realBrokerPid !== undefined &&
			startupExitRecord.pid === realBrokerPid &&
			startupExitRecord.spawnAttemptNonce === spawnAttemptNonce &&
			startupExitRecord.writtenAt >= childSpawnedAt
				? startupExitRecord
				: undefined;
		const startupFailureReasons = brokerStartupFailureReasons(trustedStartupExitRecord, trustedMarker);
		const startupLockPath = path.join(settings.agentDir, "sdk", STARTUP_LOCK_TARGET_NAME);
		let startupFenceContention =
			exitedBeforeDiscovery && brokerStartupFailureIndicatesStartupFence(trustedMarker, startupLockPath);
		if (!startupFenceContention && exitedBeforeDiscovery) {
			try {
				startupFenceContention = (await fs.stat(`${startupLockPath}.lock`)).isDirectory();
			} catch {
				// The marker is best-effort and the fence may have been released
				// between the child exit and this observation.
			}
		}
		if (startupFenceContention) {
			// A launcher can die after its detached child acquires the startup fence.
			// The replacement child may exhaust its own fence wait before the incumbent
			// reaches the end of its publication allowance, so keep the parent attached
			// to the exact agent dir and give that incumbent one final bounded chance to
			// publish before treating the replacement failure as terminal.
			const recoveryDeadline = Math.min(deadline, ensureBrokerTiming.now() + BROKER_DISCOVERY_BUDGET.publicationMs);
			while (ensureBrokerTiming.now() < recoveryDeadline) {
				try {
					const incumbent = await readBrokerDiscoveryBeforeDeadline(
						settings.agentDir,
						settings.heartbeatTtlMs,
						recoveryDeadline,
					);
					if (incumbent && (await isBrokerReusable(incumbent, expectedHostStorage))) {
						await owner.stop();
						return { kind: "external-discovery", discovery: incumbent };
					}
				} catch {
					// Keep the bounded retry alive; a transient read failure is not
					// authority to classify the incumbent as failed.
				}
				await ensureBrokerTiming.sleep(50);
			}
		}
		if (exitedBeforeDiscovery) {
			await waitForBrokerExitBeforeReadingSpawnLog(
				realBrokerPid,
				childIncarnation,
				Math.max(0, Math.floor(deadline - ensureBrokerTiming.now())),
			);
		}
		let cleanupFailed = false;
		let cleanupError: unknown;
		try {
			await owner.stop();
		} catch (error) {
			cleanupFailed = true;
			cleanupError = error;
		}
		const spawnLogTail = exitedBeforeDiscovery && spawnLog ? await readBrokerSpawnLogTail(spawnLog.path) : "";
		// A marker only wins over the generic fallback when it was written by the
		// exact child this call just spawned and reaped. The pre-spawn clear
		// already prevents an old marker from surviving to this point, but a
		// concurrent broker (a foreign process racing the same agent dir) could
		// still write a marker between the clear and this read; the pid binding
		// rejects that marker instead of misattributing a foreign failure to this
		// spawn's caller.
		const isLockRefusal =
			trustedStartupExitRecord?.reason === "startup-lock-refused" ||
			(trustedStartupExitRecord === undefined && trustedMarker?.lockRefusalCode !== undefined);
		const refusalCode =
			trustedStartupExitRecord?.reason === "startup-lock-refused"
				? trustedStartupExitRecord.refusalCode
				: trustedMarker?.lockRefusalCode;
		const failure = spawnError
			? brokerSpawnFailureError(spawnError)
			: exitedBeforeDiscovery
				? new BrokerStartupError({
						...brokerStartupExitStatus(child.exitCode, child.signalCode, trustedStartupExitRecord, trustedMarker),
						reason: startupFailureReasons.reason,
						detailedReason: startupFailureReasons.detailedReason,
						stderrExcerpt: spawnLogTail.length > 0 ? spawnLogTail : undefined,
						detailedStderr: isLockRefusal && spawnLogTail.length > 0 ? spawnLogTail : undefined,
						lockRefused: isLockRefusal,
						refusalCode,
					})
				: discoveryError
					? discoveryError
					: new Error("Timed out waiting for detached SDK broker discovery.");
		if (cleanupFailed) {
			throw new AggregateError(
				[failure, cleanupError],
				"SDK broker discovery and spawned broker cleanup both failed.",
			);
		}
		if (
			!retriedStartupLockUnavailable &&
			initiator === "discovery" &&
			trustedStartupExitRecord?.reason === "startup-lock-unavailable"
		) {
			await releaseSpawnLock();
			spawnLockReleased = true;
			await ensureBrokerTiming.sleep(SPAWN_LOCK_RETRY_DELAY_MS);
			return ensureBrokerOnce(settings, initiator, true);
		}
		throw failure;
	} finally {
		if (spawnLog) {
			if (retainedBrokerPid !== undefined)
				await retainBrokerSpawnLog(spawnLog.path, settings.agentDir, retainedBrokerPid);
			else await removeBrokerSpawnLog(spawnLog.path);
		}
		if (!spawnLockReleased) await releaseSpawnLock();
	}
}

function startEnsure(settings: EnsureBrokerSettings, initiator: EnsureInitiator): EnsureInFlight {
	const promise = ensureBrokerOnce(settings, initiator);
	const discovery = promise.then(outcome => outcome.discovery);
	void discovery.catch(() => {});
	const entry = { initiator, promise, discovery };
	ensureInFlight.set(settings.agentDir, entry);
	const clear = (): void => {
		if (ensureInFlight.get(settings.agentDir) === entry) ensureInFlight.delete(settings.agentDir);
	};
	void promise.then(clear, clear);
	return entry;
}

/**
 * Attach-only client mode. When `GJC_SDK_BROKER_AUTOSTART=0`, `ensureBroker`
 * never spawns, retires or restarts a broker: it returns a live, reusable
 * discovery or fails with `broker_unavailable`. Hosts that supervise their own
 * broker (for example a system service) set it for every client they run. The
 * broker entrypoints never call `ensureBroker`, so they ignore the variable and
 * their descendants may inherit it.
 */
export const SDK_BROKER_AUTOSTART_ENV = "GJC_SDK_BROKER_AUTOSTART";

export function isBrokerAttachOnly(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[SDK_BROKER_AUTOSTART_ENV] === "0";
}

async function attachExistingBroker(settings: EnsureBrokerSettings): Promise<BrokerDiscovery> {
	const expectedHostStorage = await hostSessionStorageExpectation(settings);
	const discovery = await readBrokerDiscovery(settings.agentDir, settings.heartbeatTtlMs);
	if (discovery && (await isBrokerReusable(discovery, expectedHostStorage))) return discovery;
	throw new SdkClientError(
		"broker_unavailable",
		`SDK broker is not running and ${SDK_BROKER_AUTOSTART_ENV}=0 forbids starting one.`,
	);
}

/**
 * Starts the detached broker entrypoint when discovery has no live owner. In
 * attach-only mode (`SDK_BROKER_AUTOSTART_ENV`) it only attaches.
 */
export function ensureBroker(settings: EnsureBrokerSettings): Promise<BrokerDiscovery> {
	const resolvedSettings = { ...settings, agentDir: path.resolve(settings.agentDir) };
	if (isBrokerAttachOnly()) return attachExistingBroker(resolvedSettings);
	const inFlight = ensureInFlight.get(resolvedSettings.agentDir) ?? startEnsure(resolvedSettings, "discovery");
	return inFlight.discovery;
}

/** Starts one fresh fixture broker and returns its sole exact-child close lease. */
export function startFixtureBrokerWithLeaseForTest(settings: EnsureBrokerSettings): Promise<StartedFixtureBroker> {
	const resolvedSettings = { ...settings, agentDir: path.resolve(settings.agentDir) };
	if (ensureInFlight.has(resolvedSettings.agentDir)) return Promise.reject(fixtureLeaseUnavailable());
	const inFlight = startEnsure(resolvedSettings, "fixture-lease");
	return inFlight.promise.then(outcome => {
		if (outcome.kind !== "local-started-fixture") throw fixtureLeaseUnavailable();
		return { discovery: outcome.discovery, lease: createFixtureLease(outcome.owner, outcome.child) };
	});
}

/**
 * Test-only launch surface for topology fixtures. It accepts an already-resolved
 * command and retains the exact spawned child; no production selection path
 * reaches this function.
 *
 * Note: This function does NOT use the Windows broker hop. Fixtures are test-only
 * and do not require Windows process-tree detachment; the fixture needs to retain
 * exact ownership of the actual broker process to control its stdio[3] control pipe.
 */
export function startFixtureBrokerCommandWithLeaseForTest(command: FixtureBrokerCommand): StartedFixtureBrokerCommand {
	if (!command.file || !Array.isArray(command.args)) throw new Error("Invalid fixture broker command.");
	const child = spawn(command.file, command.args, {
		cwd: command.cwd,
		detached: process.platform !== "win32",
		stdio: ["ignore", "ignore", "ignore", "pipe"],
		env: command.env,
	});
	child.unref();
	let spawnError: Error | undefined;
	child.once("error", error => {
		spawnError = error;
	});
	const control = child.stdio[3];
	if (!control || typeof (control as NodeJS.WritableStream).write !== "function") {
		try {
			if (!child.kill("SIGKILL"))
				throw new Error(
					"Fixture broker fd 3 is unavailable and the exact child could not be synchronously terminated.",
				);
		} catch (reapError) {
			throw new AggregateError(
				[reapError],
				"Fixture broker fd 3 is unavailable and the exact child could not be synchronously terminated.",
			);
		}
		if (spawnError) throw new Error(`Failed to spawn fixture broker: ${spawnError.message}`);
		throw new Error("Fixture broker fd 3 is unavailable.");
	}
	return {
		lease: createFixtureLeaseFromChild(child, async () => {
			await reapSpawnedBroker(child);
			if (spawnError) throw new Error(`Failed to spawn fixture broker: ${spawnError.message}`);
		}),
		control: control as NodeJS.WritableStream,
	};
}

/** Test hook: returns a stop handle for the detached broker this process spawned. */
export const acquireSpawnLockForTest = acquireSpawnLock;
/** Test hook: proves discovery reads honor their enclosing absolute deadline. */
export const readBrokerDiscoveryBeforeDeadlineForTest = readBrokerDiscoveryBeforeDeadline;

export function brokerOwnerForTest(agentDir: string): BrokerOwner | undefined {
	return owners.get(agentDir);
}
/** Test hook: verifies the complete broker owner identity used during stale retirement. */
export function brokerOwnerIdentityMatchesForTest(
	left: BrokerOwnerIdentity | null,
	right: BrokerOwnerIdentity,
): boolean {
	return sameBrokerOwner(left, right);
}
/** Test hook: drives the detached-broker reap on a controllable child surface. */
export function reapSpawnedBrokerForTest(
	child: ChildProcess,
	realBrokerPid?: number,
	brokerIncarnation?: string,
	timing: ReapTiming = DEFAULT_REAP_TIMING,
): Promise<void> {
	return reapSpawnedBroker(child, realBrokerPid, brokerIncarnation, timing);
}
/** Test hook: verifies detached PID reaping fences every signal and poll by incarnation. */
export function reapDetachedBrokerPidForTest(
	pid: number,
	brokerIncarnation: string | undefined,
	timing: ReapTiming = DEFAULT_REAP_TIMING,
	observe: (pid: number) => ProcessIncarnationObservation = observeProcessIncarnation,
	signalProcess: DetachedBrokerSignal = signalDetachedBrokerProcess,
): Promise<void> {
	return reapDetachedBrokerPid(pid, brokerIncarnation, timing, observe, signalProcess);
}
/** Test hook: verifies a pinned process handle matches before sending a signal. */
export function signalPinnedBrokerProcessForTest(
	reference: PinnedBrokerProcess | null,
	expectedIncarnation: string,
	signal: NodeJS.Signals,
): boolean {
	return signalPinnedBrokerProcess(reference, expectedIncarnation, signal);
}
/** Test hook: verifies platforms without identity-bound signaling fail closed. */
export function signalDetachedBrokerProcessForTest(
	pid: number,
	brokerIncarnation: string,
	signal: NodeJS.Signals,
	platform: NodeJS.Platform,
): boolean {
	return signalDetachedBrokerProcess(pid, brokerIncarnation, signal, platform);
}
/** Test hook: the signal directory accepted from this environment and snapshot. */
export function trustedBrokerSignalDirectoryForTest(
	env: NodeJS.ProcessEnv,
	snapshot: ProjectEnvSnapshot | readonly ProjectEnvSnapshot[],
): string | undefined {
	const snapshots = Array.isArray(snapshot) ? snapshot : [snapshot];
	return trustedBrokerTestSignalDirectory(env, snapshots);
}
/** Test hook: resolves the complete broker environment without spawning. */
export function brokerSpawnEnvironmentForTest(
	command: SdkInternalSpawnCommand,
	override?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	return brokerSpawnEnvironment(command, override);
}
/** Test hook: installs an exact controllable owner to exercise replacement fencing. */
export function registerBrokerOwnerForTest(
	agentDir: string,
	child: ChildProcess,
	realBrokerPid?: number,
	brokerIncarnation?: string,
	timing: ReapTiming = DEFAULT_REAP_TIMING,
): BrokerOwner {
	return registerBrokerOwner(agentDir, child, realBrokerPid, brokerIncarnation, timing);
}

/** Test hook: exercises the same trusted-marker reason reconstruction used by ensureBroker. */
export function brokerStartupFailureReasonForTest(marker: BrokerStartupFailureMarker | undefined): string {
	return brokerStartupFailureReason(marker);
}
/** Test hook: classifies whether a trusted marker indicates startup-fence contention. */
export function brokerStartupFailureIndicatesStartupFenceForTest(
	marker: BrokerStartupFailureMarker | undefined,
	startupLockPath: string,
): boolean {
	return brokerStartupFailureIndicatesStartupFence(marker, startupLockPath);
}
/** Test hook: resolves API and detailed reasons from trusted startup evidence. */
export function brokerStartupFailureReasonsForTest(
	startupExitRecord: BrokerStartupExitRecord | undefined,
	marker: BrokerStartupFailureMarker | undefined,
): { reason: string; detailedReason: string } {
	return brokerStartupFailureReasons(startupExitRecord, marker);
}
/** Test hook: verifies typed hop errors survive ensureBroker's spawn-failure mapping. */
export function brokerSpawnFailureErrorForTest(spawnError: Error): Error {
	return brokerSpawnFailureError(spawnError);
}
/** Test hook: preserves and reaps a verified broker reply captured at the hop deadline. */
export function brokerHopTimeoutResultForTest(
	hop: ChildProcess,
	stdout: string,
	stderr: string,
	timeoutMs: number,
	launcherTerminated: boolean,
): Promise<BrokerLaunchResult> {
	return brokerHopTimeoutResult(hop, stdout, stderr, timeoutMs, launcherTerminated);
}
/** Test hook: preserves and reaps a verified POSIX trampoline reply at its deadline. */
export function brokerTrampolineTimeoutResultForTest(
	trampoline: ChildProcess,
	stdout: string,
	timeoutMs: number,
	trampolineTerminated: boolean,
): Promise<BrokerLaunchResult> {
	return brokerTrampolineTimeoutResult(trampoline, stdout, timeoutMs, trampolineTerminated);
}
/** Test hook: verifies broker exit evidence takes precedence over the launcher's status. */
export function brokerStartupExitStatusForTest(
	childExitCode: number | null,
	childSignal: NodeJS.Signals | null,
	startupExitRecord: Pick<BrokerStartupExitRecord, "exitCode" | "signal"> | undefined,
	startupFailureMarker: Pick<BrokerStartupFailureMarker, "exitCode" | "signal"> | undefined,
): { exitCode: number | null; signal: string | null } {
	return brokerStartupExitStatus(childExitCode, childSignal, startupExitRecord, startupFailureMarker);
}
