// Adapted from oh-my-pi (MIT) crates/natives/src/file_lock/unix.rs @
// 31ffee513f27a01bba7d4dfbe12bae239cdc646a Modified for gajae-code: the
// sidecar opens with O_NOFOLLOW and O_NONBLOCK and must be a regular,
// single-link file this user owns with no group or other permission bits;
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

use super::{Fault, FileLockFailure, FileLockPruneStatus};

const SIDECAR_MODE: libc::c_uint = 0o600;
const OWNER_ONLY: libc::mode_t = 0o600;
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
/// (a prune unlinks only under the lock: otherwise open the path again), and
/// refresh the mtime a prune reads as the last claim. A held lock with no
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

/// Remove a free sidecar that records an absolute path where nothing exists
/// (its session's gone transcript) and was not claimed within `min_age`, its
/// `companion` first. Both conditions are checked before locking and again
/// under the lock, with the path still naming the locked file; only a holder
/// writes the record. The unlink cannot split a lock only while every
/// claimer rechecks its path after locking ([`try_acquire_with`]); one that
/// does not can keep a lock on the removed file.
pub fn prune(
	path: &CStr,
	companion: Option<&CStr>,
	min_age: Duration,
) -> Result<FileLockPruneStatus, Fault> {
	let Some(mut file) = open_sidecar(path, false, true)? else {
		return Ok(FileLockPruneStatus::Absent);
	};
	if !old_enough(&file, min_age)? {
		return Ok(FileLockPruneStatus::Recent);
	}
	if !records_gone(&mut file)? {
		return Ok(FileLockPruneStatus::Kept);
	}
	if !lock_exclusive(&file)? {
		return Ok(FileLockPruneStatus::Held);
	}
	if !names_file(path, &file)? {
		return Ok(FileLockPruneStatus::Absent);
	}
	if !old_enough(&file, min_age)? {
		return Ok(FileLockPruneStatus::Recent);
	}
	if !records_gone(&mut file)? {
		return Ok(FileLockPruneStatus::Kept);
	}
	if let Some(companion) = companion {
		remove(companion)?;
	}
	remove(path)?;
	drop(file);
	Ok(FileLockPruneStatus::Removed)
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
/// with no group or other permission bits. `Ok(None)` means a probe found no
/// sidecar, or the file opened was pruned before it was checked (no links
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
	if metadata.mode() & 0o077 != 0 {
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
		Fault, FileLockFailure, PlatformLock, errno_code, lock_exclusive, lock_fault, names_file,
		probe, try_acquire, try_acquire_with,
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
		let dir = TempDir::new("owner-only");
		let path = dir.path("s.session-owner");
		drop(acquire(&path));
		let file = dir.0.join("s.session-owner");
		assert_eq!(std::fs::metadata(&file).expect("stat").mode() & 0o777, 0o600);

		std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o640)).expect("chmod");
		assert_eq!(
			failure_code(try_acquire(&path).err().expect("acquire refuses")),
			"not_owner_only"
		);
		assert_eq!(failure_code(probe(&path).expect_err("probe refuses")), "not_owner_only");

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
