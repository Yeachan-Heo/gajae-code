import * as crypto from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import { userFileEnvValue } from "@gajae-code/utils/env";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import { withoutProjectEnv } from "@gajae-code/utils/shell-config";
import {
	GJC_PSMUX_COMMAND_ENV,
	GJC_PSMUX_DETECTION_ENV,
	GJC_PSMUX_FORCE_DETECT_ENV,
	resolveGjcTmuxBinary,
} from "../../gjc-runtime/psmux-detect";
import { sessionRuntimeDir } from "../../gjc-runtime/session-layout";
import {
	GJC_PSMUX_PROFILE_FORCE_ENV,
	GJC_TMUX_COMMAND_ENV,
	GJC_TMUX_MOUSE_ENV,
	GJC_TMUX_PROFILE_ENV,
	tmuxSocketPath,
} from "../../gjc-runtime/tmux-common";
import { resolveGjcTmuxProviderContext } from "../../gjc-runtime/tmux-provider-context";
import {
	createManagedGjcTmuxSession,
	findManagedGjcTmuxLaunchProofBySessionId,
	forceCloseManagedGjcTmuxSession,
	type ManagedTmuxLaunchProof,
	verifyManagedGjcTmuxSession,
} from "../../gjc-runtime/tmux-sessions";
import { observeProcessIncarnation, processIncarnation } from "./process-incarnation";
import type {
	SpawnLaunchLocator,
	SpawnLaunchRecovery,
	SpawnSubstrateLaunchSpec,
	SpawnSubstrateProof,
	SpawnSubstrateProvider,
} from "./spawn-authority";
import { isPositiveInteger, isSpawnSubstrateProof, isTimestamp } from "./spawn-authority";

export type SpawnMultiplexerSelection = "none" | "tmux" | "proof_failed";

export interface SpawnHeadlessProcess {
	pid: number;
	terminate(): void;
}

/** The retained native reference, not a numeric-PID discovery shortcut. */
export interface SpawnLifecycleProcess {
	readonly pid: number;
	readonly incarnation: string;
	readonly ppid: number | null;
	status(): string;
	children(): SpawnLifecycleProcess[];
}

export interface SpawnSubstrateProviderDependencies {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	/** @internal Test seam for deterministic provider selection. */
	selectMultiplexer?: () => SpawnMultiplexerSelection;
	/** @internal Test seam for the managed multiplexer command layer. */
	launchManaged?: (
		spec: SpawnSubstrateLaunchSpec,
		env: NodeJS.ProcessEnv,
		platform: NodeJS.Platform,
	) => ManagedTmuxLaunchProof;
	verifyManaged?: (proof: ManagedTmuxLaunchProof, env: NodeJS.ProcessEnv) => "verified" | "mismatch" | "gone";
	closeManaged?: (proof: ManagedTmuxLaunchProof, env: NodeJS.ProcessEnv) => Promise<void>;
	processIncarnation?: (pid: number) => string | undefined;
	/** @internal Test seam for the `TMUX` value that tmux gave a pane's process. */
	paneTmux?: (pid: number) => readonly string[];
	/** @internal Bounded lifecycle-owner observation seams. */
	openLifecycleProcess?: (pid: number) => SpawnLifecycleProcess | null;
	now?: () => number;
	startHeadless?: (spec: SpawnSubstrateLaunchSpec, env: NodeJS.ProcessEnv) => SpawnHeadlessProcess;
	signalHeadless?: (
		pid: number,
		incarnation: string,
		platform: NodeJS.Platform,
		signal: "SIGTERM" | "SIGKILL",
	) => boolean;
	isProcessGone?: (pid: number) => boolean;
	/** @internal Test seam for bounded close polling. */
	sleep?: (milliseconds: number) => Promise<void>;
	/** @internal Test seam for non-secret inherited-environment launch diagnostics. */
	onInheritedEnvironmentDrop?: (names: readonly string[]) => void;
	/** Durable broker-owned root for crash-recovery launch markers and proofs. */
	launchStateRoot?: string;
}

type HeadlessState = {
	version: 1;
	pid: number;
	processIncarnation: string;
	providerIdentity: string;
	childSessionId: string;
	createdAt: number;
};

const MAX_SUBSTRATE_DIAGNOSTIC_LENGTH = 512;

const HEADLESS_STATE_KEYS = new Set([
	"version",
	"pid",
	"processIncarnation",
	"providerIdentity",
	"childSessionId",
	"createdAt",
]);

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADLESS_CLOSE_GRACE_MS = 2_000;
const HEADLESS_CLOSE_POLL_MS = 50;
const PANE_TMUX_TIMEOUT_MS = 2_000;
const MAX_PANE_TMUX_VALUES = 64;

export const DARWIN_SPAWN_SUBSTRATE_REQUIREMENT =
	"Spawned child sessions on macOS require tmux. Install tmux or configure GJC_TMUX_COMMAND.";

export type SpawnSubstrateAvailability = { ok: true } | { ok: false; code: "substrate_unavailable"; message: string };

function messageFor(code: "substrate_unavailable" | "substrate_proof_failed"): string {
	return code === "substrate_unavailable"
		? "No safe spawn substrate is available."
		: "The selected spawn substrate could not be proven exactly.";
}

function launchFailureMessage(selected: "tmux" | "headless", error: unknown): string {
	const detail = error instanceof Error ? error.message : String(error);
	const bounded = detail
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.trim()
		.slice(0, MAX_SUBSTRATE_DIAGNOSTIC_LENGTH);
	return `${selected} substrate launch failed${bounded ? `: ${bounded}` : ""}`;
}

function cleanupFailureMessage(selected: "tmux", error: unknown): string {
	const detail = error instanceof Error ? error.message : String(error);
	const bounded = detail
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.trim()
		.slice(0, MAX_SUBSTRATE_DIAGNOSTIC_LENGTH);
	return `${selected} substrate cleanup failed${bounded ? `: ${bounded}` : ""}`;
}

function cleanupUncertaintyMessage(selected: "tmux"): string {
	return `${selected} substrate cleanup could not be verified`;
}

function cleanupWasVerifiedAfterManagedLaunchFailure(error: unknown): boolean {
	if (error instanceof AggregateError) return false;
	const detail = error instanceof Error ? error.message : String(error);
	// The owner-isolation layer reports a failed tmux allocation before a
	// managed session exists. That is the only managed launch failure that is
	// safe to replace with the exact headless substrate. Every other thrown
	// error may follow a partial create/proof path and therefore needs explicit
	// cleanup evidence instead of optimistic fallback.
	return detail.includes("planned_spawn_failed") && !detail.includes("cleanup_uncertain");
}

function hasOnlyKeys(value: Record<string, unknown>, keys: Set<string>): boolean {
	return Object.keys(value).every(key => keys.has(key));
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 4096;
}

/** An environment VALUE may be empty but is still length-bounded. */
function isBoundedString(value: unknown): value is string {
	return typeof value === "string" && value.length <= 4096;
}

function validLaunchSpec(spec: SpawnSubstrateLaunchSpec, platform: NodeJS.Platform): boolean {
	const pathModule = platform === "win32" ? path.win32 : path;
	return (
		isNonEmptyString(spec.childSessionId) &&
		!spec.childSessionId.includes("\0") &&
		isNonEmptyString(spec.cwd) &&
		!spec.cwd.includes("\0") &&
		pathModule.isAbsolute(spec.cwd) &&
		Array.isArray(spec.argv) &&
		spec.argv.length > 0 &&
		spec.argv.every(value => isNonEmptyString(value) && !value.includes("\0")) &&
		(spec.env === undefined ||
			Object.entries(spec.env).every(
				([name, value]) => ENVIRONMENT_NAME.test(name) && isBoundedString(value) && !value.includes("\0"),
			))
	);
}

function filterInheritedEnvironment(
	environment: NodeJS.ProcessEnv | Readonly<Record<string, string>>,
	platform: NodeJS.Platform,
): {
	environment: Record<string, string>;
	dropped: string[];
} {
	const filtered: Record<string, string> = {};
	const dropped: string[] = [];
	for (const [name, value] of Object.entries(environment).sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	)) {
		const allowedName = ENVIRONMENT_NAME.test(name) || (platform === "win32" && name === "ProgramFiles(x86)");
		if (allowedName && isBoundedString(value) && !value.includes("\0")) filtered[name] = value;
		else dropped.push(name);
	}
	return { environment: filtered, dropped };
}

/** Settings of the multiplexer command itself, which choose the program, the server and the profile. */
const MULTIPLEXER_SETTINGS = [
	GJC_TMUX_COMMAND_ENV,
	GJC_TMUX_PROFILE_ENV,
	GJC_TMUX_MOUSE_ENV,
	GJC_PSMUX_COMMAND_ENV,
	GJC_PSMUX_DETECTION_ENV,
	GJC_PSMUX_FORCE_DETECT_ENV,
	GJC_PSMUX_PROFILE_FORCE_ENV,
	"TMUX_TMPDIR",
] as const;

/** The multiplexer settings in `environment`, for a launch that must reach the server later commands look on. */
function multiplexerSettings(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const settings: NodeJS.ProcessEnv = {};
	for (const name of MULTIPLEXER_SETTINGS) {
		const value = environment[name];
		if (value !== undefined) settings[name] = value;
	}
	return settings;
}

/**
 * This process's environment without the `.env` of the project it was started in. The multiplexer
 * settings of the user's own files stay, also where the project sets the same ones.
 */
function brokerEnvironment(): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = withoutProjectEnv(process.env);
	for (const name of MULTIPLEXER_SETTINGS) {
		const own = environment[name] === undefined ? userFileEnvValue(name) : undefined;
		if (own !== undefined) environment[name] = own;
	}
	return environment;
}

/**
 * `TMUX` as tmux sets it for a pane (socket path, server PID, session number), from
 * `/proc/<pid>/environ` on Linux or the output of `ps -E` on macOS. `ps` separates the variables
 * with spaces, which the path can contain too, so there this is every value that it can be.
 * @internal Exported for tests.
 */
export function parsePaneTmux(environment: string, platform: "linux" | "darwin"): string[] {
	if (platform === "linux") return environment.match(/(?<=(?:^|\0)TMUX=)\/[^\0]*,\d+,\d+(?=\0|$)/g) ?? [];
	const values: string[] = [];
	for (const { index } of environment.matchAll(/(?<=(?:^| )TMUX=)\//g)) {
		const rest = environment.slice(index);
		for (const end of rest.matchAll(/,\d+,\d+(?= |$)/g)) {
			if (values.length === MAX_PANE_TMUX_VALUES) return values;
			values.push(rest.slice(0, end.index + end[0].length));
		}
	}
	return values;
}

/** Whether the path in this value of `TMUX` is a socket of this user. The others need no tmux call to rule out. */
function namesOwnSocket(tmux: string): boolean {
	try {
		const stats = statSync(tmuxSocketPath({ TMUX: tmux }) ?? "");
		return stats.isSocket() && stats.uid === process.getuid?.();
	} catch {
		return false;
	}
}

/** What `TMUX` can be in the environment `pid` was started with, which names the server its pane is in. */
function readPaneTmux(pid: number, platform: NodeJS.Platform): string[] {
	try {
		if (platform === "linux") return parsePaneTmux(readFileSync(`/proc/${pid}/environ`, "utf8"), platform);
		if (platform !== "darwin") return [];
		const result = Bun.spawnSync(["/bin/ps", "-E", "-ww", "-o", "command=", "-p", String(pid)], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: PANE_TMUX_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});
		return parsePaneTmux(result.stdout.toString().trimEnd(), platform).filter(namesOwnSocket);
	} catch {
		return [];
	}
}

function isHeadlessState(value: unknown): value is HeadlessState {
	return (
		typeof value === "object" &&
		value !== null &&
		hasOnlyKeys(value as Record<string, unknown>, HEADLESS_STATE_KEYS) &&
		(value as { version?: unknown }).version === 1 &&
		isPositiveInteger((value as { pid?: unknown }).pid) &&
		isNonEmptyString((value as { processIncarnation?: unknown }).processIncarnation) &&
		isNonEmptyString((value as { providerIdentity?: unknown }).providerIdentity) &&
		isNonEmptyString((value as { childSessionId?: unknown }).childSessionId) &&
		isTimestamp((value as { createdAt?: unknown }).createdAt)
	);
}

const PENDING_LAUNCH_FILE = "pending.json";
const DISPATCH_LAUNCH_FILE = "dispatched.json";
const LAUNCH_PROOF_FILE = "proof.json";

function launchRecoveryDirectory(stateRoot: string, childSessionId: string): string {
	const digest = crypto.createHash("sha256").update(childSessionId, "utf8").digest("hex");
	return path.join(stateRoot, "sdk", "spawn-launches", digest);
}

function headlessStateDirectory(locator: SpawnLaunchLocator): string {
	return path.join(sessionRuntimeDir(locator.cwd, locator.childSessionId), "spawn-substrates");
}

function stateFileFor(spec: SpawnSubstrateLaunchSpec, providerIdentity: string): string {
	return path.join(headlessStateDirectory(spec), `${providerIdentity}.json`);
}

async function writeDurableExclusiveFile(file: string, contents: string, platform: NodeJS.Platform): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const handle = await fs.open(file, "wx", 0o600);
	try {
		await handle.writeFile(contents);
		await handle.sync();
	} finally {
		await handle.close();
	}
	// Windows cannot flush a directory handle opened read-only, the same limit the
	// lifecycle store observes. There the proof file itself is still flushed and
	// exclusively created; only the directory-entry durability barrier is POSIX-only.
	if (platform === "win32") return;
	const directory = await fs.open(path.dirname(file), "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

async function writeHeadlessState(file: string, value: HeadlessState, platform: NodeJS.Platform): Promise<void> {
	await writeDurableExclusiveFile(file, `${JSON.stringify(value)}\n`, platform);
}

async function writePendingLaunch(
	stateRoot: string,
	locator: SpawnLaunchLocator,
	platform: NodeJS.Platform,
): Promise<string> {
	const file = path.join(launchRecoveryDirectory(stateRoot, locator.childSessionId), PENDING_LAUNCH_FILE);
	await writeDurableExclusiveFile(
		file,
		`${JSON.stringify({ version: 2, phase: "pre_dispatch", childSessionId: locator.childSessionId })}\n`,
		platform,
	);
	return file;
}

async function writeDispatchLaunchMarker(
	stateRoot: string,
	locator: SpawnLaunchLocator,
	platform: NodeJS.Platform,
): Promise<void> {
	await writeDurableExclusiveFile(
		path.join(launchRecoveryDirectory(stateRoot, locator.childSessionId), DISPATCH_LAUNCH_FILE),
		`${JSON.stringify({ version: 1, childSessionId: locator.childSessionId })}\n`,
		platform,
	);
}

function isPreDispatchLaunchMarker(value: unknown, childSessionId: string): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const marker = value as Record<string, unknown>;
	return (
		Object.keys(marker).every(key => key === "version" || key === "phase" || key === "childSessionId") &&
		marker.version === 2 &&
		marker.phase === "pre_dispatch" &&
		marker.childSessionId === childSessionId
	);
}

async function writeLaunchProof(
	stateRoot: string,
	locator: SpawnLaunchLocator,
	proof: SpawnSubstrateProof,
	platform: NodeJS.Platform,
): Promise<void> {
	await writeDurableExclusiveFile(
		path.join(launchRecoveryDirectory(stateRoot, locator.childSessionId), LAUNCH_PROOF_FILE),
		`${JSON.stringify(proof)}\n`,
		platform,
	);
}

async function clearPendingLaunch(file: string): Promise<void> {
	await fs.rm(file, { force: true }).catch(() => undefined);
}

function proofMatchesLaunchChild(proof: SpawnSubstrateProof, childSessionId: string): boolean {
	return proof.substrateKind === "headless"
		? proof.stateFileProof?.childSessionId === childSessionId
		: proof.stateFileProof?.sessionId === childSessionId;
}

function proofChildSessionId(proof: SpawnSubstrateProof): string | undefined {
	const value =
		proof.substrateKind === "headless" ? proof.stateFileProof?.childSessionId : proof.stateFileProof?.sessionId;
	return typeof value === "string" ? value : undefined;
}

async function clearLaunchRecoveryForProof(stateRoot: string | undefined, proof: SpawnSubstrateProof): Promise<void> {
	if (stateRoot === undefined) return;
	const childSessionId = proofChildSessionId(proof);
	if (!childSessionId) return;
	await fs
		.rm(launchRecoveryDirectory(stateRoot, childSessionId), { recursive: true, force: true })
		.catch(() => undefined);
}

type HeadlessIdentity = {
	pid: number;
	processIncarnation: string;
	providerIdentity: string;
	childSessionId: string;
};

const LIFECYCLE_READY_SUFFIX = ".lifecycle.ready.json";
const LIFECYCLE_COMMITTED_SUFFIX = ".lifecycle.committed";
const LIFECYCLE_FAILURE_INFIX = ".lifecycle.failure.";

function lifecycleProviderIdentity(pid: number, incarnation: string): string {
	return `lifecycle:${pid}:${incarnation}`;
}

function readLifecycleMarkerIdentity(parsed: unknown, file: string): HeadlessIdentity | null {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	const basename = path.basename(file);
	let childSessionId: string;
	let expectedMarker: string | undefined;
	if (basename.endsWith(LIFECYCLE_READY_SUFFIX)) {
		childSessionId = basename.slice(0, -LIFECYCLE_READY_SUFFIX.length);
		if (!childSessionId || Object.keys(record).length !== 3) return null;
		if (!["pid", "incarnation", "effectMarker"].every(key => Object.hasOwn(record, key))) return null;
	} else if (basename.endsWith(LIFECYCLE_COMMITTED_SUFFIX)) {
		childSessionId = basename.slice(0, -LIFECYCLE_COMMITTED_SUFFIX.length);
		if (!childSessionId || Object.keys(record).length !== 3) return null;
		if (!["pid", "incarnation", "effectMarkerSha256"].every(key => Object.hasOwn(record, key))) return null;
		if (typeof record.effectMarkerSha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.effectMarkerSha256))
			return null;
	} else {
		const markerIndex = basename.indexOf(LIFECYCLE_FAILURE_INFIX);
		if (markerIndex <= 0 || !basename.endsWith(".json")) return null;
		childSessionId = basename.slice(0, markerIndex);
		expectedMarker = basename.slice(markerIndex + LIFECYCLE_FAILURE_INFIX.length, -".json".length);
		if (!childSessionId || !expectedMarker) return null;
		if (Object.keys(record).length > 32) return null;
		if (!["pid", "incarnation", "effectMarker"].every(key => Object.hasOwn(record, key))) return null;
		if (
			typeof record.phase !== "string" ||
			typeof record.reason !== "string" ||
			typeof record.message !== "string" ||
			!record.rollback ||
			typeof record.rollback !== "object" ||
			Array.isArray(record.rollback)
		)
			return null;
		if (record.effectMarker !== expectedMarker) return null;
	}
	const pid = record.pid;
	const incarnation = record.incarnation;
	if (!isPositiveInteger(pid) || !isNonEmptyString(incarnation) || incarnation.length > 480) return null;
	const providerIdentity = lifecycleProviderIdentity(pid, incarnation);
	if (!isNonEmptyString(providerIdentity)) return null;
	return { pid, processIncarnation: incarnation, providerIdentity, childSessionId };
}

async function readHeadlessIdentity(file: string): Promise<HeadlessIdentity | null> {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
		if (isHeadlessState(parsed)) {
			return {
				pid: parsed.pid,
				processIncarnation: parsed.processIncarnation,
				providerIdentity: parsed.providerIdentity,
				childSessionId: parsed.childSessionId,
			};
		}
		return readLifecycleMarkerIdentity(parsed, file);
	} catch {
		return null;
	}
}

async function readLifecycleLaunchProofs(
	locator: SpawnLaunchLocator,
): Promise<{ kind: "found"; proofs: SpawnSubstrateProof[] } | { kind: "uncertain" }> {
	const directory = path.join(path.resolve(locator.cwd), ".gjc", "state", "sdk");
	let names: string[];
	try {
		names = (await fs.readdir(directory)).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "found", proofs: [] };
		return { kind: "uncertain" };
	}
	const byIdentity = new Map<string, SpawnSubstrateProof>();
	const failurePrefix = `${locator.childSessionId}${LIFECYCLE_FAILURE_INFIX}`;
	for (const name of names) {
		const isLifecycleMarker =
			name === `${locator.childSessionId}${LIFECYCLE_READY_SUFFIX}` ||
			name === `${locator.childSessionId}${LIFECYCLE_COMMITTED_SUFFIX}` ||
			(name.startsWith(failurePrefix) && name.endsWith(".json"));
		if (!isLifecycleMarker) continue;
		const stateFile = path.join(directory, name);
		const identity = await readHeadlessIdentity(stateFile);
		if (!identity || identity.childSessionId !== locator.childSessionId) return { kind: "uncertain" };
		if (!byIdentity.has(identity.providerIdentity)) {
			byIdentity.set(identity.providerIdentity, {
				substrateKind: "headless",
				providerIdentity: identity.providerIdentity,
				pid: identity.pid,
				processIncarnation: identity.processIncarnation,
				stateFileProof: { stateFile, childSessionId: locator.childSessionId },
			});
		}
	}
	return { kind: "found", proofs: [...byIdentity.values()] };
}

function commandAvailable(command: string): boolean {
	return Bun.which(command) !== null;
}

/**
 * Platforms where the managed supervisor admits its child and exposes it as the
 * verified direct child, so `resolveLifecycleOwner` can name the real SDK host.
 * Windows managed admission has no owner-only binding reader, so a psmux child
 * could never be admitted or resolved; the Broker selects headless there before
 * any launch instead of a substrate whose owner is always unresolvable.
 */
function managedLifecycleOwnerPlatform(platform: NodeJS.Platform): boolean {
	return platform === "darwin" || platform === "linux";
}

function defaultMultiplexerSelection(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): SpawnMultiplexerSelection {
	try {
		const binary = resolveGjcTmuxBinary({ env, platform });
		if (!commandAvailable(binary.command)) return "none";
		if (binary.isPsmux) return "proof_failed";
		const provider = resolveGjcTmuxProviderContext({ env, platform, binary });
		return provider.kind === "native-tmux" ? "tmux" : "proof_failed";
	} catch {
		return "proof_failed";
	}
}

function spawnSubstrateAvailabilityFor(
	platform: NodeJS.Platform,
	selectMultiplexer: () => SpawnMultiplexerSelection,
	selected?: SpawnMultiplexerSelection,
): SpawnSubstrateAvailability {
	if (platform !== "darwin") return { ok: true };
	let selection = selected;
	if (selection === undefined) {
		try {
			selection = managedLifecycleOwnerPlatform(platform) ? selectMultiplexer() : "none";
		} catch {
			selection = "proof_failed";
		}
	}
	return selection === "tmux"
		? { ok: true }
		: { ok: false, code: "substrate_unavailable", message: DARWIN_SPAWN_SUBSTRATE_REQUIREMENT };
}

/** Whether this host can reach a viable managed substrate for spawned children. */
export function spawnSubstrateAvailability(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = brokerEnvironment(),
): SpawnSubstrateAvailability {
	return spawnSubstrateAvailabilityFor(platform, () => defaultMultiplexerSelection(platform, env));
}

function startHeadless(spec: SpawnSubstrateLaunchSpec, env: NodeJS.ProcessEnv): SpawnHeadlessProcess {
	const child = Bun.spawn({
		cmd: [...spec.argv],
		cwd: spec.cwd,
		env,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	return { pid: child.pid, terminate: () => child.kill() };
}

function defaultIsProcessGone(pid: number): boolean {
	const observation = observeProcessIncarnation(pid);
	if (observation.status === "absent") return true;
	if (observation.status === "present") return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH";
	}
}

export function signalExactHeadless(
	pid: number,
	expectedIncarnation: string,
	platform: NodeJS.Platform,
	signal: "SIGTERM" | "SIGKILL",
): boolean {
	try {
		const reference = nativeProcessBindings().Process.fromPid(pid);
		if (!reference || reference.incarnation !== expectedIncarnation) return false;
		if (platform === "darwin") {
			// Darwin has no atomic identity-bound signal primitive; fail closed
			// rather than racing a raw PID signal after the incarnation check.
			return false;
		}
		const rootProcess = reference as typeof reference & { signalRoot(signal: number): boolean };
		const signalNumber = signal === "SIGTERM" ? os.constants.signals.SIGTERM : os.constants.signals.SIGKILL;
		return signalNumber !== undefined && rootProcess.signalRoot(signalNumber);
	} catch {
		return false;
	}
}

/**
 * Exact close for a legacy Darwin headless child. Base versions could launch
 * headless children on Darwin, while this version refuses every fresh Darwin
 * headless launch, so a verified Darwin headless proof only names upgrade
 * recovery state. The native process reference pins the kernel start-time
 * incarnation and re-validates that exact identity inside the addon right
 * before delivery; never fall back to a raw PID signal here.
 */
function signalLegacyDarwinHeadless(pid: number, expectedIncarnation: string, signal: "SIGTERM" | "SIGKILL"): boolean {
	try {
		const reference = nativeProcessBindings().Process.fromPid(pid);
		if (!reference || reference.incarnation !== expectedIncarnation) return false;
		const signalNumber = signal === "SIGTERM" ? os.constants.signals.SIGTERM : os.constants.signals.SIGKILL;
		if (signalNumber === undefined) return false;
		return reference.killTree(signalNumber) > 0;
	} catch {
		return false;
	}
}

function readStateProof(proof: SpawnSubstrateProof): { stateFile: string; childSessionId: string } | null {
	const stateFile = proof.stateFileProof?.stateFile;
	const childSessionId = proof.stateFileProof?.childSessionId;
	return isNonEmptyString(stateFile) && isNonEmptyString(childSessionId) ? { stateFile, childSessionId } : null;
}

function managedProofFrom(proof: SpawnSubstrateProof): ManagedTmuxLaunchProof | null {
	if (proof.substrateKind !== "tmux" && proof.substrateKind !== "psmux") return null;
	const stateProof = proof.stateFileProof;
	const name = stateProof?.sessionName;
	const sessionId = stateProof?.sessionId;
	const sessionStateFile = stateProof?.sessionStateFile;
	const ownerGeneration = stateProof?.ownerGeneration;
	const serverPid = stateProof?.serverPid;
	const serverStartTime = stateProof?.serverStartTime;
	const psmuxIncarnation = stateProof?.psmuxIncarnation;
	const validatedPsmuxIncarnation = isNonEmptyString(psmuxIncarnation) ? psmuxIncarnation : undefined;
	if (
		!isNonEmptyString(proof.nativeSessionId) ||
		!isPositiveInteger(proof.pid) ||
		!isNonEmptyString(name) ||
		!isNonEmptyString(sessionId) ||
		!isNonEmptyString(sessionStateFile) ||
		!isNonEmptyString(ownerGeneration) ||
		!isPositiveInteger(serverPid) ||
		!isNonEmptyString(serverStartTime) ||
		(proof.substrateKind === "psmux" && validatedPsmuxIncarnation === undefined) ||
		(proof.substrateKind === "tmux" && psmuxIncarnation !== undefined)
	)
		return null;
	return {
		name,
		nativeSessionId: proof.nativeSessionId,
		serverPid,
		serverStartTime,
		ownerGeneration,
		sessionId,
		sessionStateFile,
		pid: proof.pid,
		providerIdentity: proof.providerIdentity,
		...(validatedPsmuxIncarnation === undefined ? {} : { psmuxIncarnation: validatedPsmuxIncarnation }),
	};
}

function headlessProofMatches(proof: SpawnSubstrateProof, state: HeadlessIdentity): boolean {
	const stateProof = readStateProof(proof);
	return (
		proof.substrateKind === "headless" &&
		isPositiveInteger(proof.pid) &&
		isNonEmptyString(proof.processIncarnation) &&
		stateProof !== null &&
		proof.pid === state.pid &&
		proof.processIncarnation === state.processIncarnation &&
		proof.providerIdentity === state.providerIdentity &&
		stateProof.childSessionId === state.childSessionId
	);
}

async function waitForHeadlessExit(
	proof: SpawnSubstrateProof,
	verify: (proof: SpawnSubstrateProof) => Promise<"verified" | "mismatch" | "gone">,
	sleep: (milliseconds: number) => Promise<void>,
): Promise<"verified" | "mismatch" | "gone"> {
	let verdict = await verify(proof);
	if (verdict !== "verified") return verdict;
	const polls = Math.ceil(HEADLESS_CLOSE_GRACE_MS / HEADLESS_CLOSE_POLL_MS);
	for (let attempt = 0; attempt < polls; attempt++) {
		await sleep(HEADLESS_CLOSE_POLL_MS);
		verdict = await verify(proof);
		if (verdict !== "verified") return verdict;
	}
	return verdict;
}

function managedStateProof(proof: ManagedTmuxLaunchProof): Readonly<Record<string, string | number>> {
	return {
		sessionName: proof.name,
		sessionId: proof.sessionId,
		sessionStateFile: proof.sessionStateFile,
		ownerGeneration: proof.ownerGeneration,
		serverPid: proof.serverPid,
		serverStartTime: proof.serverStartTime,
		...(proof.psmuxIncarnation === undefined ? {} : { psmuxIncarnation: proof.psmuxIncarnation }),
	};
}

/**
 * Provides the Broker's only substrate authority. Every close and replay starts
 * from its durable opaque proof; no PID/name-only operation is exposed.
 */
export function createSpawnSubstrateProvider(
	dependencies: SpawnSubstrateProviderDependencies = {},
): SpawnSubstrateProvider {
	const platform = dependencies.platform ?? process.platform;
	const env = dependencies.env ?? brokerEnvironment();
	const launchStateRoot = dependencies.launchStateRoot;
	const selectMultiplexer = dependencies.selectMultiplexer ?? (() => defaultMultiplexerSelection(platform, env));
	const launchManaged =
		dependencies.launchManaged ??
		((spec, launchEnv, launchPlatform) => createManagedGjcTmuxSession(spec, launchEnv, { platform: launchPlatform }));
	const verifyManaged = dependencies.verifyManaged ?? verifyManagedGjcTmuxSession;
	const closeManaged =
		dependencies.closeManaged ??
		(async (proof, closeEnv) => {
			await forceCloseManagedGjcTmuxSession(proof, closeEnv);
		});
	const readIncarnation = dependencies.processIncarnation ?? processIncarnation;
	const paneTmux = dependencies.paneTmux ?? (pid => readPaneTmux(pid, platform));
	const launchHeadless = dependencies.startHeadless ?? startHeadless;
	const signalHeadless =
		dependencies.signalHeadless ??
		((pid, incarnation, signalPlatform, signal) =>
			signalExactHeadless(pid, incarnation, signalPlatform, signal) ||
			(signalPlatform === "darwin" && signalLegacyDarwinHeadless(pid, incarnation, signal)));
	const isGone = dependencies.isProcessGone ?? defaultIsProcessGone;
	const sleep = dependencies.sleep ?? (milliseconds => Bun.sleep(milliseconds));
	const now = dependencies.now ?? Date.now;
	const openProcess = dependencies.openLifecycleProcess ?? (pid => nativeProcessBindings().Process.fromPid(pid));
	/**
	 * Verifies a managed session, with the environment that reaches its server. An earlier broker
	 * can have started it with other tmux settings, so one not found under this broker's settings
	 * is looked up on the server that its own live process names.
	 */
	const findManaged = (managed: ManagedTmuxLaunchProof, proof: SpawnSubstrateProof) => {
		const verdict = verifyManaged(managed, env);
		const { pid, processIncarnation: expected } = proof;
		const live = () => pid !== undefined && expected !== undefined && readIncarnation(pid) === expected;
		if (verdict === "verified" || !live()) return { verdict, env };
		for (const tmux of proof.substrateKind === "tmux" && pid !== undefined ? paneTmux(pid) : []) {
			const paneEnv: NodeJS.ProcessEnv = { ...env, TMUX: tmux };
			if (live() && verifyManaged(managed, paneEnv) === "verified")
				return { verdict: "verified" as const, env: paneEnv };
		}
		// Its process still runs, so the session has not ended, whatever server was asked.
		return { verdict: "mismatch" as const, env };
	};
	const completeLaunch = async (
		spec: SpawnSubstrateLaunchSpec,
		proof: SpawnSubstrateProof,
	): Promise<{ ok: true; proof: SpawnSubstrateProof }> => {
		if (launchStateRoot !== undefined) {
			try {
				await writeLaunchProof(launchStateRoot, spec, proof, platform);
				const recoveryDirectory = launchRecoveryDirectory(launchStateRoot, spec.childSessionId);
				await clearPendingLaunch(path.join(recoveryDirectory, PENDING_LAUNCH_FILE));
				await clearPendingLaunch(path.join(recoveryDirectory, DISPATCH_LAUNCH_FILE));
			} catch {
				// Keep the pending launch marker so recovery remains conservative.
			}
		}
		return { ok: true as const, proof };
	};
	const clearPendingHeadlessLaunch = async (spec: SpawnSubstrateLaunchSpec): Promise<void> => {
		if (launchStateRoot === undefined) return;
		const recoveryDirectory = launchRecoveryDirectory(launchStateRoot, spec.childSessionId);
		await clearPendingLaunch(path.join(recoveryDirectory, PENDING_LAUNCH_FILE));
		await clearPendingLaunch(path.join(recoveryDirectory, DISPATCH_LAUNCH_FILE));
		await fs.rmdir(recoveryDirectory).catch(() => undefined);
	};
	const launchHeadlessSubstrate = async (spec: SpawnSubstrateLaunchSpec, launchEnv: NodeJS.ProcessEnv) => {
		// A Darwin headless child has no atomic identity-bound signal, so an unreachable
		// or termination-resistant child cannot be force-closed. Spawn admission is
		// gated on a viable managed substrate before reaching this point; keep the
		// pre-dispatch refusal as a defense in depth.
		if (platform === "darwin") {
			await clearPendingHeadlessLaunch(spec);
			return {
				ok: false as const,
				code: "substrate_unavailable" as const,
				message: messageFor("substrate_unavailable"),
			};
		}
		let child: SpawnHeadlessProcess;
		try {
			child = launchHeadless(spec, launchEnv);
		} catch {
			await clearPendingHeadlessLaunch(spec);
			return {
				ok: false as const,
				code: "substrate_unavailable" as const,
				message: messageFor("substrate_unavailable"),
			};
		}
		const incarnation = readIncarnation(child.pid);
		if (!incarnation) {
			child.terminate();
			return {
				ok: false as const,
				code: "substrate_proof_failed" as const,
				message: messageFor("substrate_proof_failed"),
				cleanupUnproven: true,
			};
		}
		const providerIdentity = crypto.randomUUID();
		const state: HeadlessState = {
			version: 1,
			pid: child.pid,
			processIncarnation: incarnation,
			providerIdentity,
			childSessionId: spec.childSessionId,
			createdAt: Date.now(),
		};
		const stateFile = stateFileFor(spec, providerIdentity);
		try {
			await writeHeadlessState(stateFile, state, platform);
		} catch {
			child.terminate();
			return {
				ok: false as const,
				code: "substrate_proof_failed" as const,
				message: messageFor("substrate_proof_failed"),
				cleanupUnproven: true,
			};
		}
		return await completeLaunch(spec, {
			substrateKind: "headless" as const,
			providerIdentity,
			pid: child.pid,
			processIncarnation: incarnation,
			stateFileProof: { stateFile, childSessionId: spec.childSessionId },
		});
	};

	const provider: SpawnSubstrateProvider = {
		availability: () => spawnSubstrateAvailabilityFor(platform, selectMultiplexer),
		async launch(spec) {
			if (!validLaunchSpec(spec, platform))
				return { ok: false, code: "substrate_proof_failed", message: messageFor("substrate_proof_failed") };
			const inherited = filterInheritedEnvironment(spec.inheritedEnv ?? env, platform);
			if (inherited.dropped.length > 0) {
				if (dependencies.onInheritedEnvironmentDrop) dependencies.onInheritedEnvironmentDrop(inherited.dropped);
				else
					logger.warn("sdk broker dropped unsupported inherited child environment entries", {
						names: inherited.dropped,
					});
			}
			const launchEnv: Record<string, string> = { ...inherited.environment, ...(spec.env ?? {}) };
			const selected = managedLifecycleOwnerPlatform(platform) ? selectMultiplexer() : "none";
			if (selected === "proof_failed")
				return { ok: false, code: "substrate_proof_failed", message: messageFor("substrate_proof_failed") };
			const availability = spawnSubstrateAvailabilityFor(platform, selectMultiplexer, selected);
			if (!availability.ok) return availability;
			if (launchStateRoot !== undefined) {
				try {
					await writePendingLaunch(launchStateRoot, spec, platform);
				} catch {
					return { ok: false, code: "substrate_unavailable", message: messageFor("substrate_unavailable") };
				}
			}
			if (launchStateRoot !== undefined) {
				try {
					await writeDispatchLaunchMarker(launchStateRoot, spec, platform);
				} catch {
					await clearPendingHeadlessLaunch(spec);
					return { ok: false, code: "substrate_unavailable", message: messageFor("substrate_unavailable") };
				}
			}
			if (selected === "tmux") {
				// The session reads the user's own `.env` files itself, so it does not inherit them. The
				// multiplexer command does need the settings there, as `verify` and close use them.
				const multiplexerEnv: NodeJS.ProcessEnv = { ...launchEnv, ...multiplexerSettings(env) };
				let managed: ManagedTmuxLaunchProof;
				try {
					// systemd-run --user needs broker bus discovery even when a hosted
					// child has a restricted inheritedEnv. Keep headless launches unchanged.
					if (platform === "linux") {
						for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const) {
							const value = env[name];
							if (isBoundedString(value) && !value.includes("\0")) multiplexerEnv[name] ??= value;
						}
					}
					// The managed tmux pane starts with `env -i`; its child needs the same
					// filtered inherited values as a headless launch, with child-specific values winning.
					managed = launchManaged({ ...spec, env: launchEnv }, multiplexerEnv, platform);
				} catch (error) {
					const failure = launchFailureMessage(selected, error);
					if (!cleanupWasVerifiedAfterManagedLaunchFailure(error))
						return {
							ok: false,
							code: "substrate_proof_failed",
							message: `${failure}; ${
								error instanceof AggregateError
									? cleanupFailureMessage(selected, error)
									: cleanupUncertaintyMessage(selected)
							}`,
							cleanupUnproven: true,
						};
					try {
						const fallback = await launchHeadlessSubstrate(spec, launchEnv);
						if (fallback.ok) return fallback;
						return {
							ok: false,
							code: fallback.code,
							message: `${failure}; headless substrate failed: ${fallback.message}`,
							...(fallback.cleanupUnproven ? { cleanupUnproven: true } : {}),
						};
					} catch (fallbackError) {
						return {
							ok: false,
							code: "substrate_unavailable",
							message: `${failure}; headless substrate failed: ${launchFailureMessage("headless", fallbackError)}`,
						};
					}
				}
				const incarnation = readIncarnation(managed.pid);
				if (!incarnation || verifyManaged(managed, multiplexerEnv) !== "verified") {
					let cleanupVerified = false;
					let cleanupError: unknown;
					try {
						await closeManaged(managed, multiplexerEnv);
						cleanupVerified = true;
					} catch (error) {
						cleanupError = error;
					}
					const failure = launchFailureMessage(selected, new Error("exact substrate proof failed"));
					if (!cleanupVerified)
						return {
							ok: false,
							code: "substrate_proof_failed",
							message: `${failure}; ${cleanupFailureMessage(selected, cleanupError)}`,
							cleanupUnproven: true,
						};
					const fallback = await launchHeadlessSubstrate(spec, launchEnv);
					if (fallback.ok) return fallback;
					return {
						ok: false,
						code: fallback.code,
						message: `${failure}; headless substrate failed: ${fallback.message}`,
						...(fallback.cleanupUnproven ? { cleanupUnproven: true } : {}),
					};
				}
				return await completeLaunch(spec, {
					substrateKind: selected,
					providerIdentity: managed.providerIdentity,
					nativeSessionId: managed.nativeSessionId,
					pid: managed.pid,
					processIncarnation: incarnation,
					stateFileProof: managedStateProof(managed),
				});
			}
			return launchHeadlessSubstrate(spec, launchEnv);
		},
		async recoverLaunch(locator): Promise<SpawnLaunchRecovery> {
			try {
				let pending: "none" | "pre_dispatch" | "possibly_dispatched" =
					launchStateRoot === undefined ? "possibly_dispatched" : "none";
				if (launchStateRoot !== undefined) {
					const recoveryDirectory = launchRecoveryDirectory(launchStateRoot, locator.childSessionId);
					let names: string[];
					try {
						names = (await fs.readdir(recoveryDirectory)).sort();
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "uncertain" };
						names = [];
					}
					if (names.includes(LAUNCH_PROOF_FILE)) {
						let parsed: unknown;
						try {
							parsed = JSON.parse(await fs.readFile(path.join(recoveryDirectory, LAUNCH_PROOF_FILE), "utf8"));
						} catch {
							return { kind: "uncertain" };
						}
						if (!isSpawnSubstrateProof(parsed) || !proofMatchesLaunchChild(parsed, locator.childSessionId))
							return { kind: "uncertain" };
						return { kind: "found", proof: parsed };
					}
					const dispatched = names.includes(DISPATCH_LAUNCH_FILE);
					if (names.includes(PENDING_LAUNCH_FILE)) {
						let parsed: unknown;
						try {
							parsed = JSON.parse(await fs.readFile(path.join(recoveryDirectory, PENDING_LAUNCH_FILE), "utf8"));
						} catch {
							return { kind: "uncertain" };
						}
						const preDispatch = isPreDispatchLaunchMarker(parsed, locator.childSessionId);
						if (
							!preDispatch &&
							!(
								parsed &&
								typeof parsed === "object" &&
								!Array.isArray(parsed) &&
								(parsed as { version?: unknown }).version === 1 &&
								(parsed as { childSessionId?: unknown }).childSessionId === locator.childSessionId
							)
						)
							return { kind: "uncertain" };
						pending = dispatched ? "possibly_dispatched" : preDispatch ? "pre_dispatch" : "possibly_dispatched";
					} else if (dispatched) pending = "possibly_dispatched";
				}
				const proofs: SpawnSubstrateProof[] = [];
				const headlessDirectory = headlessStateDirectory(locator);
				let headlessNames: string[];
				try {
					headlessNames = (await fs.readdir(headlessDirectory)).sort();
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "uncertain" };
					headlessNames = [];
				}
				for (const name of headlessNames) {
					if (!name.endsWith(".json")) continue;
					const stateFile = path.join(headlessDirectory, name);
					const state = await readHeadlessIdentity(stateFile);
					if (!state || state.childSessionId !== locator.childSessionId) return { kind: "uncertain" };
					proofs.push({
						substrateKind: "headless",
						providerIdentity: state.providerIdentity,
						pid: state.pid,
						processIncarnation: state.processIncarnation,
						stateFileProof: { stateFile, childSessionId: state.childSessionId },
					});
				}
				if (pending === "possibly_dispatched" && proofs.length === 0) {
					try {
						const managed = findManagedGjcTmuxLaunchProofBySessionId(locator.childSessionId, env);
						if (managed === "ambiguous") return { kind: "uncertain" };
						if (managed) {
							const incarnation = readIncarnation(managed.pid);
							if (!incarnation) return { kind: "uncertain" };
							proofs.push({
								substrateKind: managed.psmuxIncarnation ? "psmux" : "tmux",
								providerIdentity: managed.providerIdentity,
								nativeSessionId: managed.nativeSessionId,
								pid: managed.pid,
								processIncarnation: incarnation,
								stateFileProof: managedStateProof(managed),
							});
						}
					} catch {
						return { kind: "uncertain" };
					}
					if (proofs.length === 0) {
						const lifecycle = await readLifecycleLaunchProofs(locator);
						if (lifecycle.kind === "uncertain") return { kind: "uncertain" };
						proofs.push(...lifecycle.proofs);
					}
				}
				if (proofs.length > 1) return { kind: "uncertain" };
				if (proofs.length === 1) return { kind: "found", proof: proofs[0]! };
				return pending === "possibly_dispatched" ? { kind: "uncertain" } : { kind: "absent" };
			} catch {
				return { kind: "uncertain" };
			}
		},
		async verify(proof) {
			const managed = managedProofFrom(proof);
			if (managed) {
				const { verdict } = findManaged(managed, proof);
				if (verdict !== "verified") return verdict;
				const incarnation = proof.pid === undefined ? undefined : readIncarnation(proof.pid);
				if (!incarnation) return proof.pid !== undefined && isGone(proof.pid) ? "gone" : "mismatch";
				return incarnation === proof.processIncarnation ? "verified" : "mismatch";
			}
			if (proof.substrateKind !== "headless") return "mismatch";
			const stateProof = readStateProof(proof);
			if (!stateProof) return "mismatch";
			const state = await readHeadlessIdentity(stateProof.stateFile);
			if (!state || !headlessProofMatches(proof, state)) return "mismatch";
			const incarnation = proof.pid === undefined ? undefined : readIncarnation(proof.pid);
			if (!incarnation) return proof.pid !== undefined && isGone(proof.pid) ? "gone" : "mismatch";
			return incarnation === proof.processIncarnation ? "verified" : "mismatch";
		},
		async resolveLifecycleOwner(proof, deadlineAt) {
			const expired = () => !Number.isSafeInteger(deadlineAt) || now() >= deadlineAt;
			const failed = { ok: false as const, code: "owner_proof_failed" as const };
			const timeout = { ok: false as const, code: "owner_deadline" as const };
			try {
				if (expired()) return timeout;
				if (
					proof.substrateKind !== "headless" &&
					(proof.substrateKind !== "tmux" || !managedLifecycleOwnerPlatform(platform))
				)
					return { ok: false, code: "owner_unsupported" };
				if (!isPositiveInteger(proof.pid) || !isNonEmptyString(proof.processIncarnation)) return failed;
				const verified = await provider.verify(proof);
				if (expired()) return timeout;
				if (verified !== "verified") return failed;
				const parentPid = proof.pid;
				const parentIncarnation = proof.processIncarnation;
				const parent = openProcess(parentPid);
				if (!parent) return failed;
				const live = (reference: SpawnLifecycleProcess, pid: number, incarnation: string, ppid?: number) => {
					if (reference.pid !== pid || reference.incarnation !== incarnation || reference.status() !== "running")
						return false;
					if (ppid !== undefined && reference.ppid !== ppid) return false;
					const fresh = openProcess(pid);
					return (
						fresh !== null &&
						fresh.pid === pid &&
						fresh.incarnation === incarnation &&
						fresh.status() === "running" &&
						(ppid === undefined || fresh.ppid === ppid) &&
						readIncarnation(pid) === incarnation
					);
				};
				const parentLive = () => live(parent, parentPid, parentIncarnation);
				if (!parentLive()) return failed;
				if (proof.substrateKind === "headless") {
					const reverified = await provider.verify(proof);
					if (expired()) return timeout;
					if (reverified !== "verified" || !parentLive()) return failed;
					if (expired()) return timeout;
					return { ok: true, owner: { pid: proof.pid, incarnation: proof.processIncarnation } };
				}
				for (;;) {
					if (expired()) return timeout;
					if (!parentLive()) return failed;
					const children = parent.children();
					if (children.length > 1) return { ok: false, code: "owner_ambiguous" };
					const child = children[0];
					if (child) {
						const { pid, incarnation } = child;
						if (!isPositiveInteger(pid) || !isNonEmptyString(incarnation) || pid === parent.pid) return failed;
						const childLive = () => live(child, pid, incarnation, parentPid);
						if (!childLive() || !parentLive()) return failed;
						const reverified = await provider.verify(proof);
						if (expired()) return timeout;
						if (reverified !== "verified" || !parentLive() || !childLive()) return failed;
						const currentChildren = parent.children();
						if (currentChildren.length > 1) return { ok: false, code: "owner_ambiguous" };
						if (
							currentChildren.length !== 1 ||
							currentChildren[0]!.pid !== pid ||
							currentChildren[0]!.incarnation !== incarnation ||
							!childLive() ||
							!parentLive()
						)
							return failed;
						if (expired()) return timeout;
						return { ok: true, owner: { pid, incarnation } };
					}
					const reverified = await provider.verify(proof);
					if (expired()) return timeout;
					if (reverified !== "verified" || !parentLive()) return failed;
					await sleep(Math.min(HEADLESS_CLOSE_POLL_MS, Math.max(0, deadlineAt - now())));
				}
			} catch {
				return expired() ? timeout : failed;
			}
		},
		async close(proof) {
			const closed = async () => {
				await clearLaunchRecoveryForProof(launchStateRoot, proof);
				return { ok: true };
			};
			const verification = await provider.verify(proof);
			if (verification !== "verified") {
				if (verification === "gone") await clearLaunchRecoveryForProof(launchStateRoot, proof);
				return { ok: false, code: `substrate_${verification}` };
			}
			const managed = managedProofFrom(proof);
			if (managed) {
				try {
					await closeManaged(managed, findManaged(managed, proof).env);
					return await closed();
				} catch {
					return { ok: false, code: "substrate_close_failed" };
				}
			}
			if (!isPositiveInteger(proof.pid) || !isNonEmptyString(proof.processIncarnation))
				return { ok: false, code: "substrate_mismatch" };
			const pid = proof.pid;
			const closeFailure = (verdict: "verified" | "mismatch" | "gone") => ({
				ok: false,
				code: verdict === "verified" ? "substrate_close_pending" : `substrate_${verdict}`,
			});
			const verifyAfterSignal = async (): Promise<"verified" | "mismatch" | "gone"> => {
				const verdict = await provider.verify(proof);
				if (verdict === "mismatch" && readIncarnation(pid) === undefined && isGone(pid)) return "gone";
				return verdict;
			};
			// Delivery starts shutdown; only a later exact proof of absence completes it.
			if (!signalHeadless(proof.pid, proof.processIncarnation, platform, "SIGTERM")) {
				const afterSignalFailure = await verifyAfterSignal();
				if (afterSignalFailure === "gone") return await closed();
				return closeFailure(afterSignalFailure);
			}
			const afterTerm = await waitForHeadlessExit(proof, verifyAfterSignal, sleep);
			if (afterTerm === "gone") return await closed();
			if (afterTerm !== "verified") return closeFailure(afterTerm);
			if (!signalHeadless(proof.pid, proof.processIncarnation, platform, "SIGKILL")) {
				const afterSignalFailure = await verifyAfterSignal();
				if (afterSignalFailure === "gone") return await closed();
				return closeFailure(afterSignalFailure);
			}
			const afterKill = await waitForHeadlessExit(proof, verifyAfterSignal, sleep);
			return afterKill === "gone" ? await closed() : closeFailure(afterKill);
		},
	};
	return provider;
}
