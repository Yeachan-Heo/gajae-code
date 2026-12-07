// Adapted from oh-my-pi (MIT) crates/natives/src/file_lock/mod.rs @
// 31ffee513f27a01bba7d4dfbe12bae239cdc646a Modified for gajae-code: typed
// results with a narrow fail-open list, acquire and probe bounded off the JS
// thread, Linux and macOS only (every other target reports unsupported), and
// no Linux abstract-socket shim for older builds.

//! Non-blocking, kernel-backed cross-process file locks.
//!
//! A lock is an exclusive lock on a persistent, empty sidecar file: an
//! open-file-description lock on Linux, `flock(2)` on macOS. Every other
//! target, Windows and the BSDs included, reports `unavailable`. The kernel
//! drops the lock when the holding descriptor closes, including when the
//! process dies, and the descriptor is close-on-exec, so a spawned child never
//! keeps it. Only a prune removes a sidecar, and only a free one, under its
//! lock. Every acquire here checks after locking that its path still names the
//! file it locked, so the unlink cannot split one lock between the holder of
//! the old inode and the creator of a new one. An acquirer from before that
//! check is kept off the sidecar by a removal mark the prune leaves on disk a
//! day before it unlinks, and the unlink waits until no other process of this
//! user holds the sidecar open (see `pruneFileLock`).
//!
//! Acquire and probe run on a blocking thread, and the time budget bounds how
//! long the caller waits, not the thread: a call stuck in a stalled filesystem
//! keeps its thread until the filesystem answers. They use `spawn_blocking`
//! rather than `task::blocking` because a blocked syscall cannot heartbeat a
//! cancel token. `release()` and garbage collection close the descriptor
//! synchronously on the JS thread, with no budget. Only `ENOLCK`,
//! `ENOTSUP`/`EOPNOTSUPP` and an unsupported platform are `unavailable`;
//! every other error is `failed`.

use std::{ffi::CString, time::Duration};

use napi_derive::napi;

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "unix.rs"]
mod platform;

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod open_descriptors;

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod platform {
	use std::ffi::CStr;

	use super::{Fault, FileLockFailure, FileLockPruneStatus};

	/// No lock can exist on this target.
	pub enum PlatformLock {}

	fn unsupported() -> Fault {
		let message = format!("native file locks are not supported on {}", std::env::consts::OS);
		Fault::new(FileLockFailure::Unavailable, "unsupported_platform", message)
	}

	pub fn try_acquire_with(
		_path: &CStr,
		_companion: Option<&CStr>,
	) -> Result<Option<PlatformLock>, Fault> {
		Err(unsupported())
	}

	pub fn probe(_path: &CStr) -> Result<bool, Fault> {
		Err(unsupported())
	}

	pub fn prune(
		_path: &CStr,
		_companion: Option<&CStr>,
		_min_age: std::time::Duration,
		_mark_grace: std::time::Duration,
	) -> Result<super::Pruned, Fault> {
		Err(unsupported())
	}
}

const DEFAULT_BUDGET_MS: i64 = 2_000;
const MAX_BUDGET_MS: i64 = 60_000;
/// How long a sidecar stays marked before a prune removes it, by default.
const DEFAULT_MARK_GRACE_MS: i64 = 24 * 60 * 60 * 1000;

/// Why a call has no answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum FileLockFailure {
	/// No lock is possible here; callers may fail open.
	#[napi(value = "unavailable")]
	Unavailable,
	/// The call exceeded its time budget; no lock is held.
	#[napi(value = "timed_out")]
	TimedOut,
	/// Any other error, including permission, ownership and symlink refusals;
	/// callers must fail closed.
	#[napi(value = "failed")]
	Failed,
}

/// Outcome of `tryAcquireFileLock`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum FileLockAcquireStatus {
	#[napi(value = "acquired")]
	Acquired,
	/// Another lock handle holds it, in this process or another one.
	#[napi(value = "held")]
	Held,
	#[napi(value = "unavailable")]
	Unavailable,
	#[napi(value = "timed_out")]
	TimedOut,
	#[napi(value = "failed")]
	Failed,
}

impl From<FileLockFailure> for FileLockAcquireStatus {
	fn from(failure: FileLockFailure) -> Self {
		match failure {
			FileLockFailure::Unavailable => Self::Unavailable,
			FileLockFailure::TimedOut => Self::TimedOut,
			FileLockFailure::Failed => Self::Failed,
		}
	}
}

/// State reported by `probeFileLock`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum FileLockProbeState {
	#[napi(value = "free")]
	Free,
	/// A lock handle holds it, in this process or another one.
	#[napi(value = "held")]
	Held,
	/// The probe has no answer; see `reason`.
	#[napi(value = "unknown")]
	Unknown,
}

/// Outcome of `pruneFileLock`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum FileLockPruneStatus {
	/// Free, old enough, and marked at least `markGraceMs` ago: removed, after
	/// its companion, under its lock.
	#[napi(value = "removed")]
	Removed,
	/// Free and old enough, and not yet marked: marked for removal under its
	/// lock, which a later prune finishes once the mark has aged.
	#[napi(value = "marked")]
	Marked,
	/// A lock handle holds it, in this process or another one.
	#[napi(value = "held")]
	Held,
	/// Nothing to prune: the path names no sidecar, or another prune removed it.
	#[napi(value = "absent")]
	Absent,
	/// Claimed within the minimum age, or marked within the mark grace; it was
	/// not removed. A mark on a sidecar claimed within the minimum age is
	/// cleared.
	#[napi(value = "recent")]
	Recent,
	/// It records no file, or the recorded file still exists; a mark on it is
	/// cleared.
	#[napi(value = "kept")]
	Kept,
	/// Ready for removal, but another process of this user may hold it open (a
	/// descriptor was seen, or a process's descriptors could not be read): not
	/// removed, and the mark stays.
	#[napi(value = "in_use")]
	InUse,
	#[napi(value = "unavailable")]
	Unavailable,
	#[napi(value = "timed_out")]
	TimedOut,
	#[napi(value = "failed")]
	Failed,
}

impl From<FileLockFailure> for FileLockPruneStatus {
	fn from(failure: FileLockFailure) -> Self {
		match failure {
			FileLockFailure::Unavailable => Self::Unavailable,
			FileLockFailure::TimedOut => Self::TimedOut,
			FileLockFailure::Failed => Self::Failed,
		}
	}
}

/// A prune's answer: its status, and a fixed code for `in_use`.
///
/// The code says why (`open_elsewhere`, `nested_pid_namespace`,
/// `non_local_filesystem`, `file_server_running`, `proc_hides_processes`,
/// `process_list_unreadable`, `process_unreadable`, `descriptor_unreadable` or
/// `gjc_unreadable`), with no
/// pids or paths.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pruned {
	status: FileLockPruneStatus,
	code:   Option<&'static str>,
}

impl From<FileLockPruneStatus> for Pruned {
	fn from(status: FileLockPruneStatus) -> Self {
		Self { status, code: None }
	}
}

impl PartialEq<FileLockPruneStatus> for Pruned {
	fn eq(&self, status: &FileLockPruneStatus) -> bool {
		self.status == *status
	}
}

/// A call that produced no answer.
#[derive(Debug)]
pub struct Fault {
	kind:    FileLockFailure,
	code:    String,
	message: String,
}

impl Fault {
	fn new(kind: FileLockFailure, code: impl Into<String>, message: impl Into<String>) -> Self {
		Self { kind, code: code.into(), message: message.into() }
	}
}

/// A held kernel lock. It ends on `release()`, when the handle is garbage
/// collected, or when the process exits. Release closes the descriptor
/// synchronously, with no time budget.
#[napi]
pub struct FileLock {
	inner: Option<platform::PlatformLock>,
}

#[napi]
impl FileLock {
	/// Whether this handle still holds its lock.
	#[napi(getter)]
	#[allow(clippy::missing_const_for_fn, reason = "napi method signature")]
	pub fn held(&self) -> bool {
		self.inner.is_some()
	}

	/// Release the lock. Idempotent.
	#[napi]
	#[allow(clippy::missing_const_for_fn, reason = "napi method signature")]
	pub fn release(&mut self) {
		self.inner = None;
	}
}

/// Result of `tryAcquireFileLock`.
#[napi(object, object_from_js = false)]
pub struct FileLockAcquireResult {
	pub status:  FileLockAcquireStatus,
	/// Present only when `status` is `acquired`.
	pub lock:    Option<FileLock>,
	/// Stable failure code: an errno name such as `EACCES`, or one of
	/// `not_regular_file`, `foreign_owner`, `not_owner_only`, `multiple_links`,
	/// `unsupported_platform`, `timed_out`, `invalid_path`, `panic`.
	pub code:    Option<String>,
	pub message: Option<String>,
}

/// Result of `probeFileLock`.
#[napi(object, object_from_js = false)]
pub struct FileLockProbeResult {
	pub state:   FileLockProbeState,
	/// Present only when `state` is `unknown`.
	pub reason:  Option<FileLockFailure>,
	pub code:    Option<String>,
	pub message: Option<String>,
}

/// The caller's wait: `timeoutMs` truncated to whole milliseconds and clamped
/// to 1..=60000, so a negative or oversized value cannot wrap.
fn budget(timeout_ms: Option<i64>) -> Duration {
	let millis = timeout_ms
		.unwrap_or(DEFAULT_BUDGET_MS)
		.clamp(1, MAX_BUDGET_MS);
	Duration::from_millis(millis.unsigned_abs())
}

/// Run `work` on a blocking thread and stop waiting after `budget`. The thread
/// itself is not stopped. A call that finishes later has its output dropped by
/// the runtime, so a late lock is released at once.
async fn bounded<T, F>(budget: Duration, work: F) -> Result<T, Fault>
where
	T: Send + 'static,
	F: FnOnce() -> Result<T, Fault> + Send + 'static,
{
	match tokio::time::timeout(budget, tokio::task::spawn_blocking(work)).await {
		Ok(Ok(result)) => result,
		Ok(Err(_)) => {
			Err(Fault::new(FileLockFailure::Failed, "panic", "native file lock call panicked"))
		},
		Err(_) => Err(Fault::new(
			FileLockFailure::TimedOut,
			"timed_out",
			format!("native file lock call exceeded its {} ms budget", budget.as_millis()),
		)),
	}
}

fn lock_path(path: &str) -> Result<CString, Fault> {
	CString::new(path).map_err(|_| {
		Fault::new(FileLockFailure::Failed, "invalid_path", "lock path contains a NUL byte")
	})
}

/// Try to take an exclusive lock on the sidecar at `path` without waiting.
///
/// Creates the sidecar (mode 0600) when missing. The sidecar must be a
/// regular file owned by this user, with no group or other permission bits and
/// one link, reached without following a symlink. A prune's removal mark (see
/// `pruneFileLock`) is the one group bit accepted, and the acquire clears it
/// once it holds the lock. `timeoutMs` bounds the
/// caller's wait (default 2000, clamped to 1-60000). A held lock with no file
/// at `companionPath` (the record a holder writes once it has the lock) is
/// retried briefly, as a prune holds the lock just before removing the sidecar.
#[napi(js_name = "tryAcquireFileLock")]
pub async fn try_acquire_file_lock(
	path: String,
	timeout_ms: Option<i64>,
	companion_path: Option<String>,
) -> FileLockAcquireResult {
	let outcome = bounded(budget(timeout_ms), move || {
		let companion = companion_path.as_deref().map(lock_path).transpose()?;
		platform::try_acquire_with(&lock_path(&path)?, companion.as_deref())
	})
	.await;
	let (status, lock) = match outcome {
		Ok(Some(inner)) => (FileLockAcquireStatus::Acquired, Some(FileLock { inner: Some(inner) })),
		Ok(None) => (FileLockAcquireStatus::Held, None),
		Err(fault) => {
			return FileLockAcquireResult {
				status:  fault.kind.into(),
				lock:    None,
				code:    Some(fault.code),
				message: Some(fault.message),
			};
		},
	};
	FileLockAcquireResult { status, lock, code: None, message: None }
}

/// Report whether any lock handle, in any process including this one, holds
/// the lock at `path`, without taking it.
///
/// A missing sidecar is `free` and is not created. The probe is a read-lock
/// query (`F_OFD_GETLK` on Linux, `F_GETLK` on macOS, which also reports
/// `flock` holders there), so it never takes the lock and a shared holder reads
/// as `free`. `timeoutMs` bounds the caller's wait (default 2000, clamped to
/// 1-60000).
#[napi(js_name = "probeFileLock")]
pub async fn probe_file_lock(path: String, timeout_ms: Option<i64>) -> FileLockProbeResult {
	match bounded(budget(timeout_ms), move || platform::probe(&lock_path(&path)?)).await {
		Ok(held) => FileLockProbeResult {
			state:   if held {
				FileLockProbeState::Held
			} else {
				FileLockProbeState::Free
			},
			reason:  None,
			code:    None,
			message: None,
		},
		Err(fault) => FileLockProbeResult {
			state:   FileLockProbeState::Unknown,
			reason:  Some(fault.kind),
			code:    Some(fault.code),
			message: Some(fault.message),
		},
	}
}

/// Result of `pruneFileLock`.
#[napi(object, object_from_js = false)]
pub struct FileLockPruneResult {
	pub status:  FileLockPruneStatus,
	/// Present only for `in_use` (why it may be in use: `open_elsewhere`,
	/// `nested_pid_namespace`, `non_local_filesystem`, `file_server_running`,
	/// `proc_hides_processes`, `process_list_unreadable`, `process_unreadable`,
	/// `descriptor_unreadable` or `gjc_unreadable`), `unavailable`, `timed_out`
	/// and `failed`.
	pub code:    Option<String>,
	pub message: Option<String>,
}

/// Remove a free lock sidecar whose recorded file is gone, with its companion,
/// in two calls: the first marks it, a later one removes it.
///
/// The sidecar must hold an absolute path at which nothing exists, and must not
/// have been claimed within `minAgeMs`; both are checked again under its lock,
/// with the path still naming the locked file. An unmarked sidecar is then
/// marked for removal (mode 0640; its mtime is untouched) and the call answers
/// `marked`. A sidecar marked at least `markGraceMs` ago (default one day:
/// the wall clock now less its ctime, so a clock stepped forward or a file
/// server whose clock lags shortens it) has `companionPath` and then itself
/// removed, answering `removed`; one marked more recently answers `recent`. A
/// marked sidecar that no longer qualifies (its recorded file is back, or it
/// was claimed within `minAgeMs`) has its mark cleared under the lock and
/// answers `kept` or `recent`. A missing sidecar is `absent` and is not
/// created.
///
/// The mark is on disk, so it outlives the pruning process. Every acquire from
/// before it (claim protocol 1: releases up to 0.22.3, and the builds with the
/// post-lock recheck before the mark) refuses a sidecar with a group or other
/// bit, before it locks, so after the mark none of them can lock the file. An
/// acquire from this version accepts the mark and clears it under its lock,
/// which is a real claim that keeps the sidecar. An acquirer that opened and
/// checked the file before the mark either holds the lock, so the prune sees
/// it held, or locks the still-linked file, a legitimate holder.
///
/// What is left is an acquirer that opened and checked the file before the
/// mark and has not locked it yet. So the removal also waits until no other
/// process of this user holds the sidecar open: it lists every process of this
/// user (`/proc` on Linux, libproc on macOS) and answers `in_use`, keeping the
/// mark, when one holds a descriptor on the sidecar or its descriptors cannot
/// be read, with a fixed `code` saying which. Some processes that hide their
/// descriptors are skipped: Apple platform binaries, and on Linux zombies and
/// exiting processes, and non-dumpable processes, ones running with other user
/// or group ids than the caller and ones holding capabilities the caller lacks,
/// unless named `gjc` or `bun` (`gjc_unreadable`). The scan runs without the
/// sidecar's lock (on Linux it reads each descriptor's `fdinfo` before any
/// `stat` that would reach the file's filesystem); the sidecar is then locked
/// again and removed only if it is the same, unchanged inode at the path with
/// its recorded file still gone. Once the
/// mark is on disk no new descriptor can matter (older acquirers refuse it,
/// this version's rechecks its path after locking), so a descriptor from
/// before the mark is either still open, and seen, or closed, and harmless.
/// gjc's descriptors are close-on-exec and never passed on, so they stay in
/// the process that opened them. Not covered: an acquirer in another PID
/// namespace than the prune, one on another host reaching this one's files
/// through a file server not recognised below, a renamed non-dumpable,
/// other-id or capability-holding one (Linux), and one that denied debugger
/// attachment (macOS).
///
/// A prune that cannot trust what it sees neither marks nor removes, and
/// answers `in_use`:
/// - on Linux, outside the host's initial PID namespace (a container, told by
///   `/proc/self/ns/pid`), where it cannot see every process
///   (`nested_pid_namespace`);
/// - when the sidecar's directory is not on a local filesystem it trusts
///   (`non_local_filesystem`): on Linux ext2/3/4, XFS, Btrfs, tmpfs, F2FS, ZFS
///   or bcachefs; on macOS APFS or HFS+ mounted local. On a network filesystem
///   an opener on another host is invisible and the mark's age comes from the
///   server's clock; unknown filesystems are refused too. The sidecar's own
///   filesystem is checked again from its descriptor once locked;
/// - while this host runs a file server that could serve its files to another
///   host (`file_server_running`): a process named `nfsd`, `smbd`, `ksmbd` (or
///   a `ksmbd:` thread), `afpd`, `ganesha.nfsd` or `AppleFileServer`, or the
///   in-kernel NFS server reporting threads. A process list that cannot be read
///   answers `process_list_unreadable`; a `/proc` mounted to hide processes
///   (`hidepid=` other than `0`/`off`, or `subset=pid`) answers
///   `proc_hides_processes`.
///
/// `timeoutMs` bounds the caller's wait (default 2000, clamped to 1-60000).
#[napi(js_name = "pruneFileLock")]
pub async fn prune_file_lock(
	path: String,
	min_age_ms: i64,
	companion_path: Option<String>,
	timeout_ms: Option<i64>,
	mark_grace_ms: Option<i64>,
) -> FileLockPruneResult {
	let min_age = Duration::from_millis(min_age_ms.max(0).unsigned_abs());
	let mark_grace = Duration::from_millis(
		mark_grace_ms
			.unwrap_or(DEFAULT_MARK_GRACE_MS)
			.max(0)
			.unsigned_abs(),
	);
	let outcome = bounded(budget(timeout_ms), move || {
		let companion = companion_path.as_deref().map(lock_path).transpose()?;
		platform::prune(&lock_path(&path)?, companion.as_deref(), min_age, mark_grace)
	})
	.await;
	match outcome {
		Ok(Pruned { status, code }) => {
			FileLockPruneResult { status, code: code.map(str::to_owned), message: None }
		},
		Err(fault) => FileLockPruneResult {
			status:  fault.kind.into(),
			code:    Some(fault.code),
			message: Some(fault.message),
		},
	}
}

#[cfg(test)]
mod tests {
	use std::{sync::mpsc, time::Duration};

	use super::{FileLockFailure, bounded, budget};

	fn runtime() -> tokio::runtime::Runtime {
		tokio::runtime::Builder::new_current_thread()
			.enable_time()
			.build()
			.expect("test runtime")
	}

	#[test]
	fn budget_defaults_truncates_and_clamps() {
		assert_eq!(budget(None), Duration::from_secs(2));
		assert_eq!(budget(Some(0)), Duration::from_millis(1));
		assert_eq!(budget(Some(-5)), Duration::from_millis(1));
		assert_eq!(budget(Some(i64::MIN)), Duration::from_millis(1));
		assert_eq!(budget(Some(250)), Duration::from_millis(250));
		assert_eq!(budget(Some(i64::MAX)), Duration::from_secs(60));
	}

	/// Signals when dropped, so a test can tell when a late result is gone.
	struct DropSignal(mpsc::Sender<()>);

	impl Drop for DropSignal {
		fn drop(&mut self) {
			let _ = self.0.send(());
		}
	}

	/// The runtime stays alive until the late output is dropped, so the
	/// blocking task always runs instead of being discarded at shutdown.
	#[test]
	fn a_call_past_its_budget_times_out_and_its_late_output_is_dropped() {
		let runtime = runtime();
		let (sender, dropped) = mpsc::channel();
		let outcome = runtime.block_on(bounded(Duration::from_millis(20), move || {
			std::thread::sleep(Duration::from_millis(200));
			Ok(DropSignal(sender))
		}));
		assert_eq!(outcome.map(|_| ()).expect_err("times out").kind, FileLockFailure::TimedOut);
		dropped
			.recv_timeout(Duration::from_secs(10))
			.expect("the late output is dropped once the call finishes");
		drop(runtime);
	}

	/// A real lock taken after the budget is released once its call finishes.
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn a_lock_acquired_past_its_budget_is_released() {
		let _window = super::platform::tests::spawn_window();
		let dir = super::platform::tests::TempDir::new("late");
		let path = dir.path("s.session-owner");
		let runtime = runtime();
		let (sender, dropped) = mpsc::channel();
		let late = path.clone();
		let outcome = runtime.block_on(bounded(Duration::from_millis(20), move || {
			std::thread::sleep(Duration::from_millis(200));
			let lock = super::platform::try_acquire(&late)?;
			Ok((lock.expect("free"), DropSignal(sender)))
		}));
		assert_eq!(outcome.map(|_| ()).expect_err("times out").kind, FileLockFailure::TimedOut);
		dropped
			.recv_timeout(Duration::from_secs(10))
			.expect("the late lock is dropped once the call finishes");
		let probe = super::platform::probe(&path);
		assert!(!probe.expect("probe"), "a lock taken past its budget stays held");
		drop(runtime);
	}

	#[test]
	fn a_call_within_its_budget_returns_its_value() {
		assert_eq!(
			runtime()
				.block_on(bounded(Duration::from_secs(5), || Ok(7)))
				.expect("value"),
			7
		);
	}
}
