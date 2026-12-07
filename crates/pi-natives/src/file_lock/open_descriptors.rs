//! Whether a process of this user other than this one holds a descriptor open
//! on a file, for the removal barrier of a sidecar prune.
//!
//! The answer errs towards "open": a process of this user whose descriptors
//! cannot be read counts as holding the file, so a prune never unlinks on a
//! guess. Processes of other users are skipped, because every gjc acquire
//! refuses a sidecar this user does not own, so none of them can hold one.
//! This process is skipped too: its own acquires recheck their path after
//! locking, and a prune of a sidecar never runs beside a claim of it here. So
//! are some processes of this user that the kernel keeps its descriptors from:
//! on Linux, zombies and exiting processes, and non-dumpable ones, ones with
//! other user or group ids and ones holding capabilities this process lacks,
//! unless named like gjc or Bun; on macOS, Apple platform binaries.
//!
//! The scan sees only this host, and on Linux only this PID namespace. A
//! pruner outside the host's initial PID namespace (in a container or a
//! sandbox) would see none of the processes outside its own, so it does not
//! prune at all ([`sees_every_process`]), and neither does one whose sidecars
//! are not on a trusted local filesystem ([`local_filesystem`]), or one on a
//! host that runs a file server ([`file_server`]). The other way round is not
//! covered: a process in a container while the pruner runs outside it, or on
//! another host reaching this one through a file server not recognised by
//! name, is not seen.

use std::{ffi::CStr, fs::Metadata};

/// Fixed codes for why a removal must wait, with no pids or paths in them.
pub mod reason {
	/// A process of this user holds a descriptor on the file.
	pub const OPEN_ELSEWHERE: &str = "open_elsewhere";
	/// The pruner is not in the host's initial PID namespace, or cannot tell.
	pub const NESTED_PID_NAMESPACE: &str = "nested_pid_namespace";
	/// The list of processes could not be read.
	pub const PROCESS_LIST_UNREADABLE: &str = "process_list_unreadable";
	/// `/proc` is mounted to hide processes (`hidepid=` other than `0`/`off`, or
	/// `subset=pid`), so a file server run by another user could be hidden. A
	/// mount option, unlike a failed listing, does not change while gjc runs.
	pub const PROC_HIDES_PROCESSES: &str = "proc_hides_processes";
	/// A process of this user, or its list of descriptors, could not be read.
	pub const PROCESS_UNREADABLE: &str = "process_unreadable";
	/// One descriptor of a process of this user could not be followed.
	#[cfg_attr(not(target_os = "linux"), allow(dead_code, reason = "Linux only"))]
	pub const DESCRIPTOR_UNREADABLE: &str = "descriptor_unreadable";
	/// A process of this user named like gjc or Bun hides its descriptors.
	#[cfg_attr(not(target_os = "linux"), allow(dead_code, reason = "Linux only"))]
	pub const GJC_UNREADABLE: &str = "gjc_unreadable";
	/// The sidecars are not on a local filesystem this prune trusts.
	pub const NON_LOCAL_FILESYSTEM: &str = "non_local_filesystem";
	/// This host runs a file server that can serve its files to another host.
	pub const FILE_SERVER_RUNNING: &str = "file_server_running";
}

/// Whether the filesystem holding `directory` is a local one this prune trusts
/// with its mark (unix mode bits), its mark's age (ctime, from this host's
/// clock) and its descriptor scan (every opener is on this host). A network
/// filesystem fails all three: an opener on another host is invisible, and a
/// file server whose clock lags makes a fresh mark look old. So only an
/// allowlist counts, and anything else or unknown does not.
pub fn local_filesystem(directory: &CStr) -> bool {
	#[cfg(test)]
	if let Some(assumed) = ASSUME_LOCAL_FILESYSTEM.with(std::cell::Cell::get) {
		return assumed;
	}
	let mut filesystem = std::mem::MaybeUninit::<libc::statfs>::zeroed();
	// SAFETY: `directory` is NUL-terminated and `filesystem` has room for one
	// `statfs`.
	if unsafe { libc::statfs(directory.as_ptr(), filesystem.as_mut_ptr()) } != 0 {
		return false;
	}
	// SAFETY: `statfs` filled it in.
	platform::trusted(&unsafe { filesystem.assume_init() })
}

/// [`local_filesystem`] for the filesystem `file` is on, read from its
/// descriptor, so a directory swapped for a mount between the check and the
/// open cannot slip through.
pub fn local_file(file: &std::fs::File) -> bool {
	#[cfg(test)]
	if let Some(assumed) = ASSUME_LOCAL_FILESYSTEM.with(std::cell::Cell::get) {
		return assumed;
	}
	let mut filesystem = std::mem::MaybeUninit::<libc::statfs>::zeroed();
	// SAFETY: `file` owns a live descriptor and `filesystem` has room for one
	// `statfs`.
	if unsafe { libc::fstatfs(std::os::fd::AsRawFd::as_raw_fd(file), filesystem.as_mut_ptr()) } != 0
	{
		return false;
	}
	// SAFETY: `fstatfs` filled it in.
	platform::trusted(&unsafe { filesystem.assume_init() })
}

/// Process names (`comm`, truncated as the kernel keeps them) of file servers
/// that can serve this host's files to another: an opener there is invisible to
/// the descriptor scan (the in-kernel NFS server holds its opens itself, and
/// Samba's `smbd` is non-dumpable), so a prune on this host must not run.
const FILE_SERVERS: [&str; 6] =
	["nfsd", "smbd", "ksmbd", "afpd", "ganesha.nfsd", "AppleFileServer"];

/// Whether a process named `comm` is a file server ([`FILE_SERVERS`], or a
/// `ksmbd:` kernel thread).
fn file_server_name(comm: &str) -> bool {
	let comm = comm.trim_end();
	FILE_SERVERS.contains(&comm) || comm.starts_with("ksmbd:")
}

/// Why this host may serve its files to another (`file_server_running`), or
/// cannot tell: `/proc` hides processes (`proc_hides_processes`) or the process
/// list cannot be read (`process_list_unreadable`). `None` when it runs no file
/// server.
pub fn file_server() -> Option<&'static str> {
	#[cfg(test)]
	if let Some(running) = ASSUME_FILE_SERVER.with(std::cell::Cell::get) {
		return running.then_some(reason::FILE_SERVER_RUNNING);
	}
	// A `/proc` that hides other users' processes would hide a root file server.
	if platform::proc_hides_processes() != Some(false) {
		return Some(reason::PROC_HIDES_PROCESSES);
	}
	if platform::nfs_server_threads() {
		return Some(reason::FILE_SERVER_RUNNING);
	}
	match platform::process_names() {
		Ok(names) if names.iter().any(|name| file_server_name(name)) => {
			Some(reason::FILE_SERVER_RUNNING)
		},
		Ok(_) => None,
		Err(()) => Some(reason::PROCESS_LIST_UNREADABLE),
	}
}

/// Whether the `/proc` mount described in the Linux `/proc/self/mountinfo`
/// text `mountinfo` hides processes: `hidepid=` other than `0`/`off` (other
/// users' processes), or `subset=pid`. The last `proc` mount on `/proc` counts,
/// as it is the one on top. `None` when there is none.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux only; unit-tested everywhere")
)]
fn proc_mount_hides_processes(mountinfo: &str) -> Option<bool> {
	mountinfo
		.lines()
		.rev()
		.find_map(|line| {
			// `<id> <parent> <dev> <root> <mount point> <options> [optional...] - <type>
			// <source> <super options>`
			let (mount, filesystem) = line.split_once(" - ")?;
			let mut filesystem = filesystem.split(' ');
			let (kind, _source, options) =
				(filesystem.next()?, filesystem.next()?, filesystem.next()?);
			(mount.split(' ').nth(4)? == "/proc" && kind == "proc").then_some(options)
		})
		.map(|options| {
			options.split(',').any(|option| {
				option == "subset=pid"
					|| option
						.strip_prefix("hidepid=")
						.is_some_and(|value| value != "0" && value != "off")
			})
		})
}

/// Linux filesystem magic numbers (`statfs.f_type`) of local filesystems a
/// prune trusts: ext2/3/4, XFS, Btrfs, tmpfs, F2FS, ZFS and bcachefs. Network
/// and remote ones (NFS, SMB, Ceph, ...), FUSE (sshfs included), 9p (WSL 2
/// drives, virtio shares) and overlayfs (containers) are left out.
const LOCAL_LINUX_FILESYSTEMS: [u32; 7] = [
	0xef53,      // ext2/3/4
	0x5846_5342, // XFS
	0x9123_683e, // Btrfs
	0x0102_1994, // tmpfs
	0xf2f5_2010, // F2FS
	0x2fc1_2fc1, // ZFS
	0xca45_1a4e, // bcachefs
];

/// Whether a Linux filesystem with magic number `magic` is one a prune trusts.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux only; unit-tested everywhere")
)]
fn local_linux_filesystem(magic: u32) -> bool {
	LOCAL_LINUX_FILESYSTEMS.contains(&magic)
}

/// Whether a macOS filesystem named `name` (`statfs.f_fstypename`) with mount
/// flags `flags` is one a prune trusts: APFS or HFS+, mounted local. FAT and
/// exFAT have no unix modes to mark with, and network ones are not local.
#[cfg_attr(
	not(target_os = "macos"),
	allow(dead_code, reason = "macOS only; unit-tested everywhere")
)]
fn local_macos_filesystem(name: &str, flags: u32) -> bool {
	const MNT_LOCAL: u32 = 0x0000_1000;
	flags & MNT_LOCAL != 0 && matches!(name, "apfs" | "hfs")
}

/// Why a process of this user other than this one may hold a descriptor open
/// on the file `metadata` describes (one of [`reason`]), or `None` when every
/// such process was read and none holds it. `kernel_ino` is [`kernel_inode`]
/// of a descriptor on the same file, read while it was open.
pub fn open_elsewhere(metadata: &Metadata, kernel_ino: Option<u64>) -> Option<&'static str> {
	platform::open_elsewhere(metadata, kernel_ino)
}

/// The inode number the kernel shows in `fdinfo` for the file `file` is open
/// on (Linux 5.14 and later), which the scan matches other processes'
/// descriptors against before following any; `None` elsewhere.
pub fn kernel_inode(file: &std::fs::File) -> Option<u64> {
	platform::kernel_inode(file)
}

/// Whether this process can see every process that could hold a sidecar
/// open: on Linux, only from the host's initial PID namespace. A prune that
/// cannot neither marks nor removes (`nested_pid_namespace`).
#[allow(clippy::missing_const_for_fn, reason = "reads /proc on Linux")]
pub fn sees_every_process() -> bool {
	#[cfg(test)]
	if let Some(assumed) = ASSUME_INITIAL_PID_NAMESPACE.with(std::cell::Cell::get) {
		return assumed;
	}
	platform::in_initial_pid_namespace()
}

/// Whether a process named `comm` (its `/proc/<pid>/comm`, at most 15 bytes)
/// may be gjc: the compiled `gjc` binary, or Bun running it from source.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux only; unit-tested everywhere")
)]
fn named_like_gjc(comm: &str) -> bool {
	let comm = comm.trim_end();
	["gjc", "bun"].iter().any(|name| {
		comm == *name
			|| comm
				.strip_prefix(name)
				.is_some_and(|rest| rest.starts_with(['-', '_', '.']))
	})
}

/// The inode number of the host's initial PID namespace, which Linux fixes
/// (`PROC_PID_INIT_INO`).
const INITIAL_PID_NAMESPACE: u64 = 0xefff_fffc;

/// Whether the target of `/proc/self/ns/pid`, `pid:[<inode>]`, names the
/// host's initial PID namespace; `None` when it cannot be read as such a
/// target. Unlike the `NSpid` line of `/proc/self/status`, which only counts
/// the levels below the namespace the procfs was mounted from, this also tells
/// a container that mounted its own `/proc`.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux only; unit-tested everywhere")
)]
fn initial_pid_namespace(link: &str) -> Option<bool> {
	let inode = link
		.strip_prefix("pid:[")?
		.strip_suffix(']')?
		.parse::<u64>()
		.ok()?;
	Some(inode == INITIAL_PID_NAMESPACE)
}

/// Whether the Linux `/proc/<pid>/status` text `status` shows real, effective
/// and saved ids all equal to `uid` and `gid`, as the kernel requires before it
/// lets a process of this user follow another's descriptors. `false` when the
/// lines cannot be read.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux only; unit-tested everywhere")
)]
fn same_credentials(status: &str, uid: u32, gid: u32) -> bool {
	let ids = |prefix: &str, want: u32| {
		status
			.lines()
			.find_map(|line| line.strip_prefix(prefix))
			.is_some_and(|ids| {
				let ids: Vec<&str> = ids.split_whitespace().take(3).collect();
				ids.len() == 3 && ids.iter().all(|id| id.parse() == Ok(want))
			})
	};
	ids("Uid:", uid) && ids("Gid:", gid)
}

/// The inode number in the Linux `/proc/<pid>/fdinfo/<fd>` text `info` (its
/// `ino:` line, since Linux 5.14); `None` when there is none.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux only; unit-tested everywhere")
)]
fn fdinfo_inode(info: &str) -> Option<u64> {
	info
		.lines()
		.find_map(|line| line.strip_prefix("ino:"))?
		.trim()
		.parse()
		.ok()
}

/// The permitted capability set in the Linux `/proc/<pid>/status` text
/// `status`.
#[cfg_attr(
	not(target_os = "linux"),
	allow(dead_code, reason = "Linux only; unit-tested everywhere")
)]
fn permitted_capabilities(status: &str) -> Option<u64> {
	let hex = status
		.lines()
		.find_map(|line| line.strip_prefix("CapPrm:"))?
		.trim();
	u64::from_str_radix(hex, 16).ok()
}

#[cfg(test)]
thread_local! {
	/// Whether this thread's prunes take the pruner to be in the host's initial
	/// PID namespace (`Some`) instead of reading it, so tests that remove a
	/// sidecar also run inside a container.
	static ASSUME_INITIAL_PID_NAMESPACE: std::cell::Cell<Option<bool>> =
		const { std::cell::Cell::new(None) };
}

/// Make this thread's prunes take the pruner to be in the host's initial PID
/// namespace (`true`) or not (`false`), instead of reading it.
#[cfg(test)]
pub(crate) fn assume_initial_pid_namespace(initial: bool) {
	ASSUME_INITIAL_PID_NAMESPACE.with(|assumed| assumed.set(Some(initial)));
}

#[cfg(test)]
thread_local! {
	/// Whether this thread's prunes take the sidecars to be on a trusted local
	/// filesystem (`Some`) instead of reading it, so tests that remove a sidecar
	/// also run where the temp directory is not (a container's overlayfs).
	static ASSUME_LOCAL_FILESYSTEM: std::cell::Cell<Option<bool>> =
		const { std::cell::Cell::new(None) };
}

/// Make this thread's prunes take the sidecars to be on a trusted local
/// filesystem (`true`) or not (`false`), instead of reading it.
#[cfg(test)]
pub(crate) fn assume_local_filesystem(local: bool) {
	ASSUME_LOCAL_FILESYSTEM.with(|assumed| assumed.set(Some(local)));
}

#[cfg(test)]
thread_local! {
	/// Whether this thread's prunes take this host to run a file server
	/// (`Some`) instead of reading it.
	static ASSUME_FILE_SERVER: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

/// Make this thread's prunes take this host to run a file server (`true`) or
/// not (`false`), instead of reading it.
#[cfg(test)]
pub(crate) fn assume_file_server(running: bool) {
	ASSUME_FILE_SERVER.with(|assumed| assumed.set(Some(running)));
}

#[cfg(target_os = "linux")]
mod platform {
	use std::{fs::Metadata, io, os::unix::fs::MetadataExt, path::Path};

	use super::reason;

	/// What one process's descriptors say about the file.
	enum Seen {
		/// Gone, of another user, hidden and never gjc, or holding no descriptor
		/// on the file.
		Clear,
		/// Holding it, or not readable: one of [`reason`].
		Blocks(&'static str),
	}

	/// Whether this process is in the host's initial PID namespace.
	/// Whether `filesystem` is a local one a prune trusts.
	pub fn trusted(filesystem: &libc::statfs) -> bool {
		// `f_type` is a signed word; every magic number fits its low 32 bits.
		super::local_linux_filesystem(filesystem.f_type as u32)
	}

	/// Whether `/proc` hides processes (`hidepid`, `subset=pid`); `None` when
	/// its mount cannot be read.
	pub fn proc_hides_processes() -> Option<bool> {
		std::fs::read_to_string("/proc/self/mountinfo")
			.ok()
			.and_then(|mountinfo| super::proc_mount_hides_processes(&mountinfo))
	}

	/// Whether the in-kernel NFS server runs threads, where its control file
	/// can be read (often only by root; the process scan then sees its threads).
	pub fn nfs_server_threads() -> bool {
		std::fs::read_to_string("/proc/fs/nfsd/threads")
			.ok()
			.and_then(|threads| threads.trim().parse::<u64>().ok())
			.is_some_and(|threads| threads > 0)
	}

	/// The name of every process on this host (its `comm`, readable for any
	/// user's process), kernel threads included; `Err` when the list or a name
	/// cannot be read.
	pub fn process_names() -> Result<Vec<String>, ()> {
		let mut names = Vec::new();
		for entry in std::fs::read_dir("/proc").map_err(|_| ())? {
			let entry = entry.map_err(|_| ())?;
			if entry
				.file_name()
				.to_str()
				.is_none_or(|name| name.parse::<u32>().is_err())
			{
				continue;
			}
			match std::fs::read_to_string(entry.path().join("comm")) {
				Ok(comm) => names.push(comm),
				Err(error) if gone(&error) => {},
				Err(_) => return Err(()),
			}
		}
		Ok(names)
	}

	pub fn in_initial_pid_namespace() -> bool {
		std::fs::read_link("/proc/self/ns/pid")
			.ok()
			.and_then(|link| link.to_str().and_then(super::initial_pid_namespace))
			== Some(true)
	}

	/// The file a scan looks for: its device and inode from `stat`, and the
	/// inode number the kernel shows in `fdinfo` for it, when known.
	struct Target {
		dev:        u64,
		ino:        u64,
		kernel_ino: Option<u64>,
	}

	/// The inode number `fdinfo` shows for `file`, read from this process's own
	/// descriptor: the value other processes' `fdinfo` shows for the same file,
	/// which a filesystem may number apart from `st_ino` (bcachefs subvolumes).
	pub fn kernel_inode(file: &std::fs::File) -> Option<u64> {
		let fd = std::os::fd::AsRawFd::as_raw_fd(file);
		std::fs::read_to_string(format!("/proc/self/fdinfo/{fd}"))
			.ok()
			.and_then(|info| super::fdinfo_inode(&info))
	}

	pub fn open_elsewhere(metadata: &Metadata, kernel_ino: Option<u64>) -> Option<&'static str> {
		let target = Target { dev: metadata.dev(), ino: metadata.ino(), kernel_ino };
		// In any other PID namespace (a container or sandbox with the owners
		// directory mounted in), `/proc` lists none of the processes outside it,
		// so nothing can be ruled out.
		if !super::sees_every_process() {
			return Some(reason::NESTED_PID_NAMESPACE);
		}
		let Ok(entries) = std::fs::read_dir("/proc") else {
			return Some(reason::PROCESS_LIST_UNREADABLE);
		};
		let mine = match Mine::read() {
			Ok(mine) => mine,
			Err(why) => return Some(why),
		};
		let me = std::process::id();
		for entry in entries {
			let Ok(entry) = entry else {
				return Some(reason::PROCESS_LIST_UNREADABLE);
			};
			let Some(pid) = entry
				.file_name()
				.to_str()
				.and_then(|name| name.parse::<u32>().ok())
			else {
				continue;
			};
			if pid == me {
				continue;
			}
			if let Seen::Blocks(why) = scan(&entry.path(), &mine, &target) {
				return Some(why);
			}
		}
		None
	}

	/// This process's effective uid and permitted capabilities.
	struct Mine {
		uid:          u32,
		gid:          u32,
		capabilities: u64,
	}

	impl Mine {
		/// `Err` with the reason when this process's own status is unreadable.
		fn read() -> Result<Self, &'static str> {
			// SAFETY: geteuid and getegid have no preconditions.
			let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
			let capabilities = std::fs::read_to_string("/proc/self/status")
				.ok()
				.as_deref()
				.and_then(super::permitted_capabilities)
				.ok_or(reason::PROCESS_UNREADABLE)?;
			Ok(Self { uid, gid, capabilities })
		}
	}

	fn gone(error: &io::Error) -> bool {
		error.kind() == io::ErrorKind::NotFound || error.raw_os_error() == Some(libc::ESRCH)
	}

	fn denied(error: &io::Error) -> bool {
		error.kind() == io::ErrorKind::PermissionDenied
	}

	/// The effective uid of the process at `proc`: from its status, or, when
	/// that is not readable (`hidepid`), from the owner of its directory.
	fn effective_uid(proc: &Path) -> Result<Option<u32>, ()> {
		match std::fs::read_to_string(proc.join("status")) {
			Ok(status) => status
				.lines()
				.find_map(|line| line.strip_prefix("Uid:"))
				.and_then(|ids| ids.split_whitespace().nth(1))
				.and_then(|id| id.parse().ok())
				.map(Some)
				.ok_or(()),
			Err(error) if gone(&error) => Ok(None),
			Err(_) => match std::fs::metadata(proc) {
				Ok(owner) => Ok(Some(owner.uid())),
				Err(error) if gone(&error) => Ok(None),
				Err(_) => Err(()),
			},
		}
	}

	/// The answer for a process of this user whose descriptors the kernel
	/// refused to show (`EACCES`/`EPERM`), with `why` the reason if it counts.
	///
	/// The kernel shows a process's descriptors only to a caller that may
	/// trace it, and keeps them from this process when the other one:
	/// - has no address space left: a zombie, or a process exiting. It has
	///   closed or is closing its descriptors and never runs code again, so it
	///   cannot lock anything;
	/// - is non-dumpable (`prctl(PR_SET_DUMPABLE, 0)`, as `ssh-agent` does, or
	///   started from a setuid, setgid, file-capability or execute-only binary):
	///   the files under its `/proc/<pid>` (not the directory itself) then
	///   belong to root;
	/// - runs with other real, effective or saved ids than this process's
	///   effective uid and gid (started under another group, say);
	/// - holds capabilities this process lacks (granted to a service, say).
	///
	/// The first can never lock. The others are skipped too, since an `execve`
	/// of a plain binary by this user leaves a process dumpable, with this
	/// user's ids and without capabilities beyond its parent's, unless the
	/// process is named like gjc or Bun (its `comm`, readable without tracing
	/// it): that one counts (`gjc_unreadable`), as it may be a gjc run under a
	/// service, another group or a non-dumpable wrapper. A renamed old gjc in
	/// those situations is skipped. Any other refusal counts with `why`.
	fn hidden(proc: &Path, mine: &Mine, why: &'static str, target: &Target) -> Seen {
		let status = match std::fs::read_to_string(proc.join("status")) {
			Ok(status) => status,
			Err(error) if gone(&error) => return Seen::Clear,
			Err(_) => return Seen::Blocks(why),
		};
		if !has_address_space(&status) {
			return live_threads(proc, why, target);
		}
		match std::fs::read_to_string(proc.join("comm")) {
			Ok(comm) if super::named_like_gjc(&comm) => return Seen::Blocks(reason::GJC_UNREADABLE),
			Ok(_) => {},
			Err(error) if gone(&error) => return Seen::Clear,
			Err(_) => return Seen::Blocks(why),
		}
		match std::fs::metadata(proc.join("status")) {
			// Non-dumpable: the kernel hands the files under its `/proc/<pid>` to
			// root (the directory itself keeps the process's owner).
			Ok(owner) if owner.uid() != mine.uid => return Seen::Clear,
			Ok(_) => {},
			Err(error) if gone(&error) => return Seen::Clear,
			Err(_) => return Seen::Blocks(why),
		}
		if !super::same_credentials(&status, mine.uid, mine.gid) {
			return Seen::Clear;
		}
		match super::permitted_capabilities(&status) {
			Some(theirs) if theirs & !mine.capabilities != 0 => Seen::Clear,
			_ => Seen::Blocks(why),
		}
	}

	/// Whether the `/proc/<pid>/status` text `status` is of a process with an
	/// address space: its memory lines appear only while it has one.
	fn has_address_space(status: &str) -> bool {
		status.lines().any(|line| line.starts_with("VmSize:"))
	}

	/// The answer for a process whose main thread has no address space left (a
	/// zombie or exiting leader): clear unless another of its threads still
	/// runs, whose descriptor table (shared or its own) is then read instead.
	fn live_threads(proc: &Path, why: &'static str, target: &Target) -> Seen {
		let tasks = match std::fs::read_dir(proc.join("task")) {
			Ok(tasks) => tasks,
			Err(error) if gone(&error) => return Seen::Clear,
			Err(_) => return Seen::Blocks(why),
		};
		for task in tasks {
			let task = match task {
				Ok(task) => task.path(),
				Err(error) if gone(&error) => return Seen::Clear,
				Err(_) => return Seen::Blocks(why),
			};
			match std::fs::read_to_string(task.join("status")) {
				Ok(status) if has_address_space(&status) => {},
				Ok(_) => continue,
				Err(error) if gone(&error) => continue,
				Err(_) => return Seen::Blocks(why),
			}
			match descriptors_in(&task.join("fd"), target) {
				Listed::Some(Seen::Clear) | Listed::Gone | Listed::Empty => {},
				Listed::Some(seen) => return seen,
				Listed::Denied(_) | Listed::Unreadable => return Seen::Blocks(why),
			}
		}
		Seen::Clear
	}

	fn scan(proc: &Path, mine: &Mine, target: &Target) -> Seen {
		match effective_uid(proc) {
			Ok(Some(owner)) if owner == mine.uid => {},
			Ok(_) => return Seen::Clear,
			Err(()) => return Seen::Blocks(reason::PROCESS_UNREADABLE),
		}
		match descriptors_in(&proc.join("fd"), target) {
			Listed::Some(seen) => return seen,
			Listed::Gone => return Seen::Clear,
			Listed::Denied(why) => return hidden(proc, mine, why, target),
			Listed::Unreadable => return Seen::Blocks(reason::PROCESS_UNREADABLE),
			Listed::Empty => {},
		}
		// No descriptors listed: the main thread may have exited while other
		// threads run on, so look through each thread's table.
		let tasks = match std::fs::read_dir(proc.join("task")) {
			Ok(tasks) => tasks,
			Err(error) if gone(&error) => return Seen::Clear,
			Err(error) if denied(&error) => {
				return hidden(proc, mine, reason::PROCESS_UNREADABLE, target);
			},
			Err(_) => return Seen::Blocks(reason::PROCESS_UNREADABLE),
		};
		for task in tasks {
			let task = match task {
				Ok(task) => task,
				Err(error) if gone(&error) => return Seen::Clear,
				Err(_) => return Seen::Blocks(reason::PROCESS_UNREADABLE),
			};
			match descriptors_in(&task.path().join("fd"), target) {
				Listed::Some(Seen::Clear) | Listed::Gone | Listed::Empty => {},
				Listed::Some(seen) => return seen,
				Listed::Denied(why) => return hidden(proc, mine, why, target),
				Listed::Unreadable => return Seen::Blocks(reason::PROCESS_UNREADABLE),
			}
		}
		Seen::Clear
	}

	/// What a descriptor directory (`/proc/<pid>/fd` or a thread's) lists.
	enum Listed {
		Some(Seen),
		Empty,
		Gone,
		/// The kernel refused to show it, or one of its descriptors: the reason.
		Denied(&'static str),
		Unreadable,
	}

	fn descriptors_in(directory: &Path, target: &Target) -> Listed {
		let descriptors = match std::fs::read_dir(directory) {
			Ok(descriptors) => descriptors,
			Err(error) if gone(&error) => return Listed::Gone,
			Err(error) if denied(&error) => return Listed::Denied(reason::PROCESS_UNREADABLE),
			Err(_) => return Listed::Unreadable,
		};
		let mut listed = false;
		for descriptor in descriptors {
			let descriptor = match descriptor {
				Ok(descriptor) => descriptor,
				Err(error) if gone(&error) => return Listed::Gone,
				Err(_) => return Listed::Unreadable,
			};
			listed = true;
			// First the descriptor's `fdinfo`, which the kernel answers from memory
			// without touching the file's filesystem: an inode number other than the
			// one `fdinfo` shows for the sidecar here (read from this process's own
			// descriptor, so the same numbering on any filesystem) rules it out.
			// Only a descriptor with the same number, or any descriptor when this
			// process's own `fdinfo` had none (before Linux 5.14), is followed with a
			// stat, which reaches the file's filesystem and can block on a hung
			// network or FUSE mount; the prune holds no lock meanwhile.
			if let Some(kernel_ino) = target.kernel_ino {
				let info = directory
					.with_file_name("fdinfo")
					.join(descriptor.file_name());
				match std::fs::read_to_string(info) {
					Ok(info) if super::fdinfo_inode(&info).is_some_and(|other| other != kernel_ino) => {
						continue;
					},
					Ok(_) => {},
					Err(error) if gone(&error) => continue,
					Err(error) if denied(&error) => {
						return Listed::Denied(reason::DESCRIPTOR_UNREADABLE);
					},
					Err(_) => return Listed::Some(Seen::Blocks(reason::DESCRIPTOR_UNREADABLE)),
				}
			}
			match std::fs::metadata(descriptor.path()) {
				Ok(open) if open.dev() == target.dev && open.ino() == target.ino => {
					return Listed::Some(Seen::Blocks(reason::OPEN_ELSEWHERE));
				},
				Ok(_) => {},
				// Closed since it was listed, or the process exited.
				Err(error) if gone(&error) => {},
				// The kernel lists the descriptors of a process it will not let this
				// one follow (one with capabilities this process lacks).
				Err(error) if denied(&error) => {
					return Listed::Denied(reason::DESCRIPTOR_UNREADABLE);
				},
				Err(_) => return Listed::Some(Seen::Blocks(reason::DESCRIPTOR_UNREADABLE)),
			}
		}
		if listed {
			Listed::Some(Seen::Clear)
		} else {
			Listed::Empty
		}
	}
}

#[cfg(target_os = "macos")]
mod platform {
	use std::{fs::Metadata, os::unix::fs::MetadataExt};

	use libc::{c_int, c_uint, c_void, pid_t, size_t};

	/// `struct proc_fileinfo` from `<sys/proc_info.h>`.
	#[repr(C)]
	#[allow(clippy::struct_field_names, reason = "mirrors the C struct")]
	struct ProcFileInfo {
		fi_openflags:  u32,
		fi_status:     u32,
		fi_offset:     libc::off_t,
		fi_type:       i32,
		fi_guardflags: u32,
	}

	/// `struct vnode_fdinfo` from `<sys/proc_info.h>`.
	#[repr(C)]
	struct VnodeFdInfo {
		pfi: ProcFileInfo,
		pvi: libc::vnode_info,
	}

	const _: () = assert!(size_of::<VnodeFdInfo>() == 176);

	/// `PROC_PIDFDVNODEINFO`, `PROC_UID_ONLY`, `CS_OPS_STATUS` and
	/// `CS_PLATFORM_BINARY`, which the libc crate does not declare.
	const PROC_PIDFDVNODEINFO: c_int = 1;
	const PROC_UID_ONLY: u32 = 4;
	const CS_OPS_STATUS: c_uint = 0;
	const CS_PLATFORM_BINARY: u32 = 0x0400_0000;

	unsafe extern "C" {
		/// Code-signing status of a process (`<sys/codesign.h>`).
		fn csops(pid: pid_t, ops: c_uint, useraddr: *mut c_void, usersize: size_t) -> c_int;
	}

	/// What one process's descriptors say about the file.
	enum Seen {
		/// Gone, an Apple platform binary, or holding no descriptor on the file.
		Clear,
		Open,
		Unknown,
	}

	/// macOS has no PID namespaces: this process sees every process.
	/// Whether `filesystem` is a local one a prune trusts.
	pub fn trusted(filesystem: &libc::statfs) -> bool {
		let name: Vec<u8> = filesystem
			.f_fstypename
			.iter()
			.take_while(|byte| **byte != 0)
			.map(|byte| *byte as u8)
			.collect();
		super::local_macos_filesystem(std::str::from_utf8(&name).unwrap_or(""), filesystem.f_flags)
	}

	/// macOS has no `/proc`; `sysctl` lists every process.
	#[allow(clippy::unnecessary_wraps, reason = "matches the Linux signature")]
	pub const fn proc_hides_processes() -> Option<bool> {
		Some(false)
	}

	/// macOS has no NFS server control file; its `nfsd` shows in the process
	/// list.
	pub const fn nfs_server_threads() -> bool {
		false
	}

	/// `sizeof(struct kinfo_proc)` and the offset and size of its
	/// `kp_proc.p_comm` on 64-bit macOS (`<sys/sysctl.h>`, `<sys/proc.h>`); the
	/// libc crate does not declare the struct.
	const KINFO_PROC_SIZE: usize = 648;
	const P_COMM_OFFSET: usize = 243;
	const P_COMM_SIZE: usize = 17;

	/// The name of every process on this host, any user's: `sysctl`
	/// `KERN_PROC_ALL` lists them all, where libproc refuses other users'.
	/// `Err` when the list cannot be read.
	pub fn process_names() -> Result<Vec<String>, ()> {
		let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_ALL, 0];
		for _ in 0..4 {
			let mut size: size_t = 0;
			// SAFETY: `mib` names 4 levels; a null buffer asks for the size needed.
			if unsafe {
				libc::sysctl(
					mib.as_mut_ptr(),
					4,
					std::ptr::null_mut(),
					&raw mut size,
					std::ptr::null_mut(),
					0,
				)
			} != 0
			{
				return Err(());
			}
			// Room for processes started since.
			let mut entries = vec![0_u8; size + 64 * KINFO_PROC_SIZE];
			let mut filled = entries.len();
			// SAFETY: `entries` has room for `filled` bytes.
			let status = unsafe {
				libc::sysctl(
					mib.as_mut_ptr(),
					4,
					entries.as_mut_ptr().cast(),
					&raw mut filled,
					std::ptr::null_mut(),
					0,
				)
			};
			if status != 0 {
				if errno() == libc::ENOMEM {
					continue;
				}
				return Err(());
			}
			if !filled.is_multiple_of(KINFO_PROC_SIZE) {
				return Err(());
			}
			return Ok(entries[..filled]
				.as_chunks::<KINFO_PROC_SIZE>()
				.0
				.iter()
				.map(|entry| {
					let comm = &entry[P_COMM_OFFSET..P_COMM_OFFSET + P_COMM_SIZE];
					let end = comm
						.iter()
						.position(|byte| *byte == 0)
						.unwrap_or(P_COMM_SIZE);
					String::from_utf8_lossy(&comm[..end]).into_owned()
				})
				.collect());
		}
		Err(())
	}

	pub const fn in_initial_pid_namespace() -> bool {
		true
	}

	/// macOS has no `fdinfo`; libproc reports each descriptor's `stat` fields.
	#[allow(clippy::missing_const_for_fn, reason = "matches the Linux signature")]
	pub fn kernel_inode(_file: &std::fs::File) -> Option<u64> {
		None
	}

	pub fn open_elsewhere(metadata: &Metadata, _kernel_ino: Option<u64>) -> Option<&'static str> {
		// `st_dev` is a signed 32-bit value widened to 64 bits; the vnode info
		// reports the same bits unsigned.
		let dev = (metadata.dev() & u64::from(u32::MAX)) as u32;
		let ino = metadata.ino();
		let Some(pids) = same_user_pids() else {
			return Some(super::reason::PROCESS_LIST_UNREADABLE);
		};
		let me = std::process::id();
		pids
			.into_iter()
			.filter(|pid| *pid as u32 != me)
			.find_map(|pid| match scan(pid, dev, ino) {
				Seen::Clear => None,
				Seen::Open => Some(super::reason::OPEN_ELSEWHERE),
				Seen::Unknown => Some(super::reason::PROCESS_UNREADABLE),
			})
	}

	fn errno() -> c_int {
		std::io::Error::last_os_error()
			.raw_os_error()
			.unwrap_or(libc::EIO)
	}

	fn clear_errno() {
		// SAFETY: `__error` returns this thread's errno slot.
		unsafe { *libc::__error() = 0 };
	}

	/// Every process whose effective uid is this process's.
	fn same_user_pids() -> Option<Vec<pid_t>> {
		// SAFETY: geteuid has no preconditions.
		let uid = unsafe { libc::geteuid() };
		let mut capacity = 1024_usize;
		while capacity <= 1 << 22 {
			let mut pids: Vec<pid_t> = vec![0; capacity];
			let bytes = (capacity * size_of::<pid_t>()) as c_int;
			// SAFETY: `pids` has room for `bytes` bytes.
			let filled =
				unsafe { libc::proc_listpids(PROC_UID_ONLY, uid, pids.as_mut_ptr().cast(), bytes) };
			if filled <= 0 {
				return None;
			}
			let count = filled as usize / size_of::<pid_t>();
			if count < capacity {
				pids.truncate(count);
				pids.retain(|pid| *pid > 0);
				return Some(pids);
			}
			capacity *= 2;
		}
		None
	}

	/// Whether `pid` is an Apple platform binary, which no gjc is. These are
	/// the processes of this user whose descriptors macOS keeps from other
	/// processes; `None` when the process is gone.
	fn platform_binary(pid: pid_t) -> Option<bool> {
		let mut flags: u32 = 0;
		// SAFETY: `flags` is a writable u32 for the duration of the call.
		let status = unsafe { csops(pid, CS_OPS_STATUS, (&raw mut flags).cast(), size_of::<u32>()) };
		if status != 0 {
			return (errno() != libc::ESRCH).then_some(false);
		}
		Some(flags & CS_PLATFORM_BINARY != 0)
	}

	/// The answer for a process whose descriptors could not be read. `ESRCH`
	/// means it is gone. macOS also answers `ESRCH` for a process that denied
	/// attachment (`ptrace(PT_DENY_ATTACH)`), so such a process reads as gone;
	/// gjc never does that. A vnode on a hung network or FUSE filesystem can
	/// block a descriptor query, and with it the prune's thread; the caller
	/// stops waiting at its budget, and until the query returns that one deleted
	/// session reads as held here.
	fn unreadable(pid: pid_t, error: c_int) -> Seen {
		if error == libc::ESRCH {
			return Seen::Clear;
		}
		match platform_binary(pid) {
			None | Some(true) => Seen::Clear,
			Some(false) => Seen::Unknown,
		}
	}

	fn scan(pid: pid_t, dev: u32, ino: u64) -> Seen {
		clear_errno();
		// SAFETY: a null buffer of size 0 asks for the size needed.
		let needed =
			unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
		if needed <= 0 {
			let error = errno();
			return if needed == 0 && error == 0 {
				Seen::Clear
			} else {
				unreadable(pid, error)
			};
		}
		// Room for descriptors opened since.
		let capacity = needed as usize / size_of::<libc::proc_fdinfo>() + 32;
		let mut descriptors = vec![libc::proc_fdinfo { proc_fd: 0, proc_fdtype: 0 }; capacity];
		let bytes = (capacity * size_of::<libc::proc_fdinfo>()) as c_int;
		clear_errno();
		// SAFETY: `descriptors` has room for `bytes` bytes.
		let filled = unsafe {
			libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, descriptors.as_mut_ptr().cast(), bytes)
		};
		if filled <= 0 {
			let error = errno();
			return if filled == 0 && error == 0 {
				Seen::Clear
			} else {
				unreadable(pid, error)
			};
		}
		descriptors.truncate(filled as usize / size_of::<libc::proc_fdinfo>());
		for descriptor in descriptors {
			if descriptor.proc_fdtype != libc::PROX_FDTYPE_VNODE as u32 {
				continue;
			}
			// SAFETY: an all-zero `vnode_fdinfo` is valid; it holds only integers.
			let mut info: VnodeFdInfo = unsafe { std::mem::zeroed() };
			let size = size_of::<VnodeFdInfo>() as c_int;
			clear_errno();
			// SAFETY: `info` has room for `size` bytes.
			let got = unsafe {
				libc::proc_pidfdinfo(
					pid,
					descriptor.proc_fd,
					PROC_PIDFDVNODEINFO,
					(&raw mut info).cast(),
					size,
				)
			};
			if got == size {
				if info.pvi.vi_stat.vst_dev == dev && info.pvi.vi_stat.vst_ino == ino {
					return Seen::Open;
				}
				continue;
			}
			match errno() {
				// Closed since it was listed.
				libc::EBADF => {},
				error => return unreadable(pid, error),
			}
		}
		Seen::Clear
	}
}

#[cfg(test)]
mod tests {
	use std::process::Command;

	use super::{
		assume_initial_pid_namespace, initial_pid_namespace, local_linux_filesystem,
		local_macos_filesystem, named_like_gjc, open_elsewhere, permitted_capabilities, reason,
	};
	use crate::file_lock::platform::tests::{TempDir, spawn_window};

	/// Only the host's initial PID namespace counts as such, read from the
	/// `/proc/self/ns/pid` link, which a container's own `/proc` does not hide.
	#[test]
	fn the_pid_namespace_link_tells_the_initial_namespace() {
		assert_eq!(initial_pid_namespace("pid:[4026531836]"), Some(true));
		assert_eq!(initial_pid_namespace("pid:[4026532514]"), Some(false));
		assert_eq!(initial_pid_namespace("pid:[]"), None);
		assert_eq!(initial_pid_namespace("net:[4026531836]"), None);
		assert_eq!(initial_pid_namespace(""), None);
	}

	/// Only the allowlisted local filesystems are trusted; network, FUSE, 9p,
	/// overlay and unknown ones are not.
	#[test]
	fn only_allowlisted_local_filesystems_are_trusted() {
		for magic in
			[0xef53, 0x5846_5342, 0x9123_683e, 0x0102_1994, 0xf2f5_2010, 0x2fc1_2fc1, 0xca45_1a4e]
		{
			assert!(local_linux_filesystem(magic), "{magic:#x}");
		}
		// NFS, SMB2, CIFS, FUSE, 9p, overlayfs, Ceph, AFS, and an unknown one.
		for magic in [
			0x6969,
			0xfe53_4d42,
			0xff53_4d42,
			0x6573_5546,
			0x0102_1997,
			0x794c_7630,
			0x00c3_6400,
			0x5346_414f,
			0x1234,
		] {
			assert!(!local_linux_filesystem(magic), "{magic:#x}");
		}
		const LOCAL: u32 = 0x0000_1000;
		assert!(local_macos_filesystem("apfs", LOCAL));
		assert!(local_macos_filesystem("hfs", LOCAL));
		assert!(!local_macos_filesystem("apfs", 0), "not mounted local");
		for name in ["smbfs", "nfs", "afpfs", "webdav", "msdos", "exfat", "osxfuse", "macfuse", ""] {
			assert!(!local_macos_filesystem(name, LOCAL), "{name}");
		}
	}

	/// On CI the temp directory, where every test home lives, must be on a
	/// trusted local filesystem, so the removal tests cannot silently stop
	/// removing there.
	#[test]
	fn the_temp_dir_on_ci_is_on_a_trusted_local_filesystem() {
		if std::env::var_os("CI").is_none() {
			return;
		}
		let temp = std::ffi::CString::new(std::env::temp_dir().into_os_string().into_encoded_bytes())
			.expect("temp dir without NUL");
		assert!(
			super::local_filesystem(&temp),
			"the CI temp dir {temp:?} is not on a trusted local filesystem"
		);
	}

	/// A `/proc` mounted to hide processes is told from its mountinfo entry; the
	/// topmost `proc` mount on `/proc` counts.
	#[test]
	fn a_proc_mount_that_hides_processes_is_told() {
		let mountinfo = |options: &str| {
			format!(
				"24 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n25 24 0:5 / /dev rw - \
				 devtmpfs udev rw\n26 24 0:23 / /proc rw,nosuid,nodev,noexec,relatime shared:12 - \
				 proc proc {options}\n"
			)
		};
		let hides = |options: &str| super::proc_mount_hides_processes(&mountinfo(options));
		assert_eq!(hides("rw"), Some(false));
		assert_eq!(hides("rw,hidepid=0"), Some(false));
		assert_eq!(hides("rw,hidepid=off"), Some(false));
		assert_eq!(hides("rw,hidepid=1"), Some(true));
		assert_eq!(hides("rw,hidepid=2"), Some(true));
		assert_eq!(hides("rw,hidepid=invisible"), Some(true));
		assert_eq!(hides("rw,hidepid=noaccess"), Some(true));
		assert_eq!(hides("rw,subset=pid"), Some(true));
		assert_eq!(hides("rw,gid=27,hidepid=ptraceable"), Some(true));
		// A later mount on top of /proc decides.
		let stacked = format!("{}27 26 0:40 / /proc rw - proc proc rw,hidepid=2\n", mountinfo("rw"));
		assert_eq!(super::proc_mount_hides_processes(&stacked), Some(true));
		// A proc mounted elsewhere, or no proc on /proc at all, does not count.
		assert_eq!(
			super::proc_mount_hides_processes(
				"24 1 8:1 / / rw - ext4 /dev/sda1 rw\n30 24 0:50 / /mnt/proc rw - proc proc \
				 rw,hidepid=2\n"
			),
			None
		);
	}

	/// On Linux this host's `/proc` mount can be read.
	#[cfg(target_os = "linux")]
	#[test]
	fn this_hosts_proc_mount_is_read() {
		assert!(super::platform::proc_hides_processes().is_some());
	}

	/// File servers are recognised by their process names.
	#[test]
	fn file_server_process_names_are_recognised() {
		for comm in [
			"nfsd\n",
			"smbd\n",
			"ksmbd\n",
			"ksmbd:r445\n",
			"afpd\n",
			"ganesha.nfsd\n",
			"AppleFileServer",
		] {
			assert!(super::file_server_name(comm), "{comm:?}");
		}
		for comm in ["nfsd4_callbacks\n", "smbd-notifyd\n", "rpcbind\n", "sshd\n", "gjc\n", ""] {
			assert!(!super::file_server_name(comm), "{comm:?}");
		}
	}

	/// The process list holds every process, this one included, so a file server
	/// is found by name (on macOS this also checks the `kinfo_proc` layout).
	#[test]
	fn the_process_list_names_this_process() {
		let names = super::platform::process_names().expect("process list");
		let exe = std::env::current_exe().expect("test binary");
		let exe = exe
			.file_name()
			.and_then(|name| name.to_str())
			.expect("test binary name");
		assert!(
			names.iter().any(|name| {
				let name = name.trim_end();
				name.len() >= 15 && exe.starts_with(name)
			}),
			"{exe} is not among {} process names",
			names.len()
		);
	}

	/// On Linux CI no process of this user may block the descriptor scan, so
	/// the removal tests run for real there. When one does, the failure lists
	/// what each process of this user shows (test output only), so the cause
	/// can be read off the CI log.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_ci_runner_scan_is_clear() {
		use std::os::unix::fs::MetadataExt;
		if std::env::var_os("CI").is_none() {
			return;
		}
		let dir = TempDir::new("ci-scan");
		let file = dir.0.join("free");
		std::fs::write(&file, b"").expect("write");
		let own = std::fs::File::open(&file).expect("open here");
		let blocked = open_elsewhere(&own.metadata().expect("stat"), super::kernel_inode(&own));
		drop(own);
		if blocked.is_none() {
			return;
		}
		// SAFETY: geteuid has no preconditions.
		let uid = unsafe { libc::geteuid() };
		let me = std::process::id().to_string();
		let mut report = Vec::new();
		for entry in std::fs::read_dir("/proc").expect("/proc").flatten() {
			let name = entry.file_name().to_string_lossy().into_owned();
			if name.parse::<u32>().is_err() || name == me {
				continue;
			}
			let proc = entry.path();
			let status = std::fs::read_to_string(proc.join("status")).unwrap_or_default();
			let field = |key: &str| {
				status
					.lines()
					.find_map(|line| line.strip_prefix(key))
					.unwrap_or("?")
					.trim()
					.replace('\t', " ")
			};
			if field("Uid:").split(' ').nth(1) != Some(uid.to_string().as_str()) {
				continue;
			}
			let fd = match std::fs::read_dir(proc.join("fd")) {
				Ok(descriptors) => {
					let stats: Vec<String> = descriptors
						.flatten()
						.map(|descriptor| match std::fs::metadata(descriptor.path()) {
							Ok(_) => "ok".to_owned(),
							Err(error) => format!("{:?}", error.raw_os_error()),
						})
						.collect();
					format!("listed {stats:?}")
				},
				Err(error) => format!("list error {:?}", error.raw_os_error()),
			};
			report.push(format!(
				"comm={:?} state={} uid=[{}] gid=[{}] capprm={} vm={} status-owner={:?} fd={fd}",
				std::fs::read_to_string(proc.join("comm"))
					.unwrap_or_default()
					.trim(),
				field("State:"),
				field("Uid:"),
				field("Gid:"),
				field("CapPrm:"),
				status.contains("VmSize:"),
				std::fs::metadata(proc.join("status"))
					.map(|meta| meta.uid())
					.ok(),
			));
		}
		panic!("the scan answered {blocked:?}; processes of this user:\n{}", report.join("\n"));
	}

	/// On CI the runner must not run a file server, so the removal tests run
	/// for real there.
	#[test]
	fn a_ci_runner_runs_no_file_server() {
		if std::env::var_os("CI").is_none() {
			return;
		}
		assert_eq!(super::file_server(), None);
	}

	/// A hidden process named like gjc or Bun is never skipped.
	#[test]
	fn gjc_and_bun_process_names_are_recognised() {
		for comm in ["gjc\n", "bun\n", "gjc-dev\n", "bun-debug\n", "gjc_test\n", "bun.exe"] {
			assert!(named_like_gjc(comm), "{comm:?}");
		}
		for comm in ["ssh-agent\n", "bunny\n", "gjcx\n", "sleep\n", "\n", ""] {
			assert!(!named_like_gjc(comm), "{comm:?}");
		}
	}

	/// The inode number is read from an `fdinfo` text; an older kernel's has
	/// none.
	#[test]
	fn the_inode_is_read_from_fdinfo() {
		assert_eq!(
			super::fdinfo_inode("pos:\t0\nflags:\t02100002\nmnt_id:\t31\nino:\t1234567\n"),
			Some(1_234_567)
		);
		assert_eq!(super::fdinfo_inode("pos:\t0\nflags:\t02100002\nmnt_id:\t31\n"), None);
		assert_eq!(super::fdinfo_inode("ino:\tx\n"), None);
	}

	/// Only real, effective and saved ids that all match count as the same
	/// credentials; the filesystem ids (fourth column) do not matter.
	#[test]
	fn same_credentials_need_every_id_to_match() {
		let status =
			|uid: &str, gid: &str| format!("Name:\tsleep\nUid:\t{uid}\nGid:\t{gid}\nCapPrm:\t0\n");
		assert!(super::same_credentials(
			&status("1000\t1000\t1000\t1000", "1000\t1000\t1000\t1000"),
			1000,
			1000
		));
		assert!(super::same_credentials(
			&status("1000\t1000\t1000\t0", "1000\t1000\t1000\t0"),
			1000,
			1000
		));
		assert!(!super::same_credentials(
			&status("1000\t1000\t1000\t1000", "1000\t1001\t1001\t1001"),
			1000,
			1000
		));
		assert!(!super::same_credentials(
			&status("0\t1000\t1000\t1000", "1000\t1000\t1000\t1000"),
			1000,
			1000
		));
		assert!(!super::same_credentials(
			&status("1000\t1000\t0\t1000", "1000\t1000\t1000\t1000"),
			1000,
			1000
		));
		assert!(!super::same_credentials("Name:\tsleep\n", 1000, 1000));
	}

	#[test]
	fn the_permitted_capabilities_are_read_from_the_status() {
		let status =
			|caps: &str| format!("Name:\tsleep\nCapInh:\t0000000000000000\n{caps}CapEff:\t0\n");
		assert_eq!(permitted_capabilities(&status("CapPrm:\t0000000000000400\n")), Some(0x400));
		assert_eq!(
			permitted_capabilities(&status("CapPrm:\t000001ffffffffff\n")),
			Some(0x01ff_ffff_ffff)
		);
		assert_eq!(permitted_capabilities(&status("")), None);
		assert_eq!(permitted_capabilities(&status("CapPrm:\tzz\n")), None);
	}

	/// A file another process of this user holds open is seen, with the
	/// `fdinfo` prefilter and without it (a kernel whose `fdinfo` has no inode);
	/// once that process exits it is not. This process's own descriptors are
	/// not counted.
	#[test]
	fn a_descriptor_held_by_another_process_is_seen() {
		let _window = spawn_window();
		assume_initial_pid_namespace(true);
		let dir = TempDir::new("open-elsewhere");
		let file = dir.0.join("held");
		std::fs::write(&file, b"").expect("write");
		let own = std::fs::File::open(&file).expect("open here");
		let metadata = own.metadata().expect("stat");
		let kernel_ino = super::kernel_inode(&own);
		for prefilter in [kernel_ino, None] {
			assert_eq!(open_elsewhere(&metadata, prefilter), None, "only this process holds it");
		}

		let mut child = Command::new("sleep")
			.arg("30")
			.stdin(std::fs::File::open(&file).expect("open for the child"))
			.spawn()
			.expect("spawn sleep");
		let seen = [kernel_ino, None].map(|prefilter| open_elsewhere(&metadata, prefilter));
		let _ = child.kill();
		let _ = child.wait();
		assert_eq!(seen, [Some(reason::OPEN_ELSEWHERE); 2], "the child's descriptor is seen");
		assert_eq!(open_elsewhere(&metadata, kernel_ino), None, "the exited child holds nothing");
	}

	/// The inode number the prefilter matches is the one this process's own
	/// `fdinfo` shows for the file, which is what another process's `fdinfo`
	/// shows for it too, whatever `st_ino` says.
	#[cfg(target_os = "linux")]
	#[test]
	fn the_prefilter_inode_is_what_other_processes_fdinfo_shows() {
		let _window = spawn_window();
		let dir = TempDir::new("open-fdinfo");
		let file = dir.0.join("held");
		std::fs::write(&file, b"").expect("write");
		let own = std::fs::File::open(&file).expect("open here");
		let mine = super::kernel_inode(&own).expect("this kernel's fdinfo shows an inode");
		let mut child = Command::new("sleep")
			.arg("30")
			.stdin(std::fs::File::open(&file).expect("open for the child"))
			.spawn()
			.expect("spawn sleep");
		let theirs = std::fs::read_to_string(format!("/proc/{}/fdinfo/0", child.id()))
			.ok()
			.and_then(|info| super::fdinfo_inode(&info));
		let _ = child.kill();
		let _ = child.wait();
		assert_eq!(theirs, Some(mine));
	}

	/// A child of this user that exited and was not reaped yet is a zombie,
	/// whose descriptor list Linux refuses to show. It holds none and never
	/// runs again, so it does not count. (Linux CI failed every removal on
	/// such processes.)
	#[test]
	fn an_unreaped_child_does_not_count() {
		let _window = spawn_window();
		assume_initial_pid_namespace(true);
		let dir = TempDir::new("open-zombie");
		let file = dir.0.join("free");
		std::fs::write(&file, b"").expect("write");
		let metadata = std::fs::metadata(&file).expect("stat");
		let mut child = Command::new("true").spawn().expect("spawn true");
		std::thread::sleep(std::time::Duration::from_millis(50));
		// Wait until it is a zombie.
		#[cfg(target_os = "linux")]
		for _ in 0..200 {
			let stat = format!("/proc/{}/stat", child.id());
			let state = std::fs::read_to_string(&stat).unwrap_or_default();
			if state
				.rsplit(')')
				.next()
				.is_some_and(|rest| rest.trim_start().starts_with('Z'))
			{
				break;
			}
			std::thread::sleep(std::time::Duration::from_millis(10));
		}
		let seen = open_elsewhere(&metadata, None);
		let _ = child.wait();
		assert_eq!(seen, None);
	}

	/// On Linux CI the runner must be able to prune for real, so the removal
	/// tests there exercise the real namespace answer rather than skipping.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_linux_ci_runner_sees_every_process() {
		if std::env::var_os("CI").is_none() {
			return;
		}
		assert!(
			super::sees_every_process(),
			"this CI runner is outside the host's initial PID namespace: {:?}",
			std::fs::read_link("/proc/self/ns/pid")
		);
	}

	/// Outside the host's initial PID namespace nothing is ruled out.
	#[cfg(target_os = "linux")]
	#[test]
	fn a_pruner_in_another_pid_namespace_never_rules_anything_out() {
		assume_initial_pid_namespace(false);
		let dir = TempDir::new("open-nested");
		let file = dir.0.join("free");
		std::fs::write(&file, b"").expect("write");
		let metadata = std::fs::metadata(&file).expect("stat");
		assert_eq!(open_elsewhere(&metadata, None), Some(reason::NESTED_PID_NAMESPACE));
	}
}
