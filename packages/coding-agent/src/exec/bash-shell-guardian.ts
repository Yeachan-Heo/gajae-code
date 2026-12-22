import { dlopen, FFIType, ptr } from "bun:ffi";
import * as childProcess from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import type { Process as NativeProcess } from "@gajae-code/natives";
import { isCompiledBinary } from "@gajae-code/utils/env";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { WITHHOLD_PROJECT_DOTENV_ARG } from "@gajae-code/utils/withhold-dotenv-arg";
import packageJson from "../../package.json" with { type: "json" };
import { BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG } from "../sdk/broker/launch-environment-provenance";
import { isSdkInternalRuntimeImagePresent, resolveSdkInternalSpawnCommand } from "../sdk/broker/runtime";
import {
	openSessionIdReader,
	type ReleasedProcess,
	selectReleasedPids,
	signalOwnedProcessAlone,
} from "./bash-shell-release";
import { BASH_SHELL_SUPERVISOR_ARG, type BashShellWorkerRequest } from "./bash-shell-worker-protocol";

type NativeProcessBindings = { Process: typeof NativeProcess };
type OwnershipRecord = { pid: number; incarnation: string; darwinUniqueId?: string | null; signature: string };

export function parseOwnershipRecord(line: string): OwnershipRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const record = value as Partial<OwnershipRecord>;
	if (
		!Number.isSafeInteger(record.pid) ||
		(record.pid ?? 0) <= 0 ||
		typeof record.incarnation !== "string" ||
		(record.darwinUniqueId !== undefined &&
			record.darwinUniqueId !== null &&
			(typeof record.darwinUniqueId !== "string" || !/^\d+$/.test(record.darwinUniqueId))) ||
		typeof record.signature !== "string"
	) {
		return undefined;
	}
	return record as OwnershipRecord;
}

export function retainOwnedProcess<T extends Pick<NativeProcess, "pid" | "incarnation">>(
	owned: Map<string, T>,
	processRef: T,
	guardianPid = process.pid,
): boolean {
	if (processRef.pid === guardianPid) return false;
	owned.set(`${processRef.pid}:${processRef.incarnation}`, processRef);
	return true;
}

export function extendOwnedDarwinAncestry<T extends { uniqueId: bigint; parentUniqueId: bigint }>(
	knownUniqueIds: Set<bigint>,
	candidates: ReadonlyMap<number, T>,
): number[] {
	const addedPids: number[] = [];
	let added = true;
	while (added) {
		added = false;
		for (const [pid, identity] of candidates) {
			if (knownUniqueIds.has(identity.uniqueId) || !knownUniqueIds.has(identity.parentUniqueId)) continue;
			knownUniqueIds.add(identity.uniqueId);
			addedPids.push(pid);
			added = true;
		}
	}
	return addedPids;
}

export function authenticateOwnershipRecord(
	line: string,
	ledgerToken: string,
	processBindings?: Pick<typeof NativeProcess, "fromPid" | "observe">,
): { processRef?: NativeProcess; darwinUniqueId?: bigint; pending?: true } | undefined {
	const record = parseOwnershipRecord(line);
	if (!record) return undefined;
	const uniqueId = record.darwinUniqueId ?? "";
	const expected = createHmac("sha256", ledgerToken)
		.update(`${record.pid}:${record.incarnation}:${uniqueId}`)
		.digest();
	let received: Buffer;
	try {
		received = Buffer.from(record.signature, "hex");
	} catch {
		return undefined;
	}
	if (received.byteLength !== expected.byteLength || !timingSafeEqual(received, expected)) return undefined;
	const nativeBindings = processBindings || (require("@gajae-code/natives") as NativeProcessBindings).Process;
	const owned = nativeBindings.fromPid(record.pid);
	const darwinUniqueId = record.darwinUniqueId ? { darwinUniqueId: BigInt(record.darwinUniqueId) } : {};
	if (owned?.incarnation === record.incarnation) return { processRef: owned, ...darwinUniqueId };
	if (!owned) {
		// fromPid() conflates death with an inconclusive lookup, and a live process can deny the
		// authority fromPid needs while observe still reads it. Only a confirmed absence or a
		// different incarnation settles the record; an unknown result, or this same incarnation
		// we cannot hold a reference to, keeps it pending so the caller retries on the next scan.
		const observed = nativeBindings.observe(record.pid);
		if (
			observed.status === "unknown" ||
			(observed.status === "present" && observed.incarnation === record.incarnation)
		)
			return { pending: true, ...darwinUniqueId };
	}
	return darwinUniqueId;
}

/** Scans an inconclusive ledger record may stay pending before tracking fails closed. */
const MAX_PENDING_LEDGER_ATTEMPTS = 50;
/** Bounds on the ownership ledger, which every command the shell runs can append to. */
const MAX_LEDGER_LINE_BYTES = 64 * 1024;
const MAX_LEDGER_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_LEDGER_BYTES = 256 * 1024 * 1024;

function enableLinuxChildSubreaper(): boolean {
	if (process.platform !== "linux") return true;
	try {
		const libc = dlopen("libc.so.6", {
			prctl: {
				args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
				returns: FFIType.i32,
			},
		});
		const enabled = libc.symbols.prctl(36, 1, 0, 0, 0) === 0;
		libc.close();
		return enabled;
	} catch {
		return false;
	}
}

function findDarwinLedgerHolders(device: number, inode: bigint): NativeProcess[] | undefined {
	if (process.platform !== "darwin") return [];
	try {
		const proc = dlopen("/usr/lib/libproc.dylib", {
			proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
			proc_pidfdinfo: {
				args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32],
				returns: FFIType.i32,
			},
			proc_pidinfo: {
				args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
				returns: FFIType.i32,
			},
		});
		const capacity = proc.symbols.proc_listallpids(null, 0);
		if (capacity <= 0) {
			proc.close();
			return undefined;
		}
		const pids = new Int32Array(capacity + 64);
		const count = proc.symbols.proc_listallpids(ptr(pids), pids.byteLength);
		const { Process } = require("@gajae-code/natives") as NativeProcessBindings;
		const matches: NativeProcess[] = [];
		for (let index = 0; index < count; index++) {
			const pid = pids[index]!;
			const fdBytes = proc.symbols.proc_pidinfo(pid, 1, 0, null, 0);
			if (fdBytes <= 0) continue;
			const fds = new Uint8Array(fdBytes);
			const readBytes = proc.symbols.proc_pidinfo(pid, 1, 0, ptr(fds), fds.byteLength);
			const fdView = new DataView(fds.buffer);
			for (let offset = 0; offset + 8 <= readBytes; offset += 8) {
				const fd = fdView.getInt32(offset, true);
				const type = fdView.getUint32(offset + 4, true);
				if (type !== 1) continue; // PROX_FDTYPE_VNODE
				const info = new Uint8Array(256);
				const infoBytes = proc.symbols.proc_pidfdinfo(pid, fd, 1, ptr(info), info.byteLength);
				if (infoBytes < 40) continue;
				const infoView = new DataView(info.buffer);
				if (infoView.getUint32(24, true) !== device || infoView.getBigUint64(32, true) !== inode) continue;
				const processRef = Process.fromPid(pid);
				if (processRef) matches.push(processRef);
				break;
			}
		}
		proc.close();
		return matches;
	} catch {
		return undefined;
	}
}

export type DarwinAncestryTracker = {
	seed(uniqueId: bigint): void;
	track(processRef: NativeProcess, uniqueId?: bigint): boolean;
	trackGuardian(processRef: NativeProcess, uniqueId?: bigint): boolean;
	poll(): boolean;
	/**
	 * Pids currently descended from `rootPid` by unique-id ancestry, including
	 * `rootPid` itself. Reparenting does not break the chain. Returns undefined
	 * when the root or the process table cannot be read.
	 */
	lineage(rootPid: number): Set<number> | undefined;
	close(): void;
};

export type DarwinIdentity = { uniqueId: bigint; parentUniqueId: bigint };

/** Test seams for the Darwin tracker; production uses libproc and the natives binding. */
export type DarwinAncestryTrackerDeps = {
	uniqueIdentity?: (pid: number) => DarwinIdentity | undefined;
	fromPid?: (pid: number) => NativeProcess | null | undefined;
	observe?: (pid: number) => { status: "present" | "absent" | "unknown"; incarnation?: string };
};

export function createDarwinAncestryTracker(
	owned: Map<string, NativeProcess>,
	deps: DarwinAncestryTrackerDeps = {},
): DarwinAncestryTracker | undefined {
	if (process.platform !== "darwin") return undefined;
	try {
		const proc = dlopen("/usr/lib/libproc.dylib", {
			proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
			proc_pidinfo: {
				args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
				returns: FFIType.i32,
			},
		});
		const knownUniqueIds = new Set<bigint>();
		// Ancestry evidence (knownUniqueIds) and successful retention are tracked
		// separately: a descendant whose process validation fails stays known, so its
		// own children still chain, but it is retried on every poll until retained.
		const retainedUniqueIds = new Set<bigint>();
		const { Process } = require("@gajae-code/natives") as NativeProcessBindings;
		const fromPid = deps.fromPid ?? ((pid: number) => Process.fromPid(pid));
		const observe = deps.observe ?? ((pid: number) => Process.observe(pid));
		// Reuse buffer across poll iterations to avoid allocations inside the loop.
		const identityBuffer = new Uint8Array(56);
		const identityView = new DataView(identityBuffer.buffer);
		const defaultUniqueIdentity = (pid: number): { uniqueId: bigint; parentUniqueId: bigint } | undefined => {
			const bytes = proc.symbols.proc_pidinfo(pid, 17, 0, ptr(identityBuffer), identityBuffer.byteLength);
			if (bytes !== identityBuffer.byteLength) return undefined;
			return {
				uniqueId: identityView.getBigUint64(16, true),
				parentUniqueId: identityView.getBigUint64(24, true),
			};
		};
		const uniqueIdentity = deps.uniqueIdentity ?? defaultUniqueIdentity;
		const incarnationOnlyAnchors: NativeProcess[] = [];
		const anchorKeys = new Set<string>();
		const addIncarnationOnlyAnchor = (processRef: NativeProcess): void => {
			const key = `${processRef.pid}:${processRef.incarnation}`;
			if (anchorKeys.has(key)) return;
			anchorKeys.add(key);
			incarnationOnlyAnchors.push(processRef);
		};
		// children() validates its parent and then snapshots the process table; the
		// parent can exit and its pid be reused in between, returning a stranger's
		// children. Only trust a snapshot if the parent still holds its incarnation
		// after it was taken.
		const childrenOf = (parent: NativeProcess): NativeProcess[] => {
			const children = parent.children();
			return fromPid(parent.pid)?.incarnation === parent.incarnation ? children : [];
		};
		const seedAnchorDescendants = (anchor: NativeProcess): void => {
			const pending = [...childrenOf(anchor)];
			while (pending.length > 0) {
				const child = pending.pop()!;
				retainOwnedProcess(owned, child);
				// The unique id is read from a bare pid, so bracket it with incarnation
				// checks against this handle: a pid reused in between would otherwise
				// seed an unrelated process (and its descendants) as owned.
				if (fromPid(child.pid)?.incarnation === child.incarnation) {
					const childId = uniqueIdentity(child.pid)?.uniqueId;
					if (fromPid(child.pid)?.incarnation === child.incarnation) {
						if (childId !== undefined) {
							knownUniqueIds.add(childId);
							retainedUniqueIds.add(childId);
						} else {
							// Its flavor-17 query is denied too: without a unique id the
							// ancestry walk can never reach its subtree, so it must outlive
							// this anchor's pruning as an incarnation-only anchor itself.
							addIncarnationOnlyAnchor(child);
						}
					}
				}
				pending.push(...childrenOf(child));
			}
		};
		const track = (processRef: NativeProcess, signedUniqueId?: bigint): boolean => {
			// The bare-pid unique-id query is only trusted if the same incarnation
			// holds on both sides of it; otherwise a pid reused after the record was
			// authenticated would seed the replacement's ancestry as owned.
			let identity: { uniqueId: bigint; parentUniqueId: bigint } | undefined;
			if (signedUniqueId === undefined) {
				const queried = uniqueIdentity(processRef.pid);
				const after = observe(processRef.pid);
				if (
					after.status === "absent" ||
					(after.status === "present" && after.incarnation !== processRef.incarnation)
				) {
					// Confirmed exited or reused since authentication: retain nothing new.
					return true;
				}
				// Present with the same incarnation keeps the queried id. An
				// inconclusive lookup cannot vouch for it, so the record falls through
				// as incarnation-only and is kept as an anchor rather than dropped.
				identity = after.status === "present" ? queried : undefined;
			}
			const uniqueId = signedUniqueId ?? identity?.uniqueId;
			if (uniqueId === undefined) {
				// Incarnation-only record: the child has no unique id to anchor the
				// ancestry graph. Keep it as an anchor whose live descendants poll()
				// seeds by unique id, so their subtrees stay tracked after the child
				// exits and they reparent (PPID discovery alone would lose them).
				// Residual gap (accepted over #6085's exit 70): if the child forks a
				// descendant that leaves the supervisor process group, then exits before
				// this record is scanned, nothing links that descendant back to us. The
				// ledger watcher scans on append to keep that window minimal.
				retainOwnedProcess(owned, processRef);
				addIncarnationOnlyAnchor(processRef);
				seedAnchorDescendants(processRef);
				return true;
			}
			knownUniqueIds.add(uniqueId);
			retainedUniqueIds.add(uniqueId);
			retainOwnedProcess(owned, processRef);
			return true;
		};
		const trackGuardian = (processRef: NativeProcess, signedUniqueId?: bigint): boolean => {
			const identity = signedUniqueId === undefined ? uniqueIdentity(processRef.pid) : undefined;
			const uniqueId = signedUniqueId ?? identity?.uniqueId;
			// Guardian registration is strict: must have a unique id
			if (uniqueId === undefined) return false;
			knownUniqueIds.add(uniqueId);
			retainedUniqueIds.add(uniqueId);
			retainOwnedProcess(owned, processRef);
			return true;
		};
		const listIdentities = (): Map<number, DarwinIdentity> | undefined => {
			const capacity = proc.symbols.proc_listallpids(null, 0);
			if (capacity <= 0) return undefined;
			const pids = new Int32Array(capacity + 64);
			const count = proc.symbols.proc_listallpids(ptr(pids), pids.byteLength);
			if (count <= 0) return undefined;
			const identities = new Map<number, DarwinIdentity>();
			for (let index = 0; index < count; index++) {
				const pid = pids[index]!;
				const identity = uniqueIdentity(pid);
				if (identity) identities.set(pid, identity);
			}
			return identities;
		};
		return {
			seed(uniqueId) {
				knownUniqueIds.add(uniqueId);
			},
			track,
			trackGuardian,
			poll() {
				// Re-seed live anchors, then drop exited ones: their descendants were
				// seeded by unique id while the anchor was alive, and ancestry now
				// carries them, so re-walking a dead anchor only costs time.
				for (let index = incarnationOnlyAnchors.length - 1; index >= 0; index--) {
					const anchor = incarnationOnlyAnchors[index]!;
					seedAnchorDescendants(anchor);
					if (fromPid(anchor.pid)?.incarnation !== anchor.incarnation) {
						incarnationOnlyAnchors.splice(index, 1);
						anchorKeys.delete(`${anchor.pid}:${anchor.incarnation}`);
					}
				}
				// First pass: collect identities for all pids, avoiding Process.fromPid calls.
				const identities = listIdentities();
				if (!identities) return false;
				// Extend ancestry evidence, then validate every listed pid that is known but
				// not yet retained: new descendants plus earlier ones whose Process.fromPid
				// check failed (it can return null for a live pid it could not query). A pid
				// whose identity changed between the listing and the check was reused; skip it.
				extendOwnedDarwinAncestry(knownUniqueIds, identities);
				for (const [pid, listed] of identities) {
					if (!knownUniqueIds.has(listed.uniqueId) || retainedUniqueIds.has(listed.uniqueId)) continue;
					const before = fromPid(pid);
					if (!before) continue;
					const identity = uniqueIdentity(pid);
					const after = fromPid(pid);
					if (identity?.uniqueId === listed.uniqueId && after?.incarnation === before.incarnation) {
						retainOwnedProcess(owned, after);
						retainedUniqueIds.add(listed.uniqueId);
					}
				}
				return true;
			},
			lineage(rootPid) {
				const root = uniqueIdentity(rootPid);
				if (!root) return undefined;
				const identities = listIdentities();
				if (!identities) return undefined;
				return new Set([rootPid, ...extendOwnedDarwinAncestry(new Set([root.uniqueId]), identities)]);
			},
			close() {
				proc.close();
			},
		};
	} catch {
		return undefined;
	}
}

/**
 * The supervisor's command line. Like the runtime it starts, a source-run supervisor
 * must not reload a cwd `.env` that may have changed since this environment was
 * sanitized, nor load a cwd `bunfig.toml` and the code it preloads; the compiled binary
 * autoloads neither.
 */
export function bashShellSupervisorArgv(): string[] {
	return isCompiledBinary()
		? [process.execPath, BASH_SHELL_SUPERVISOR_ARG, WITHHOLD_PROJECT_DOTENV_ARG]
		: [
				process.execPath,
				"--no-env-file",
				`--config=${os.devNull}`,
				path.join(import.meta.dir, "bash-shell-supervisor-entry.ts"),
				WITHHOLD_PROJECT_DOTENV_ARG,
			];
}

/**
 * The broker launch shapes `ensure.ts` spawns. The strict shape is the anti-forgery gate:
 * arbitrary commands with a broker-shaped argv tail do not parse.
 */
export type SdkBrokerLaunchShape =
	| { kind: "compiled"; executable: string; agentDir: string; launchEnvProvenanceStdin?: true }
	| {
			kind: "source";
			executable: string;
			config: string;
			cli: string;
			agentDir: string;
			launchEnvProvenanceStdin?: true;
	  };

export function parseSdkBrokerLaunchArgs(args: readonly string[]): SdkBrokerLaunchShape | undefined {
	if (args.length === 5 || args.length === 6) {
		const [executable, sdk, action, flag, agentDir, marker] = args;
		if (!executable || sdk !== "sdk" || action !== "broker-internal" || flag !== "--agent-dir" || !agentDir)
			return undefined;
		if (marker !== undefined && marker !== BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG) return undefined;
		return {
			kind: "compiled",
			executable,
			agentDir,
			...(marker === undefined ? {} : { launchEnvProvenanceStdin: true }),
		};
	}
	if (args.length === 8 || args.length === 9) {
		const [executable, noEnvFile, configArg, cli, sdk, action, flag, agentDir, marker] = args;
		if (
			!executable ||
			noEnvFile !== "--no-env-file" ||
			!configArg?.startsWith("--config=") ||
			configArg.length <= "--config=".length ||
			!cli ||
			sdk !== "sdk" ||
			action !== "broker-internal" ||
			flag !== "--agent-dir" ||
			!agentDir
		)
			return undefined;
		if (marker !== undefined && marker !== BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG) return undefined;
		return {
			kind: "source",
			executable,
			config: configArg.slice("--config=".length),
			cli,
			agentDir,
			...(marker === undefined ? {} : { launchEnvProvenanceStdin: true }),
		};
	}
	return undefined;
}

/**
 * Agent dir of a shared SDK broker launch argv (`... sdk broker-internal --agent-dir <dir>`),
 * the only shape `ensure.ts` spawns. The argv only says where to look; the published
 * discovery record decides whether the process is that broker.
 */
export function sdkBrokerAgentDirFromArgs(args: readonly string[]): string | undefined {
	return parseSdkBrokerLaunchArgs(args)?.agentDir;
}

// DYLD variables that can inject code at startup. These are distinct from DYLD_PRINT_LIBRARIES
// and similar diagnostics, which cannot load code but only control logging/tracing behavior.
const DYLD_INJECTION_VARIABLES = new Set([
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_FRAMEWORK_PATH",
	"DYLD_FALLBACK_LIBRARY_PATH",
	"DYLD_FALLBACK_FRAMEWORK_PATH",
	"DYLD_VERSIONED_LIBRARY_PATH",
	"DYLD_VERSIONED_FRAMEWORK_PATH",
	"DYLD_ROOT_PATH",
	"DYLD_IMAGE_SUFFIX",
	"DYLD_SHARED_CACHE_DIR",
	"DYLD_SHARED_REGION",
]);
// Node/Bun options that execute or load attacker-chosen code. Benign options such as
// `--no-warnings` do not inject code and remain acceptable.
const CODE_LOADING_NODE_OPTION = /^(?:--(?:require|import|loader|experimental-loader|preload)(?:=|$)|-r(?:\S|$))/;

function hasCodeLoadingNodeOptions(value: string): boolean {
	return value
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.some(token => CODE_LOADING_NODE_OPTION.test(token.replace(/^["']|["']$/g, "")));
}

/**
 * Whether a process environment carries a startup-code injection variable. Entries are
 * structured `NAME=VALUE` strings (NUL-delimited `/proc/<pid>/environ` on Linux, decoded
 * `KERN_PROCARGS2` entries on Darwin), so assignment-like text inside a benign value is
 * never mistaken for a variable. `LD_PRELOAD` and `LD_AUDIT` are inert on Darwin (dyld
 * uses the `DYLD_*` controls); `NODE_OPTIONS` is rejected only when it carries a
 * code-loading option. Malformed entries fail closed.
 */
export function hasBrokerStartupInjection(
	entries: readonly string[],
	platform: NodeJS.Platform = process.platform,
): boolean {
	for (const entry of entries) {
		const equals = entry.indexOf("=");
		if (equals <= 0) return true;
		const name = entry.slice(0, equals);
		if (name === "BUN_OPTIONS" || DYLD_INJECTION_VARIABLES.has(name)) return true;
		if (platform !== "darwin" && (name === "LD_PRELOAD" || name === "LD_AUDIT")) return true;
		if (name === "NODE_OPTIONS" && hasCodeLoadingNodeOptions(entry.slice(equals + 1))) return true;
	}
	return false;
}

const DARWIN_CTL_KERN = 1;
const DARWIN_KERN_ARGMAX = 8;
const DARWIN_KERN_PROCARGS2 = 49;
const MAX_DARWIN_ARGMAX_BYTES = 16 * 1024 * 1024;
const processEnvironmentDecoder = new TextDecoder("utf-8", { fatal: true });

function decodeUtf8Entry(bytes: Uint8Array, start: number, end: number): string | undefined {
	try {
		return processEnvironmentDecoder.decode(bytes.subarray(start, end));
	} catch {
		return undefined;
	}
}

function findNulByte(bytes: Uint8Array, start: number): number {
	for (let index = start; index < bytes.byteLength; index++) {
		if (bytes[index] === 0) return index;
	}
	return -1;
}

/**
 * Decode the environment entries from a Darwin `KERN_PROCARGS2` buffer. The layout is
 * `argc`, executable path, zero padding, `argc` argv strings, then NUL-delimited
 * environment entries. XNU pads the end of `envp` with zero bytes before appending its
 * separate `applev` strings, so the first empty entry terminates `envp`; the remaining
 * `applev` suffix is validated and discarded rather than mistaken for environment.
 * Truncated, malformed, or invalid UTF-8 buffers return undefined so callers fail closed.
 */
export function decodeDarwinProcessEnvironment(bytes: Uint8Array, argmax: number): string[] | undefined {
	if (!Number.isSafeInteger(argmax) || argmax < 4 || bytes.byteLength >= argmax || bytes.byteLength < 4)
		return undefined;
	const argc = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(0, true);
	if (argc < 1 || argc > 100_000) return undefined;
	let cursor = 4;
	const pathEnd = findNulByte(bytes, cursor);
	if (pathEnd <= cursor || decodeUtf8Entry(bytes, cursor, pathEnd) === undefined) return undefined;
	cursor = pathEnd + 1;
	while (cursor < bytes.byteLength && bytes[cursor] === 0) cursor++;
	if (cursor >= bytes.byteLength) return undefined;
	for (let index = 0; index < argc; index++) {
		const end = findNulByte(bytes, cursor);
		if (end <= cursor || decodeUtf8Entry(bytes, cursor, end) === undefined) return undefined;
		cursor = end + 1;
	}
	const entries: string[] = [];
	while (cursor < bytes.byteLength) {
		const end = findNulByte(bytes, cursor);
		if (end < 0) return undefined;
		if (end === cursor) {
			return decodeDarwinAppleVector(bytes, cursor) ? entries : undefined;
		}
		const entry = decodeUtf8Entry(bytes, cursor, end);
		if (entry === undefined) return undefined;
		entries.push(entry);
		cursor = end + 1;
	}
	return entries;
}

/**
 * XNU aligns the combined argv+envp area with zero bytes and appends its own
 * `applev` strings. Validate that suffix as NUL-delimited UTF-8 strings plus
 * optional trailing alignment padding, never returning it as environment.
 */
function decodeDarwinAppleVector(bytes: Uint8Array, start: number): boolean {
	let cursor = start;
	while (cursor < bytes.byteLength && bytes[cursor] === 0) cursor++;
	while (cursor < bytes.byteLength) {
		const end = findNulByte(bytes, cursor);
		if (end < 0) return false;
		if (end === cursor) {
			for (let index = cursor; index < bytes.byteLength; index++) {
				if (bytes[index] !== 0) return false;
			}
			return true;
		}
		if (decodeUtf8Entry(bytes, cursor, end) === undefined) return false;
		cursor = end + 1;
	}
	return true;
}

function readDarwinProcessEnvironment(pid: number): string[] | undefined {
	if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return undefined;
	try {
		const library = dlopen("/usr/lib/libSystem.B.dylib", {
			sysctl: {
				args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
				returns: FFIType.i32,
			},
		});
		try {
			const maxMib = new Int32Array([DARWIN_CTL_KERN, DARWIN_KERN_ARGMAX]);
			const maxBytes = new Uint8Array(4);
			const maxLength = new BigUint64Array([4n]);
			if (library.symbols.sysctl(ptr(maxMib), maxMib.length, ptr(maxBytes), ptr(maxLength), null, 0) !== 0)
				return undefined;
			if (maxLength[0] !== 4n) return undefined;
			const argmax = new DataView(maxBytes.buffer, maxBytes.byteOffset, maxBytes.byteLength).getInt32(0, true);
			if (!Number.isSafeInteger(argmax) || argmax < 4 || argmax > MAX_DARWIN_ARGMAX_BYTES) return undefined;
			const buffer = new Uint8Array(argmax);
			const length = new BigUint64Array([BigInt(argmax)]);
			const mib = new Int32Array([DARWIN_CTL_KERN, DARWIN_KERN_PROCARGS2, pid]);
			if (library.symbols.sysctl(ptr(mib), mib.length, ptr(buffer), ptr(length), null, 0) !== 0) return undefined;
			const returnedLength = Number(length[0]);
			if (!Number.isSafeInteger(returnedLength) || returnedLength <= 0 || returnedLength > buffer.byteLength)
				return undefined;
			return decodeDarwinProcessEnvironment(buffer.subarray(0, returnedLength), argmax);
		} finally {
			library.close();
		}
	} catch {
		return undefined;
	}
}

/**
 * Whether the broker at `pid` started without startup-code injection. Reads structured
 * environment entries (`/proc/<pid>/environ` on Linux, `KERN_PROCARGS2` on Darwin). Fails
 * closed: an unreadable or malformed environment is treated as injected.
 */
export async function brokerEnvironmentMatches(pid: number): Promise<boolean> {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	let entries: string[] | undefined;
	try {
		if (process.platform === "linux") {
			const environment = await fs.readFile(`/proc/${pid}/environ`, "utf8");
			entries = environment.split("\0").filter(entry => entry.length > 0);
		} else if (process.platform === "darwin") {
			entries = readDarwinProcessEnvironment(pid);
		} else {
			return false;
		}
	} catch {
		return false;
	}
	if (!entries) return false;
	return !hasBrokerStartupInjection(entries, process.platform);
}

export type SparedSdkBrokerDiscovery = {
	pid: number;
	incarnation: string;
	packageGeneration?: string;
	runtime?: string;
};

export type SparedSdkBrokerDeps = {
	/** Published broker identity for an agent dir, read fresh; null when none is published. */
	readDiscovery: (agentDir: string) => Promise<SparedSdkBrokerDiscovery | null>;
	/** Exact executable and arguments that this runtime uses to launch the broker. */
	expectedBrokerArgv: (agentDir: string) => readonly string[] | undefined;
	/** Whether the kernel reports this pid and incarnation executing the expected command. */
	executableMatches: (pid: number, incarnation: string, command: string) => boolean;
	/** Verify that the broker's environment is safe from startup-code injection. */
	environMatches: (pid: number) => Promise<boolean>;
	/** Pids descended from a pid by unique-id ancestry, including the pid itself. */
	lineage: (pid: number) => Set<number> | undefined;
	/** Current kernel incarnation of a pid, or undefined when it is gone or unreadable. */
	incarnationOf: (pid: number) => string | undefined;
	/** Package generation of this installation; required to spare a broker from another runtime. */
	expectedPackageGeneration?: string;
	/** Whether a foreign broker's published runtime image is still present on disk. */
	runtimeImagePresent?: (file: string) => Promise<boolean>;
	/** Verify a foreign launch's binary or source assets independently of writable discovery. */
	foreignBrokerProvenance?: (shape: SdkBrokerLaunchShape, expectedGeneration: string) => Promise<boolean>;
};

const BROKER_SOURCE_MARKER_CONTENT = "gjc-sdk-broker-internal-source-marker-2178";
const BROKER_SOURCE_MARKER_FILE = "internal-source-marker-2178.txt";
const BROKER_SOURCE_CONFIG_FILE = "internal-source.bunfig.toml";
const MAX_COMPILED_PROVENANCE_SCAN_BYTES = 512 * 1024 * 1024;
const PROVENANCE_SCAN_CHUNK_BYTES = 8 * 1024 * 1024;

function isValidForeignBrokerLaunchShape(shape: SdkBrokerLaunchShape): boolean {
	if (!path.isAbsolute(shape.executable)) return false;
	if (shape.kind === "compiled") return true;
	if (!path.isAbsolute(shape.cli) || !path.isAbsolute(shape.config)) return false;
	if (path.basename(shape.cli) !== "cli.ts") return false;
	const expectedConfig = path.resolve(path.dirname(shape.cli), "sdk", "broker", BROKER_SOURCE_CONFIG_FILE);
	return path.resolve(shape.config) === expectedConfig;
}

async function realRegularFile(file: string): Promise<string | undefined> {
	try {
		const real = await fs.realpath(file);
		const stats = await fs.stat(real);
		return stats.isFile() ? real : undefined;
	} catch {
		return undefined;
	}
}

function containedPath(parent: string, candidate: string): boolean {
	const relative = path.relative(parent, candidate);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function verifyCompiledBrokerBinary(file: string): Promise<boolean> {
	const real = await realRegularFile(file);
	if (!real) return false;
	let size: number;
	try {
		size = (await fs.stat(real)).size;
	} catch {
		return false;
	}
	if (size <= 0 || size > MAX_COMPILED_PROVENANCE_SCAN_BYTES) return false;
	const needle = Buffer.from(BROKER_SOURCE_MARKER_CONTENT);
	const binary = Bun.file(real);
	let carry = Buffer.alloc(0);
	try {
		for (let offset = 0; offset < size; offset += PROVENANCE_SCAN_CHUNK_BYTES) {
			const length = Math.min(PROVENANCE_SCAN_CHUNK_BYTES, size - offset);
			const chunk = Buffer.from(await binary.slice(offset, offset + length).arrayBuffer());
			const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
			if (combined.indexOf(needle) >= 0) return true;
			carry = combined.subarray(Math.max(0, combined.length - needle.length + 1));
		}
		return false;
	} catch {
		return false;
	}
}

/**
 * Independently establish that a foreign-runtime broker candidate is a real gjc
 * installation of the expected package version, rather than a forged argv or a
 * writable discovery record: source launches must resolve to a contained package
 * tree with the product manifest, config, CLI, and marker; compiled launches must
 * embed the product's internal source marker.
 */
export async function verifyForeignBrokerLaunch(
	shape: SdkBrokerLaunchShape,
	expectedGeneration: string,
): Promise<boolean> {
	if (!expectedGeneration || !isValidForeignBrokerLaunchShape(shape)) return false;
	if (shape.kind === "source") return verifySourceBrokerAssets(shape, expectedGeneration);
	return verifyCompiledBrokerBinary(shape.executable);
}

async function verifySourceBrokerAssets(
	shape: Extract<SdkBrokerLaunchShape, { kind: "source" }>,
	expectedGeneration: string,
): Promise<boolean> {
	const cli = await realRegularFile(shape.cli);
	const config = await realRegularFile(shape.config);
	if (!cli || !config) return false;
	if (path.basename(cli) !== "cli.ts") return false;
	const sourceDir = path.dirname(cli);
	const packageDir = path.dirname(sourceDir);
	const brokerDir = path.join(sourceDir, "sdk", "broker");
	const expectedConfig = path.join(brokerDir, BROKER_SOURCE_CONFIG_FILE);
	const marker = await realRegularFile(path.join(brokerDir, BROKER_SOURCE_MARKER_FILE));
	if (!marker) return false;
	if (path.resolve(config) !== path.resolve(expectedConfig)) return false;
	if (!containedPath(packageDir, cli) || !containedPath(packageDir, config) || !containedPath(brokerDir, marker))
		return false;
	try {
		const manifest = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8")) as {
			name?: unknown;
			version?: unknown;
		};
		if (manifest.name !== "@gajae-code/coding-agent" || manifest.version !== expectedGeneration) return false;
		return (await fs.readFile(marker, "utf8")).trim() === BROKER_SOURCE_MARKER_CONTENT;
	} catch {
		return false;
	}
}

/**
 * Spare an owned broker and its descendants only when it is a genuine, reusable gjc
 * broker for its agent dir.
 *
 * A broker launched by this installation must have the exact spawn argv and be the
 * executable the kernel reports at that pid and incarnation. A broker launched by
 * another installation of the same package generation is spared only when clients can
 * reuse it under the broker reuse contract (matching generation, runtime image present)
 * and its launch shape, kernel executable identity, startup environment, contained
 * binary/source assets, discovery identity, and stable incarnation all verify. This
 * keeps Darwin cleanup aligned with cross-install broker reuse; forged or unverified
 * launches are still reaped.
 */
export async function findSparedSdkBrokerPids(
	owned: Iterable<Pick<NativeProcess, "pid" | "incarnation" | "args">>,
	deps: SparedSdkBrokerDeps,
): Promise<Set<number>> {
	const spared = new Set<number>();
	for (const processRef of owned) {
		let args: string[];
		try {
			args = processRef.args();
		} catch {
			continue;
		}
		const shape = parseSdkBrokerLaunchArgs(args);
		if (!shape) continue;
		const { agentDir } = shape;
		const expected = deps.expectedBrokerArgv(agentDir);
		if (!expected?.length) continue;
		const expectedPrefixMatches =
			expected.length <= args.length && expected.every((arg, index) => arg === args[index]);
		const exactOwn =
			expectedPrefixMatches &&
			(args.length === expected.length ||
				(args.length === expected.length + 1 && shape.launchEnvProvenanceStdin === true));
		const readDiscovery = () =>
			Promise.resolve()
				.then(() => deps.readDiscovery(agentDir))
				.catch(() => null);
		let discovery: SparedSdkBrokerDiscovery | null;
		if (exactOwn) {
			if (!deps.executableMatches(processRef.pid, processRef.incarnation, expected[0]!)) continue;
			if (!(await deps.environMatches(processRef.pid))) continue;
			discovery = await readDiscovery();
		} else {
			if (!isValidForeignBrokerLaunchShape(shape)) continue;
			const expectedGeneration = deps.expectedPackageGeneration;
			const runtimeImagePresent = deps.runtimeImagePresent;
			const foreignBrokerProvenance = deps.foreignBrokerProvenance;
			if (!expectedGeneration || !runtimeImagePresent || !foreignBrokerProvenance) continue;
			discovery = await readDiscovery();
			if (discovery?.pid !== processRef.pid || discovery.incarnation !== processRef.incarnation) continue;
			if (typeof discovery.packageGeneration !== "string" || discovery.packageGeneration !== expectedGeneration)
				continue;
			const runtime = discovery.runtime;
			if (runtime !== undefined && (typeof runtime !== "string" || !path.isAbsolute(runtime))) continue;
			const executable = runtime ?? shape.executable;
			if (path.resolve(shape.executable) !== path.resolve(executable)) continue;
			if (!(await runtimeImagePresent(executable))) continue;
			if (!deps.executableMatches(processRef.pid, processRef.incarnation, executable)) continue;
			if (!(await deps.environMatches(processRef.pid))) continue;
			if (!(await foreignBrokerProvenance(shape, expectedGeneration))) continue;
		}
		if (discovery?.pid !== processRef.pid || discovery.incarnation !== processRef.incarnation) continue;
		// The lineage walk reads the root by bare pid, so only trust it if the broker
		// still holds the same incarnation afterwards.
		const lineage = deps.lineage(processRef.pid) ?? new Set([processRef.pid]);
		if (deps.incarnationOf(processRef.pid) !== processRef.incarnation) continue;
		for (const pid of lineage) spared.add(pid);
	}
	return spared;
}

/** Upper bound on the broker lookup so a stalled discovery read cannot stall cleanup. */
export const SPARED_SDK_BROKER_LOOKUP_TIMEOUT_MS = 1_000;

/**
 * {@link findSparedSdkBrokerPids} that cannot weaken cleanup: any throw, or a lookup
 * that outlives `timeoutMs`, spares nothing, so every owned process is killed as before.
 */
export async function findSparedSdkBrokerPidsBounded(
	owned: Iterable<Pick<NativeProcess, "pid" | "incarnation" | "args">>,
	deps: SparedSdkBrokerDeps,
	timeoutMs = SPARED_SDK_BROKER_LOOKUP_TIMEOUT_MS,
): Promise<Set<number>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<Set<number>>(resolve => {
		timer = setTimeout(() => resolve(new Set()), timeoutMs);
	});
	try {
		return await Promise.race([
			Promise.resolve()
				.then(() => findSparedSdkBrokerPids(owned, deps))
				.catch(() => new Set<number>()),
			timeout,
		]);
	} finally {
		clearTimeout(timer);
	}
}

function expectedBrokerPackageGeneration(): string | undefined {
	const version = (packageJson as { version?: unknown }).version;
	return typeof version === "string" && version.length > 0 ? version : undefined;
}

async function readPublishedSdkBroker(agentDir: string): Promise<SparedSdkBrokerDiscovery | null> {
	// Loaded lazily so guardian startup does not pull in the SDK discovery modules; it
	// only runs at cleanup when an owned process has the broker launch argv.
	const { readBrokerDiscovery } = await import("../sdk/broker/discovery");
	// A stale heartbeat does not make the published broker any less shared; liveness
	// and incarnation are still checked against the kernel.
	return readBrokerDiscovery(agentDir, Number.POSITIVE_INFINITY);
}

export async function runBashShellGuardian(): Promise<void> {
	if (!enableLinuxChildSubreaper()) throw new Error("Linux child subreaper setup failed.");
	const ownershipFilePath = path.join(os.tmpdir(), `gjc-shell-ownership-${randomUUID()}.jsonl`);
	const ledgerToken = randomUUID().replaceAll("-", "");
	const ledger = await fs.open(ownershipFilePath, "a+", 0o600);
	const ledgerStat = await ledger.stat({ bigint: true });
	if (
		process.platform === "darwin" &&
		!findDarwinLedgerHolders(Number(ledgerStat.dev), ledgerStat.ino)?.some(holder => holder.pid === process.pid)
	) {
		await ledger.close();
		await fs.rm(ownershipFilePath, { force: true });
		throw new Error("Darwin ownership descriptor discovery is unavailable.");
	}
	const ownedProcesses = new Map<string, NativeProcess>();
	const darwinTracker = createDarwinAncestryTracker(ownedProcesses);
	if (process.platform === "darwin" && !darwinTracker) {
		await ledger.close();
		await fs.rm(ownershipFilePath, { force: true });
		throw new Error("Darwin unique-ancestry tracking is unavailable.");
	}
	if (darwinTracker) {
		const { Process } = require("@gajae-code/natives") as NativeProcessBindings;
		const guardian = Process.fromPid(process.pid);
		if (!guardian || !darwinTracker.trackGuardian(guardian)) {
			darwinTracker.close();
			await ledger.close();
			await fs.rm(ownershipFilePath, { force: true });
			throw new Error("Darwin guardian ancestry registration failed.");
		}
	}
	const sessionReader = openSessionIdReader();
	if (!sessionReader) {
		darwinTracker?.close();
		await ledger.close();
		await fs.rm(ownershipFilePath, { force: true });
		throw new Error("Process session lookup is unavailable.");
	}
	const [executable, ...args] = bashShellSupervisorArgv();
	const supervisor = childProcess.spawn(executable!, args, {
		detached: process.platform !== "win32",
		// This process reloaded the project `.env` on startup; keep project hook
		// variables out of the supervisor -> runtime -> native shell chain.
		env: projectSafeSpawnEnv(),
		stdio: ["pipe", "inherit", "inherit"],
		windowsHide: true,
	});
	const releasedProcesses = new Map<string, ReleasedProcess>();
	let protocolToken: string | undefined;
	const forwardRequest = async (line: string): Promise<void> => {
		let request: BashShellWorkerRequest | undefined;
		try {
			request = JSON.parse(line) as BashShellWorkerRequest;
		} catch {}
		let forwarded = line;
		if (request?.type === "init") {
			protocolToken ??= request.token;
			forwarded = JSON.stringify({
				...request,
				ownershipLedger: { path: ownershipFilePath, token: ledgerToken },
			});
		} else if (request?.type === "release") {
			if (!protocolToken || request.token !== protocolToken) return;
			if (!(await releaseRunProcesses())) {
				retireSupervisor();
				return;
			}
			forwarded = JSON.stringify({
				type: "release",
				token: request.token,
				processes: [...releasedProcesses.values()],
			});
		}
		if (supervisor.stdin.writable) supervisor.stdin.write(`${forwarded}\n`);
	};
	// Requests are forwarded strictly in order: a release must resolve against the
	// processes of the run that just completed, before any later run can start.
	let forwarding = Promise.resolve();
	const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	input.on("line", line => {
		// A failed forward would otherwise skip every later line; the protocol cannot
		// continue past a lost request, so retire the supervisor instead.
		forwarding = forwarding.then(() => forwardRequest(line)).catch(() => retireSupervisor());
	});
	input.once("close", () => void forwarding.then(() => supervisor.stdin.end()));
	let cleaning: Promise<void> | undefined;
	let ledgerBuffer = "";
	let ledgerConsumed = 0;
	let pendingLedgerLines: string[] = [];
	const pendingAttempts = new Map<string, number>();
	let ownershipScan = Promise.resolve(true);
	const scanOwnership = (): Promise<boolean> => {
		ownershipScan = ownershipScan.then(async previousOk => {
			if (!previousOk) return false;
			let content: string;
			try {
				// Every command the shell runs inherits the ledger's descriptor, so a command
				// can append anything to it. Records are short; a flood is not a ledger, and
				// tracking stops (retiring the supervisor) instead of reading it into memory.
				const { size } = await ledger.stat();
				if (size > MAX_LEDGER_BYTES || size - ledgerConsumed > MAX_LEDGER_SCAN_BYTES) return false;
				const bytes = await ledger.readFile();
				ledgerConsumed += bytes.length;
				content = bytes.toString("utf8");
			} catch {
				return false;
			}
			ledgerBuffer += content;
			const fresh = ledgerBuffer.split("\n");
			ledgerBuffer = fresh.pop() ?? "";
			if (ledgerBuffer.length > MAX_LEDGER_LINE_BYTES) return false;
			const lines = [...pendingLedgerLines, ...fresh];
			pendingLedgerLines = [];
			for (const line of lines) {
				if (!line) continue;
				const owned = authenticateOwnershipRecord(line, ledgerToken);
				if (owned?.pending) {
					// Inconclusive lookup: retry next scan, bounded so a pid stuck in an
					// unknown state cannot grow the queue or starve cleanup forever.
					const attempts = (pendingAttempts.get(line) ?? 0) + 1;
					if (attempts > MAX_PENDING_LEDGER_ATTEMPTS) return false;
					pendingAttempts.set(line, attempts);
					pendingLedgerLines.push(line);
				} else {
					pendingAttempts.delete(line);
				}
				if (owned?.darwinUniqueId && darwinTracker) darwinTracker.seed(owned.darwinUniqueId);
				if (owned?.processRef && darwinTracker && !darwinTracker.track(owned.processRef, owned.darwinUniqueId))
					return false;
				if (owned?.processRef && !darwinTracker) retainOwnedProcess(ownedProcesses, owned.processRef);
			}
			if (darwinTracker) {
				if (!darwinTracker.poll()) return false;
			}
			return true;
		});
		return ownershipScan;
	};
	const retireSupervisor = (): void => {
		if (supervisor.exitCode !== null || supervisor.signalCode !== null) return;
		if (supervisor.pid) {
			try {
				process.kill(-supervisor.pid, "SIGKILL");
			} catch {}
		}
		supervisor.kill("SIGKILL");
	};
	const retainGuardianDescendants = (): void => {
		const { Process } = require("@gajae-code/natives") as NativeProcessBindings;
		const pending = Process.fromPid(process.pid)?.children() ?? [];
		while (pending.length > 0) {
			const processRef = pending.pop()!;
			retainOwnedProcess(ownedProcesses, processRef);
			pending.push(...processRef.children());
		}
	};
	const incarnationOf = (pid: number): string | undefined => {
		const { Process } = require("@gajae-code/natives") as NativeProcessBindings;
		return Process.fromPid(pid)?.incarnation;
	};
	/** Owned pids in a session that a live released process is a member of. */
	const releasedPids = (): Set<number> =>
		// The detached supervisor leads the shell's session; without its pid nothing can be told apart from it.
		releasedProcesses.size === 0 || !supervisor.pid
			? new Set()
			: selectReleasedPids(ownedProcesses.values(), releasedProcesses.values(), supervisor.pid, {
					sessionIdOf: pid => sessionReader.sessionIdOf(pid),
					incarnationOf,
				});
	/**
	 * Release every live owned process after a run completed normally, pinned to its
	 * incarnation. Cleanup then spares the members of any session one of them is alive
	 * in when it runs (see `selectReleasedPids`), whether the process detached before
	 * the run completed or afterwards; a process still in the shell's session then is
	 * killed. Released processes that have since exited are dropped.
	 */
	const releaseRunProcesses = async (): Promise<boolean> => {
		if (cleaning) return true;
		try {
			retainGuardianDescendants();
			if (!(await scanOwnership())) return false;
			for (const [key, released] of releasedProcesses) {
				if (incarnationOf(released.pid) !== released.incarnation) releasedProcesses.delete(key);
			}
			for (const [key, owned] of ownedProcesses) {
				if (owned.pid === supervisor.pid || incarnationOf(owned.pid) !== owned.incarnation) continue;
				releasedProcesses.set(key, { pid: owned.pid, incarnation: owned.incarnation });
			}
			return true;
		} catch {
			return false;
		}
	};
	let periodicScanActive = false;
	let periodicScanRequested = false;
	const runPeriodicScan = (): void => {
		if (periodicScanActive) {
			periodicScanRequested = true;
			return;
		}
		periodicScanActive = true;
		void scanOwnership()
			.then(ok => {
				if (!ok) retireSupervisor();
			})
			.finally(() => {
				periodicScanActive = false;
				if (periodicScanRequested && !cleaning) {
					periodicScanRequested = false;
					runPeriodicScan();
				}
			});
	};
	const ownershipScanTimer = darwinTracker ? setInterval(runPeriodicScan, 100) : undefined;
	// Scan as soon as the supervisor appends a ledger record instead of waiting
	// for the next tick. An incarnation-only record's descendants are only
	// reachable while that child is alive, so the anchor must be taken promptly.
	let ledgerWatcher: fsSync.FSWatcher | undefined;
	if (darwinTracker) {
		try {
			ledgerWatcher = fsSync.watch(ownershipFilePath, runPeriodicScan);
			ledgerWatcher.on("error", () => {});
		} catch {
			ledgerWatcher = undefined;
		}
	}
	const cleanup = (): Promise<void> => {
		cleaning ??= (async () => {
			if (ownershipScanTimer) clearInterval(ownershipScanTimer);
			ledgerWatcher?.close();
			let trackingOk = await scanOwnership();
			if (supervisor.exitCode === null && supervisor.signalCode === null) {
				if (process.platform !== "win32" && supervisor.pid) {
					try {
						// The directly-owned supervisor is still the live group leader here.
						process.kill(-supervisor.pid, "SIGKILL");
					} catch {}
				}
				supervisor.kill("SIGKILL");
			}
			for (let wave = 0; wave < 3; wave++) {
				await Bun.sleep(wave === 0 ? 5 : 25);
				const { Process } = require("@gajae-code/natives") as NativeProcessBindings;
				retainGuardianDescendants();
				trackingOk = (await scanOwnership()) && trackingOk;
				const spared = releasedPids();
				if (darwinTracker) {
					const brokers = await findSparedSdkBrokerPidsBounded(ownedProcesses.values(), {
						readDiscovery: readPublishedSdkBroker,
						expectedBrokerArgv: agentDir => {
							const command = resolveSdkInternalSpawnCommand("broker-internal");
							return [command.file, ...command.args, "--agent-dir", agentDir];
						},
						executableMatches: (pid, incarnation, command) =>
							Process.fromPath(command).some(
								candidate => candidate.pid === pid && candidate.incarnation === incarnation,
							),
						environMatches: brokerEnvironmentMatches,
						expectedPackageGeneration: expectedBrokerPackageGeneration(),
						runtimeImagePresent: isSdkInternalRuntimeImagePresent,
						foreignBrokerProvenance: verifyForeignBrokerLaunch,
						lineage: pid => darwinTracker.lineage(pid),
						incarnationOf: pid => Process.fromPid(pid)?.incarnation,
					});
					for (const pid of brokers) spared.add(pid);
				}
				for (const owned of ownedProcesses.values()) {
					if (spared.has(owned.pid)) continue;
					if (spared.size === 0) {
						owned.killTree(9);
						continue;
					}
					// killTree walks ppid descendants, so on a non-spared ancestor (for example
					// the darwin launch trampoline) it would still reach a spared process.
					// Ownership already lists every descendant (darwin unique-id ancestry, the
					// Linux subreaper walk above), so signal each one alone.
					signalOwnedProcessAlone(owned, {
						incarnationOf: pid => Process.fromPid(pid)?.incarnation,
						killPid: (pid, signal) => process.kill(pid, signal),
					});
				}
			}
			darwinTracker?.close();
			sessionReader.close();
			await ledger.close();
			await fs.rm(ownershipFilePath, { force: true });
			if (!trackingOk) throw new Error("Shell ownership tracking failed.");
		})();
		return cleaning;
	};
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		try {
			process.on(signal, () => void cleanup().finally(() => process.exit(1)));
		} catch {}
	}
	const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
		supervisor.once("close", (code, signal) => resolve({ code, signal })),
	);
	await cleanup();
	if (outcome.signal) {
		process.removeAllListeners(outcome.signal);
		process.kill(process.pid, outcome.signal);
	}
	if (outcome.code && outcome.code !== 0) process.exit(outcome.code);
}
