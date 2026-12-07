/**
 * Whether a native sidecar prune can mark and remove where these tests keep their homes, for the
 * session-owner pruning tests.
 *
 * A prune neither marks nor removes (`in_use`) when it cannot trust what it sees:
 * - on Linux outside the host's initial PID namespace (a container: `nested_pid_namespace`), since
 *   it cannot see every process;
 * - when the sidecars are not on a local filesystem it trusts (`non_local_filesystem`): on Linux
 *   ext2/3/4, XFS, Btrfs, tmpfs, F2FS, ZFS or bcachefs; on macOS APFS or HFS+ (the test temp
 *   directory always is one there);
 * - while this host runs a file server (`file_server_running`): NFS, Samba, ksmbd, netatalk,
 *   NFS-Ganesha, or macOS file sharing.
 *
 * The tests that mark or remove run only where a prune can. On Linux CI they always run, so a
 * runner where pruning cannot work fails them loudly, with the prune's code, instead of skipping.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

/** `stat -f -c %T` names of the Linux filesystems a prune trusts. */
const LOCAL_LINUX_FILESYSTEMS = new Set(["ext2/ext3", "xfs", "btrfs", "tmpfs", "f2fs", "zfs", "bcachefs"]);
/** Process names of the file servers a prune refuses to run beside. */
const FILE_SERVERS = new Set(["nfsd", "smbd", "ksmbd", "afpd", "ganesha.nfsd", "AppleFileServer"]);

async function fileServerRunning(): Promise<boolean> {
	const listed = await $`ps -A -o comm=`.nothrow().quiet().text();
	return listed.split("\n").some(line => {
		const name = path.basename(line.trim());
		return FILE_SERVERS.has(name) || name.startsWith("ksmbd:");
	});
}

async function linuxPrunes(): Promise<boolean> {
	if ((await fs.readlink("/proc/self/ns/pid").catch(() => "")) !== `pid:[${0xefff_fffc}]`) return false;
	const filesystem = (await $`stat -f -c %T ${os.tmpdir()}`.nothrow().quiet().text()).trim();
	return LOCAL_LINUX_FILESYSTEMS.has(filesystem);
}

export const prunesHere =
	(process.platform === "linux" && Boolean(process.env.CI)) ||
	(process.platform === "darwin" && !(await fileServerRunning())) ||
	(process.platform === "linux" && (await linuxPrunes()) && !(await fileServerRunning()));
