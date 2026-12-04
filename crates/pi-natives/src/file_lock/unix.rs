// Adapted from oh-my-pi (MIT) crates/natives/src/file_lock/unix.rs @
// 31ffee513f27a01bba7d4dfbe12bae239cdc646a Modified for gajae-code: the
// sidecar opens with O_NOFOLLOW and O_NONBLOCK and must be a regular,
// single-link file this user owns with no group or other permission bits
// except a prune's removal mark (group read); a prune marks, then removes;
// errors are classified where they occur (only ENOLCK and ENOTSUP/EOPNOTSUPP
// are unavailable); EINTR is retried; built for Linux and macOS only.

//! Sidecar locks: an open-file-description record lock on Linux, `flock(2)`
//! on macOS.
//!
//! Neither kind is dropped when the process closes some other descriptor of
//! the same file, so a probe never releases a lock its own process holds.

use std::{
	ffi::{CStr, OsStr},
	fs::File,
	io::{self, Read, Seek, SeekFrom},
	os::{
		fd::{AsRawFd, FromRawFd},
		unix::{ffi::OsStrExt, fs::MetadataExt},
	},
	path::Path,
	time::{Duration, SystemTime},
};

use super::{Fault, FileLockFailure, FileLockPruneStatus, Pruned};

const SIDECAR_MODE: libc::c_uint = 0o600;
const OWNER_ONLY: libc::mode_t = 0o600;
/// A sidecar a prune has marked for removal: owner-only plus group read.
/// Every acquire from before this mark existed (claim protocol 1, and the
/// builds with the post-lock recheck before it) refuses a sidecar with any
/// group or other bit as `not_owner_only` before it locks, and none of them
/// changes the mode of a sidecar it did not create.
const MARK_MODE: libc::mode_t = 0o640;
/// The group and other bits of [`MARK_MODE`], as `st_mode` reports them.
const MARK_BITS: u32 = 0o040;
const _: () = assert!(MARK_MODE & 0o077 == 0o040 && MARK_MODE & 0o700 == OWNER_ONLY);
/// How often an acquire retries when the sidecar vanishes between its
/// exclusive create and its plain open, or is pruned before its lock.
const CREATE_ATTEMPTS: usize = 8;

#[cfg(target_os = "linux")]
#[allow(
	clippy::cast_possible_truncation,
	reason = "Linux declares lock types as c_int; the values fit flock.l_type"
)]
mod lock_type {
	pub const READ: libc::c_short = libc::F_RDLCK as libc::c_short;
	pub const WRITE: libc::c_short = libc::F_WRLCK as libc::c_short;
	pub const UNLOCKED: libc::c_short = libc::F_UNLCK as libc::c_short;
}

#[cfg(not(target_os = "linux"))]
mod lock_type {
	pub const READ: libc::c_short = libc::F_RDLCK;
	#[cfg(test)]
	pub const WRITE: libc::c_short = libc::F_WRLCK;
	pub const UNLOCKED: libc::c_short = libc::F_UNLCK;
}

/// A lock held by the sidecar's open file description; closing it releases.
pub struct PlatformLock {
	#[allow(
		dead_code,
		reason = "held for its Drop, which closes the descriptor and so releases the lock"
	)]
	file: File,
}

#[cfg(test)]
pub fn try_acquire(path: &CStr) -> Result<Option<PlatformLock>, Fault> {
	try_acquire_with(path, None)
}

/// Take the lock, then require that the path still names the locked file
/// (a prune unlinks only under the lock: otherwise open the path again), clear
/// a prune's removal mark, and refresh the mtime a prune reads as the last
/// claim. The mark is read again under the lock, since a prune may set it
/// between the open and the lock, and a failure to clear it fails the acquire,
/// so a claimed sidecar is never left marked. A held lock with no
/// `companion` (the record a holder writes once locked) may be a prune about to
/// unlink: retry it [`HELD_RETRIES`] times before answering held.
pub fn try_acquire_with(
	path: &CStr,
	companion: Option<&CStr>,
) -> Result<Option<PlatformLock>, Fault> {
	let mut held_retries = HELD_RETRIES;
	let mut attempts = 0;
	while attempts < CREATE_ATTEMPTS {
		attempts += 1;
		let Some(file) = open_sidecar(path, true, true)? else {
			continue;
		};
		#[cfg(test)]
		tests::run_before_lock();
		let locked = lock_exclusive(&file)?;
		if !names_file(path, &file)? {
			continue;
		}
		if !locked {
			if held_retries == 0 || companion.is_none_or(|companion| !missing(companion.to_bytes())) {
				return Ok(None);
			}
			held_retries -= 1;
			attempts -= 1;
			drop(file);
			std::thread::sleep(HELD_RETRY);
			continue;
		}
		if is_marked(stat(&file)?.mode()) {
			set_mode(&file, OWNER_ONLY)?;
		}
		// Best effort: a missed refresh only lets a prune take a free sidecar sooner.
		let _ = file.set_modified(SystemTime::now());
		return Ok(Some(PlatformLock { file }));
	}
	Err(Fault::new(
		FileLockFailure::Failed,
		"sidecar_replaced",
		"lock sidecar was replaced on every attempt",
	))
}

/// Prune a free sidecar that records an absolute path where nothing exists
/// (its session's gone transcript) and was not claimed within `min_age`, in two
/// calls. Both conditions are checked before locking and again under the lock,
/// with the path still naming the locked file; only a holder writes the record.
///
/// Under the lock, an unmarked sidecar is marked for removal ([`MARK_MODE`],
/// mtime untouched) and the call answers `marked`. A sidecar marked at least
/// `mark_grace` ago (its ctime, which the mark sets and a claim's refresh
/// bumps) is removed, its `companion` first, and the call answers `removed`;
/// one marked more recently answers `recent`. The mark's age is the wall clock
/// now less the ctime, so a clock stepped forward here, or a file server whose
/// clock lags this host's, shortens the grace (a ctime in the future counts as
/// recent). Nothing is kept between the two calls but the mark on disk, so the
/// pruning process exiting or crashing changes nothing.
///
/// A marked sidecar that no longer qualifies (its recorded transcript is back,
/// or it was claimed within `min_age`) has its mark cleared under the lock and
/// answers `kept` or `recent`, so a transcript that reappears (restored, or a
/// volume that read as missing) does not leave older acquirers refused. The
/// clear is under the lock, so it cannot race a removal.
///
/// Once the mark is on disk, every acquirer that opens the path meets it. One
/// from before the mark (claim protocol 1, and the builds with the post-lock
/// recheck before the mark) fails closed at its check after the open, before
/// it locks. One from this version locks and clears the mark
/// ([`try_acquire_with`]), which is a real claim, and its mtime refresh keeps
/// the sidecar for `min_age` more. An acquirer that opened and checked the
/// file before the mark either locked first, so this sees it held, or locks
/// the still-linked file later, which is a legitimate holder at the path.
///
/// That leaves an acquirer that opened and checked the file before the mark
/// and has not locked it yet, however long it is stopped. So the removal waits,
/// answering `in_use` and keeping the mark, while any other process of this
/// user holds a descriptor on the file or cannot be read
/// ([`super::open_descriptors`]). After the mark no new open matters, so every
/// descriptor that could lock the removed file was opened before it: still
/// open, and seen, or closed, and harmless. Not seen: an acquirer in another
/// PID namespace than the prune.
///
/// The scan runs without the lock, so a read that hangs on another process's
/// descriptor (a stalled network or FUSE mount) never leaves claims of this
/// session reading as held. That keeps the barrier: a scan any time after the
/// mark and before the unlink sees every descriptor from before the mark that
/// is still open. The prune keeps its descriptor open while unlocked, so the
/// inode cannot be freed and its number given to a new sidecar. Afterwards
/// that descriptor is locked again (a busy lock answers `held`); the path must
/// still name it (`absent` otherwise) and it must be unchanged since the check
/// before the scan, on a trusted filesystem, with its transcript still gone. A
/// claim by this version in between clears the mark and refreshes the mtime,
/// so the removal is refused (`recent`). On Linux the scan matches other
/// processes' `fdinfo` inode numbers against the one this process's own
/// `fdinfo` shows for the sidecar (which may differ from `st_ino`, as on
/// bcachefs), and follows a descriptor with a `stat` only when they match or
/// its own `fdinfo` has none.
///
/// On Linux, a prune outside the host's initial PID namespace (a container)
/// cannot see every process, so it does nothing at all, not even a mark it
/// could never finish, and answers `in_use` (`nested_pid_namespace`). The same
/// holds for sidecars outside the local filesystems a prune trusts
/// ([`super::open_descriptors::local_filesystem`]; `non_local_filesystem`): on
/// a network filesystem an opener on another host is invisible and the mark's
/// ctime comes from the server's clock. The file's own filesystem is checked
/// again from its descriptor under the lock. And it holds while this host runs
/// a file server (`file_server_running`: NFS, Samba, ksmbd, netatalk, NFS-
/// Ganesha, or macOS file sharing), since an opener on another host reaching
/// this one's files is invisible to the scan too. A mark made earlier from
/// elsewhere is still cleared by a claim here.
pub fn prune(
	path: &CStr,
	companion: Option<&CStr>,
	min_age: Duration,
	mark_grace: Duration,
) -> Result<Pruned, Fault> {
	if !super::open_descriptors::sees_every_process() {
		return Ok(Pruned {
			status: FileLockPruneStatus::InUse,
			code:   Some(super::open_descriptors::reason::NESTED_PID_NAMESPACE),
		});
	}
	if !parent_directory(path)
		.is_some_and(|directory| super::open_descriptors::local_filesystem(&directory))
	{
		return Ok(Pruned {
			status: FileLockPruneStatus::InUse,
			code:   Some(super::open_descriptors::reason::NON_LOCAL_FILESYSTEM),
		});
	}
	if let Some(why) = super::open_descriptors::file_server() {
		return Ok(Pruned { status: FileLockPruneStatus::InUse, code: Some(why) });
	}
	let Some(mut file) = open_sidecar(path, false, true)? else {
		return Ok(FileLockPruneStatus::Absent.into());
	};
	// A marked sidecar is always locked, so a mark it no longer qualifies for is
	// cleared; an unmarked one that does not qualify is left alone unlocked.
	if !is_marked(stat(&file)?.mode()) {
		if !old_enough(&file, min_age)? {
			return Ok(FileLockPruneStatus::Recent.into());
		}
		if !records_gone(&mut file)? {
			return Ok(FileLockPruneStatus::Kept.into());
		}
	}
	if !lock_exclusive(&file)? {
		return Ok(FileLockPruneStatus::Held.into());
	}
	if !names_file(path, &file)? {
		return Ok(FileLockPruneStatus::Absent.into());
	}
	// The file itself, read from its descriptor under the lock, must be on a
	// trusted filesystem too, not only the directory checked before the open.
	if !super::open_descriptors::local_file(&file) {
		return Ok(Pruned {
			status: FileLockPruneStatus::InUse,
			code:   Some(super::open_descriptors::reason::NON_LOCAL_FILESYSTEM),
		});
	}
	let unqualified = if !old_enough(&file, min_age)? {
		Some(FileLockPruneStatus::Recent)
	} else if !records_gone(&mut file)? {
		Some(FileLockPruneStatus::Kept)
	} else {
		None
	};
	let metadata = stat(&file)?;
	if let Some(status) = unqualified {
		// Read under the lock: another prune may have marked it since the open.
		if is_marked(metadata.mode()) {
			set_mode(&file, OWNER_ONLY)?;
		}
		return Ok(status.into());
	}
	if !is_marked(metadata.mode()) {
		set_mode(&file, MARK_MODE)?;
		return Ok(FileLockPruneStatus::Marked.into());
	}
	if !marked_for(&metadata, mark_grace) {
		return Ok(FileLockPruneStatus::Recent.into());
	}
	// The barrier: an acquirer that opened the file before the mark and has not
	// locked it yet still holds that descriptor. Wait for it to go. The scan runs
	// without the lock: a read of another process's descriptor can hang on a
	// stalled mount, and claims must not read as held meanwhile. The inode number
	// the kernel shows for the file is read from this descriptor first.
	let kernel_ino = super::open_descriptors::kernel_inode(&file);
	// Unlock but keep the descriptor open, so the inode cannot be freed and its
	// number reused by a new sidecar at the path while the scan runs.
	unlock(&file)?;
	#[cfg(test)]
	tests::run_before_scan();
	if let Some(why) = super::open_descriptors::open_elsewhere(&metadata, kernel_ino) {
		return Ok(Pruned { status: FileLockPruneStatus::InUse, code: Some(why) });
	}
	// Lock again and check that nothing happened to the file since it was
	// checked before the scan: the path still names this inode, unchanged (a
	// claim would have cleared the mark and refreshed the mtime, another prune
	// would have marked it again, both bumping the ctime), on a trusted
	// filesystem, and its recorded transcript still gone. Then every descriptor
	// that could lock the removed file was opened before the mark, and the scan
	// saw none.
	if !lock_exclusive(&file)? {
		return Ok(FileLockPruneStatus::Held.into());
	}
	if !names_file(path, &file)? {
		return Ok(FileLockPruneStatus::Absent.into());
	}
	if !unchanged(&metadata, &stat(&file)?) {
		return Ok(FileLockPruneStatus::Recent.into());
	}
	if !super::open_descriptors::local_file(&file) {
		return Ok(Pruned {
			status: FileLockPruneStatus::InUse,
			code:   Some(super::open_descriptors::reason::NON_LOCAL_FILESYSTEM),
		});
	}
	if !records_gone(&mut file)? {
		// Its transcript is back: clear the mark, as above.
		set_mode(&file, OWNER_ONLY)?;
		return Ok(FileLockPruneStatus::Kept.into());
	}
	if let Some(companion) = companion {
		remove(companion)?;
	}
	remove(path)?;
	drop(file);
	Ok(FileLockPruneStatus::Removed.into())
}

/// Whether `now` describes the same inode as `before` in the same state: same
/// device and inode, mode, links and size, and the same modification and change
/// times to the nanosecond. A claim's mark clear and mtime refresh, a new mark,
/// and any write all change one of these.
fn unchanged(before: &std::fs::Metadata, now: &std::fs::Metadata) -> bool {
	let state = |file: &std::fs::Metadata| {
		(
			(file.dev(), file.ino(), file.mode(), file.nlink(), file.size()),
			(file.mtime(), file.mtime_nsec(), file.ctime(), file.ctime_nsec()),
		)
	};
	state(before) == state(now)
}

/// The directory holding `path`; `None` for a path with no directory part.
fn parent_directory(path: &CStr) -> Option<std::ffi::CString> {
	let bytes = path.to_bytes();
	let slash = bytes.iter().rposition(|byte| *byte == b'/')?;
	std::ffi::CString::new(if slash == 0 { b"/" } else { &bytes[..slash] }).ok()
}

/// Whether `mode` carries a prune's removal mark: exactly the group-read bit
/// among the group and other bits.
const fn is_marked(mode: u32) -> bool {
	mode & 0o077 == MARK_BITS
}

/// Whether the mark on a sidecar with `metadata` was set at least `grace` ago,
/// read from its ctime. A ctime in the future or before the epoch is recent.
fn marked_for(metadata: &std::fs::Metadata, grace: Duration) -> bool {
	let (Ok(seconds), Ok(nanos)) =
		(u64::try_from(metadata.ctime()), u32::try_from(metadata.ctime_nsec()))
	else {
		return false;
	};
	SystemTime::UNIX_EPOCH
		.checked_add(Duration::new(seconds, nanos))
		.and_then(|changed| SystemTime::now().duration_since(changed).ok())
		.is_some_and(|age| age >= grace)
}

fn stat(file: &File) -> Result<std::fs::Metadata, Fault> {
	file
		.metadata()
		.map_err(|error| failed("fstat", error.raw_os_error().unwrap_or(libc::EIO)))
}

/// Set the permission bits of `file`.
fn set_mode(file: &File, mode: libc::mode_t) -> Result<(), Fault> {
	// SAFETY: `file` owns a live descriptor for the duration of the call.
	if unsafe { libc::fchmod(file.as_raw_fd(), mode) } != 0 {
		return Err(failed("fchmod", last_errno()));
	}
	Ok(())
}

/// Whether `path`, not followed if it is a link, still names `file`.
fn names_file(path: &CStr, file: &File) -> Result<bool, Fault> {
	let opened = file
		.metadata()
		.map_err(|error| failed("fstat", error.raw_os_error().unwrap_or(libc::EIO)))?;
	if opened.nlink() == 0 {
		return Ok(false);
	}
	match std::fs::symlink_metadata(Path::new(OsStr::from_bytes(path.to_bytes()))) {
		Ok(named) => Ok(named.dev() == opened.dev() && named.ino() == opened.ino()),
		Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
		Err(error) => Err(failed("lstat", error.raw_os_error().unwrap_or(libc::EIO))),
	}
}

/// Whether `file` records an absolute path (at most 4 KiB) at which nothing
/// exists, not following a final link.
fn records_gone(file: &mut File) -> Result<bool, Fault> {
	let mut recorded = Vec::new();
	file
		.seek(SeekFrom::Start(0))
		.and_then(|_| file.by_ref().take(4097).read_to_end(&mut recorded))
		.map_err(|error| failed("read", error.raw_os_error().unwrap_or(libc::EIO)))?;
	Ok(recorded.len() <= 4096
		&& recorded.first() == Some(&b'/')
		&& !recorded.contains(&0)
		&& missing(&recorded))
}

/// Whether `file` was last modified at least `min_age` ago; a time in the
/// future is recent.
fn old_enough(file: &File, min_age: Duration) -> Result<bool, Fault> {
	let modified = file
		.metadata()
		.and_then(|metadata| metadata.modified())
		.map_err(|error| failed("fstat", error.raw_os_error().unwrap_or(libc::EIO)))?;
	Ok(SystemTime::now()
		.duration_since(modified)
		.is_ok_and(|age| age >= min_age))
}

/// An acquire retries a held lock with no companion this often, this far apart.
const HELD_RETRIES: u32 = 3;
const HELD_RETRY: Duration = Duration::from_millis(10);

/// Whether nothing exists at `path`, not following a final link; any error but
/// `ENOENT` reads as present.
fn missing(path: &[u8]) -> bool {
	matches!(
		std::fs::symlink_metadata(Path::new(OsStr::from_bytes(path))),
		Err(error) if error.kind() == io::ErrorKind::NotFound
	)
}

/// Unlink `path`; a name already gone is not an error.
fn remove(path: &CStr) -> Result<(), Fault> {
	match std::fs::remove_file(Path::new(OsStr::from_bytes(path.to_bytes()))) {
		Ok(()) => Ok(()),
		Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
		Err(error) => Err(failed("unlink", error.raw_os_error().unwrap_or(libc::EIO))),
	}
}

/// Whether a lock is held on `path`, observed without taking it.
///
/// `flock(2)` has no query, but macOS keeps `flock` and `fcntl` locks on one
/// per-vnode list, and `F_GETLK` returns the first conflicting lock there,
/// `flock` ones included (their owner reads back as pid -1; pinned by a test).
/// A whole-file read-lock query therefore sees an exclusive holder without
/// locking anything, so a concurrent acquire never meets the probe. A missing
/// sidecar means nobody has locked the path.
pub fn probe(path: &CStr) -> Result<bool, Fault> {
	let Some(file) = open_sidecar(path, false, false)? else {
		return Ok(false);
	};
	let query = whole_file_lock(&file, PROBE_COMMAND, lock_type::READ)
		.map_err(|errno| lock_fault(PROBE_NAME, errno))?;
	Ok(query.l_type != lock_type::UNLOCKED)
}

#[cfg(target_os = "linux")]
const PROBE_COMMAND: libc::c_int = libc::F_OFD_GETLK;
#[cfg(target_os = "linux")]
const PROBE_NAME: &str = "F_OFD_GETLK";
#[cfg(not(target_os = "linux"))]
const PROBE_COMMAND: libc::c_int = libc::F_GETLK;
#[cfg(not(target_os = "linux"))]
const PROBE_NAME: &str = "F_GETLK";

/// Release the lock `file` holds, keeping the descriptor open.
#[cfg(target_os = "linux")]
fn unlock(file: &File) -> Result<(), Fault> {
	whole_file_lock(file, libc::F_OFD_SETLK, lock_type::UNLOCKED)
		.map(|_| ())
		.map_err(|errno| lock_fault("F_OFD_SETLK", errno))
}

/// Release the lock `file` holds, keeping the descriptor open.
#[cfg(not(target_os = "linux"))]
fn unlock(file: &File) -> Result<(), Fault> {
	loop {
		// SAFETY: `file` owns a live descriptor for the duration of the call.
		if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_UN) } == 0 {
			return Ok(());
		}
		let errno = last_errno();
		if errno != libc::EINTR {
			return Err(lock_fault("flock", errno));
		}
	}
}

#[cfg(target_os = "linux")]
fn lock_exclusive(file: &File) -> Result<bool, Fault> {
	match whole_file_lock(file, libc::F_OFD_SETLK, lock_type::WRITE) {
		Ok(_) => Ok(true),
		Err(errno) if is_contention(errno) => Ok(false),
		Err(errno) => Err(lock_fault("F_OFD_SETLK", errno)),
	}
}

#[cfg(not(target_os = "linux"))]
fn lock_exclusive(file: &File) -> Result<bool, Fault> {
	loop {
		// SAFETY: `file` owns a live descriptor for the duration of the call.
		if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
			return Ok(true);
		}
		let errno = last_errno();
		if errno == libc::EINTR {
			continue;
		}
		if is_contention(errno) {
			return Ok(false);
		}
		return Err(lock_fault("flock", errno));
	}
}

/// Whether a non-blocking lock attempt failed only because someone holds it.
/// `F_OFD_SETLK` answers `EAGAIN` or `EACCES`; `flock(2)` `EWOULDBLOCK`.
#[cfg(target_os = "linux")]
const fn is_contention(errno: i32) -> bool {
	errno == libc::EAGAIN || errno == libc::EACCES
}

#[cfg(not(target_os = "linux"))]
const fn is_contention(errno: i32) -> bool {
	errno == libc::EWOULDBLOCK
}

/// The only lock errors that mean "no lock is possible here".
const fn is_unavailable(errno: i32) -> bool {
	errno == libc::ENOLCK || errno == libc::ENOTSUP || errno == libc::EOPNOTSUPP
}

/// Classify an error from the lock or query call itself. Errors from opening
/// or checking the sidecar never reach here: those always fail closed.
fn lock_fault(operation: &str, errno: i32) -> Fault {
	let kind = if is_unavailable(errno) {
		FileLockFailure::Unavailable
	} else {
		FileLockFailure::Failed
	};
	errno_fault(kind, operation, errno)
}

fn failed(operation: &str, errno: i32) -> Fault {
	errno_fault(FileLockFailure::Failed, operation, errno)
}

fn errno_fault(kind: FileLockFailure, operation: &str, errno: i32) -> Fault {
	let message = format!("{operation}: {}", io::Error::from_raw_os_error(errno));
	Fault::new(kind, errno_code(errno), message)
}

fn errno_code(errno: i32) -> String {
	// ENOTSUP and EOPNOTSUPP share a value on Linux, so they cannot be patterns.
	if errno == libc::ENOTSUP {
		return "ENOTSUP".to_owned();
	}
	if errno == libc::EOPNOTSUPP {
		return "EOPNOTSUPP".to_owned();
	}
	let name = match errno {
		libc::EACCES => "EACCES",
		libc::EAGAIN => "EAGAIN",
		libc::EBADF => "EBADF",
		libc::EDQUOT => "EDQUOT",
		libc::EINVAL => "EINVAL",
		libc::EIO => "EIO",
		libc::EISDIR => "EISDIR",
		libc::ELOOP => "ELOOP",
		libc::EMFILE => "EMFILE",
		libc::ENAMETOOLONG => "ENAMETOOLONG",
		libc::ENFILE => "ENFILE",
		libc::ENOENT => "ENOENT",
		libc::ENOLCK => "ENOLCK",
		libc::ENOMEM => "ENOMEM",
		libc::ENOSPC => "ENOSPC",
		libc::ENOTDIR => "ENOTDIR",
		libc::ENXIO => "ENXIO",
		libc::EPERM => "EPERM",
		libc::EROFS => "EROFS",
		libc::ESTALE => "ESTALE",
		libc::ETXTBSY => "ETXTBSY",
		_ => return format!("errno-{errno}"),
	};
	name.to_owned()
}

fn last_errno() -> i32 {
	io::Error::last_os_error()
		.raw_os_error()
		.unwrap_or(libc::EIO)
}

/// Open the sidecar without following a symlink and without blocking on a
/// special file, then require a regular, single-link file owned by this user
/// with no group or other permission bits, except a prune's removal mark
/// ([`MARK_MODE`]), which this version accepts. `Ok(None)` means a probe found
/// no sidecar, or the file opened was pruned before it was checked (no links
/// left). Every other error here fails closed. A prune opens an existing
/// sidecar `writable`, as a Linux write lock needs; a probe opens it read-only.
///
/// An acquire creates the sidecar with `O_EXCL`, so it knows when this call
/// made the file; only then does it set mode 0600 on the descriptor, because
/// `O_CREAT` honours the umask and an umask that clears owner bits would leave
/// a sidecar no later acquire can open.
fn open_sidecar(path: &CStr, create: bool, writable: bool) -> Result<Option<File>, Fault> {
	let base = libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
	let file = if create {
		let flags = base | libc::O_RDWR;
		let mut opened = None;
		for _ in 0..CREATE_ATTEMPTS {
			match open_raw(path, flags | libc::O_CREAT | libc::O_EXCL) {
				Ok(file) => {
					// SAFETY: `file` owns a live descriptor for the duration of the call.
					if unsafe { libc::fchmod(file.as_raw_fd(), OWNER_ONLY) } != 0 {
						return Err(failed("fchmod", last_errno()));
					}
					opened = Some(file);
				},
				Err(libc::EEXIST) => match open_raw(path, flags) {
					Ok(file) => opened = Some(file),
					Err(libc::ENOENT) => continue,
					Err(errno) => return Err(failed("open", errno)),
				},
				Err(errno) => return Err(failed("open", errno)),
			}
			break;
		}
		opened.ok_or_else(|| failed("open", libc::ENOENT))?
	} else {
		let access = if writable {
			libc::O_RDWR
		} else {
			libc::O_RDONLY
		};
		match open_raw(path, base | access) {
			Ok(file) => file,
			Err(libc::ENOENT) => return Ok(None),
			Err(errno) => return Err(failed("open", errno)),
		}
	};
	let metadata = file
		.metadata()
		.map_err(|error| failed("fstat", error.raw_os_error().unwrap_or(libc::EIO)))?;
	if !metadata.is_file() {
		return Err(Fault::new(
			FileLockFailure::Failed,
			"not_regular_file",
			"lock sidecar is not a regular file",
		));
	}
	// SAFETY: geteuid has no preconditions.
	if metadata.uid() != unsafe { libc::geteuid() } {
		return Err(Fault::new(
			FileLockFailure::Failed,
			"foreign_owner",
			"lock sidecar is owned by another user",
		));
	}
	if metadata.mode() & 0o077 != 0 && !is_marked(metadata.mode()) {
		return Err(Fault::new(
			FileLockFailure::Failed,
			"not_owner_only",
			"lock sidecar has group or other permission bits",
		));
	}
	if metadata.nlink() == 0 {
		return Ok(None);
	}
	if metadata.nlink() != 1 {
		return Err(Fault::new(
			FileLockFailure::Failed,
			"multiple_links",
			"lock sidecar has more than one link",
		));
	}
	Ok(Some(file))
}

/// `open(2)` retrying `EINTR`; returns the opened file or the errno.
fn open_raw(path: &CStr, flags: libc::c_int) -> Result<File, i32> {
	loop {
		// SAFETY: `path` is NUL-terminated; the mode is read only with O_CREAT.
		let fd = unsafe { libc::open(path.as_ptr(), flags, SIDECAR_MODE) };
		if fd >= 0 {
			// SAFETY: `fd` is a fresh descriptor that nothing else owns.
			return Ok(unsafe { File::from_raw_fd(fd) });
		}
		let errno = last_errno();
		if errno != libc::EINTR {
			return Err(errno);
		}
	}
}

/// Run a whole-file `fcntl` lock command, retrying `EINTR`; returns the
/// (possibly updated) lock description or the errno.
fn whole_file_lock(
	file: &File,
	command: libc::c_int,
	lock_type: libc::c_short,
) -> Result<libc::flock, i32> {
	// SAFETY: an all-zero `flock` is valid. Zero `l_whence` is `SEEK_SET`, zero
	// `l_start`/`l_len` from there covers the whole file, and zero `l_pid` is
	// what the `F_OFD_*` commands require.
	let mut lock: libc::flock = unsafe { std::mem::zeroed() };
	lock.l_type = lock_type;
	loop {
		// SAFETY: `file` owns a live descriptor and `lock` is a valid `flock`
		// for the duration of the call.
		if unsafe { libc::fcntl(file.as_raw_fd(), command, &raw mut lock) } != -1 {
			return Ok(lock);
		}
		let errno = last_errno();
		if errno != libc::EINTR {
			return Err(errno);
		}
	}
}

#[cfg(test)]
pub(crate) mod tests {
	use std::{
		ffi::CString,
		os::{
			fd::AsRawFd,
			unix::{
				ffi::OsStrExt,
				fs::{MetadataExt, PermissionsExt},
			},
		},
		path::{Path, PathBuf},
		process::{Child, Command},
		sync::{Mutex, MutexGuard, PoisonError},
		time::{Duration, SystemTime, UNIX_EPOCH},
	};

	use super::{
		Fault, FileLockFailure, FileLockPruneStatus, PlatformLock, errno_code, lock_exclusive,
		lock_fault, names_file, probe, prune, try_acquire, try_acquire_with,
	};

	/// Serializes the tests that spawn children with the tests that assert a
	/// lock is free right after release. A child being spawned holds a copy of
	/// every descriptor, close-on-exec ones included, until its exec closes
	/// them, so a concurrent spawn in this process can keep a released lock
	/// held for well under a millisecond. Nextest runs each test in its own
	/// process; this covers `cargo test`, which shares one.
	static SPAWN_WINDOW: Mutex<()> = Mutex::new(());

	type BeforeLock = Box<dyn FnOnce()>;

	thread_local! {
		/// Runs once, in this thread's next acquire, between its open and its lock.
		static BEFORE_LOCK: std::cell::RefCell<Option<BeforeLock>> = const { std::cell::RefCell::new(None) };
	}

	pub(super) fn run_before_lock() {
		if let Some(hook) = BEFORE_LOCK.with(|hook| hook.borrow_mut().take()) {
			hook();
		}
	}

	thread_local! {
		/// Runs once, in this thread's next removal pass, after the sidecar is
		/// unlocked and before the descriptor scan.
		static BEFORE_SCAN: std::cell::RefCell<Option<BeforeLock>> = const { std::cell::RefCell::new(None) };
	}

	pub(super) fn run_before_scan() {
		if let Some(hook) = BEFORE_SCAN.with(|hook| hook.borrow_mut().take()) {
			hook();
		}
	}

	pub(crate) fn spawn_window() -> MutexGuard<'static, ()> {
		SPAWN_WINDOW.lock().unwrap_or_else(PoisonError::into_inner)
	}

	/// A private directory removed on drop.
	pub(crate) struct TempDir(pub(crate) PathBuf);

	impl TempDir {
		pub(crate) fn new(label: &str) -> Self {
			let nonce = SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system clock")
				.as_nanos();
			let dir = std::env::temp_dir()
				.join(format!("gjc-file-lock-{label}-{}-{nonce}", std::process::id()));
			std::fs::create_dir(&dir).expect("create temp dir");
			Self(dir)
		}

		pub(crate) fn path(&self, name: &str) -> CString {
			c_path(&self.0.join(name))
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	/// A child process killed and reaped on drop.
	struct ChildGuard(Child);

	impl Drop for ChildGuard {
		fn drop(&mut self) {
			let _ = self.0.kill();
			let _ = self.0.wait();
		}
	}

	fn c_path(path: &Path) -> CString {
		CString::new(path.as_os_str().as_bytes()).expect("path without NUL")
	}

	fn acquire(path: &CString) -> PlatformLock {
		try_acquire(path).expect("acquire").expect("lock is free")
	}

	fn failure_code(fault: Fault) -> String {
		assert_eq!(fault.kind, FileLockFailure::Failed, "{fault:?}");
		fault.code
	}

	#[test]
	fn probe_sees_a_holder_without_taking_the_lock() {
		let _window = spawn_window();
		let dir = TempDir::new("probe");
		let path = dir.path("s.session-owner");
		assert!(!probe(&path).expect("probe a missing sidecar"));
		assert!(!dir.0.join("s.session-owner").exists(), "a probe never creates the sidecar");

		let lock = acquire(&path);
		assert!(probe(&path).expect("probe a held lock"));
		// The probe opened and closed another descriptor of the same file; the
		// lock survives that, and a second acquire in this process still loses.
		assert!(probe(&path).expect("probe again"));
		assert!(try_acquire(&path).expect("second acquire").is_none());

		drop(lock);
		assert!(!probe(&path).expect("probe a released lock"));
		let successor = acquire(&path);
		drop(successor);
		assert!(!probe(&path).expect("probe after the successor releases"));
	}

	#[test]
	fn the_lock_descriptor_is_close_on_exec() {
		let dir = TempDir::new("cloexec");
		let lock = acquire(&dir.path("s.session-owner"));
		// SAFETY: the descriptor is live while `lock` exists.
		let flags = unsafe { libc::fcntl(lock.file.as_raw_fd(), libc::F_GETFD) };
		assert_ne!(flags, -1);
		assert_ne!(flags & libc::FD_CLOEXEC, 0);
	}

	#[test]
	fn a_spawned_child_does_not_keep_the_lock() {
		let _window = spawn_window();
		let dir = TempDir::new("inherit");
		let path = dir.path("s.session-owner");
		let lock = acquire(&path);
		let _child = ChildGuard(
			Command::new("sleep")
				.arg("30")
				.spawn()
				.expect("spawn sleep"),
		);
		drop(lock);
		assert!(!probe(&path).expect("probe after release"), "the child kept the lock");

		// Control: the same lock on an inheritable descriptor outlives our
		// close while the child lives, so the assertion above can fail.
		let control_path = dir.path("control.session-owner");
		// SAFETY: the path is NUL-terminated; no O_CLOEXEC on purpose.
		let fd = unsafe { libc::open(control_path.as_ptr(), libc::O_RDWR | libc::O_CREAT, 0o600) };
		assert!(fd >= 0, "open the control sidecar");
		// SAFETY: `fd` is a fresh descriptor that nothing else owns.
		let control = unsafe { <std::fs::File as std::os::fd::FromRawFd>::from_raw_fd(fd) };
		assert!(lock_exclusive(&control).expect("lock the control"));
		let _leaky = ChildGuard(
			Command::new("sleep")
				.arg("30")
				.spawn()
				.expect("spawn sleep"),
		);
		drop(control);
		assert!(probe(&control_path).expect("probe the control"), "an inherited lock stays held");
	}

	#[test]
	fn symlinked_and_special_sidecars_fail_closed() {
		let dir = TempDir::new("refuse");
		let target = dir.0.join("target");
		std::fs::write(&target, b"").expect("write target");
		std::os::unix::fs::symlink(&target, dir.0.join("link")).expect("symlink");
		let link = dir.path("link");
		assert_eq!(failure_code(try_acquire(&link).err().expect("acquire refuses")), "ELOOP");
		assert_eq!(failure_code(probe(&link).expect_err("probe refuses")), "ELOOP");

		let fifo = dir.path("fifo");
		// SAFETY: the path is NUL-terminated.
		assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
		assert_eq!(
			failure_code(try_acquire(&fifo).err().expect("acquire refuses")),
			"not_regular_file"
		);
		assert_eq!(failure_code(probe(&fifo).expect_err("probe refuses")), "not_regular_file");

		std::fs::create_dir(dir.0.join("dir")).expect("mkdir");
		let directory = dir.path("dir");
		assert_eq!(failure_code(try_acquire(&directory).err().expect("acquire refuses")), "EISDIR");
		assert_eq!(failure_code(probe(&directory).expect_err("probe refuses")), "not_regular_file");
	}

	#[test]
	fn loose_mode_and_extra_links_fail_closed() {
		crate::file_lock::open_descriptors::assume_initial_pid_namespace(true);
		crate::file_lock::open_descriptors::assume_local_filesystem(true);
		crate::file_lock::open_descriptors::assume_file_server(false);
		let dir = TempDir::new("owner-only");
		let path = dir.path("s.session-owner");
		drop(acquire(&path));
		let file = dir.0.join("s.session-owner");
		assert_eq!(std::fs::metadata(&file).expect("stat").mode() & 0o777, 0o600);

		// Every group or other bit but the removal mark (group read alone) is refused.
		for mode in [0o604, 0o620, 0o610, 0o650, 0o660, 0o644, 0o700 | 0o040 | 0o004] {
			std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).expect("chmod");
			assert_eq!(
				failure_code(try_acquire(&path).err().expect("acquire refuses")),
				"not_owner_only",
				"{mode:o}"
			);
			assert_eq!(
				failure_code(probe(&path).expect_err("probe refuses")),
				"not_owner_only",
				"{mode:o}"
			);
			assert_eq!(
				failure_code(
					prune(&path, None, Duration::ZERO, Duration::ZERO).expect_err("prune refuses")
				),
				"not_owner_only",
				"{mode:o}"
			);
		}

		std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).expect("chmod");
		std::fs::hard_link(&file, dir.0.join("alias")).expect("hard link");
		for name in ["s.session-owner", "alias"] {
			let linked = dir.path(name);
			assert_eq!(
				failure_code(try_acquire(&linked).err().expect("acquire refuses")),
				"multiple_links"
			);
			assert_eq!(failure_code(probe(&linked).expect_err("probe refuses")), "multiple_links");
		}
	}

	/// `open` refusing the sidecar is a failure, never contention. Root
	/// bypasses file permissions, so the case cannot be built as root.
	#[test]
	fn eacces_from_open_fails_closed() {
		// SAFETY: geteuid has no preconditions.
		if unsafe { libc::geteuid() } == 0 {
			return;
		}
		let dir = TempDir::new("eacces");
		let path = dir.path("s.session-owner");
		drop(acquire(&path));
		let file = dir.0.join("s.session-owner");
		std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o400)).expect("chmod");
		assert_eq!(failure_code(try_acquire(&path).err().expect("acquire refuses")), "EACCES");
	}

	/// A probe that try-locked exclusively would meet a shared holder; the
	/// read-lock query does not, so it reports `free` while an exclusive
	/// acquire is still refused.
	#[test]
	fn a_shared_holder_reads_as_free_to_the_probe() {
		let _window = spawn_window();
		let dir = TempDir::new("shared");
		let path = dir.path("s.session-owner");
		drop(acquire(&path));
		let shared = std::fs::File::open(dir.0.join("s.session-owner")).expect("open");
		#[cfg(target_os = "linux")]
		super::whole_file_lock(&shared, libc::F_OFD_SETLK, super::lock_type::READ)
			.expect("shared OFD lock");
		#[cfg(target_os = "macos")]
		// SAFETY: `shared` owns a live descriptor for the duration of the call.
		assert_eq!(unsafe { libc::flock(shared.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) }, 0);
		assert!(!probe(&path).expect("probe"), "the probe met a shared holder");
		assert!(try_acquire(&path).expect("acquire").is_none(), "exclusive acquire is refused");
	}

	const UMASK_CHILD_ENV: &str = "GJC_FILE_LOCK_UMASK_CHILD";

	/// An umask that clears owner bits must not leave a sidecar that later
	/// acquires cannot open. The umask is process-wide, so the body runs in a
	/// re-executed copy of this test binary.
	#[test]
	fn a_sidecar_created_under_a_restrictive_umask_stays_usable() {
		if let Some(dir) = std::env::var_os(UMASK_CHILD_ENV) {
			let dir = PathBuf::from(dir);
			let path = c_path(&dir.join("s.session-owner"));
			// SAFETY: umask has no preconditions; this process runs only this test.
			unsafe { libc::umask(0o277) };
			drop(acquire(&path));
			let mode = std::fs::metadata(dir.join("s.session-owner"))
				.expect("stat")
				.mode();
			assert_eq!(mode & 0o777, 0o600, "the creator sets 0600 despite the umask");
			drop(acquire(&path));
			return;
		}
		let _window = spawn_window();
		let dir = TempDir::new("umask");
		let name = module_path!()
			.split_once("::")
			.map_or(module_path!(), |(_, rest)| rest);
		let test = format!("{name}::a_sidecar_created_under_a_restrictive_umask_stays_usable");
		let output = Command::new(std::env::current_exe().expect("test binary"))
			.args(["--exact", &test, "--test-threads=1"])
			.env(UMASK_CHILD_ENV, &dir.0)
			.output()
			.expect("run the umask child");
		let stdout = String::from_utf8_lossy(&output.stdout);
		assert!(output.status.success(), "umask child failed: {stdout}");
		assert!(stdout.contains("1 passed"), "umask child ran no test: {stdout}");
	}

	#[test]
	fn only_the_narrow_errno_list_is_unavailable() {
		for errno in [libc::ENOLCK, libc::ENOTSUP, libc::EOPNOTSUPP] {
			assert_eq!(lock_fault("lock", errno).kind, FileLockFailure::Unavailable, "{errno}");
		}
		for errno in [libc::EACCES, libc::EPERM, libc::EBADF, libc::EINVAL, libc::EIO] {
			assert_eq!(lock_fault("lock", errno).kind, FileLockFailure::Failed, "{errno}");
		}
		assert_eq!(errno_code(libc::ENOLCK), "ENOLCK");
		assert_eq!(errno_code(libc::EACCES), "EACCES");
		assert_eq!(errno_code(-7), "errno--7");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn eacces_from_an_ofd_lock_is_contention() {
		assert!(super::is_contention(libc::EACCES));
		assert!(super::is_contention(libc::EAGAIN));
		assert!(!super::is_contention(libc::ENOLCK));
	}

	/// The probe on macOS relies on `F_GETLK` seeing a `flock` holder. Pin it:
	/// the query reports a write lock with owner pid -1.
	#[cfg(target_os = "macos")]
	#[test]
	fn f_getlk_reports_a_flock_holder() {
		let dir = TempDir::new("getlk");
		let path = dir.path("s.session-owner");
		let _lock = acquire(&path);
		let observer = std::fs::File::open(dir.0.join("s.session-owner")).expect("open observer");
		let query =
			super::whole_file_lock(&observer, libc::F_GETLK, super::lock_type::READ).expect("F_GETLK");
		assert_eq!(query.l_type, super::lock_type::WRITE);
		assert_eq!(query.l_pid, -1);
	}

	/// A prune holds the lock of the file the path names just before removing
	/// it: an acquire that meets that lock with no holder record waits briefly
	/// and takes the new sidecar, while a holder with a record is held at once.
	#[test]
	fn a_held_lock_without_a_record_is_retried_briefly() {
		let _window = spawn_window();
		let dir = TempDir::new("held-retry");
		let path = dir.path("s.session-owner");
		let record = dir.path("s.owner.json");
		let removed = dir.0.join("s.session-owner");
		let pruning = acquire(&path);
		let pruner = std::thread::spawn(move || {
			std::thread::sleep(Duration::from_millis(5));
			std::fs::remove_file(removed).expect("prune");
			drop(pruning);
		});
		let lock = try_acquire_with(&path, Some(&record))
			.expect("acquire")
			.expect("the pruned sidecar's successor is free");
		pruner.join().expect("pruner");
		assert!(names_file(&path, &lock.file).expect("names"));

		std::fs::write(dir.0.join("s.owner.json"), b"{}").expect("write record");
		let started = SystemTime::now();
		assert!(
			try_acquire_with(&path, Some(&record))
				.expect("acquire")
				.is_none()
		);
		assert!(
			started.elapsed().expect("clock") < super::HELD_RETRY,
			"a recorded holder is not retried"
		);
	}

	const DAY: Duration = Duration::from_hours(24);

	/// A free sidecar that records a transcript which is gone, as a claim leaves
	/// it once its session is deleted, with a holder record beside it. This
	/// thread's prunes take the pruner to be in the host's initial PID
	/// namespace and the sidecar to be on a trusted local filesystem, so they
	/// can remove inside a container too.
	fn prunable(dir: &TempDir) -> (CString, CString, PathBuf) {
		crate::file_lock::open_descriptors::assume_initial_pid_namespace(true);
		crate::file_lock::open_descriptors::assume_local_filesystem(true);
		crate::file_lock::open_descriptors::assume_file_server(false);
		let path = dir.path("s.session-owner");
		let file = dir.0.join("s.session-owner");
		drop(acquire(&path));
		std::fs::OpenOptions::new()
			.write(true)
			.truncate(true)
			.open(&file)
			.and_then(|mut sidecar| {
				std::io::Write::write_all(&mut sidecar, dir.0.join("gone.jsonl").as_os_str().as_bytes())
			})
			.expect("record transcript");
		std::fs::write(dir.0.join("s.owner.json"), b"{}").expect("write record");
		(path, dir.path("s.owner.json"), file)
	}

	fn mode(file: &Path) -> u32 {
		std::fs::metadata(file).expect("stat").mode() & 0o777
	}

	/// The checks every acquire of claim protocol 1 (gjc up to 0.22.3) and of
	/// the builds with the post-lock recheck before the removal mark makes
	/// between its open and its lock, copied here: they did not change in that
	/// span.
	fn protocol_1_open(path: &CString) -> Result<std::fs::File, &'static str> {
		let flags = libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_RDWR;
		let file = super::open_raw(path, flags | libc::O_CREAT | libc::O_EXCL)
			.or_else(|errno| {
				if errno == libc::EEXIST {
					super::open_raw(path, flags)
				} else {
					Err(errno)
				}
			})
			.map_err(|_| "open")?;
		let metadata = file.metadata().map_err(|_| "fstat")?;
		if !metadata.is_file() {
			return Err("not_regular_file");
		}
		// SAFETY: geteuid has no preconditions.
		if metadata.uid() != unsafe { libc::geteuid() } {
			return Err("foreign_owner");
		}
		if metadata.mode() & 0o077 != 0 {
			return Err("not_owner_only");
		}
		if metadata.nlink() != 1 {
			return Err("multiple_links");
		}
		Ok(file)
	}

	/// The first prune only marks (mtime untouched); within the grace a marked
	/// sidecar stays, and past it the record and the sidecar go.
	#[test]
	fn a_prune_marks_first_and_removes_once_the_mark_has_aged() {
		let _window = spawn_window();
		let dir = TempDir::new("prune-mark");
		let (path, record, file) = prunable(&dir);
		let claimed_at = std::fs::metadata(&file)
			.expect("stat")
			.modified()
			.expect("mtime");

		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
			FileLockPruneStatus::Marked
		);
		assert_eq!(mode(&file), 0o640);
		assert_eq!(
			std::fs::metadata(&file)
				.expect("stat")
				.modified()
				.expect("mtime"),
			claimed_at
		);

		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("recent"),
			FileLockPruneStatus::Recent
		);
		assert!(file.exists() && dir.0.join("s.owner.json").exists());

		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("remove"),
			FileLockPruneStatus::Removed
		);
		assert!(!file.exists() && !dir.0.join("s.owner.json").exists());
	}

	/// The removal pass scans without the sidecar's lock. During the scan a
	/// claim by this version takes the sidecar (not held) and clears its mark,
	/// a restored transcript, a sidecar replaced by a new inode, or a mark
	/// cleared and set again by other prunes, each stops the removal when it
	/// locks again.
	#[test]
	fn the_scan_runs_unlocked_and_a_change_during_it_stops_the_removal() {
		let _window = spawn_window();
		type During = fn(&Path, &CString, &Path);
		let changes: [(&str, During, FileLockPruneStatus); 4] = [
			(
				"claim",
				|_, path, file| {
					let lock = try_acquire(path)
						.expect("acquire")
						.expect("not held during the scan");
					assert_eq!(mode(file), 0o600, "the claim clears the mark");
					drop(lock);
				},
				FileLockPruneStatus::Recent,
			),
			(
				"restored",
				|dir, _, _| {
					std::fs::write(dir.join("gone.jsonl"), b"").expect("restore the transcript");
				},
				FileLockPruneStatus::Kept,
			),
			(
				"replaced",
				|_, path, file| {
					let recorded = std::fs::read(file).expect("read");
					std::fs::remove_file(file).expect("unlink");
					drop(acquire(path));
					std::fs::write(file, recorded).expect("record again");
					std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o640))
						.expect("mark");
				},
				// The prune kept the old inode open, so the new sidecar is another
				// inode and the path no longer names the one it checked.
				FileLockPruneStatus::Absent,
			),
			(
				// The transcript comes back (a prune clears the mark), goes again, and
				// another prune marks the sidecar anew: mode and mtime are as before,
				// only the ctime tells.
				"re-marked",
				|dir, path, file| {
					let record = c_path(&dir.join("s.owner.json"));
					let modified = std::fs::metadata(file)
						.expect("stat")
						.modified()
						.expect("mtime");
					std::fs::write(dir.join("gone.jsonl"), b"").expect("restore the transcript");
					assert_eq!(
						prune(path, Some(&record), Duration::ZERO, DAY).expect("clear"),
						FileLockPruneStatus::Kept
					);
					std::fs::remove_file(dir.join("gone.jsonl")).expect("delete it again");
					// Past any coarse timestamp tick, so the new ctime differs.
					std::thread::sleep(Duration::from_millis(20));
					assert_eq!(
						prune(path, Some(&record), Duration::ZERO, DAY).expect("mark again"),
						FileLockPruneStatus::Marked
					);
					assert_eq!(mode(file), 0o640);
					assert_eq!(
						std::fs::metadata(file)
							.expect("stat")
							.modified()
							.expect("mtime"),
						modified
					);
				},
				FileLockPruneStatus::Recent,
			),
		];
		for (what, change, answer) in changes {
			let dir = TempDir::new(&format!("prune-scan-{what}"));
			let (path, record, file) = prunable(&dir);
			assert_eq!(
				prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
				FileLockPruneStatus::Marked
			);
			let (during_dir, during_path, during_file) = (dir.0.clone(), path.clone(), file.clone());
			BEFORE_SCAN.with(|hook| {
				*hook.borrow_mut() = Some(Box::new(move || {
					change(&during_dir, &during_path, &during_file);
				}));
			});
			assert_eq!(
				prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("prune"),
				answer,
				"{what}"
			);
			assert!(file.exists(), "{what}: not removed");
		}
	}

	/// A prune that cannot trust what it sees neither marks nor removes: one
	/// that cannot see every process (on Linux, outside the host's initial PID
	/// namespace), one whose sidecars are not on a trusted local filesystem, and
	/// one on a host that runs a file server. A mark made earlier from elsewhere
	/// stays until a claim clears it.
	#[test]
	fn a_prune_that_cannot_trust_what_it_sees_does_nothing() {
		use crate::file_lock::open_descriptors::{
			assume_file_server, assume_initial_pid_namespace, assume_local_filesystem, reason,
		};
		/// Trusted: this host runs no file server.
		fn no_file_server(trusted: bool) {
			assume_file_server(!trusted);
		}
		let _window = spawn_window();
		let blind = [
			("namespace", assume_initial_pid_namespace as fn(bool), reason::NESTED_PID_NAMESPACE),
			("filesystem", assume_local_filesystem, reason::NON_LOCAL_FILESYSTEM),
			("file-server", no_file_server, reason::FILE_SERVER_RUNNING),
		];
		for (what, trust, code) in blind {
			let dir = TempDir::new(&format!("prune-blind-{what}"));
			let (path, record, file) = prunable(&dir);
			let refused = super::Pruned { status: FileLockPruneStatus::InUse, code: Some(code) };
			trust(false);
			assert_eq!(
				prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("refused"),
				refused,
				"{what}"
			);
			assert_eq!(mode(&file), 0o600, "{what}: not marked");

			trust(true);
			assert_eq!(
				prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
				FileLockPruneStatus::Marked
			);
			trust(false);
			assert_eq!(
				prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("refused"),
				refused,
				"{what}"
			);
			assert!(file.exists() && dir.0.join("s.owner.json").exists(), "{what}");
			drop(acquire(&path));
			assert_eq!(mode(&file), 0o600, "{what}: a claim still clears the mark");
			trust(true);
		}
	}

	/// A descriptor another process opened before the mark, as an older acquirer
	/// stopped between its open and its lock holds it, keeps the marked sidecar
	/// on disk; once that process exits, the sidecar goes.
	#[test]
	fn a_prune_does_not_remove_a_sidecar_another_process_holds_open() {
		let _window = spawn_window();
		let dir = TempDir::new("prune-open");
		let (path, record, file) = prunable(&dir);
		let mut child = ChildGuard(
			Command::new("sleep")
				.arg("30")
				.stdin(std::fs::File::open(&file).expect("open before the mark"))
				.spawn()
				.expect("spawn sleep"),
		);
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
			FileLockPruneStatus::Marked
		);
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("in use"),
			super::Pruned {
				status: FileLockPruneStatus::InUse,
				code:   Some(crate::file_lock::open_descriptors::reason::OPEN_ELSEWHERE),
			}
		);
		assert!(file.exists() && dir.0.join("s.owner.json").exists());
		assert_eq!(mode(&file), 0o640, "the mark stays");

		child.0.kill().expect("kill");
		child.0.wait().expect("reap");
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("remove"),
			FileLockPruneStatus::Removed
		);
		assert!(!file.exists());
	}

	/// A marked sidecar that stops qualifying, because its transcript is back or
	/// it was touched within the minimum age, has its mark cleared under the
	/// lock, so older acquirers can open it again.
	#[test]
	fn a_prune_clears_the_mark_of_a_sidecar_that_no_longer_qualifies() {
		let _window = spawn_window();
		let dir = TempDir::new("prune-unmark");
		let (path, record, file) = prunable(&dir);
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
			FileLockPruneStatus::Marked
		);
		std::fs::write(dir.0.join("gone.jsonl"), b"").expect("restore the transcript");
		let modified = std::fs::metadata(&file)
			.expect("stat")
			.modified()
			.expect("mtime");
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("kept"),
			FileLockPruneStatus::Kept
		);
		assert_eq!(mode(&file), 0o600);
		assert_eq!(
			std::fs::metadata(&file)
				.expect("stat")
				.modified()
				.expect("mtime"),
			modified
		);
		drop(protocol_1_open(&path).expect("the old way opens it again"));

		std::fs::remove_file(dir.0.join("gone.jsonl")).expect("delete the transcript again");
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
			FileLockPruneStatus::Marked
		);
		// Touched since: no longer old enough.
		std::fs::File::options()
			.write(true)
			.open(&file)
			.and_then(|sidecar| sidecar.set_modified(SystemTime::now()))
			.expect("touch");
		assert_eq!(
			prune(&path, Some(&record), DAY, Duration::ZERO).expect("recent"),
			FileLockPruneStatus::Recent
		);
		assert_eq!(mode(&file), 0o600);
		assert!(file.exists() && dir.0.join("s.owner.json").exists());
	}

	/// The mark lives on disk, so it keeps every older acquirer off the sidecar
	/// whatever happens to the pruning process: their check after the open
	/// refuses it, before they lock.
	#[test]
	fn an_older_acquire_refuses_a_marked_sidecar() {
		let _window = spawn_window();
		let dir = TempDir::new("prune-old-style");
		let (path, record, _) = prunable(&dir);
		protocol_1_open(&path).expect("an unmarked sidecar opens the old way");
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
			FileLockPruneStatus::Marked
		);
		assert_eq!(protocol_1_open(&path).expect_err("the old way refuses"), "not_owner_only");
	}

	/// An acquire from this version takes a marked sidecar and clears the mark
	/// under its lock, so a claimed sidecar is never left marked and the next
	/// prune starts over instead of removing it.
	#[test]
	fn an_acquire_takes_a_marked_sidecar_and_clears_the_mark() {
		let _window = spawn_window();
		let dir = TempDir::new("prune-claim");
		let (path, record, file) = prunable(&dir);
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
			FileLockPruneStatus::Marked
		);
		let lock = acquire(&path);
		assert_eq!(mode(&file), 0o600);
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("held"),
			FileLockPruneStatus::Held
		);
		drop(lock);
		protocol_1_open(&path).expect("a claimed sidecar opens the old way again");
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("mark again"),
			FileLockPruneStatus::Marked
		);
	}

	/// A prune can mark the sidecar between an acquire's open and its lock; the
	/// acquire reads the mark again under its lock and clears it.
	#[test]
	fn an_acquire_clears_a_mark_set_between_its_open_and_its_lock() {
		let _window = spawn_window();
		let dir = TempDir::new("prune-claim-race");
		let (path, record, file) = prunable(&dir);
		let marking = (path.clone(), record);
		BEFORE_LOCK.with(|hook| {
			*hook.borrow_mut() = Some(Box::new(move || {
				assert_eq!(
					prune(&marking.0, Some(&marking.1), Duration::ZERO, DAY).expect("mark"),
					FileLockPruneStatus::Marked
				);
			}));
		});
		let _lock = acquire(&path);
		assert_eq!(mode(&file), 0o600);
	}

	/// A held sidecar is neither marked nor, once marked, removed.
	#[test]
	fn a_held_sidecar_is_neither_marked_nor_removed() {
		let _window = spawn_window();
		let dir = TempDir::new("prune-held");
		let (path, record, file) = prunable(&dir);
		let lock = acquire(&path);
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("held"),
			FileLockPruneStatus::Held
		);
		assert_eq!(mode(&file), 0o600);
		drop(lock);

		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
			FileLockPruneStatus::Marked
		);
		// Held without clearing the mark, as an older acquirer that opened before the
		// mark holds it.
		let holder = std::fs::OpenOptions::new()
			.read(true)
			.write(true)
			.open(&file)
			.expect("open");
		assert!(lock_exclusive(&holder).expect("lock"));
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, Duration::ZERO).expect("held"),
			FileLockPruneStatus::Held
		);
		assert!(file.exists() && dir.0.join("s.owner.json").exists());
	}

	/// A probe reads a marked sidecar like any other: free unless locked.
	#[test]
	fn a_probe_reads_a_marked_sidecar_as_free_unless_held() {
		let _window = spawn_window();
		let dir = TempDir::new("prune-probe");
		let (path, record, _) = prunable(&dir);
		assert_eq!(
			prune(&path, Some(&record), Duration::ZERO, DAY).expect("mark"),
			FileLockPruneStatus::Marked
		);
		assert!(!probe(&path).expect("probe a marked sidecar"));
		let _lock = acquire(&path);
		assert!(probe(&path).expect("probe a held sidecar"));
	}

	/// A prune that removes the sidecar between an acquire's open and its lock
	/// makes the acquire lock the file the path names next, which is the one
	/// every later claimer meets.
	#[test]
	fn an_acquire_that_loses_its_file_to_a_prune_locks_the_new_one() {
		let _window = spawn_window();
		let dir = TempDir::new("pruned-open");
		let path = dir.path("s.session-owner");
		let pruned = dir.0.join("s.session-owner");
		drop(acquire(&path));
		BEFORE_LOCK.with(|hook| {
			*hook.borrow_mut() = Some(Box::new(move || std::fs::remove_file(pruned).expect("prune")));
		});
		let lock = acquire(&path);
		assert!(names_file(&path, &lock.file).expect("names"), "the lock is on a removed file");
		assert!(
			try_acquire(&path).expect("second acquire").is_none(),
			"a later claimer meets the lock"
		);
	}
}
