import * as crypto from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { verifyOwnerOnlyPathSecurity as verifyOwnerOnlyPathSecurityFn } from "@gajae-code/natives";
import { sameProjectChildEnv } from "@gajae-code/utils/env";
import { launchProjectDir, tmuxLaunchProjectEnv } from "@gajae-code/utils/env-file";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import { stripProjectSpawnHooks } from "@gajae-code/utils/shell-config";
import { MACOS_MALLOC_ENV_VARS } from "../cli/malloc-env-guard";
import {
	managedDirectoryRoot,
	prepareManagedDirectoryRoot,
	publishManagedFileNoReplace,
	publishManagedFileNoReplaceSync,
} from "../session/internal/managed-session-storage";
import { readLinuxProcStartTime } from "./linux-proc";
import {
	isManagedOwnerBinding,
	isManagedOwnerCommand,
	MANAGED_OWNER_COOPERATIVE_SIGNAL,
	type ManagedOwnerBinding,
	type ManagedOwnerSigabrtReceipt,
	type ManagedOwnerSupervisorIndex,
	managedOwnerCommandDigest,
} from "./managed-owner-binding";
import { assertSafePathComponent } from "./session-layout";
import {
	consumeCooperativeOwnerIntent,
	isValidOwnerIntent,
	lifecyclePaths,
	managedOwnerCooperativeCause,
	type OwnerIntent,
	observeOwnerTerminal,
	readOwnerOnlyFileSettled,
	readSecureOwnerJson,
	recordManagedOwnerChildExit,
	type TerminalSignal,
} from "./tmux-owner-isolation";

interface ManagedOwnerSupervisorNativeBindings {
	verifyOwnerOnlyPathSecurity: typeof verifyOwnerOnlyPathSecurityFn;
}

let managedOwnerSupervisorNativeBindingsCache: ManagedOwnerSupervisorNativeBindings | undefined;

function getManagedOwnerSupervisorNativeBindings(): ManagedOwnerSupervisorNativeBindings {
	if (!managedOwnerSupervisorNativeBindingsCache) {
		managedOwnerSupervisorNativeBindingsCache =
			require("@gajae-code/natives") as ManagedOwnerSupervisorNativeBindings;
	}
	return managedOwnerSupervisorNativeBindingsCache;
}

export const MANAGED_OWNER_SUPERVISOR_ARG = "--internal-managed-owner-supervisor";
export const MANAGED_OWNER_CHILD_TOKEN_ENV = "GJC_MANAGED_OWNER_CHILD_TOKEN";
export const MANAGED_OWNER_SESSION_ID_ENV = "GJC_COORDINATOR_SESSION_ID";
export const MANAGED_OWNER_GENERATION_ENV = "GJC_TMUX_OWNER_GENERATION";
export const MANAGED_OWNER_STATE_DIR_ENV = "GJC_TMUX_OWNER_STATE_DIR";
export const MANAGED_OWNER_RUN_ID_ENV = "GJC_MANAGED_OWNER_RUN_ID";
export const MANAGED_OWNER_INCARNATION_ENV = "GJC_MANAGED_OWNER_INCARNATION";
/**
 * The generation baseline the launcher captured before creating the session
 * (`launchBaselineToken`). Off Linux a child of a not yet published generation is
 * admitted only while that baseline is still current.
 */
export const MANAGED_OWNER_LAUNCH_BASELINE_ENV = "GJC_MANAGED_OWNER_LAUNCH_BASELINE";
/**
 * Serialized child argv budget inside a recoverable binding. The binding's other
 * fields stay under 1 KiB, so the whole record fits the 64 KiB owner-only reader.
 */
export const MANAGED_OWNER_RECOVERABLE_COMMAND_MAX_BYTES = 63 * 1024;
/** Suppresses command-derived durable artifacts for Broker-owned opaque spawn children. */
export const MANAGED_OWNER_REDACT_COMMAND_ENV = "GJC_MANAGED_OWNER_REDACT_COMMAND";

let bootstrapSigtermPending = false;
const captureBootstrapSigterm = () => {
	bootstrapSigtermPending = true;
};
if (process.argv.includes(MANAGED_OWNER_SUPERVISOR_ARG)) {
	process.removeAllListeners("SIGTERM");
	process.on("SIGTERM", captureBootstrapSigterm);
}

function requiredEnvironment(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`managed_owner_${name.toLowerCase()}_missing`);
	return value;
}

/**
 * Whether the supervisor accepts a lifecycle state directory exactly as given: absolute,
 * unchanged by the trimming its environment read applies, without NUL, and without a `..` component.
 */
export function managedOwnerStateDirAccepted(stateDir: string): boolean {
	return (
		path.isAbsolute(stateDir) &&
		stateDir.trim() === stateDir &&
		!stateDir.includes("\0") &&
		!stateDir.split(path.sep).includes("..")
	);
}

function lifecycleRoot(): {
	root: string;
	stateDir: string;
	generation: string;
	sessionId: string;
	runId: string;
	incarnation: string;
} {
	const stateDir = requiredEnvironment(MANAGED_OWNER_STATE_DIR_ENV);
	const sessionId = requiredEnvironment(MANAGED_OWNER_SESSION_ID_ENV);
	const generation = requiredEnvironment(MANAGED_OWNER_GENERATION_ENV);
	const runId = requiredEnvironment(MANAGED_OWNER_RUN_ID_ENV);
	const incarnation = requiredEnvironment(MANAGED_OWNER_INCARNATION_ENV);
	for (const [value, label] of [
		[sessionId, "managed owner session id"],
		[generation, "managed owner generation"],
		[runId, "managed owner run id"],
		[incarnation, "managed owner incarnation"],
	] as const)
		assertSafePathComponent(value, label);
	if (!managedOwnerStateDirAccepted(stateDir)) throw new Error("managed_owner_lifecycle_path_unsafe");
	const root = lifecyclePaths(stateDir, sessionId, generation).root;
	if (!root.startsWith(`${path.resolve(stateDir)}${path.sep}`)) throw new Error("managed_owner_lifecycle_path_unsafe");
	return { root, stateDir, generation, sessionId, runId, incarnation };
}

async function managedOwnerProcessProvenance(pid: number): Promise<string | null> {
	if (process.platform === "linux") return await readLinuxProcStartTime(pid);
	return nativeProcessBindings().Process.fromPid(pid)?.incarnation ?? null;
}

async function writeDurableExclusive(file: string, value: object): Promise<void> {
	const root = path.dirname(file);
	const assertSafe = () => {
		if (!getManagedOwnerSupervisorNativeBindings().verifyOwnerOnlyPathSecurity(root, "directory").ok)
			throw new Error("managed_owner_storage_unsafe");
	};
	assertSafe();
	const authority = prepareManagedDirectoryRoot(root);
	const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
	// Launchers check MANAGED_OWNER_RECOVERABLE_COMMAND_MAX_BYTES before creating a
	// session; this is the last fail-closed guard for the owner-only reader limit.
	if (bytes.length > 65536) throw new Error("managed_owner_binding_too_large");
	await publishManagedFileNoReplace(file, bytes, assertSafe, authority);
	const persisted = readOwnerOnlyFileSettled(file, 65536);
	if (!persisted.ok || !persisted.data || !bytes.equals(Buffer.from(persisted.data)))
		throw new Error("managed_owner_durable_reread_failed");
}

/**
 * Supervisor invocation: `<gjc> --internal-managed-owner-supervisor -- <child argv...>`.
 *
 * The child argv travels as ordinary shell-quoted arguments, never re-encoded (JSON
 * escaping would double backslashes and quotes inside tmux's ~16 KiB command limit).
 */
export function managedOwnerSupervisorInvocation(
	supervisorArgv: readonly string[],
	childArgv: readonly string[],
): string[] {
	return [...supervisorArgv, MANAGED_OWNER_SUPERVISOR_ARG, "--", ...childArgv];
}

/** The supervised child's actual termination in the terminal verdict's signal domain. */
function supervisedChildTerminalSignal(signalCode: NodeJS.Signals | null): TerminalSignal {
	if (signalCode === null) return "EXIT";
	return signalCode === "SIGTERM" || signalCode === "SIGHUP" || signalCode === "SIGINT" || signalCode === "SIGKILL"
		? signalCode
		: "UNKNOWN";
}

/** Child argv from the supervisor's CLI arguments (after the program entry). */
export function managedOwnerSupervisorChildArgv(args: readonly string[]): string[] {
	const command = args[0] === MANAGED_OWNER_SUPERVISOR_ARG && args[1] === "--" ? args.slice(2) : null;
	if (!isManagedOwnerCommand(command)) throw new Error("managed_owner_command_invalid");
	return command;
}

/** Runs one exact child and publishes authority only for a directly observed Linux signal 6. */
export async function runManagedOwnerSupervisor(args: readonly string[]): Promise<void> {
	try {
		await superviseManagedOwner(managedOwnerSupervisorChildArgv(args));
	} catch {
		// Spawn errors can contain opaque command bytes.
		throw new Error("managed_owner_supervisor_failed");
	}
}

async function superviseManagedOwner(command: string[]): Promise<void> {
	const { root, stateDir, generation, sessionId, runId, incarnation } = lifecycleRoot();
	let sigtermPending = bootstrapSigtermPending;
	const captureEarlySigterm = () => {
		sigtermPending = true;
	};
	process.removeAllListeners("SIGTERM");
	process.on("SIGTERM", captureEarlySigterm);
	const supervisorStartTime = await managedOwnerProcessProvenance(process.pid);
	if (!supervisorStartTime) throw new Error("managed_owner_supervisor_start_time_unavailable");
	if (!getManagedOwnerSupervisorNativeBindings().verifyOwnerOnlyPathSecurity(root, "directory").ok)
		throw new Error("managed_owner_storage_unsafe");
	const childToken = crypto.randomUUID();
	const redactCommand = process.env[MANAGED_OWNER_REDACT_COMMAND_ENV] === "1";
	const binding: ManagedOwnerBinding = {
		schema_version: 3,
		generation,
		session_id: sessionId,
		run_id: runId,
		endpoint_incarnation: incarnation,
		child_token: childToken,
		...(redactCommand
			? { binding_kind: "opaque" as const }
			: {
					binding_kind: "recoverable" as const,
					command,
					command_sha256: managedOwnerCommandDigest(command),
				}),
		supervisor_pid: process.pid,
		supervisor_start_time: supervisorStartTime,
		created_at: new Date().toISOString(),
	};
	if (!isManagedOwnerBinding(binding)) throw new Error("managed_owner_binding_invalid");
	await writeDurableExclusive(path.join(root, `child-${childToken}.binding.json`), binding);
	if (process.platform === "darwin") {
		const index: ManagedOwnerSupervisorIndex = {
			schema_version: 1,
			generation,
			session_id: sessionId,
			child_token: childToken,
			supervisor_pid: process.pid,
			supervisor_start_time: supervisorStartTime,
		};
		await writeDurableExclusive(lifecyclePaths(stateDir, sessionId, generation).supervisorIndexFile, index);
	}
	const launchDir = launchProjectDir();
	const childEnvironment: NodeJS.ProcessEnv = {
		// The child reads the `.env` files itself. Passed on, the user's values would look exported there.
		// A project's startup hooks, such as `BUN_OPTIONS`, would run code in the child before it starts.
		...stripProjectSpawnHooks(sameProjectChildEnv()),
		// Loading the `.env` files consumed it. Without it, the child would take the values for exported ones.
		...(launchDir ? tmuxLaunchProjectEnv(process.cwd(), launchDir) : {}),
		[MANAGED_OWNER_CHILD_TOKEN_ENV]: childToken,
	};
	delete childEnvironment[MANAGED_OWNER_REDACT_COMMAND_ENV];
	// The pane started this supervisor without the malloc variables, but the
	// environment module re-applies a project `.env` to `process.env`. The child
	// inherits the launcher's re-exec guard, so it would not scrub them itself.
	if (process.platform === "darwin") for (const name of MACOS_MALLOC_ENV_VARS) delete childEnvironment[name];
	const child = Bun.spawn({
		cmd: command,
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
		env: childEnvironment,
	});
	const childStartTime = await managedOwnerProcessProvenance(child.pid);
	if (!childStartTime) throw new Error("managed_owner_child_start_time_unavailable");
	const childProcess = nativeProcessBindings().Process.fromPid(child.pid);
	if (!childProcess) {
		const exitCode = await child.exited;
		if (child.signalCode === "SIGABRT") {
			if (process.platform === "linux" && binding.binding_kind === "recoverable") {
				const receipt: ManagedOwnerSigabrtReceipt = {
					schema_version: 2,
					generation,
					session_id: sessionId,
					run_id: runId,
					endpoint_incarnation: incarnation,
					child_token: childToken,
					command_sha256: binding.command_sha256,
					supervisor_pid: process.pid,
					supervisor_start_time: supervisorStartTime,
					child_pid: child.pid,
					child_start_time: childStartTime,
					signal: "SIGABRT",
					signal_number: 6,
					exit_code: exitCode,
					received_at: new Date().toISOString(),
				};
				await writeDurableExclusive(path.join(root, `sigabrt-${childToken}.receipt.json`), receipt);
			}
			process.exitCode = 134;
			return;
		}
		process.exitCode = exitCode;
		return;
	}
	if (process.platform === "linux" && childProcess.incarnation !== `linux:${childStartTime}`)
		throw new Error("managed_owner_child_incarnation_mismatch");
	let childExited = false;
	let sigtermRelayed = false;
	let relayedIntent: OwnerIntent | null = null;
	let relayedAt: string | null = null;
	// Only the direct parent may use its original spawn handle. External process
	// references still have no identity-bound Darwin signal API.
	const darwinChildRelayable = () =>
		!childExited &&
		!sigtermRelayed &&
		child.exitCode === null &&
		child.signalCode === null &&
		childProcess.pid === child.pid &&
		childProcess.incarnation === childStartTime &&
		childProcess.ppid === process.pid &&
		// Bun reports an exit only after reaping. A child that an unrelated signal
		// already terminated is an unreaped zombie here, and a relay to it would
		// claim a death it did not cause.
		childProcess.status() === "running";
	const relayChild = (candidateIntent: OwnerIntent | null, observedAt: string): boolean => {
		if (childExited || sigtermRelayed) return false;
		try {
			if (process.platform === "darwin") {
				// Intent expiry was checked under the generation lock right before the
				// relay record was published; once that record exists, deliver.
				if (!darwinChildRelayable()) return false;
				sigtermRelayed = true;
				// Only a cooperative intent uses the child's cooperative signal; an OS
				// SIGTERM to the supervisor is forwarded as SIGTERM and never explained.
				// Bun's Subprocess.kill resolves signal names with Linux numbers (SIGUSR2
				// would send Darwin's SIGSYS), so the cooperative signal goes by number.
				child.kill(candidateIntent ? os.constants.signals[MANAGED_OWNER_COOPERATIVE_SIGNAL] : "SIGTERM");
			} else {
				if (!childProcess.signalRoot(15)) return false;
				sigtermRelayed = true;
			}
		} catch {
			// The child exited between intent capture and delivery.
			return false;
		}
		relayedAt = observedAt;
		relayedIntent = candidateIntent;
		return true;
	};
	const pollIntent = () => {
		if (childExited || sigtermRelayed) return;
		try {
			consumeCooperativeOwnerIntent({
				stateDir,
				binding,
				serverKey: process.env.GJC_TMUX_OWNER_SERVER_KEY ?? "",
				childPid: child.pid,
				canRelay: darwinChildRelayable,
				relay: (intent, observedAt) => relayChild(intent, observedAt),
				publishNoReplace: (file, bytes) => publishManagedFileNoReplaceSync(file, bytes, managedDirectoryRoot(root)),
			});
		} catch {
			// Release failures cannot reset the relay latch or authorize a retry.
		}
	};
	const relaySigterm = () => {
		if (process.platform === "darwin") {
			pollIntent();
			// An actual OS signal may stop the owned child, but without validated
			// cooperative authority it must not claim an operator verdict.
			relayChild(null, new Date().toISOString());
			return;
		}
		let intent: OwnerIntent | null = null;
		try {
			const candidate = readSecureOwnerJson(lifecyclePaths(stateDir, sessionId, generation).intentFile);
			if (
				isValidOwnerIntent(candidate) &&
				candidate.session_id === sessionId &&
				candidate.generation === generation &&
				candidate.server_key === process.env.GJC_TMUX_OWNER_SERVER_KEY &&
				Date.parse(candidate.created_at) <= Date.now() &&
				Date.now() < Date.parse(candidate.expires_at)
			)
				intent = candidate;
		} catch {}
		relayChild(intent, new Date().toISOString());
	};
	sigtermPending ||= bootstrapSigtermPending;
	process.removeListener("SIGTERM", captureBootstrapSigterm);
	process.removeListener("SIGTERM", captureEarlySigterm);
	process.on("SIGTERM", relaySigterm);
	if (sigtermPending) relaySigterm();
	// Synchronous, short lock attempts cannot overlap. The timer is never a
	// lifetime owner and is stopped before terminal publication takes the lock.
	const pollTimer = process.platform === "darwin" ? setInterval(pollIntent, 50) : undefined;
	pollTimer?.unref();
	const exitCode = await child.exited;
	childExited = true;
	if (pollTimer) clearInterval(pollTimer);
	process.removeListener("SIGTERM", relaySigterm);
	const terminalIntent = relayedIntent as OwnerIntent | null;
	const terminalObservedAt = relayedAt as string | null;
	if (sigtermRelayed && terminalObservedAt && terminalIntent) {
		// A relay explains the child's end only if the child ended the way SIGTERM
		// ends it: through its own exit or the default SIGTERM action. Any other
		// fatal signal (SIGABRT, SIGSEGV, SIGKILL, ...) is preserved as owner loss.
		// On Darwin the child must also have handled the cooperative signal as its
		// first cause, and its own exit must be a clean one (0, or 143 from its SIGTERM
		// shutdown): a failure code is not explained either. A verdict it published
		// earlier never outranks this reconciliation.
		const relayExplainsExit =
			process.platform === "darwin"
				? (child.signalCode === "SIGTERM" || (child.signalCode === null && (exitCode === 0 || exitCode === 143))) &&
					managedOwnerCooperativeCause(lifecyclePaths(stateDir, sessionId, generation), binding, child.pid)
				: child.signalCode === null || child.signalCode === "SIGTERM";
		try {
			await observeOwnerTerminal({
				schema_version: 1,
				op: "observe_terminal",
				session_id: sessionId,
				owner_generation: generation,
				state_dir: stateDir,
				socket_key: process.env.GJC_TMUX_OWNER_SERVER_KEY ?? "",
				observer: "raw_monitor",
				observed_at: relayExplainsExit ? terminalObservedAt : new Date().toISOString(),
				signal: relayExplainsExit ? "SIGTERM" : supervisedChildTerminalSignal(child.signalCode),
				exit_code: exitCode,
				exit_kind: "supervisor_child_exit",
				reason: "managed_owner_supervisor_exit",
				...(relayExplainsExit ? { operator_dispatch_id: terminalIntent.dispatch_id } : {}),
			});
		} finally {
			// After the verdict exists, so its incident and this reconciliation agree.
			if (process.platform === "darwin")
				try {
					await recordManagedOwnerChildExit(stateDir, {
						schema_version: 1,
						generation,
						session_id: sessionId,
						child_token: childToken,
						child_pid: child.pid,
						intent_id: terminalIntent.intent_id,
						dispatch_id: terminalIntent.dispatch_id,
						signal: child.signalCode,
						exit_code: child.signalCode === null ? exitCode : null,
						explained: relayExplainsExit,
						observed_at: new Date().toISOString(),
					});
				} catch {
					// Without this record a cooperative close fails closed.
				}
		}
	}
	if (child.signalCode === "SIGABRT") {
		if (process.platform === "linux" && binding.binding_kind === "recoverable") {
			const receipt: ManagedOwnerSigabrtReceipt = {
				schema_version: 2,
				generation,
				session_id: sessionId,
				run_id: runId,
				endpoint_incarnation: incarnation,
				child_token: childToken,
				command_sha256: binding.command_sha256,
				supervisor_pid: process.pid,
				supervisor_start_time: supervisorStartTime,
				child_pid: child.pid,
				child_start_time: childStartTime,
				signal: "SIGABRT",
				signal_number: 6,
				exit_code: exitCode,
				received_at: new Date().toISOString(),
			};
			await writeDurableExclusive(path.join(root, `sigabrt-${childToken}.receipt.json`), receipt);
		}
		process.exitCode = 134;
		return;
	}
	process.exitCode = exitCode;
}
