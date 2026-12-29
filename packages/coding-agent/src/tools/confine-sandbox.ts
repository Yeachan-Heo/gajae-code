import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { confinedSandboxKill as confinedSandboxKillFn } from "@gajae-code/natives";
import { logger, postmortem } from "@gajae-code/utils";
import { isProcessIncarnation, processIncarnation } from "../sdk/broker/process-incarnation";
import {
	confinedRootRefusal,
	isBunConfigPath,
	isGjcControlPath,
	pathEscapesWorkspace,
	reserveConfinedHostPath,
	SYSTEM_READ_SUBPATHS,
	WorkspaceConfinement,
} from "./workspace-confine";

interface ConfineSandboxNativeBindings {
	confinedSandboxKill: typeof confinedSandboxKillFn;
}

let confineSandboxNativeBindingsCache: ConfineSandboxNativeBindings | undefined;

function getConfineSandboxNativeBindings(): ConfineSandboxNativeBindings {
	if (!confineSandboxNativeBindingsCache) {
		confineSandboxNativeBindingsCache = require("@gajae-code/natives") as ConfineSandboxNativeBindings;
	}
	return confineSandboxNativeBindingsCache;
}

const UNSAFE_PROFILE_PATH = /[\u0000-\u001f"()#]/;

/**
 * The private, per-process home and temp directory a confined shell sees in place of the
 * host's, like a fresh container's. Only the session root is shared with the host.
 * Both paths are canonical, and each directory's identity is recorded when it is
 * created: a profile is built from these paths and never from a fresh resolution of
 * them, which a link planted in their place would redirect.
 */
export interface ConfinedShellContainer {
	readonly home: string;
	readonly tmp: string;
	/** `"<dev>:<ino>"` of `home` and `tmp`, compared before every command. */
	readonly homeId: string;
	readonly tmpId: string;
}

const containers = new Map<string, ConfinedShellContainer>();
let containerParent: string | undefined;

postmortem.register("confine-sandbox:containers", () => {
	if (containerParent) removeContainerParent(containerParent);
	containerParent = undefined;
	containers.clear();
});

/**
 * End every process still running under a profile built for the container directory
 * `dir` (the parent of its `home` and `tmp`), and report whether the sweep completed. A
 * command can detach a process from the shell, out of its process tree and session, but
 * not out of its sandbox, so the process is found by what its profile allows: reading
 * `dir/home` but not `dir`, which holds only this container (see `confinedSandboxKill`
 * in crates/pi-natives). The sweep fails when the process table cannot be read, or when
 * processes keep appearing after repeated kills.
 */
export function endConfinedContainerProcesses(dir: string): boolean {
	const home = path.join(dir, "home");
	if (!fs.existsSync(home)) return true;
	try {
		getConfineSandboxNativeBindings().confinedSandboxKill(home, dir);
		return true;
	} catch (error) {
		logger.warn("Could not end the processes of a confined shell container", { dir, error: String(error) });
		return false;
	}
}

/**
 * End the processes of every container under `parent`, then remove it. A parent whose
 * sweep did not complete stays: its container directories are what identifies the
 * surviving processes, so the next gjc process's stale-container sweep can retry.
 */
function removeContainerParent(parent: string): void {
	let names: string[];
	try {
		names = fs.readdirSync(parent);
	} catch {
		return;
	}
	let ended = true;
	for (const name of names) {
		if (name.startsWith("c-") && !endConfinedContainerProcesses(path.join(parent, name))) ended = false;
	}
	if (ended) fs.rmSync(parent, { recursive: true, force: true });
}

/** `gjc-confine-<pid>-<random>`: the container parent of the gjc process `<pid>`. */
const CONTAINER_PARENT_PATTERN = /^gjc-confine-(\d+)-[^/]+$/;

/** File in a container parent recording its owner's process incarnation. */
export const CONFINED_CONTAINER_OWNER_FILE = "owner-incarnation";

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function containerOwnerIncarnation(parent: string): string | undefined {
	try {
		const value = fs.readFileSync(path.join(parent, CONFINED_CONTAINER_OWNER_FILE), "utf8").trim();
		return isProcessIncarnation(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Create the process container parent with its owner incarnation recorded before it
 * becomes visible to another process's stale-container sweep.
 */
function createContainerParent(tmpdir: string): string {
	const staging = fs.mkdtempSync(path.join(tmpdir, `.gjc-confine-${process.pid}-`));
	try {
		const incarnation = processIncarnation(process.pid);
		if (incarnation !== undefined)
			fs.writeFileSync(path.join(staging, CONFINED_CONTAINER_OWNER_FILE), `${incarnation}\n`);
		const parent = path.join(tmpdir, path.basename(staging).slice(1));
		fs.renameSync(staging, parent);
		return parent;
	} catch (error) {
		fs.rmSync(staging, { recursive: true, force: true });
		throw error;
	}
}

/**
 * Remove container parents left by gjc processes that died without running their
 * postmortem (a hard kill), ending the processes their shells detached first. A live
 * pid keeps its parent unless it names another incarnation than the one recorded at
 * creation: a reused pid's parent is swept like a dead one. When either incarnation
 * cannot be read the parent stays, so a live session's processes are never ended on a
 * guess.
 */
export function removeStaleConfinedShellContainers(tmpdir: string): void {
	let names: string[];
	try {
		names = fs.readdirSync(tmpdir);
	} catch {
		return;
	}
	for (const name of names) {
		const pid = Number(CONTAINER_PARENT_PATTERN.exec(name)?.[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0) continue;
		const stale = path.join(tmpdir, name);
		try {
			const stat = fs.lstatSync(stale);
			if (!stat.isDirectory() || stat.uid !== process.getuid?.()) continue;
			if (pidAlive(pid)) {
				const live = processIncarnation(pid);
				const recorded = containerOwnerIncarnation(stale);
				if (live === undefined || recorded === undefined || live === recorded) continue;
			}
			removeContainerParent(stale);
		} catch {
			// Another process removed it first, or it is not ours to remove.
		}
	}
}

/**
 * The container directories for `root`, created on first use and removed when the
 * process exits, after the processes still running in them are ended. Every command of
 * a session shares them, the way commands in one container share its filesystem.
 * Parents a killed process left behind are removed, and their processes ended, when the
 * next process creates its own.
 */
/**
 * Refuse a host path (the temp directory or a container directory) that lies inside
 * `root` or any root already confined in this process: another confined root could
 * otherwise read or modify its session's private container.
 */
function containerHostPathRefusal(root: string, candidate: string, label: string): string | undefined {
	const roots = [root, ...containers.keys()];
	const pinned = WorkspaceConfinement.rootContaining(candidate);
	if (pinned !== undefined) roots.push(pinned);
	for (const confined of roots) {
		if (!pathEscapesWorkspace(confined, candidate)) {
			return `--confine refused: gjc's confined shell ${label} (${candidate}) is inside the confined session root (${confined}). Set TMPDIR to a directory outside every confined root.`;
		}
	}
	return undefined;
}

export function confinedShellContainer(root: string): ConfinedShellContainer {
	const key = path.resolve(root);
	const existing = containers.get(key);
	if (existing) return existing;
	const rootRefusal = confinedRootRefusal(key);
	if (rootRefusal) throw new Error(rootRefusal);
	if (containerParent) {
		const refusal = containerHostPathRefusal(key, containerParent, "container directory");
		if (refusal) throw new Error(refusal);
	} else {
		const tmpdir = fs.realpathSync(os.tmpdir());
		const tmpdirRefusal = containerHostPathRefusal(key, tmpdir, "temporary directory");
		if (tmpdirRefusal) throw new Error(tmpdirRefusal);
		removeStaleConfinedShellContainers(tmpdir);
		const parent = createContainerParent(tmpdir);
		const parentRefusal = containerHostPathRefusal(key, parent, "container directory");
		if (parentRefusal) {
			fs.rmSync(parent, { recursive: true, force: true });
			throw new Error(parentRefusal);
		}
		reserveConfinedHostPath(parent);
		containerParent = parent;
	}
	const dir = fs.mkdtempSync(path.join(containerParent, "c-"));
	const home = path.join(dir, "home");
	const tmp = path.join(dir, "tmp");
	fs.mkdirSync(home, { mode: 0o700 });
	fs.mkdirSync(tmp, { mode: 0o700 });
	const container = { home, tmp, homeId: directoryId(home), tmpId: directoryId(tmp) };
	containers.set(key, container);
	return container;
}

/** `"<dev>:<ino>"` of the directory at `dir` itself; throws when `dir` is not a directory (a link included). */
function directoryId(dir: string): string {
	const stat = fs.lstatSync(dir, { bigint: true });
	if (!stat.isDirectory()) throw new Error(`Not a directory: ${dir}`);
	return `${stat.dev}:${stat.ino}`;
}

/**
 * Fail when a container directory is no longer the one created for it. The sandbox
 * cannot rename, remove, or replace either directory (see {@link pinnedEntryDeny}); this
 * catches anything that did anyway before a command runs with a profile that names it.
 */
function assertContainerIntact(container: ConfinedShellContainer): void {
	for (const [dir, id] of [
		[container.home, container.homeId],
		[container.tmp, container.tmpId],
	] as const) {
		let current: string | undefined;
		try {
			current = directoryId(dir);
		} catch {
			current = undefined;
		}
		if (current !== id) {
			throw new Error(
				`The confined shell's private directory ${dir} was moved or replaced; restart the session to get a new one.`,
			);
		}
	}
}

/**
 * How far a confined shell may reach the network, an operator choice per launch
 * (never the model's): the CLI `--confine-network` flag or the SDK's
 * `confineNetwork` option. Default `"none"`.
 *
 * - `"none"`: no IP networking at all (no outbound, no inbound, no bind, no DNS
 *   socket). Unix sockets inside the session root and the private container stay
 *   allowed, as in every mode.
 * - `"internet"`: outbound IPv4 to other hosts and DNS resolution are allowed;
 *   this host is denied, through loopback or its own address (Seatbelt's
 *   `localhost` matches both), and nothing may listen (no inbound, no bind).
 *   IPv6 is denied: Seatbelt filters a remote address only as `localhost` or
 *   `*`, and an IPv4-mapped IPv6 address of this host (`::ffff:127.0.0.1`) is not
 *   `localhost` to it. Clients fall back to IPv4.
 * - `"open"`: unrestricted IP networking, matching a session with no network
 *   boundary at all (outbound, inbound, bind, and loopback all reachable).
 */
export type ConfineNetworkMode = "none" | "internet" | "open";

/**
 * Network rules per {@link ConfineNetworkMode}. `"internet"`'s denies must follow
 * its outbound allow: later rules win. It denies IPv6 by protocol (`tcp6`, `udp6`):
 * `(remote ip6 ...)` would also match IPv4 here. The AF_SYSTEM socket and the
 * mDNSResponder unix socket are DNS-resolution plumbing, needed only where IP
 * networking itself is allowed.
 */
const NETWORK_MODE_RULES: Record<ConfineNetworkMode, readonly string[]> = {
	none: [],
	internet: [
		'(allow network-outbound (remote ip "*:*"))',
		'(deny network-outbound (remote ip "localhost:*"))',
		'(deny network-outbound (remote tcp6 "*:*") (remote udp6 "*:*"))',
		"(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))",
		'(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
	],
	open: [
		'(allow network-outbound (remote ip "*:*"))',
		'(allow network-inbound (local ip "*:*"))',
		'(allow network-bind (local ip "*:*"))',
		"(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))",
		'(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
	],
};

/**
 * macOS Seatbelt profile for a confined session.
 *
 * Closed by default, like a container: the command tree may read the OS and system-wide
 * tools, and read and write the session root and its private container home and temp
 * directory. It cannot read the host user's files, other processes' state or
 * environment, the keychain, or launchd and other host services that would run work
 * outside the sandbox. Its reach onto the network is `networkMode` ({@link
 * ConfineNetworkMode}); default `"none"`, no IP networking at all.
 *
 * `root` and the container's paths go into the profile as given; they must be canonical
 * (the root as {@link WorkspaceConfinement} pinned it). Seatbelt checks every access
 * against the resolved path, so a link later planted at one of these names leads
 * nowhere the profile does not already allow.
 */
export function confineSandboxProfile(
	root: string,
	container: Pick<ConfinedShellContainer, "home" | "tmp">,
	networkMode: ConfineNetworkMode = "none",
): string {
	const confinedRoot = seatbeltPath(root);
	const home = seatbeltPath(container.home);
	const tmp = seatbeltPath(container.tmp);
	const writable = [confinedRoot, home, tmp];
	return [
		"(version 1)",
		"(deny default)",
		// Process tree. Children inherit the profile; signals and process inspection stay
		// inside the sandbox, so the host gjc process and its environment are unreachable.
		"(allow process-exec)",
		"(allow process-fork)",
		"(allow signal (target same-sandbox))",
		"(allow process-info* (target same-sandbox))",
		SYSCTL_READ_RULE,
		'(allow sysctl-write (sysctl-name "kern.grade_cputype"))',
		'(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))',
		'(allow system-mac-syscall (mac-policy-name "vnguard"))',
		'(allow system-mac-syscall (require-all (mac-policy-name "Sandbox") (mac-syscall-number 67)))',
		"(allow ipc-posix-sem)",
		'(allow ipc-posix-shm-read* (ipc-posix-name "apple.shm.notification_center"))',
		// Only stateless system services. The keychain (SecurityServer), launchd job
		// submission, LaunchServices, the pasteboard, and Apple Events are not listed.
		`(allow mach-lookup ${MACH_SERVICES.map(name => `(global-name ${quote(name)})`).join(" ")})`,
		// Network: `networkMode` decides IP reach (none by default); unix sockets stay
		// allowed only inside the root and the container, so host agents (ssh-agent,
		// docker) stay closed regardless of mode.
		...NETWORK_MODE_RULES[networkMode],
		...writable.map(dir => `(allow network* (local unix-socket (subpath ${quote(dir)})))`),
		...writable.map(dir => `(allow network-outbound (remote unix-socket (subpath ${quote(dir)})))`),
		// Files the system needs to start and run tools.
		"(allow file-map-executable)",
		'(allow file-read* (literal "/"))',
		...SYSTEM_READ_SUBPATHS.map(dir => `(allow file-read* (subpath ${quote(dir)}))`),
		// Stores of user and service data under the system paths stay closed: the system
		// keychains, and Homebrew's service databases and configuration (TLS roots excepted).
		'(deny file-read* (subpath "/Library/Keychains"))',
		// The Data volume is mounted beneath /System on macOS and holds the user's files,
		// so the /System read grant must not expose it through that pathname.
		'(deny file-read* (subpath "/System/Volumes/Data"))',
		'(deny file-read* (subpath "/opt/homebrew/var") (subpath "/opt/homebrew/etc") (subpath "/usr/local/var") (subpath "/usr/local/etc"))',
		'(allow file-read* (regex #"^/(opt/homebrew|usr/local)/etc/(openssl[^/]*|ca-certificates)(/|$)"))',
		// The root-owned links `/etc`, `/var`, `/tmp` and the files behind them that
		// DNS and the developer-tool shims read.
		'(allow file-read* (literal "/etc") (literal "/var") (literal "/tmp") (literal "/opt"))',
		'(allow file-read* (literal "/private/var/run/resolv.conf") (literal "/private/var/db/xcode_select_link"))',
		'(allow file-read* (subpath "/private/var/db/timezone"))',
		...writable.map(dir => `(allow file-read* file-write* (subpath ${quote(dir)}))`),
		pinnedEntryDeny(writable),
		GJC_CONTROL_WRITE_DENY,
		BUN_CONFIG_WRITE_DENY,
		...GJC_CONTROL_READ_DENY,
		// git and realpath(3) stat every ancestor of the working directory. Metadata
		// only: listing or reading an ancestor stays denied.
		...[...new Set(writable.flatMap(ancestorsOf))].map(dir => `(allow file-read-metadata (literal ${quote(dir)}))`),
		// Character devices that hold no data.
		'(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
		// Terminals stay closed, though `/dev` is readable: the user's other terminal
		// sessions are their own `ttys` devices, and reading one would take its input.
		// Interactive PTY commands are refused before the sandbox starts.
		TERMINAL_DEVICE_DENY,
		// The /usr/bin developer-tool shims (git, cc, make) look their tool up in a cache
		// in the host's per-user temp directory. The sandbox may read that cache but never
		// write it: unsandboxed shims, the user's own terminal included, trust what it
		// says to run. The confined PATH lists the developer tools directly instead.
		'(allow file-read* (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db$"))',
	].join("\n");
}

/**
 * `(subpath DIR)` also covers DIR's own directory entry, so without this the sandbox
 * could rename DIR away, or remove it, and put a link to any host directory in its
 * place. The root and the container directories keep their names and identities; what
 * lies beneath them stays writable, and so do their times, modes, and attributes, which
 * archive tools restore. Later rules win, so this follows the rules that allow writing.
 */
function pinnedEntryDeny(dirs: readonly string[]): string {
	return `(deny file-write-unlink file-write-create ${dirs.map(dir => `(literal ${quote(dir)})`).join(" ")})`;
}

/**
 * gjc keeps its session state and reads project configuration under `.gjc` from the
 * unsandboxed host by pathname, so sandboxed code may not create, change, or replace
 * `.gjc` at any depth (a symlink there would redirect the host's writes). Matched without
 * case: the default macOS volume resolves `.GJC` to the same directory. Later rules win,
 * so this follows the rules that open the root for writing.
 */
const GJC_CONTROL_WRITE_DENY = '(deny file-write* (regex #"/[.][Gg][Jj][Cc](/|$)"))';

/**
 * Bun loads `bunfig.toml` from the directory a source-run gjc starts in, and runs the
 * code it preloads in the unsandboxed host before gjc does anything. Sandboxed code may
 * not create, change, or replace one at any depth; matched without case, as above, and
 * with the `fi` ligature (U+FB01), which the volume also folds to `fi`. A dotless `ı`
 * is refused too, as the host-side check folds it to `i`.
 */
const BUN_CONFIG_WRITE_DENY =
	'(deny file-write* (regex #"/[Bb][Uu][Nn]([Ff]([Ii]|\u0131)|\uFB01)[Gg][.][Tt][Oo][Mm][Ll](/|$)"))';

/**
 * Nothing under `.gjc` is the model's to read: the unsandboxed host keeps there the
 * transcripts, tool artifacts, and workflow state of gjc sessions run in the directory,
 * and an unconfined one may have recorded files from outside the root; any gjc session
 * also publishes there (`.gjc/state/sdk`) the endpoint and token that drive it outside
 * the sandbox. Sandboxed code may not list `.gjc` or read anything beneath it, at any
 * depth, matched without case. Its own entry stays visible to `stat`, so `git status`
 * and `ls -la` still see that it exists.
 */
const GJC_CONTROL_READ_DENY = [
	'(deny file-read* (regex #"/[.][Gg][Jj][Cc]/"))',
	'(deny file-read-data (regex #"/[.][Gg][Jj][Cc]$"))',
] as const;

/**
 * Every terminal device: the pseudo-terminal master, its `ttys` replicas (each a
 * terminal session of the user's), and the legacy BSD pairs. Only the opening process's
 * own controlling terminal, `/dev/tty`, stays open.
 */
const TERMINAL_DEVICE_DENY =
	'(deny file-read* file-write* file-ioctl (literal "/dev/ptmx") (regex #"^/dev/(ttys[0-9]+|tty[p-w][0-9a-f]|pty[p-w][0-9a-f])$"))';

/** Ignore files a walker reads above its start directory; only these names are opened there. */
const ANCESTOR_IGNORE_FILES = [".gitignore", ".ignore", ".rgignore", ".git", ".git/info/exclude"] as const;

/**
 * Seatbelt profile the `search`/`find` walk worker applies to itself after loading its
 * code. Every pathname the native walker opens is then checked by the kernel against
 * the session root, so a directory swapped for a symlink between the tool's path check
 * and the walk cannot lead it outside. Above the root only metadata and ignore files
 * are readable, which keeps parent `.gitignore` rules in effect. The user's global git
 * excludes are not read, as in the confined shell. With `writable`, files beneath the
 * root may also be written, for an `ast_edit` apply. `root` must be the canonical root
 * {@link WorkspaceConfinement} pinned, as for {@link confineSandboxProfile}.
 *
 * Closed by default, like the shell's: the worker parses model-written files, so beyond
 * these files it may only inspect and signal itself and read the kernel and hardware
 * values its runtime queries. No service, network, other process, or new program.
 */
export function confineWalkProfile(root: string, writable = false): string {
	const confinedRoot = seatbeltPath(root);
	const ancestors = ancestorsOf(confinedRoot);
	return [
		"(version 1)",
		"(deny default)",
		"(allow process-info* (target self))",
		"(allow signal (target self))",
		SYSCTL_READ_RULE,
		"(allow file-map-executable)",
		'(allow file-read* (literal "/"))',
		`(allow file-read* (subpath ${quote(confinedRoot)}))`,
		// The root-owned links in front of `/private`: a root there may be spelled through them.
		'(allow file-read* (literal "/etc") (literal "/var") (literal "/tmp"))',
		...ancestors.map(dir => `(allow file-read-metadata (literal ${quote(dir)}))`),
		...ancestors.flatMap(dir =>
			ANCESTOR_IGNORE_FILES.map(name => `(allow file-read* (literal ${quote(path.join(dir, name))}))`),
		),
		'(allow file-read* file-write* (literal "/dev/null"))',
		...(writable
			? [
					`(allow file-write* (subpath ${quote(confinedRoot)}))`,
					pinnedEntryDeny([confinedRoot]),
					GJC_CONTROL_WRITE_DENY,
					BUN_CONFIG_WRITE_DENY,
				]
			: []),
		...GJC_CONTROL_READ_DENY,
	].join("\n");
}

const MACH_SERVICES = [
	"com.apple.system.opendirectoryd.libinfo",
	"com.apple.system.opendirectoryd.membership",
	"com.apple.system.DirectoryService.libinfo_v1",
	"com.apple.bsd.dirhelper",
	"com.apple.system.logger",
	"com.apple.logd",
	"com.apple.diagnosticd",
	"com.apple.system.notification_center",
	"com.apple.PowerManagement.control",
	"com.apple.trustd",
	"com.apple.trustd.agent",
	"com.apple.ocspd",
	"com.apple.networkd",
	"com.apple.SystemConfiguration.DNSConfiguration",
	"com.apple.SystemConfiguration.configd",
] as const;

// Hardware and kernel identity tools query at startup. `kern.procargs*` (another
// process's arguments and environment) is not among them.
const SYSCTL_READ_RULE = `(allow sysctl-read ${[
	"hw.activecpu",
	"hw.byteorder",
	"hw.cacheconfig",
	"hw.cachelinesize_compat",
	"hw.cpufamily",
	"hw.cpufrequency",
	"hw.cpufrequency_compat",
	"hw.cputype",
	"hw.l1dcachesize_compat",
	"hw.l1icachesize_compat",
	"hw.l2cachesize_compat",
	"hw.l3cachesize_compat",
	"hw.logicalcpu",
	"hw.logicalcpu_max",
	"hw.machine",
	"hw.memsize",
	"hw.model",
	"hw.ncpu",
	"hw.nperflevels",
	"hw.packages",
	"hw.pagesize",
	"hw.pagesize_compat",
	"hw.physicalcpu",
	"hw.physicalcpu_max",
	"hw.tbfrequency_compat",
	"hw.vectorunit",
	"machdep.cpu.brand_string",
	"kern.argmax",
	"kern.hostname",
	"kern.maxfilesperproc",
	"kern.maxproc",
	"kern.ngroups",
	"kern.osproductversion",
	"kern.osrelease",
	"kern.ostype",
	"kern.osvariant_status",
	"kern.osversion",
	"kern.secure_kernel",
	"kern.sysv.semmns",
	"kern.usrstack64",
	"kern.version",
	"sysctl.proc_cputype",
	"vm.loadavg",
]
	.map(name => `(sysctl-name ${quote(name)})`)
	.join(
		" ",
	)} (sysctl-name-prefix "hw.optional.") (sysctl-name-prefix "hw.perflevel") (sysctl-name-prefix "kern.proc.pgrp.") (sysctl-name-prefix "kern.proc.pid.") (sysctl-name-prefix "net.routetable."))`;

/** Host variables a fresh container would also have: locale, terminal, and identity names. */
const HOST_ENV_PASSTHROUGH = /^(?:LANG|LC_[A-Z]+|TERM|COLORTERM|TZ|USER|LOGNAME)$/;

/**
 * The environment of a confined command: nothing inherited from the gjc process except
 * locale and terminal names, `PATH` reduced to directories the sandbox can read (with
 * the selected developer tools listed ahead of their `/usr/bin` shims), the container
 * home and temp directory, and `commandEnv` (gjc's per-command variables and the
 * caller's explicit `env`). Host credentials in the gjc environment never reach it.
 */
export function confinedShellEnv(
	root: string,
	container: Pick<ConfinedShellContainer, "home" | "tmp">,
	commandEnv: Readonly<Record<string, string | undefined>> = {},
	hostEnv: Readonly<Record<string, string | undefined>> = process.env,
	developerBin: string | undefined = selectedDeveloperToolsBin(),
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(hostEnv)) {
		if (value !== undefined && HOST_ENV_PASSTHROUGH.test(key)) env[key] = value;
	}
	env.PATH = confinedPath(root, hostEnv.PATH, developerBin);
	env.HOME = container.home;
	env.TMPDIR = `${container.tmp}/`;
	env.SHELL = "/bin/sh";
	// No host git configuration: the system file is skipped, and the global one is
	// looked up in the empty container home.
	env.GIT_CONFIG_NOSYSTEM = "1";
	for (const [key, value] of Object.entries(commandEnv)) {
		if (value !== undefined) env[key] = value;
	}
	return env;
}

const DEFAULT_CONFINED_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;

function isSandboxReadable(root: string, entry: string): boolean {
	return [...SYSTEM_READ_SUBPATHS, path.resolve(root)].some(dir => entry === dir || entry.startsWith(`${dir}/`));
}

function confinedPath(root: string, hostPath: string | undefined, developerBin: string | undefined): string {
	const entries = (hostPath ?? "").split(":").filter(entry => entry && isSandboxReadable(root, entry));
	const kept = entries.length > 0 ? [...new Set(entries)] : [...DEFAULT_CONFINED_PATH];
	// The `/usr/bin` shims of the developer tools resolve them through a cache the sandbox
	// may not write; listing the selected tools first runs them without the shim.
	if (developerBin && isSandboxReadable(root, developerBin) && !kept.includes(developerBin)) {
		const shims = kept.indexOf("/usr/bin");
		kept.splice(shims < 0 ? kept.length : shims, 0, developerBin);
	}
	return kept.join(":");
}

/** Root-owned link to the developer directory `xcode-select` chose. */
const XCODE_SELECT_LINK = "/private/var/db/xcode_select_link";

/**
 * The selected developer directory's `usr/bin` (Command Line Tools or Xcode), read from
 * the root-owned `xcode-select` link rather than the environment, or `undefined` when
 * none is installed or this is not macOS.
 */
export function selectedDeveloperToolsBin(): string | undefined {
	if (process.platform !== "darwin") return undefined;
	try {
		const bin = path.join(fs.realpathSync(XCODE_SELECT_LINK), "usr", "bin");
		return fs.statSync(bin).isDirectory() ? bin : undefined;
	} catch {
		return undefined;
	}
}

const TRUSTED_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const TRUSTED_ENV = "/usr/bin/env";

/** At most this many hard-linked files are named in a refusal. */
const HARD_LINK_REFUSAL_PATHS = 5;

/**
 * A Seatbelt profile checks pathnames, so a hard link gives the sandboxed shell a second,
 * allowed name for a file the profile protects by name. Walk the root and count the
 * links that name each multiply linked inode. When the in-root count is less than its
 * link count, at least one alias lies outside the root, and the shell could read or
 * overwrite that outside file. When any of its names lies under `.gjc` or is a
 * `bunfig.toml` (folded as the volume folds names), every other name, inside the root
 * too, would let the shell write the host's control state or Bun configuration, or read
 * an SDK endpoint token, past the profile's denials. Either refuses the shell. The
 * sandbox itself refuses to create such a link, so only one placed by the user or a host
 * process is found here. The walk runs before every command, so its cost grows with the
 * number of files beneath the root, and it uses an explicit stack, so a deep tree cannot
 * exhaust the call stack. The refusal names several offending files at once, so a tree
 * of linked files (a package store linked into the root, for one) can be fixed in one
 * pass.
 */
export function confinedShellHardLinkRefusal(root: string): string | undefined {
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(root);
	} catch (error) {
		return `Confined shell refused: cannot inspect the confined root ${root} for hard links: ${error instanceof Error ? error.message : String(error)}`;
	}
	const linked = new Map<
		string,
		{ count: bigint; nlink: bigint; path: string; protectedPath?: string; unprotectedName: boolean }
	>();
	const pending = [realRoot];
	for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			return `Confined shell refused: cannot inspect ${dir} for hard links: ${error instanceof Error ? error.message : String(error)}`;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			let stat: fs.BigIntStats;
			try {
				stat = fs.lstatSync(full, { bigint: true });
			} catch (error) {
				return `Confined shell refused: cannot inspect ${full} for hard links: ${error instanceof Error ? error.message : String(error)}`;
			}
			if (stat.isDirectory()) {
				pending.push(full);
				continue;
			}
			if (stat.nlink <= 1n) continue;
			const key = `${stat.dev}:${stat.ino}`;
			const relative = path.relative(realRoot, full);
			const protectedPath = isGjcControlPath(relative) || isBunConfigPath(relative) ? full : undefined;
			const record = linked.get(key);
			if (record) {
				record.count += 1n;
				record.protectedPath ??= protectedPath;
				record.unprotectedName ||= protectedPath === undefined;
			} else
				linked.set(key, {
					count: 1n,
					nlink: stat.nlink,
					path: full,
					protectedPath,
					unprotectedName: protectedPath === undefined,
				});
		}
	}
	const records = [...linked.values()];
	const outside = records.filter(record => record.count < record.nlink);
	const aliased = records.filter(
		record => record.count >= record.nlink && record.protectedPath !== undefined && record.unprotectedName,
	);
	if (outside.length === 0 && aliased.length === 0) return undefined;
	const reasons: string[] = [];
	if (outside.length > 0) {
		const named = outside
			.slice(0, HARD_LINK_REFUSAL_PATHS)
			.map(record => `${record.path} (${record.nlink} links, ${record.count} inside the root)`)
			.join(", ");
		const more =
			outside.length > HARD_LINK_REFUSAL_PATHS ? ` and ${outside.length - HARD_LINK_REFUSAL_PATHS} more` : "";
		reasons.push(
			`${outside.length === 1 ? "a file is" : `${outside.length} files are`} hard-linked to a name outside the confined root ${root}: ${named}${more}`,
		);
	}
	if (aliased.length > 0) {
		const named = aliased
			.slice(0, HARD_LINK_REFUSAL_PATHS)
			.map(record => `${record.protectedPath} (${record.nlink} links)`)
			.join(", ");
		const more =
			aliased.length > HARD_LINK_REFUSAL_PATHS ? ` and ${aliased.length - HARD_LINK_REFUSAL_PATHS} more` : "";
		reasons.push(
			`${aliased.length === 1 ? "a file" : `${aliased.length} files`} under \`.gjc\` or named \`bunfig.toml\` ${aliased.length === 1 ? "has" : "have"} another name inside the root that the sandbox does not protect: ${named}${more}`,
		);
	}
	return `Confined shell refused: ${reasons.join("; ")}. Replace those links with copies before running a confined shell command.`;
}

export function sandboxExecAvailable(): boolean {
	return process.platform === "darwin" && fs.existsSync(TRUSTED_SANDBOX_EXEC);
}

/**
 * Run `command` inside the confined-session sandbox with a cleared environment.
 * Every argument is quoted separately, so metacharacters in the command stay inside
 * the sandboxed process instead of being parsed by the outer shell.
 *
 * The profile names the root {@link WorkspaceConfinement} pinned for `root`, checked
 * to still be that directory, and the container created for it. `sandbox-exec` itself
 * starts with an empty environment: it runs unsandboxed until it applies the profile,
 * so variables the model chose (`DYLD_*`, `Malloc*`) are set by a second `env -i`
 * inside the sandbox.
 *
 * `networkMode` ({@link ConfineNetworkMode}) is the operator's launch choice, never the
 * model's; default `"none"`.
 */
export function sandboxedShellCommand(
	command: string,
	root: string,
	commandEnv?: Readonly<Record<string, string | undefined>>,
	networkMode: ConfineNetworkMode = "none",
): string {
	if (!sandboxExecAvailable()) {
		throw new Error(
			`Confined sessions require a process sandbox, which this build only provides on macOS (got ${process.platform}).`,
		);
	}
	const pinnedRoot = WorkspaceConfinement.forRoot(root).verifiedRoot().realPath;
	const hardLinkRefusal = confinedShellHardLinkRefusal(pinnedRoot);
	if (hardLinkRefusal) throw new Error(hardLinkRefusal);
	const container = confinedShellContainer(root);
	assertContainerIntact(container);
	const env = confinedShellEnv(pinnedRoot, container, commandEnv);
	const assignments = Object.entries(env)
		.filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
		.map(([key, value]) => shellQuote(`${key}=${value}`));
	return [
		TRUSTED_ENV,
		"-i",
		TRUSTED_SANDBOX_EXEC,
		"-p",
		shellQuote(confineSandboxProfile(pinnedRoot, container, networkMode)),
		TRUSTED_ENV,
		"-i",
		...assignments,
		"/bin/sh",
		"-c",
		shellQuote(command),
	].join(" ");
}

/** Every directory above `dir`, excluding `/` itself. */
function ancestorsOf(dir: string): string[] {
	const ancestors: string[] = [];
	for (let parent = path.dirname(dir); parent !== path.dirname(parent); parent = path.dirname(parent)) {
		ancestors.push(parent);
	}
	return ancestors;
}

/** `value` for a profile, which the caller has already made canonical; it is never resolved again here. */
function seatbeltPath(value: string): string {
	const resolved = path.resolve(value);
	if (UNSAFE_PROFILE_PATH.test(resolved)) {
		throw new Error(`Confined session root cannot be expressed in a sandbox profile: ${resolved}`);
	}
	return resolved;
}

function quote(value: string): string {
	return JSON.stringify(value);
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}
