//! Cross-platform process tree management.

use std::{collections::HashSet, time::Duration};

use anyhow::Result;

use crate::cancel::CancelToken;

#[cfg(any(windows, test))]
mod ownership;

/// Current state of a process reference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProcessStatus {
	/// The referenced process is still running.
	Running,
	/// The referenced process has exited or is no longer observable.
	Exited,
}

/// Read-only, non-mutating observation of whether a pid currently names a
/// verifiable process incarnation. See [`Process::observe`].
///
/// `Process::from_pid` returns `None` for both a genuinely dead pid and a pid
/// whose identity simply could not be queried (permission denial, a
/// transient read failure), and `ProcessStatus::Exited` on Darwin means only
/// "the identity re-check failed", not "the kernel confirmed no such
/// process". Neither collapse is safe to use as death proof. This type keeps
/// the three outcomes distinct so callers can require positive absence
/// evidence before treating a pid as dead.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProcessObservation {
	/// The pid names a live process and its exact kernel-reported incarnation
	/// was proved — the same evidence [`Process::incarnation`] returns.
	Present {
		/// Kernel-derived identity evidence for this exact process incarnation.
		incarnation: String,
	},
	/// The operating system positively confirmed that no process currently
	/// has this pid, or (Windows) that the process has exited even though an
	/// open handle still keeps its object queryable. This is proof of death,
	/// not merely an unread process table.
	Absent,
	/// The query could not determine liveness: permission denial, a platform
	/// limitation, an invalid (non-positive) pid, or a transient I/O
	/// failure. Callers MUST NOT treat this as death proof.
	Unknown {
		/// Bounded, machine-readable classification of why the query was
		/// inconclusive (e.g. `"invalid_pid"`, `"permission_denied"`,
		/// `"identity_unavailable"`, `"query_failed"`).
		reason_code: String,
	},
}

/// Result of a POSIX `kill(pid, 0)` non-signalling existence probe, shared by
/// the Linux and macOS platform modules.
///
/// `kill(pid, 0)` sends no signal; the kernel only validates that `pid`
/// resolves to a process the caller may query. `ESRCH` is the *only* outcome
/// that positively proves no such process exists. `EPERM` proves the
/// opposite — the process exists but is owned by another user — and success
/// (`0`) means the process exists and is signalable. Every other errno is a
/// query failure, not an absence proof.
#[cfg(unix)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PosixExistenceProbe {
	/// The kernel confirmed no process currently owns this pid.
	ConfirmedAbsent,
	/// The kernel confirmed a process owns this pid (signalable or
	/// permission-denied); it is not absent.
	ConfirmedPresent,
	/// The probe itself failed for a reason other than `ESRCH`/`EPERM`/success.
	QueryFailed(&'static str),
}

/// Issue a non-signalling `kill(pid, 0)` existence probe.
///
/// This never signals, kills, reaps, or waits on any process: signal `0` is
/// defined by POSIX to perform only error checking.
#[cfg(unix)]
pub(crate) fn posix_existence_probe(pid: i32) -> PosixExistenceProbe {
	// SAFETY: `kill` takes an integer pid and signal by value and does not access
	// caller-owned memory. Signal `0` is the POSIX-documented no-op probe: it
	// performs only error checking and delivers no signal, so this never affects
	// process state.
	let result = unsafe { libc::kill(pid, 0) };
	if result == 0 {
		return PosixExistenceProbe::ConfirmedPresent;
	}
	match std::io::Error::last_os_error().raw_os_error() {
		Some(libc::ESRCH) => PosixExistenceProbe::ConfirmedAbsent,
		Some(libc::EPERM) => PosixExistenceProbe::ConfirmedPresent,
		Some(libc::EINVAL) => PosixExistenceProbe::QueryFailed("invalid_signal"),
		_ => PosixExistenceProbe::QueryFailed("query_failed"),
	}
}

#[cfg(target_os = "linux")]
mod platform {
	use std::{
		collections::HashSet,
		ffi::OsStr,
		fs,
		os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
		ptr,
		sync::Arc,
	};

	use super::{ProcessObservation, ProcessStatus};

	/// Stable Linux process reference backed by a pidfd.
	#[derive(Clone)]
	pub struct Process {
		pid:        i32,
		pidfd:      Arc<OwnedFd>,
		start_time: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let start_time = read_start_time(pid)?;
			let pidfd = open_pidfd(pid)?;
			if !start_time_observations_match(start_time, read_start_time(pid)) {
				return None;
			}
			let process = Self { pid, pidfd, start_time };
			(process.status() == ProcessStatus::Running).then_some(process)
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		/// Kernel-derived identity evidence for this exact process incarnation.
		pub fn incarnation(&self) -> String {
			format!("linux:{}", self.start_time)
		}

		pub fn children(&self) -> Vec<Self> {
			self.children_observed().unwrap_or_default()
		}

		/// `None` when this process is live but its `/proc` task list could not
		/// be read, i.e. the child set is unknown rather than empty.
		pub fn children_observed(&self) -> Option<Vec<Self>> {
			// The pidfd-backed status is authoritative and errs toward `Running`, so
			// `Exited` is real evidence the process is gone and genuinely has no
			// children.
			if self.status() == ProcessStatus::Exited {
				return Some(Vec::new());
			}
			// Still running: the identity must be verifiable. An unreadable start
			// time means the child set is unknown, not empty.
			match read_start_time(self.pid) {
				Some(start_time) if start_time == self.start_time => {},
				// The pid was recycled, so the process we pinned is gone.
				Some(_) => return Some(Vec::new()),
				None => return None,
			}

			// `/proc/{pid}/task/{tid}/children` is per-task: a child fork()ed from a
			// worker thread appears under that thread's `tid`, not the tgid. Walk
			// every task subdir and union the lists, then re-validate parentage.
			let task_dir = format!("/proc/{}/task", self.pid);
			let Ok(entries) = fs::read_dir(&task_dir) else {
				// Identity was already proven above, so the only benign explanation is
				// that the process exited in between. Anything else is an observation
				// failure. `live_identity()` must not be used here: it also reports
				// false for an unreadable start time, which is exactly the
				// failure-as-empty hole this function exists to close.
				return if self.status() == ProcessStatus::Exited {
					Some(Vec::new())
				} else {
					None
				};
			};

			let mut seen: HashSet<i32> = HashSet::new();
			let mut out = Vec::new();
			for entry in entries {
				// A failed directory entry read is an observation failure, not an
				// absence of tasks; `flatten()` here would silently shrink the set.
				let Ok(entry) = entry else {
					return None;
				};
				let name = entry.file_name();
				let tid_str = name.to_str()?;
				if tid_str.parse::<i32>().is_err() {
					// Non-numeric entries are not tasks; skipping them loses nothing.
					continue;
				}
				let children_path = format!("/proc/{}/task/{}/children", self.pid, tid_str);
				let content = match fs::read_to_string(&children_path) {
					Ok(content) => content,
					Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
						// The task exited between listing and reading — expected race.
						continue;
					},
					Err(_) => return None,
				};
				for part in content.split_whitespace() {
					let Ok(child_pid) = part.parse::<i32>() else {
						return None;
					};
					if !seen.insert(child_pid) {
						continue;
					}
					let Some(child) = Self::from_pid(child_pid) else {
						// The child exited before we could pin it — expected race.
						continue;
					};
					// Parentage must be positively observed. An unreadable
					// `/proc/<pid>/status` for a live child means we cannot tell whether
					// it is ours, so the walk is incomplete rather than child-free.
					match current_parent_pid(child.pid) {
						Some(parent) if parent == self.pid => out.push(child),
						// Positively observed as someone else's child.
						Some(_) => {},
						None if child.status() == ProcessStatus::Exited => {
							// Exited mid-walk — expected race.
						},
						None => return None,
					}
				}
			}
			Some(out)
		}

		pub fn parent_pid(&self) -> Option<i32> {
			if self.status() == ProcessStatus::Running {
				current_parent_pid(self.pid)
			} else {
				None
			}
		}

		pub fn args(&self) -> Vec<String> {
			if !self.live_identity() {
				return Vec::new();
			}

			let cmdline_path = format!("/proc/{}/cmdline", self.pid);
			let Ok(content) = fs::read(cmdline_path) else {
				return Vec::new();
			};
			// Re-validate after the read: PID reuse between identity check and read
			// would otherwise leak an impostor's command line to callers.
			if !self.live_identity() {
				return Vec::new();
			}
			split_nul_arguments(&content)
		}

		pub fn kill(&self, signal: i32) -> bool {
			// SAFETY: `self.pidfd` is an owned file descriptor returned by a successful
			// `pidfd_open` call and remains open for the duration of this syscall. A null
			// `siginfo_t` pointer is explicitly accepted by `pidfd_send_signal` and makes
			// the kernel synthesize the same signal metadata as `kill(2)`. Flags are zero,
			// which is the documented default behavior.
			let ret = unsafe {
				libc::syscall(
					libc::SYS_pidfd_send_signal,
					self.pidfd.as_raw_fd(),
					signal,
					ptr::null::<libc::siginfo_t>(),
					0,
				)
			};
			ret == 0
		}

		pub fn group_id(&self) -> Option<i32> {
			if self.status() != ProcessStatus::Running {
				return None;
			}

			// SAFETY: `self.pid` names the process currently referenced by `self.pidfd`
			// unless it exits concurrently. If it exits, `getpgid` reports failure rather
			// than dereferencing caller-owned memory.
			let pgid = unsafe { libc::getpgid(self.pid) };
			if pgid > 0 { Some(pgid) } else { None }
		}

		pub fn status(&self) -> ProcessStatus {
			loop {
				let mut pollfd =
					libc::pollfd { fd: self.pidfd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
				// SAFETY: `pollfd` points to one initialized `pollfd` element, and the pidfd
				// remains open for the duration of the call. Timeout zero makes this a
				// non-blocking readiness probe.
				let ready = unsafe { libc::poll(&raw mut pollfd, 1, 0) };
				if ready < 0 {
					// Retry on EINTR; for any other transient poll error treat the pidfd as
					// still running. The pidfd is still owned and the kernel has not reported
					// the process gone — a spurious `Exited` here makes every downstream
					// signal/kill fall through silently.
					if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
						continue;
					}
					return ProcessStatus::Running;
				}
				if ready > 0
					&& (pollfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL))
						!= 0
				{
					return ProcessStatus::Exited;
				}
				if read_process_state(self.pid) == Some('Z') {
					return ProcessStatus::Exited;
				}
				return ProcessStatus::Running;
			}
		}

		/// Walk the descendant tree in post-order (leaves first), de-duplicating
		/// by PID so concurrent reparenting cannot trap us in a cycle.
		pub fn descendants(&self) -> Vec<Self> {
			self.descendants_observed().unwrap_or_default()
		}

		/// The baseline walk; this platform's observation never omits an
		/// unreadable candidate while reporting success.
		pub fn descendants_complete(&self) -> Option<Vec<Self>> {
			self.descendants_observed()
		}

		/// `None` when this process's own task list could not be read, i.e. the
		/// descendant set is unknown rather than empty. Callers that terminate
		/// descendants MUST NOT treat that as "nothing to kill".
		pub fn descendants_observed(&self) -> Option<Vec<Self>> {
			let mut out = Vec::new();
			let mut visited = HashSet::new();
			visited.insert(self.pid);
			self.descendants_into(&mut out, &mut visited).then_some(out)
		}

		/// Returns `false` when a `/proc` read failed, making the walk
		/// incomplete.
		fn descendants_into(&self, out: &mut Vec<Self>, visited: &mut HashSet<i32>) -> bool {
			let Some(children) = self.children_observed() else {
				return false;
			};
			let mut complete = true;
			for child in children {
				if visited.insert(child.pid) {
					// A child that exits mid-walk is an expected race; only a failed
					// read of a still-live child's task list is incompleteness.
					if !child.descendants_into(out, visited) {
						complete = false;
					}
					out.push(child);
				}
			}
			complete
		}

		fn live_identity(&self) -> bool {
			self.status() == ProcessStatus::Running
				&& read_start_time(self.pid) == Some(self.start_time)
		}

		pub(super) fn same_incarnation_is_present(&self) -> Option<bool> {
			read_start_time(self.pid).map(|start_time| start_time == self.start_time)
		}

		pub(super) fn reap_if_child(&self) -> Option<bool> {
			// SAFETY: `siginfo_t` is a C record where zero is a valid initial state;
			// this also handles kernels that leave it unchanged for WNOHANG/no event.
			let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
			loop {
				// SAFETY: `pidfd` is a live descriptor for this exact process
				// incarnation. P_PIDFD makes waitid reap only this pinned child, never a
				// different process that later reuses its numeric PID.
				let result = unsafe {
					libc::waitid(
						libc::P_PIDFD,
						self.pidfd.as_raw_fd() as libc::id_t,
						&raw mut info,
						libc::WEXITED | libc::WNOHANG,
					)
				};
				if result == 0 {
					// SAFETY: `info` was initialized above and waitid populated the
					// SIGCHLD fields when a child was reaped.
					return Some(unsafe { info.si_pid() } > 0);
				}
				match std::io::Error::last_os_error().raw_os_error() {
					Some(libc::EINTR) => {},
					Some(libc::ECHILD) => return Some(false),
					_ => return None,
				}
			}
		}
	}

	pub fn is_child_reaper() -> bool {
		if std::process::id() == 1 {
			return true;
		}
		let mut enabled = 0;
		// SAFETY: PR_GET_CHILD_SUBREAPER writes one `c_int` to the supplied
		// pointer; the remaining prctl arguments are unused for this option.
		unsafe {
			libc::prctl(libc::PR_GET_CHILD_SUBREAPER, &mut enabled as *mut libc::c_int, 0, 0, 0) == 0
				&& enabled != 0
		}
	}

	pub fn processes_in_group(pgid: i32) -> Option<Vec<Process>> {
		let entries = fs::read_dir("/proc").ok()?;
		let mut processes = Vec::new();
		for entry in entries {
			let entry = entry.ok()?;
			let Some(pid) = entry
				.file_name()
				.to_str()
				.and_then(|name| name.parse::<i32>().ok())
			else {
				continue;
			};
			if let Some(process) = Process::from_pid(pid)
				&& process.group_id() == Some(pgid)
			{
				processes.push(process);
			}
		}
		Some(processes)
	}

	pub fn processes_in_session(sid: i32) -> Option<Vec<Process>> {
		let entries = fs::read_dir("/proc").ok()?;
		let mut processes = Vec::new();
		for entry in entries {
			let entry = entry.ok()?;
			let Some(pid) = entry
				.file_name()
				.to_str()
				.and_then(|name| name.parse::<i32>().ok())
			else {
				continue;
			};
			let Some(process) = Process::from_pid(pid) else {
				continue;
			};
			// SAFETY: `pid` names the identity-validated live process above.
			if unsafe { libc::getsid(pid) } == sid {
				processes.push(process);
			}
		}
		Some(processes)
	}

	fn split_nul_arguments(content: &[u8]) -> Vec<String> {
		content
			.split(|byte| *byte == 0)
			.filter(|part| !part.is_empty())
			.map(|part| String::from_utf8_lossy(part).into_owned())
			.collect()
	}

	fn current_parent_pid(pid: i32) -> Option<i32> {
		let status_path = format!("/proc/{pid}/status");
		let content = fs::read_to_string(status_path).ok()?;
		content.lines().find_map(|line| {
			line
				.strip_prefix("PPid:")
				.and_then(|ppid| ppid.trim().parse::<i32>().ok())
		})
	}

	fn read_start_time(pid: i32) -> Option<u64> {
		// `/proc/[pid]/stat` field 22 is the process start time in clock ticks since
		// boot. The comm field (between parens) may itself contain spaces and parens,
		// so locate the *last* `)` and split the trailing whitespace-separated fields.
		let stat_path = format!("/proc/{pid}/stat");
		let content = fs::read_to_string(stat_path).ok()?;
		let last_paren = content.rfind(')')?;
		let rest = &content[last_paren + 1..];
		rest.split_whitespace().nth(19)?.parse().ok()
	}

	fn start_time_observations_match(before: u64, after: Option<u64>) -> bool {
		after == Some(before)
	}

	fn read_process_state(pid: i32) -> Option<char> {
		// `/proc/[pid]/stat` field 3 is the process state. The comm field
		// (between parens) may itself contain spaces and parens, so locate the
		// *last* `)` and read the first trailing field.
		let stat_path = format!("/proc/{pid}/stat");
		let content = fs::read_to_string(stat_path).ok()?;
		let last_paren = content.rfind(')')?;
		content[last_paren + 1..]
			.split_whitespace()
			.next()?
			.chars()
			.next()
	}

	fn open_pidfd(pid: i32) -> Option<Arc<OwnedFd>> {
		// SAFETY: `pidfd_open` takes the PID by value and does not read caller-owned
		// memory. Flags are zero, which is valid. On success the returned descriptor is
		// newly owned by this process and is immediately wrapped in `OwnedFd` below.
		let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
		if fd < 0 {
			return None;
		}

		// SAFETY: `fd` is non-negative and was just returned by `pidfd_open`, so it is
		// an open descriptor owned by this process. `OwnedFd` takes sole ownership and
		// will close it exactly once.
		Some(Arc::new(unsafe { OwnedFd::from_raw_fd(fd as RawFd) }))
	}

	/// Send `signal` to the process group `pgid`.
	/// Returns true when the signal is delivered successfully.
	pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
		// SAFETY: `kill` takes integer identifiers by value and does not access
		// caller-owned memory. A negative PID is the POSIX process-group form.
		unsafe { libc::kill(-pgid, signal) == 0 }
	}

	/// Read-only observation of whether `pid` currently names a verifiable
	/// process incarnation. Never signals, kills, reaps, or waits.
	pub fn observe_pid(pid: i32) -> ProcessObservation {
		if pid <= 0 {
			return ProcessObservation::Unknown { reason_code: "invalid_pid".to_owned() };
		}
		// A zombie remains addressable to `kill(pid, 0)` until its parent reaps it,
		// but it has already exited and cannot be an owned live successor. `/proc`
		// reports that state directly, so classify it as positively absent before
		// attempting pidfd/start-time identity.
		if read_process_state(pid) == Some('Z') {
			return ProcessObservation::Absent;
		}
		if let Some(process) = Process::from_pid(pid) {
			return ProcessObservation::Present { incarnation: process.incarnation() };
		}
		// `from_pid` failed: either the pid genuinely does not exist, or the
		// pidfd/start-time query failed for a live process (race, permission).
		// `kill(pid, 0)` never signals — it only asks the kernel whether the pid
		// currently resolves to a process.
		match super::posix_existence_probe(pid) {
			super::PosixExistenceProbe::ConfirmedAbsent => ProcessObservation::Absent,
			super::PosixExistenceProbe::ConfirmedPresent => {
				// The kernel confirms the pid is alive, but pidfd_open or the start-time
				// read failed (permission, race, or a resource limit) so identity could
				// not be pinned. The process is not dead: report unavailable, not absent.
				ProcessObservation::Unknown { reason_code: "identity_unavailable".to_owned() }
			},
			super::PosixExistenceProbe::QueryFailed(reason) => {
				ProcessObservation::Unknown { reason_code: reason.to_owned() }
			},
		}
	}

	/// Find processes whose `/proc/{pid}/exe` symlink resolves to exactly
	/// `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		let mut matches = Vec::new();
		let Ok(entries) = fs::read_dir("/proc") else {
			return matches;
		};
		let target_os = OsStr::new(target);
		for entry in entries.flatten() {
			let name = entry.file_name();
			let Some(name_str) = name.to_str() else {
				continue;
			};
			let Ok(pid) = name_str.parse::<i32>() else {
				continue;
			};
			let exe_path = format!("/proc/{pid}/exe");
			let Ok(resolved) = fs::read_link(&exe_path) else {
				continue;
			};
			if resolved.as_os_str() == target_os
				&& let Some(process) = Process::from_pid(pid)
			{
				matches.push(process);
			}
		}
		matches
	}

	#[cfg(test)]
	mod tests {
		use super::start_time_observations_match;

		#[test]
		fn from_pid_rejects_mismatched_start_time_observations() {
			assert!(start_time_observations_match(42, Some(42)));
			assert!(!start_time_observations_match(42, Some(43)));
			assert!(!start_time_observations_match(42, None));
		}
	}
}

#[cfg(target_os = "macos")]
mod platform {
	use std::{
		collections::{HashMap, HashSet},
		ptr,
	};

	use super::{ProcessObservation, ProcessStatus};

	#[link(name = "proc", kind = "dylib")]
	unsafe extern "C" {
		fn proc_listallpids(buffer: *mut i32, buffersize: i32) -> i32;
		fn proc_pidinfo(
			pid: i32,
			flavor: i32,
			arg: u64,
			buffer: *mut std::ffi::c_void,
			buffersize: i32,
		) -> i32;
		fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, buffersize: u32) -> i32;
	}

	#[repr(C)]
	struct ProcUniqueIdentifierInfo {
		_uuid:              [u8; 16],
		unique_id:          u64,
		_parent_unique_id:  u64,
		_id_version:        i32,
		_original_ppid_ver: i32,
		_reserved:          [u64; 2],
	}

	/// macOS does not expose pidfds; identity is pinned via the kernel-reported
	/// process start time so a recycled PID does not silently impersonate the
	/// original target.
	#[derive(Clone)]
	pub struct Process {
		pid:          i32,
		start_tvsec:  u64,
		start_tvusec: u64,
	}

	fn cached_own_start_time(pid: i32) -> Option<(u64, u64)> {
		static OWN_START: std::sync::OnceLock<(i32, u64, u64)> = std::sync::OnceLock::new();
		// SAFETY: `getpid` is always safe and has no preconditions.
		let current_pid = unsafe { libc::getpid() };
		if pid != current_pid {
			return None;
		}
		if let Some(&(cached_pid, tvsec, tvusec)) = OWN_START.get() {
			return (cached_pid == current_pid).then_some((tvsec, tvusec));
		}
		let info = read_bsdinfo(current_pid)?;
		let _ = OWN_START.set((current_pid, info.start_tvsec, info.start_tvusec));
		Some((info.start_tvsec, info.start_tvusec))
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			if let Some((start_tvsec, start_tvusec)) = cached_own_start_time(pid) {
				return Some(Self { pid, start_tvsec, start_tvusec });
			}
			let info = read_bsdinfo(pid)?;
			Some(Self { pid, start_tvsec: info.start_tvsec, start_tvusec: info.start_tvusec })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		/// Kernel-derived identity evidence for this exact process incarnation.
		pub fn incarnation(&self) -> String {
			format!("darwin:{}:{}", self.start_tvsec, self.start_tvusec)
		}

		pub fn unique_id(&self) -> Option<u64> {
			let mut info = std::mem::MaybeUninit::<ProcUniqueIdentifierInfo>::zeroed();
			let size = i32::try_from(std::mem::size_of::<ProcUniqueIdentifierInfo>()).ok()?;
			// SAFETY: `info` is a writable buffer of the exact flavor-17 structure
			// size and libproc initializes it completely on a full-size result.
			let read = unsafe { proc_pidinfo(self.pid, 17, 0, info.as_mut_ptr().cast(), size) };
			if read != size {
				// Entitled/setuid children may deny this optional identity query.
				// Callers must corroborate process death separately.
				return None;
			}
			// SAFETY: the full structure size was reported initialized above.
			let unique_id = unsafe { info.assume_init() }.unique_id;
			// Re-check liveness after reading to protect against pid reuse between the read
			// and this verification: if the start time has changed, the pid was
			// recycled. For entitled children that deny bsdinfo access (EPERM),
			// returning None is appropriate since the caller must corroborate liveness
			// separately (e.g., via incarnation records with empty unique_id).
			self.live_bsdinfo()?;
			Some(unique_id)
		}

		pub fn children(&self) -> Vec<Self> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			// `proc_listchildpids` (the obvious choice) is broken on recent macOS
			// kernels when queried for the *calling* process — it returns one byte of
			// padding regardless of how many children the process actually has, so a
			// process can never list its own descendants. Confirmed on darwin 25.4
			// from C, Rust, and Bun callers via `proc_listchildpids(getpid(), …)`,
			// while `ps -P` and `pgrep -P` still see the same children. Walk the
			// whole pid table via `proc_listallpids` and filter on `pbi_ppid`
			// instead; this is the same approach we already use for `find_by_path`
			// and that the Windows implementation uses via Toolhelp snapshots.
			let Some(tree) = build_process_tree() else {
				return Vec::new();
			};
			Self::children_from_tree(self, &tree)
		}

		pub fn parent_pid(&self) -> Option<i32> {
			let info = self.live_bsdinfo()?;
			(info.ppid > 0).then_some(info.ppid)
		}

		pub fn args(&self) -> Vec<String> {
			if self.live_bsdinfo().is_none() {
				return Vec::new();
			}
			process_args(self.pid)
		}

		pub fn kill(&self, signal: i32) -> bool {
			// Re-validate identity right before signaling. There is no atomic
			// "kill iff start_time matches" primitive on macOS, so a vanishingly small
			// window remains between this check and the syscall — but matching against
			// the recorded `(pid, start_tvsec, start_tvusec)` triple eliminates the
			// PID-reuse race in every practical case.
			if self.live_bsdinfo().is_none() {
				return false;
			}
			// SAFETY: `kill` takes integer identifiers by value and does not access
			// caller-owned memory.
			unsafe { libc::kill(self.pid, signal) == 0 }
		}

		pub fn group_id(&self) -> Option<i32> {
			let info = self.live_bsdinfo()?;
			(info.pgid > 0).then_some(info.pgid)
		}

		/// Walk the descendant tree in post-order (leaves first), de-duplicating
		/// by PID so concurrent reparenting cannot trap us in a cycle.
		pub fn descendants(&self) -> Vec<Self> {
			self.descendants_observed().unwrap_or_default()
		}

		/// The baseline walk; this platform's observation never omits an
		/// unreadable candidate while reporting success.
		pub fn descendants_complete(&self) -> Option<Vec<Self>> {
			self.descendants_observed()
		}

		/// `None` when the process table could not be observed at all. Callers
		/// that terminate descendants MUST NOT treat that as an empty
		/// descendant set.
		pub fn descendants_observed(&self) -> Option<Vec<Self>> {
			match self.walk_identity() {
				WalkIdentity::Unreadable => return None,
				WalkIdentity::ConfirmedGone => return Some(Vec::new()),
				WalkIdentity::Same => {},
			}
			// One process-table snapshot per walk — building it inside the recursion
			// would re-scan every pid for every visited node, producing an `O(N · D)`
			// kernel call pattern. Mirrors the Windows implementation.
			let tree = build_process_tree()?;
			match self.walk_identity() {
				WalkIdentity::Unreadable => return None,
				WalkIdentity::ConfirmedGone => return Some(Vec::new()),
				WalkIdentity::Same => {},
			}
			let mut out = Vec::new();
			let mut visited = HashSet::new();
			visited.insert(self.pid);
			Self::collect_descendants_from_tree(self, &tree, &mut visited, &mut out);
			match self.walk_identity() {
				WalkIdentity::Unreadable => None,
				WalkIdentity::ConfirmedGone => Some(Vec::new()),
				WalkIdentity::Same => Some(out),
			}
		}

		fn child_from_snapshot(parent: &Self, snapshot: ProcInfo) -> Option<Self> {
			if snapshot.ppid != parent.pid {
				return None;
			}
			let child = Self {
				pid:          snapshot.pid,
				start_tvsec:  snapshot.start_tvsec,
				start_tvusec: snapshot.start_tvusec,
			};
			if child.live_bsdinfo()?.ppid != parent.pid {
				return None;
			}
			// The child identity and parent edge must both still match the snapshot
			// before the child becomes a retained process authority. In particular,
			// reopening a recycled child PID must not capture an unrelated process.
			parent.live_bsdinfo()?;
			Some(child)
		}

		fn children_from_tree(parent: &Self, tree: &HashMap<i32, Vec<ProcInfo>>) -> Vec<Self> {
			let Some(child_snapshots) = tree.get(&parent.pid) else {
				return Vec::new();
			};
			child_snapshots
				.iter()
				.copied()
				.filter_map(|snapshot| Self::child_from_snapshot(parent, snapshot))
				.collect()
		}

		fn collect_descendants_from_tree(
			parent: &Self,
			tree: &HashMap<i32, Vec<ProcInfo>>,
			visited: &mut HashSet<i32>,
			out: &mut Vec<Self>,
		) {
			let Some(child_snapshots) = tree.get(&parent.pid) else {
				return;
			};
			for &snapshot in child_snapshots {
				let child_pid = snapshot.pid;
				if !visited.insert(child_pid) {
					continue;
				}
				let Some(child) = Self::child_from_snapshot(parent, snapshot) else {
					continue;
				};
				// Post-order: grandchildren first, so leaf processes get signalled
				// before their parents during tree termination.
				Self::collect_descendants_from_tree(&child, tree, visited, out);
				out.push(child);
			}
		}

		pub fn status(&self) -> ProcessStatus {
			if self.live_bsdinfo().is_some() {
				ProcessStatus::Running
			} else {
				ProcessStatus::Exited
			}
		}

		/// Returns the current process record only if it still describes the same
		/// process this reference was opened on — i.e. the start time has not
		/// changed.
		fn live_bsdinfo(&self) -> Option<ProcInfo> {
			let info = read_bsdinfo(self.pid)?;
			if info.start_tvsec == self.start_tvsec && info.start_tvusec == self.start_tvusec {
				Some(info)
			} else {
				None
			}
		}

		fn walk_identity(&self) -> WalkIdentity {
			#[cfg(test)]
			if let Some(scripted) = take_scripted_walk_identity() {
				return scripted;
			}
			let info = read_bsdinfo(self.pid);
			if BSD_LOOKUP_UNREADABLE.with(|flag| flag.get()) {
				return WalkIdentity::Unreadable;
			}
			match info {
				Some(info)
					if info.start_tvsec == self.start_tvsec
						&& info.start_tvusec == self.start_tvusec =>
				{
					WalkIdentity::Same
				},
				_ => WalkIdentity::ConfirmedGone,
			}
		}
	}

	/// Send `signal` to the process group `pgid`.
	/// Returns true when the signal is delivered successfully.
	pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
		// SAFETY: `kill` takes integer identifiers by value and does not access
		// caller-owned memory. A negative PID is the POSIX process-group form.
		unsafe { libc::kill(-pgid, signal) == 0 }
	}

	/// Kernel-reported UTC process start timestamp in whole seconds from
	/// `sysctl(KERN_PROC_PID)` (`kp_proc.p_un.__p_starttime.tv_sec`), matching
	/// the exact value macOS `ps -o lstart=` renders.
	pub fn start_time_utc_secs(pid: i32) -> Option<i64> {
		if pid <= 0 {
			return None;
		}
		if let Some((start_tvsec, _)) = cached_own_start_time(pid) {
			return i64::try_from(start_tvsec).ok();
		}
		let info = read_bsdinfo(pid)?;
		i64::try_from(info.start_tvsec).ok()
	}

	/// Read-only observation of whether `pid` currently names a verifiable
	/// process incarnation. Never signals, kills, reaps, or waits.
	///
	/// Darwin's `sysctl(KERN_PROC_PID)` (used by `Process::from_pid` via
	/// `read_bsdinfo`) returns success with zero bytes written for a pid that
	/// does not exist — that zero-byte result IS the kernel's positive absence
	/// signal, so a `from_pid` failure here is corroborated with the same
	/// `kill(pid, 0)` probe Linux uses rather than trusted alone, because a
	/// transient sysctl failure (`rc != 0`) is indistinguishable from "absent"
	/// without it.
	pub fn observe_pid(pid: i32) -> ProcessObservation {
		if pid <= 0 {
			return ProcessObservation::Unknown { reason_code: "invalid_pid".to_owned() };
		}
		if let Some(process) = Process::from_pid(pid) {
			return ProcessObservation::Present { incarnation: process.incarnation() };
		}
		match super::posix_existence_probe(pid) {
			super::PosixExistenceProbe::ConfirmedAbsent => ProcessObservation::Absent,
			super::PosixExistenceProbe::ConfirmedPresent => {
				// `kill(pid, 0)` still succeeds for an unreaped zombie, so consult the
				// kernel record: a terminated-pending-reap process is positively dead,
				// while any other read failure remains inconclusive.
				if terminated_pending_reap(pid) {
					return ProcessObservation::Absent;
				}
				ProcessObservation::Unknown { reason_code: "identity_unavailable".to_owned() }
			},
			super::PosixExistenceProbe::QueryFailed(reason) => {
				ProcessObservation::Unknown { reason_code: reason.to_owned() }
			},
		}
	}

	const KERN_PROCARGS2: libc::c_int = 49;

	const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

	/// Snapshot every pid currently visible to `proc_listallpids`. macOS
	/// silently truncates the second call to the supplied buffer size even
	/// when the sizing query reports more PIDs available, so the buffer is
	/// padded well beyond the reported count.
	fn snapshot_all_pids() -> Option<Vec<i32>> {
		// SAFETY: Passing a null buffer with size 0 is the documented libproc query
		// form for obtaining the PID count needed for all PIDs; libproc does not
		// dereference the null pointer in this mode.
		let bytes = unsafe { proc_listallpids(ptr::null_mut(), 0) };
		if bytes <= 0 {
			// An observation failure is NOT an empty process table. Returning an
			// empty Vec here would let descendant termination treat "we could not
			// look" as "nothing to kill" and leave live children behind.
			return None;
		}
		let count = bytes as usize;
		let cap = count.saturating_mul(4).max(2048);
		let mut buffer = vec![0i32; cap];
		// SAFETY: `buffer` is valid for `buffer.len() * size_of::<i32>()` bytes and
		// is properly aligned for `i32`; libproc writes at most the supplied size.
		let actual =
			unsafe { proc_listallpids(buffer.as_mut_ptr(), (buffer.len() * size_of::<i32>()) as i32) };
		if actual <= 0 {
			return None;
		}
		let pid_count = (actual as usize).min(buffer.len());
		buffer.truncate(pid_count);
		Some(buffer)
	}

	pub fn processes_in_group(pgid: i32) -> Option<Vec<Process>> {
		Some(
			snapshot_all_pids()?
				.into_iter()
				.filter_map(Process::from_pid)
				.filter(|process| process.group_id() == Some(pgid))
				.collect(),
		)
	}

	pub fn processes_in_session(sid: i32) -> Option<Vec<Process>> {
		Some(
			snapshot_all_pids()?
				.into_iter()
				.filter_map(Process::from_pid)
				.filter(|process| {
					// SAFETY: getsid only reads the integer PID value and does not
					// access caller-owned memory.
					(unsafe { libc::getsid(process.pid()) }) == sid
				})
				.collect(),
		)
	}

	/// Build a `ppid -> [pids]` map from a one-shot scan of `proc_listallpids`.
	///
	/// Used as the foundation of `Process::children` and `Process::descendants`
	/// on macOS where `proc_listchildpids` returns no children for self-queries.
	pub(super) fn build_process_tree() -> Option<HashMap<i32, Vec<ProcInfo>>> {
		let pids = snapshot_all_pids()?;
		let mut tree: HashMap<i32, Vec<ProcInfo>> = HashMap::with_capacity(pids.len() / 2);
		for pid in pids {
			if pid <= 0 {
				continue;
			}
			let Some(info) = read_bsdinfo(pid) else {
				// A pid that exited between enumeration and read is an expected
				// race, not an observation failure: skip it and keep the snapshot.
				continue;
			};
			if info.ppid <= 0 {
				continue;
			}
			tree.entry(info.ppid).or_default().push(info);
		}
		Some(tree)
	}

	/// Find processes whose libproc-reported executable path equals `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		let pids = snapshot_all_pids().unwrap_or_default();
		let mut path_buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
		let mut matches = Vec::new();
		for pid in pids {
			if pid <= 0 {
				continue;
			}
			// SAFETY: `path_buf` is valid for `path_buf.len()` bytes; libproc writes a
			// NUL-terminated path no longer than the supplied capacity and returns the
			// number of bytes written.
			let len = unsafe {
				proc_pidpath(
					pid,
					path_buf.as_mut_ptr().cast::<std::ffi::c_void>(),
					path_buf.len() as u32,
				)
			};
			if len <= 0 {
				continue;
			}
			let path_bytes = &path_buf[..len as usize];
			let path_bytes = match path_bytes.iter().position(|byte| *byte == 0) {
				Some(end) => &path_bytes[..end],
				None => path_bytes,
			};
			let Ok(path) = std::str::from_utf8(path_bytes) else {
				continue;
			};
			if path == target
				&& let Some(process) = Process::from_pid(pid)
			{
				matches.push(process);
			}
		}
		matches
	}

	/// The subset of `kinfo_proc` this module needs, read through
	/// `sysctl(KERN_PROC_PID)`.
	///
	/// `proc_pidinfo(PROC_PIDTBSDINFO)` is deliberately not used: the kernel
	/// refuses it with `EPERM` for setuid or entitlement-carrying children such
	/// as `/bin/ps`, `/usr/bin/top`, and `sudo`, so a shell that spawned one of
	/// them could never open a stable reference to its own child.
	/// `KERN_PROC_PID` reports the same identity fields for every process
	/// visible to the caller.
	#[derive(Clone, Copy)]
	pub(super) struct ProcInfo {
		pid:          i32,
		ppid:         i32,
		pgid:         i32,
		start_tvsec:  u64,
		start_tvusec: u64,
	}

	/// `sizeof(struct kinfo_proc)` and the field offsets used below, from
	/// `<sys/sysctl.h>` on 64-bit Darwin (identical on `arm64` and `x86_64`):
	/// `kp_proc.p_un.__p_starttime` is the leading `struct timeval`
	/// (`tv_sec: i64` at 0, `tv_usec: i32` at 8), `kp_proc.p_pid` follows
	/// `p_flag`/`p_stat` at 40, and `kp_eproc.e_ppid`/`e_pgid` sit after the
	/// embedded credential and vmspace blocks at 560/564.
	const KINFO_PROC_SIZE: usize = 648;
	const KINFO_PROC_START_TVSEC: usize = 0;
	const KINFO_PROC_START_TVUSEC: usize = 8;
	const KINFO_PROC_PID: usize = 40;
	const KINFO_PROC_PPID: usize = 560;
	const KINFO_PROC_PGID: usize = 564;
	/// `kp_proc.p_stat` precedes `p_pid`; `SZOMB` marks an already-terminated
	/// process that only awaits reaping by its parent.
	const KINFO_PROC_STAT: usize = 36;
	const SZOMB: i32 = 5;

	/// True only when the kernel record positively reports this pid as an
	/// already-terminated process awaiting reaping. Any read failure returns
	/// false so an unreadable record is never mistaken for death.
	fn terminated_pending_reap(pid: i32) -> bool {
		let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
		let mut buffer = [0u8; KINFO_PROC_SIZE];
		let mut len = buffer.len();
		// SAFETY: identical contract to `read_bsdinfo` below: four initialized mib
		// entries, a writable buffer of exactly `len` bytes, and a valid in/out length.
		let rc = unsafe {
			libc::sysctl(
				mib.as_mut_ptr(),
				mib.len() as u32,
				buffer.as_mut_ptr().cast::<std::ffi::c_void>(),
				&raw mut len,
				ptr::null_mut(),
				0,
			)
		};
		if rc != 0 || len != KINFO_PROC_SIZE {
			return false;
		}
		let read_i32 = |offset: usize| {
			i32::from_ne_bytes(buffer[offset..offset + 4].try_into().expect("4-byte slice"))
		};
		read_i32(KINFO_PROC_PID) == pid && read_i32(KINFO_PROC_STAT) == SZOMB
	}

	#[derive(Clone, Copy)]
	enum WalkIdentity {
		Same,
		ConfirmedGone,
		Unreadable,
	}

	thread_local! {
		static BSD_LOOKUP_UNREADABLE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
	}

	#[cfg(test)]
	thread_local! {
		static WALK_IDENTITY_SCRIPT: std::cell::RefCell<Vec<WalkIdentity>> = const { std::cell::RefCell::new(Vec::new()) };
	}

	#[cfg(test)]
	fn take_scripted_walk_identity() -> Option<WalkIdentity> {
		WALK_IDENTITY_SCRIPT.with(|script| {
			let mut queued = script.borrow_mut();
			if queued.is_empty() {
				None
			} else {
				Some(queued.remove(0))
			}
		})
	}

	fn read_bsdinfo(pid: i32) -> Option<ProcInfo> {
		BSD_LOOKUP_UNREADABLE.with(|flag| flag.set(false));
		let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
		let mut buffer = [0u8; KINFO_PROC_SIZE];
		let mut len = buffer.len();
		// SAFETY: `mib` points to four initialized integers, `buffer` is a
		// writable region of exactly `len` bytes, and `len` is a valid in/out
		// length parameter; the kernel writes at most `len` bytes.
		let rc = unsafe {
			libc::sysctl(
				mib.as_mut_ptr(),
				mib.len() as u32,
				buffer.as_mut_ptr().cast::<std::ffi::c_void>(),
				&raw mut len,
				ptr::null_mut(),
				0,
			)
		};
		if rc != 0 || (len != 0 && len != KINFO_PROC_SIZE) {
			BSD_LOOKUP_UNREADABLE.with(|flag| flag.set(true));
			return None;
		}
		if len != KINFO_PROC_SIZE {
			return None;
		}
		let read_i32 = |offset: usize| {
			i32::from_ne_bytes(buffer[offset..offset + 4].try_into().expect("4-byte slice"))
		};
		let read_i64 = |offset: usize| {
			i64::from_ne_bytes(buffer[offset..offset + 8].try_into().expect("8-byte slice"))
		};
		// A zombie has already run its last instruction and can never act again;
		// treating it as live would make death proof depend on an unrelated
		// parent's reaping schedule.
		if read_i32(KINFO_PROC_STAT) == SZOMB {
			return None;
		}
		let info = ProcInfo {
			pid:          read_i32(KINFO_PROC_PID),
			ppid:         read_i32(KINFO_PROC_PPID),
			pgid:         read_i32(KINFO_PROC_PGID),
			start_tvsec:  u64::try_from(read_i64(KINFO_PROC_START_TVSEC)).ok()?,
			start_tvusec: u64::try_from(read_i32(KINFO_PROC_START_TVUSEC)).ok()?,
		};
		if info.pid != pid {
			return None;
		}
		Some(info)
	}

	fn process_args(pid: i32) -> Vec<String> {
		let mut mib = [libc::CTL_KERN, KERN_PROCARGS2, pid];
		let mut size = 0usize;
		// SAFETY: `mib` points to three initialized integers and the old-value buffer
		// is null with a zero-length query, which is the documented `sysctl` sizing
		// pattern. `size` is a valid out-parameter for the required byte count.
		let sizing_ok = unsafe {
			libc::sysctl(
				mib.as_mut_ptr(),
				mib.len() as u32,
				ptr::null_mut(),
				&raw mut size,
				ptr::null_mut(),
				0,
			)
		} == 0;
		if !sizing_ok || size <= size_of::<libc::c_int>() {
			return Vec::new();
		}

		let mut buffer = vec![0u8; size];
		// SAFETY: `mib` still points to three initialized integers. `buffer` is
		// writable for `size` bytes, and `size` is provided as the in/out byte count.
		let read_ok = unsafe {
			libc::sysctl(
				mib.as_mut_ptr(),
				mib.len() as u32,
				buffer.as_mut_ptr().cast::<std::ffi::c_void>(),
				&raw mut size,
				ptr::null_mut(),
				0,
			)
		} == 0;
		if !read_ok {
			return Vec::new();
		}
		buffer.truncate(size);
		parse_macos_procargs(&buffer)
	}

	fn parse_macos_procargs(buffer: &[u8]) -> Vec<String> {
		// KERN_PROCARGS2 layout: `argc: i32 | exec_path: NUL-padded | argv[0..argc] |
		// env[..]`. argc covers only argv, so we must skip the exec_path NUL padding
		// and stop after exactly argc entries — otherwise environment variables leak
		// into the arg list (each NUL-terminated env=value is indistinguishable from
		// an arg).
		let argc_size = size_of::<libc::c_int>();
		if buffer.len() <= argc_size {
			return Vec::new();
		}

		let argc_bytes: [u8; 4] = match buffer[..argc_size].try_into() {
			Ok(bytes) => bytes,
			Err(_) => return Vec::new(),
		};
		let argc = libc::c_int::from_ne_bytes(argc_bytes);
		if argc <= 0 {
			return Vec::new();
		}

		let mut offset = argc_size;
		while offset < buffer.len() && buffer[offset] != 0 {
			offset += 1;
		}
		while offset < buffer.len() && buffer[offset] == 0 {
			offset += 1;
		}

		let mut args = Vec::with_capacity(argc as usize);
		while offset < buffer.len() && args.len() < argc as usize {
			let end = buffer[offset..]
				.iter()
				.position(|byte| *byte == 0)
				.map_or(buffer.len(), |position| offset + position);
			if end == offset {
				break;
			}
			args.push(String::from_utf8_lossy(&buffer[offset..end]).into_owned());
			offset = end + 1;
		}
		args
	}

	#[cfg(test)]
	#[path = "tests/macos_walk_identity.rs"]
	mod macos_walk_identity;

	#[cfg(test)]
	#[test]
	fn descendants_observed_skips_reused_pid() {
		use std::{process::Command, thread, time::Duration};

		let mut child = Command::new("sleep")
			.arg("30")
			.stdin(std::process::Stdio::null())
			.stdout(std::process::Stdio::null())
			.stderr(std::process::Stdio::null())
			.spawn()
			.expect("spawn sleep");
		let child_pid = i32::try_from(child.id()).expect("child pid fits in i32");
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let live = Process::from_pid(self_pid).expect("live self");
		let mut visible = false;
		for _ in 0..40 {
			if live
				.descendants()
				.iter()
				.any(|descendant| descendant.pid() == child_pid)
			{
				visible = true;
				break;
			}
			thread::sleep(Duration::from_millis(25));
		}
		let stale = Process { pid: self_pid, start_tvsec: 0, start_tvusec: 0 };
		let observed = stale.descendants_observed().expect("process table");
		let _ = child.kill();
		let _ = child.wait();
		assert!(visible, "child pid {child_pid} never appeared under the live process");
		assert_ne!(live.incarnation(), stale.incarnation());
		assert!(
			observed
				.iter()
				.all(|descendant| descendant.pid() != child_pid),
			"recycled pid handle adopted child {child_pid}"
		);
	}
}
#[cfg(target_os = "windows")]
mod platform {
	use std::{
		collections::{HashMap, HashSet},
		ffi::c_void,
		mem,
		sync::Arc,
	};

	use super::{
		ProcessObservation, ProcessStatus,
		ownership::{self, PinnedIdentity, SnapshotEntry},
	};

	#[repr(C)]
	#[allow(non_snake_case, reason = "Windows PROCESSENTRY32W field names must match Win32 ABI")]
	struct PROCESSENTRY32W {
		dwSize:              u32,
		cntUsage:            u32,
		th32ProcessID:       u32,
		th32DefaultHeapID:   usize,
		th32ModuleID:        u32,
		cntThreads:          u32,
		th32ParentProcessID: u32,
		pcPriClassBase:      i32,
		dwFlags:             u32,
		szExeFile:           [u16; 260],
	}

	#[repr(C)]
	struct ProcessBasicInformation {
		exit_status: i32,
		peb_base_address: usize,
		affinity_mask: usize,
		base_priority: i32,
		unique_process_id: usize,
		inherited_from_unique_process_id: usize,
	}

	#[repr(C)]
	#[derive(Clone, Copy)]
	struct UnicodeString {
		length:         u16,
		maximum_length: u16,
		buffer:         usize,
	}

	#[repr(C)]
	#[derive(Clone, Copy)]
	struct PebPartial {
		reserved1:          [u8; 2],
		being_debugged:     u8,
		reserved2:          [u8; 1],
		reserved3:          [usize; 2],
		loader:             usize,
		process_parameters: usize,
	}

	#[repr(C)]
	#[derive(Clone, Copy)]
	struct UserProcessParametersPartial {
		reserved1:       [u8; 16],
		reserved2:       [usize; 10],
		image_path_name: UnicodeString,
		command_line:    UnicodeString,
	}

	#[repr(C)]
	#[derive(Clone, Copy, Default)]
	struct Filetime {
		dw_low_date_time:  u32,
		dw_high_date_time: u32,
	}

	type Handle = *mut c_void;
	type NtStatus = i32;
	const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
	const PROCESS_QUERY_INFORMATION: u32 = 0x0400;
	const PROCESS_VM_READ: u32 = 0x0010;
	const PROCESS_BASIC_INFORMATION_CLASS: u32 = 0;
	const STATUS_SUCCESS: NtStatus = 0;
	const TH32CS_SNAPPROCESS: u32 = 0x00000002;
	/// `Process32NextW` sets this once the snapshot is fully enumerated; any
	/// other error means the walk was cut short.
	const ERROR_NO_MORE_FILES: u32 = 18;
	const PROCESS_TERMINATE: u32 = 0x0001;
	const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
	const SYNCHRONIZE: u32 = 0x00100000;
	const PROCESS_REFERENCE_ACCESS: u32 =
		PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
	const WAIT_OBJECT_0: u32 = 0;
	const WAIT_TIMEOUT: u32 = 258;

	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn CreateToolhelp32Snapshot(dwFlags: u32, th32ProcessID: u32) -> Handle;
		fn Process32FirstW(hSnapshot: Handle, lppe: *mut PROCESSENTRY32W) -> i32;
		fn Process32NextW(hSnapshot: Handle, lppe: *mut PROCESSENTRY32W) -> i32;
		fn GetLastError() -> u32;
		fn CloseHandle(hObject: Handle) -> i32;
		fn OpenProcess(dwDesiredAccess: u32, bInheritHandle: i32, dwProcessId: u32) -> Handle;
		fn TerminateProcess(hProcess: Handle, uExitCode: u32) -> i32;
		fn QueryFullProcessImageNameW(
			hProcess: Handle,
			dwFlags: u32,
			lpExeName: *mut u16,
			lpdwSize: *mut u32,
		) -> i32;
		fn WaitForSingleObject(hHandle: Handle, dwMilliseconds: u32) -> u32;
		fn GetProcessTimes(
			hProcess: Handle,
			lpCreationTime: *mut Filetime,
			lpExitTime: *mut Filetime,
			lpKernelTime: *mut Filetime,
			lpUserTime: *mut Filetime,
		) -> i32;
		fn ReadProcessMemory(
			hProcess: Handle,
			lpBaseAddress: *const c_void,
			lpBuffer: *mut c_void,
			nSize: usize,
			lpNumberOfBytesRead: *mut usize,
		) -> i32;
		fn LocalFree(hMem: Handle) -> Handle;
	}

	#[link(name = "shell32")]
	unsafe extern "system" {
		fn CommandLineToArgvW(lpCmdLine: *const u16, pNumArgs: *mut i32) -> *mut *mut u16;
	}

	#[link(name = "ntdll")]
	unsafe extern "system" {
		fn NtQueryInformationProcess(
			ProcessHandle: Handle,
			ProcessInformationClass: u32,
			ProcessInformation: *mut c_void,
			ProcessInformationLength: u32,
			ReturnLength: *mut u32,
		) -> NtStatus;
	}

	struct OwnedHandle {
		raw: isize,
	}

	impl OwnedHandle {
		fn from_raw(raw: Handle) -> Option<Self> {
			if raw.is_null() || raw == INVALID_HANDLE_VALUE {
				None
			} else {
				Some(Self { raw: raw as isize })
			}
		}

		fn as_raw(&self) -> Handle {
			self.raw as Handle
		}
	}

	impl Drop for OwnedHandle {
		fn drop(&mut self) {
			// SAFETY: `self.raw` was returned by a successful Win32 handle-producing
			// function and stored only in this `OwnedHandle`. `Drop` runs once, so this
			// closes the owned handle exactly once and no code uses it afterward.
			let _ = unsafe { CloseHandle(self.as_raw()) };
		}
	}

	#[derive(Clone)]
	/// Stable Windows process reference backed by an owned process handle plus
	/// the kernel-reported creation time, which pins identity even if the PID is
	/// recycled while we hold the handle.
	pub struct Process {
		pid:           i32,
		handle:        Arc<OwnedHandle>,
		creation_time: u64,
	}

	impl Process {
		pub fn from_pid(pid: i32) -> Option<Self> {
			if pid <= 0 {
				return None;
			}
			let pid_u32 = u32::try_from(pid).ok()?;
			let handle = open_process(pid_u32, PROCESS_REFERENCE_ACCESS)?;
			let creation_time = process_creation_time(handle.as_raw())?;
			Some(Self { pid, handle, creation_time })
		}

		pub const fn pid(&self) -> i32 {
			self.pid
		}

		/// Kernel-derived identity evidence for this exact process incarnation.
		pub fn incarnation(&self) -> String {
			windows_incarnation(self.creation_time)
		}

		pub fn parent_pid(&self) -> Option<i32> {
			process_basic_information(self.handle.as_raw())
				.and_then(|info| i32::try_from(info.inherited_from_unique_process_id).ok())
				.filter(|pid| *pid > 0)
		}

		pub fn args(&self) -> Vec<String> {
			process_command_line(self)
				.as_deref()
				.map(split_windows_command_line)
				.unwrap_or_default()
		}

		/// Direct children whose ownership by this process is proven; see
		/// [`Self::owned_descendants`].
		pub fn children(&self) -> Vec<Self> {
			self
				.owned_descendants(1)
				.map(|(children, _complete)| children)
				.unwrap_or_default()
		}

		/// Walk the entire descendant tree using a single Toolhelp snapshot.
		///
		/// `children()` recursing per-node would re-snapshot the whole process
		/// table for every visited descendant, making tree termination
		/// `O(N · D)` snapshots. One snapshot per termination wave is enough.
		pub fn descendants(&self) -> Vec<Self> {
			self.descendants_observed().unwrap_or_default()
		}

		/// `None` when the Toolhelp snapshot could not be taken at all. Callers
		/// that terminate descendants MUST NOT treat that as an empty
		/// descendant set. The result is the proven subset: a candidate whose
		/// identity could not be read is omitted, so it is never signalled.
		pub fn descendants_observed(&self) -> Option<Vec<Self>> {
			self
				.owned_descendants(usize::MAX)
				.map(|(descendants, _complete)| descendants)
		}

		/// Like [`Self::descendants_observed`], but `None` also when any
		/// candidate's identity could not be read. A pre-command baseline must
		/// be complete: an omitted pre-existing child would later look newly
		/// spawned and become a termination target (#7765).
		pub fn descendants_complete(&self) -> Option<Vec<Self>> {
			let (descendants, complete) = self.owned_descendants(usize::MAX)?;
			complete.then_some(descendants)
		}

		/// Descendants, at most `depth_limit` levels deep, whose ownership by
		/// this pinned process is proven; deepest first, so leaves are
		/// signalled before their parents.
		///
		/// Windows never reparents an orphan: it keeps its dead creator's number
		/// as `th32ParentProcessID`, and that number is reused. A child is
		/// accepted only when its own handle confirms the snapshot's parent
		/// number and it was created strictly after the parent (the invariant
		/// is stated in `process::ownership`). The current process and its
		/// provable ancestors are never selected or walked through. Anything
		/// whose ownership cannot be proven is skipped together with its
		/// subtree.
		///
		/// Limit: creation times come from the system clock. If the clock is
		/// stepped backwards between the creation of an orphan and the creation
		/// of a later holder of its dead parent's number, the order proof does
		/// not hold for that pair.
		fn owned_descendants(&self, depth_limit: usize) -> Option<(Vec<Self>, bool)> {
			let snapshot = process_snapshot()?;
			let Ok(root) = u32::try_from(self.pid) else {
				return Some((Vec::new(), true));
			};
			let protected = current_process_lineage();
			let mut opened: HashMap<u32, Self> = HashMap::new();
			let result = ownership::owned_descendants(
				root,
				self.creation_time,
				&snapshot,
				&protected,
				depth_limit,
				|pid| {
					let process = Self::from_pid(i32::try_from(pid).ok()?)?;
					let identity = process.pinned_identity()?;
					opened.insert(pid, process);
					Some(identity)
				},
			);
			// Return proven PIDs with completeness flag separate.
			// Termination uses proven PIDs; completeness is checked separately at the
			// baseline caching boundary in current_descendant_pids_observed.
			let processes: Vec<Self> = result
				.pids
				.into_iter()
				.filter_map(|pid| opened.remove(&pid))
				.collect();
			Some((processes, result.complete))
		}

		/// Parent number, creation time and liveness, all read through this
		/// process's own handle.
		fn pinned_identity(&self) -> Option<PinnedIdentity> {
			let info = process_basic_information(self.handle.as_raw())?;
			Some(PinnedIdentity {
				parent_pid:    u32::try_from(info.inherited_from_unique_process_id).ok()?,
				creation_time: self.creation_time,
				running:       self.status() == ProcessStatus::Running,
			})
		}

		pub fn kill(&self, _signal: i32) -> bool {
			// The handle pins the original kernel process object even after the PID is
			// recycled, so `TerminateProcess` cannot accidentally hit a different
			// process. SAFETY: `self.handle` is an owned process handle opened with
			// `PROCESS_TERMINATE` access and remains valid for the duration of this
			// call. The exit code is passed by value.
			unsafe { TerminateProcess(self.handle.as_raw(), 1) != 0 }
		}

		pub const fn group_id(&self) -> Option<i32> {
			None
		}

		pub fn status(&self) -> ProcessStatus {
			// `WaitForSingleObject` on a process handle opened with `SYNCHRONIZE` is
			// the definitive liveness probe: the handle becomes signalled iff the
			// process has exited. This avoids the `STILL_ACTIVE == 259` pitfall in
			// `GetExitCodeProcess`, where a process that legitimately exits with code
			// 259 is indistinguishable from a still-running one.
			//
			// SAFETY: `self.handle` is an owned process handle opened with
			// `SYNCHRONIZE` access. A zero timeout makes this a non-blocking probe.
			let result = unsafe { WaitForSingleObject(self.handle.as_raw(), 0) };
			if result == WAIT_OBJECT_0 {
				ProcessStatus::Exited
			} else {
				ProcessStatus::Running
			}
		}
	}

	pub fn processes_in_group(_pgid: i32) -> Option<Vec<Process>> {
		Some(Vec::new())
	}

	pub fn processes_in_session(_sid: i32) -> Option<Vec<Process>> {
		Some(Vec::new())
	}

	fn process_basic_information(handle: Handle) -> Option<ProcessBasicInformation> {
		let mut info = ProcessBasicInformation {
			exit_status: 0,
			peb_base_address: 0,
			affinity_mask: 0,
			base_priority: 0,
			unique_process_id: 0,
			inherited_from_unique_process_id: 0,
		};
		let mut returned = 0u32;
		// SAFETY: `handle` is a valid process handle. `info` is writable for exactly
		// `size_of::<ProcessBasicInformation>()` bytes, and `returned` is a valid
		// optional out-parameter for the byte count.
		let status = unsafe {
			NtQueryInformationProcess(
				handle,
				PROCESS_BASIC_INFORMATION_CLASS,
				(&raw mut info).cast::<c_void>(),
				mem::size_of::<ProcessBasicInformation>() as u32,
				&raw mut returned,
			)
		};
		(status == STATUS_SUCCESS).then_some(info)
	}

	fn process_command_line(process: &Process) -> Option<String> {
		let pid_u32 = u32::try_from(process.pid).ok()?;
		let read_handle = open_process(pid_u32, PROCESS_QUERY_INFORMATION | PROCESS_VM_READ)?;
		// PID-reuse defense: `OpenProcess` resolves a PID to *whichever* process owns
		// it right now, which need not be the one our original handle pinned. Compare
		// the freshly opened handle's creation time against the recorded value to
		// reject reads from an unrelated process that happens to share the PID.
		if process_creation_time(read_handle.as_raw())? != process.creation_time {
			return None;
		}
		let info = process_basic_information(read_handle.as_raw())?;
		let peb: PebPartial = read_remote(read_handle.as_raw(), info.peb_base_address)?;
		if peb.process_parameters == 0 {
			return None;
		}
		let params: UserProcessParametersPartial =
			read_remote(read_handle.as_raw(), peb.process_parameters)?;
		read_remote_unicode_string(read_handle.as_raw(), params.command_line)
	}

	fn process_creation_time(handle: Handle) -> Option<u64> {
		let mut creation = Filetime::default();
		let mut exit = Filetime::default();
		let mut kernel = Filetime::default();
		let mut user = Filetime::default();
		// SAFETY: `handle` is a valid process handle opened with at least
		// `PROCESS_QUERY_LIMITED_INFORMATION`. All four out-parameters point to
		// initialized, writable `Filetime` values that live until the call returns.
		let ok = unsafe {
			GetProcessTimes(handle, &raw mut creation, &raw mut exit, &raw mut kernel, &raw mut user)
				!= 0
		};
		if !ok {
			return None;
		}
		Some((u64::from(creation.dw_high_date_time) << 32) | u64::from(creation.dw_low_date_time))
	}

	fn read_remote<T: Copy>(handle: Handle, address: usize) -> Option<T> {
		if address == 0 {
			return None;
		}
		let mut value = mem::MaybeUninit::<T>::uninit();
		let mut bytes_read = 0usize;
		// SAFETY: `handle` is opened with `PROCESS_VM_READ`. `address` comes from
		// kernel-reported process structures for that same process. `value` points to
		// uninitialized local storage large enough for `T`, and `bytes_read` is a valid
		// out-parameter. The value is only assumed initialized after the OS reports a
		// full-size successful read.
		let ok = unsafe {
			ReadProcessMemory(
				handle,
				address as *const c_void,
				value.as_mut_ptr().cast::<c_void>(),
				mem::size_of::<T>(),
				&raw mut bytes_read,
			) != 0
		};
		if ok && bytes_read == mem::size_of::<T>() {
			// SAFETY: The successful `ReadProcessMemory` call above initialized exactly
			// `size_of::<T>()` bytes in `value`.
			Some(unsafe { value.assume_init() })
		} else {
			None
		}
	}

	fn read_remote_unicode_string(handle: Handle, value: UnicodeString) -> Option<String> {
		if value.length == 0 || value.buffer == 0 || value.length % 2 != 0 {
			return None;
		}
		let code_units = usize::from(value.length) / size_of::<u16>();
		let mut buffer = vec![0u16; code_units];
		let mut bytes_read = 0usize;
		// SAFETY: `handle` is opened with `PROCESS_VM_READ`. `value.buffer` and
		// `value.length` come from the remote process' own `UNICODE_STRING`. `buffer`
		// is writable for exactly `value.length` bytes, and `bytes_read` is a valid
		// out-parameter. The string is decoded only after a full successful read.
		let ok = unsafe {
			ReadProcessMemory(
				handle,
				value.buffer as *const c_void,
				buffer.as_mut_ptr().cast::<c_void>(),
				usize::from(value.length),
				&raw mut bytes_read,
			) != 0
		};
		if ok && bytes_read == usize::from(value.length) {
			Some(String::from_utf16_lossy(&buffer))
		} else {
			None
		}
	}

	fn split_windows_command_line(command_line: &str) -> Vec<String> {
		use std::os::windows::ffi::OsStringExt;

		let mut wide: Vec<u16> = command_line.encode_utf16().chain([0]).collect();
		let mut argc = 0i32;
		// SAFETY: `wide` is a local, NUL-terminated UTF-16 buffer that remains alive
		// for the duration of the call. `argc` is a valid out-parameter. The returned
		// argv block is released with `LocalFree` below as required by
		// `CommandLineToArgvW`.
		let argv = unsafe { CommandLineToArgvW(wide.as_mut_ptr(), &raw mut argc) };
		if argv.is_null() || argc <= 0 {
			return Vec::new();
		}
		let argc = argc as usize;
		// SAFETY: `CommandLineToArgvW` returned a non-null pointer to `argc` argument
		// pointers, valid until freed with `LocalFree`.
		let pointers = unsafe { std::slice::from_raw_parts(argv, argc) };
		let args = pointers
			.iter()
			.filter_map(|&arg| {
				if arg.is_null() {
					return None;
				}
				let mut len = 0usize;
				// SAFETY: Each pointer in the argv block is a NUL-terminated UTF-16
				// string owned by the argv block and valid until `LocalFree` below.
				while unsafe { *arg.add(len) } != 0 {
					len += 1;
				}
				// SAFETY: The loop above found the terminating NUL, so the preceding
				// `len` code units form a valid readable slice.
				let slice = unsafe { std::slice::from_raw_parts(arg, len) };
				Some(
					std::ffi::OsString::from_wide(slice)
						.to_string_lossy()
						.into_owned(),
				)
			})
			.collect();
		// SAFETY: `argv` is the allocation returned by `CommandLineToArgvW` and has
		// not been freed yet. No pointers into it are used after this call.
		let _ = unsafe { LocalFree(argv.cast::<c_void>()) };
		args
	}

	fn open_process(pid: u32, access: u32) -> Option<Arc<OwnedHandle>> {
		// SAFETY: `OpenProcess` takes the PID and access mask by value and does not
		// dereference caller-owned memory. Handle inheritance is disabled. Identity
		// is established by the caller (typically `Process::from_pid`) capturing the
		// creation time immediately after a successful open and re-checking it on
		// every subsequent operation that re-resolves the PID.
		let handle = unsafe { OpenProcess(access, 0, pid) };
		OwnedHandle::from_raw(handle).map(Arc::new)
	}

	fn create_process_snapshot() -> Option<OwnedHandle> {
		// SAFETY: The process snapshot API takes flags and a process ID by value and
		// does not dereference caller-owned memory. PID zero requests all processes.
		let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
		OwnedHandle::from_raw(snapshot)
	}

	fn process_entry() -> PROCESSENTRY32W {
		PROCESSENTRY32W {
			dwSize:              mem::size_of::<PROCESSENTRY32W>() as u32,
			cntUsage:            0,
			th32ProcessID:       0,
			th32DefaultHeapID:   0,
			th32ModuleID:        0,
			cntThreads:          0,
			th32ParentProcessID: 0,
			pcPriClassBase:      0,
			dwFlags:             0,
			szExeFile:           [0; 260],
		}
	}

	/// Read every process's pid and parent number from one Toolhelp snapshot.
	fn process_snapshot() -> Option<Vec<SnapshotEntry>> {
		let mut entries = Vec::new();
		let snapshot = create_process_snapshot()?;

		let mut entry = process_entry();
		// SAFETY: `snapshot` is a valid Toolhelp snapshot handle. `entry` points to a
		// writable `PROCESSENTRY32W` whose `dwSize` field was initialized to the exact
		// ABI size before the call.
		if unsafe { Process32FirstW(snapshot.as_raw(), &raw mut entry) } == 0 {
			return None;
		}

		loop {
			entries.push(SnapshotEntry {
				pid:        entry.th32ProcessID,
				parent_pid: entry.th32ParentProcessID,
			});

			// SAFETY: `snapshot` remains a valid Toolhelp snapshot handle, and `entry`
			// remains a writable `PROCESSENTRY32W` with its ABI size preserved.
			if unsafe { Process32NextW(snapshot.as_raw(), &raw mut entry) } == 0 {
				// Only ERROR_NO_MORE_FILES means the walk finished. Any other error
				// means the snapshot was truncated mid-enumeration, so the tree is
				// incomplete and must not be reported as a complete observation.
				// SAFETY: `GetLastError` reads this thread's last-error value and
				// takes no caller-owned memory.
				let last_error = unsafe { GetLastError() };
				if last_error == ERROR_NO_MORE_FILES {
					break;
				}
				return None;
			}
		}

		Some(entries)
	}

	/// Read a process's identity with query-only access. Used for the ancestor
	/// climb, which never signals what it opens.
	fn query_identity(pid: u32) -> Option<PinnedIdentity> {
		let handle = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE)?;
		let creation_time = process_creation_time(handle.as_raw())?;
		let info = process_basic_information(handle.as_raw())?;
		// SAFETY: `handle` is an owned process handle opened with `SYNCHRONIZE`. A
		// zero timeout makes this a non-blocking liveness probe.
		let running = unsafe { WaitForSingleObject(handle.as_raw(), 0) } != WAIT_OBJECT_0;
		Some(PinnedIdentity {
			parent_pid: u32::try_from(info.inherited_from_unique_process_id).ok()?,
			creation_time,
			running,
		})
	}

	/// The current process plus every ancestor it can prove. No walk selects or
	/// traverses these.
	fn current_process_lineage() -> HashSet<u32> {
		let self_pid = std::process::id();
		ownership::protected_lineage(self_pid, query_identity(self_pid), query_identity)
	}

	/// Process groups are not exposed on Windows.
	/// Always returns `false`.
	pub const fn kill_process_group(_pgid: i32, _signal: i32) -> bool {
		false
	}

	/// `OpenProcess` failure code the kernel reports when `dwProcessId` does not
	/// resolve to any process object. `NtOpenProcess` returns
	/// `STATUS_INVALID_CID` for a nonexistent client id, which the Win32 layer
	/// maps to this error — the *only* `OpenProcess` failure that positively
	/// proves absence. Every other failure (most commonly `ERROR_ACCESS_DENIED`
	/// for a live process this caller may not query) means the process exists
	/// or the query itself failed.
	const ERROR_INVALID_PARAMETER: u32 = 87;

	/// Read-only observation of whether `pid` currently names a verifiable
	/// process incarnation. Never signals, kills, reaps, or blocks on exit.
	pub fn observe_pid(pid: i32) -> ProcessObservation {
		if pid <= 0 {
			return ProcessObservation::Unknown { reason_code: "invalid_pid".to_owned() };
		}
		let Ok(pid_u32) = u32::try_from(pid) else {
			return ProcessObservation::Unknown { reason_code: "invalid_pid".to_owned() };
		};
		// Observation needs no termination authority. Open its own read-only
		// reference rather than going through `from_pid`, which accepts an exited
		// process whose object a handle still pins and would report it as present.
		if let Some(handle) = open_process(pid_u32, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE) {
			// An open handle pins the process object, not its liveness: Windows
			// keeps exited objects queryable while any handle remains open. Query
			// the exit state on this same pinned identity without blocking. Do not
			// use `status()`, which conservatively maps failed probes to Running.
			// SAFETY: this owned handle has SYNCHRONIZE access and remains valid
			// throughout the zero-timeout query; this does not wait for exit.
			return match unsafe { WaitForSingleObject(handle.as_raw(), 0) } {
				WAIT_OBJECT_0 => ProcessObservation::Absent,
				WAIT_TIMEOUT => match process_creation_time(handle.as_raw()) {
					Some(creation_time) => {
						ProcessObservation::Present { incarnation: windows_incarnation(creation_time) }
					},
					None => {
						ProcessObservation::Unknown { reason_code: "identity_unavailable".to_owned() }
					},
				},
				_ => ProcessObservation::Unknown { reason_code: "exit_state_unavailable".to_owned() },
			};
		}
		// The query-plus-synchronize request failed above; probe again with
		// query-only access so denial of SYNCHRONIZE is not treated as absence.
		// SAFETY: `OpenProcess` takes the access mask and pid by value and does not
		// dereference caller-owned memory. The handle, if any, is immediately
		// wrapped for RAII closure.
		let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid_u32) };
		if let Some(owned) = OwnedHandle::from_raw(handle) {
			// This process object may be live or exited. Query-only access does
			// not permit the SYNCHRONIZE exit-state probe, and failure of the
			// stricter reference request is not proof of death. Keep this unknown
			// rather than broadening rights or inferring liveness from a handle.
			drop(owned);
			return ProcessObservation::Unknown { reason_code: "identity_unavailable".to_owned() };
		}
		// SAFETY: `GetLastError` reads this thread's last-error value set by the
		// `OpenProcess` call immediately above and touches no caller-owned memory.
		let last_error = unsafe { GetLastError() };
		if last_error == ERROR_INVALID_PARAMETER {
			ProcessObservation::Absent
		} else {
			ProcessObservation::Unknown { reason_code: "permission_denied".to_owned() }
		}
	}

	/// Incarnation string for a Windows process with this creation time.
	fn windows_incarnation(creation_time: u64) -> String {
		format!("windows:{creation_time}")
	}

	/// Find processes whose `QueryFullProcessImageNameW` result equals `target`.
	pub fn find_by_path(target: &str) -> Vec<Process> {
		use std::{ffi::OsString, os::windows::ffi::OsStringExt};

		let mut matches = Vec::new();
		let Some(snapshot) = create_process_snapshot() else {
			return matches;
		};

		let mut entry = process_entry();
		let mut buf = vec![0u16; 32_768];
		let target = OsString::from(target);

		// SAFETY: `snapshot` is a valid Toolhelp snapshot handle. `entry` points to a
		// writable `PROCESSENTRY32W` whose `dwSize` field was initialized to the exact
		// ABI size before the call.
		if unsafe { Process32FirstW(snapshot.as_raw(), &raw mut entry) } == 0 {
			return matches;
		}

		loop {
			let pid = entry.th32ProcessID;
			if let Some(handle) = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION) {
				let mut size = buf.len() as u32;
				// SAFETY: `handle` was opened with query access and remains valid for the
				// call. `buf` is writable for `size` UTF-16 code units, and `size` is a valid
				// in/out parameter initialized to that capacity.
				let ok = unsafe {
					QueryFullProcessImageNameW(handle.as_raw(), 0, buf.as_mut_ptr(), &raw mut size) != 0
				};
				if ok {
					let path = OsString::from_wide(&buf[..size as usize]);
					if path == target
						&& let Some(process) = Process::from_pid(i32::try_from(pid).unwrap_or_default())
					{
						matches.push(process);
					}
				}
			}

			// SAFETY: `snapshot` remains a valid Toolhelp snapshot handle, and `entry`
			// remains a writable `PROCESSENTRY32W` with its ABI size preserved.
			if unsafe { Process32NextW(snapshot.as_raw(), &raw mut entry) } == 0 {
				break;
			}
		}

		matches
	}
}

/// Format a Unix timestamp in seconds as the exact `LC_ALL=C TZ=UTC`
/// `ps -o lstart=` (`asctime`/`ctime`) string: `"Www Mmm dd hh:mm:ss yyyy"`
/// with a space-padded single-digit day of month.
pub fn format_utc_lstart(epoch_secs: i64) -> Option<String> {
	const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	const MONTHS: [&str; 12] =
		["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	let days_since_epoch = epoch_secs.div_euclid(86_400);
	let sec_of_day = epoch_secs.rem_euclid(86_400);
	let hour = sec_of_day / 3_600;
	let minute = (sec_of_day % 3_600) / 60;
	let second = sec_of_day % 60;
	// 1970-01-01 was a Thursday (index 4 in Sun=0..Sat=6).
	let weekday = usize::try_from((days_since_epoch + 4).rem_euclid(7)).ok()?;
	// Howard Hinnant's civil_from_days algorithm (exact proleptic Gregorian
	// calendar).
	let z = days_since_epoch.checked_add(719_468)?;
	let era = z.div_euclid(146_097);
	let doe = z.rem_euclid(146_097);
	let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
	let y = yoe + era * 400;
	let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
	let mp = (5 * doy + 2) / 153;
	let day = doy - (153 * mp + 2) / 5 + 1;
	let month = if mp < 10 { mp + 3 } else { mp - 9 };
	let year = y + i64::from(month <= 2);
	let month_idx = usize::try_from(month - 1).ok()?;
	Some(format!(
		"{} {} {:2} {:02}:{:02}:{:02} {:04}",
		DAYS[weekday], MONTHS[month_idx], day, hour, minute, second, year,
	))
}

/// Stable process reference.
#[derive(Clone)]
pub struct Process {
	inner: platform::Process,
}

impl Process {
	/// Open a stable process reference from a PID.
	pub fn from_pid(pid: i32) -> Option<Self> {
		platform::Process::from_pid(pid).map(Self::from_inner)
	}

	/// Kernel-reported UTC process start timestamp in milliseconds (whole-second
	/// resolution) on platforms whose kernel exposes an authoritative UTC start
	/// epoch matching `TZ=UTC LC_ALL=C ps -o lstart=` (currently macOS).
	#[cfg_attr(
		not(target_os = "macos"),
		allow(clippy::missing_const_for_fn, reason = "macOS performs a live sysctl lookup")
	)]
	pub fn start_time_utc_ms(pid: i32) -> Option<f64> {
		#[cfg(target_os = "macos")]
		{
			let secs = platform::start_time_utc_secs(pid)?;
			(secs >= 0).then_some((secs as f64) * 1000.0)
		}
		#[cfg(not(target_os = "macos"))]
		{
			let _ = pid;
			None
		}
	}

	/// Kernel-reported UTC process start timestamp formatted identically to
	/// `TZ=UTC LC_ALL=C ps -o lstart= -p <pid>` on platforms whose kernel
	/// exposes the exact same epoch seconds (currently macOS).
	#[cfg_attr(
		not(target_os = "macos"),
		allow(clippy::missing_const_for_fn, reason = "macOS performs a live sysctl lookup")
	)]
	pub fn start_time_utc_lstart(pid: i32) -> Option<String> {
		#[cfg(target_os = "macos")]
		{
			format_utc_lstart(platform::start_time_utc_secs(pid)?)
		}
		#[cfg(not(target_os = "macos"))]
		{
			let _ = pid;
			None
		}
	}

	/// Read-only observation of whether `pid` currently names a verifiable
	/// process incarnation.
	///
	/// This is the sole death-proof primitive: unlike [`Self::from_pid`]
	/// returning `None` (which conflates "confirmed absent" with "could not be
	/// queried") or [`Self::status`] mapping an identity-check failure to
	/// [`ProcessStatus::Exited`] on Darwin, `observe` keeps positive OS-reported
	/// absence separate from every inconclusive outcome. It never signals,
	/// kills, reaps, blocks waiting on, or spawns any process — it only reads
	/// existing kernel state (pidfd status on Linux, `sysctl`/`kill(pid, 0)` on
	/// macOS, `OpenProcess` and a zero-timeout exit-state query on Windows).
	pub fn observe(pid: i32) -> ProcessObservation {
		platform::observe_pid(pid)
	}

	/// Open stable process references whose executable path matches exactly.
	pub fn from_path(path: String) -> Vec<Self> {
		platform::find_by_path(&path)
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Operating-system process identifier for this process reference.
	pub const fn pid(&self) -> i32 {
		self.inner.pid()
	}

	/// Kernel-derived identity evidence for this exact process incarnation.
	///
	/// The opaque value is stable for the lifetime of the kernel process object
	/// and changes when the operating system recycles a PID.
	pub fn incarnation(&self) -> String {
		self.inner.incarnation()
	}

	/// Darwin's kernel-stable unique process identifier, when available.
	#[cfg_attr(
		not(target_os = "macos"),
		allow(
			clippy::missing_const_for_fn,
			reason = "macOS performs a live libproc identity lookup"
		)
	)]
	pub fn darwin_unique_id(&self) -> Option<u64> {
		#[cfg(target_os = "macos")]
		{
			self.inner.unique_id()
		}
		#[cfg(not(target_os = "macos"))]
		{
			None
		}
	}

	/// Parent process id for this process, when available.
	pub fn ppid(&self) -> Option<i32> {
		self.inner.parent_pid()
	}

	/// Launch arguments for this process.
	pub fn args(&self) -> Vec<String> {
		self.inner.args()
	}

	/// Send `signal` only to this pinned root process.
	///
	/// Linux delivers through the owned pidfd and Windows through the owned
	/// process handle. Darwin has no atomic identity-bound signal primitive, so
	/// this operation fails closed there; callers must not fall back to a raw
	/// PID signal after checking the published incarnation.
	#[cfg_attr(
		target_os = "macos",
		allow(
			clippy::missing_const_for_fn,
			reason = "non-macOS implementations call the platform process authority"
		)
	)]
	pub fn signal_root(&self, signal: i32) -> bool {
		#[cfg(target_os = "macos")]
		{
			// macOS exposes no atomic signal-if-start-time-matches primitive. The
			// identity recheck in `DarwinProcess::kill` cannot close the PID-reuse
			// window between the check and `kill(2)`, so broker retirement must fail
			// closed rather than claim that this path is incarnation-safe.
			let _ = (self, signal);
			false
		}
		#[cfg(not(target_os = "macos"))]
		{
			self.inner.kill(signal)
		}
	}

	/// Send `signal` to this process and its descendants, children first.
	///
	/// On Linux and macOS the signal is forwarded as-is. On Windows there is no
	/// signal abstraction, so the `signal` argument is ignored and the entire
	/// tree is hard-killed via `TerminateProcess`. Defaults to the POSIX
	/// hard-kill signal.
	pub fn kill_tree(&self, signal: Option<i32>) -> u32 {
		self.signal_tree(signal.unwrap_or(KILL_SIGNAL))
	}

	/// Process group id for this process, when supported by the platform.
	pub fn group_id(&self) -> Option<i32> {
		self.inner.group_id()
	}

	/// Direct children of this process as stable process references.
	pub fn children(&self) -> Vec<Self> {
		self
			.inner
			.children()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// Current status of this process reference.
	pub fn status(&self) -> ProcessStatus {
		self.inner.status()
	}

	/// Gracefully terminate this process and its descendants.
	///
	/// Sends `TERM_SIGNAL` to the optional process group, every live descendant,
	/// and the root, then optionally waits up to `graceful_ms` for the tree to
	/// exit before escalating to `KILL_SIGNAL`. Pass `graceful_ms < 0` to skip
	/// the wait entirely (the polite signal is still emitted). Returns `true`
	/// when the tree has exited by the end of the hard wave's wait window.
	pub async fn terminate_tree(
		&self,
		group: bool,
		graceful_ms: i32,
		timeout_ms: u32,
		ct: CancelToken,
	) -> Result<bool> {
		self
			.terminate_tree_impl(group, graceful_ms, timeout_ms, ct)
			.await
	}

	/// Wait until this process exits, optionally bounded by `timeout`.
	pub async fn wait_for_exit(&self, timeout: Option<Duration>, ct: CancelToken) -> Result<bool> {
		wait_for_exit(self, &[], timeout, ct).await
	}
}

impl Process {
	const fn from_inner(inner: platform::Process) -> Self {
		Self { inner }
	}

	/// Walk the live descendant tree from scratch. Cheap and idempotent — call
	/// it again before each signal wave so grandchildren spawned during a grace
	/// period are not missed.
	fn live_descendants(&self) -> Vec<Self> {
		self
			.inner
			.descendants()
			.into_iter()
			.map(Self::from_inner)
			.collect()
	}

	/// `None` when the platform could not observe the process tree, i.e. the
	/// descendant set is unknown rather than empty.
	fn live_descendants_observed(&self) -> Option<Vec<Self>> {
		Some(
			self
				.inner
				.descendants_observed()?
				.into_iter()
				.map(Self::from_inner)
				.collect(),
		)
	}

	/// `None` unless the whole descendant set was observed, with no candidate
	/// omitted for an unreadable identity. Only baselines need this.
	fn live_descendants_complete(&self) -> Option<Vec<Self>> {
		Some(
			self
				.inner
				.descendants_complete()?
				.into_iter()
				.map(Self::from_inner)
				.collect(),
		)
	}

	fn signal_tree(&self, signal: i32) -> u32 {
		let descendants = self.live_descendants();
		let mut signaled = 0u32;
		// If self leads its own process group, also signal the group — this catches
		// grandchildren reparented to init when their immediate parent died inside
		// the descendant walk.
		if let Some(pgid) = self.inner.group_id()
			&& pgid == self.inner.pid()
		{
			let _ = kill_process_group(pgid, signal);
		}
		for child in &descendants {
			if child.inner.kill(signal) {
				signaled += 1;
			}
		}
		if self.inner.kill(signal) {
			signaled += 1;
		}
		signaled
	}

	fn signal_tree_without_group(&self, signal: i32) -> u32 {
		let descendants = self.live_descendants();
		let current_pid = i32::try_from(std::process::id()).unwrap_or(-1);
		let mut signaled = 0u32;
		for child in &descendants {
			if child.pid() != current_pid && child.inner.kill(signal) {
				signaled += 1;
			}
		}
		if self.pid() != current_pid && self.inner.kill(signal) {
			signaled += 1;
		}
		signaled
	}

	async fn terminate_tree_impl(
		&self,
		group: bool,
		graceful_ms: i32,
		timeout_ms: u32,
		ct: CancelToken,
	) -> Result<bool> {
		if self.status() != ProcessStatus::Running {
			return Ok(true);
		}

		let process_group = if group { self.group_id() } else { None };

		// Polite wave: SIGTERM the group, every live descendant, then the root.
		if let Some(pgid) = process_group {
			let _ = kill_process_group(pgid, TERM_SIGNAL);
		}
		let mut descendants = self.live_descendants();
		for child in &descendants {
			let _ = child.inner.kill(TERM_SIGNAL);
		}
		let _ = self.inner.kill(TERM_SIGNAL);

		// Optional grace wait. A negative `graceful_ms` skips the wait entirely
		// (we still emit the polite signal so cleanup handlers can run before KILL).
		if graceful_ms >= 0 {
			let exited = wait_for_exit(
				self,
				&descendants,
				Some(Duration::from_millis(graceful_ms as u64)),
				ct.clone(),
			)
			.await?;
			if exited {
				return Ok(true);
			}
		}

		// Hard wave. Re-walk the tree so any grandchild spawned during the grace
		// period — or any process re-parented to the root — is signalled too.
		if let Some(pgid) = process_group {
			let _ = kill_process_group(pgid, KILL_SIGNAL);
		}
		descendants = self.live_descendants();
		for child in &descendants {
			let _ = child.inner.kill(KILL_SIGNAL);
		}
		let _ = self.inner.kill(KILL_SIGNAL);

		wait_for_exit(self, &descendants, Some(Duration::from_millis(u64::from(timeout_ms))), ct)
			.await
	}
}

async fn wait_for_exit(
	root: &Process,
	descendants: &[Process],
	timeout: Option<Duration>,
	ct: CancelToken,
) -> Result<bool> {
	ct.heartbeat()?;
	if root.status() != ProcessStatus::Running
		&& descendants
			.iter()
			.all(|process| process.status() != ProcessStatus::Running)
	{
		return Ok(true);
	}

	let poll_interval = Duration::from_millis(50);
	let mut elapsed = Duration::ZERO;
	while timeout.is_none_or(|limit| elapsed < limit) {
		let sleep_for =
			timeout.map_or(poll_interval, |limit| limit.saturating_sub(elapsed).min(poll_interval));
		if sleep_for.is_zero() {
			break;
		}
		ct.heartbeat()?;
		tokio::time::sleep(sleep_for).await;
		elapsed += sleep_for;

		if root.status() != ProcessStatus::Running
			&& descendants
				.iter()
				.all(|process| process.status() != ProcessStatus::Running)
		{
			return Ok(true);
		}
	}

	Ok(false)
}

/// Send `signal` to the process group `pgid`.
/// Returns false when process groups are unsupported on the platform.
#[allow(clippy::missing_const_for_fn, reason = "Dispatches to platform-specific implementation")]
pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
	// Defense in depth: refuse to deliver a signal to the harness's own
	// process group. Doing so terminates the harness along with the targets.
	// Higher layers (`add_new_descendants`) already filter pgids by descendant
	// ownership; this catches any future caller that bypasses that filter.
	if pgid <= 0 || is_self_process_group(pgid) {
		return false;
	}
	platform::kill_process_group(pgid, signal)
}

#[cfg(unix)]
fn is_self_process_group(pgid: i32) -> bool {
	// SAFETY: `getpgid(0)` queries the calling process's pgid and does not access
	// caller-owned memory. A return value <= 0 is treated as "unknown", which
	// fails open so the actual signal call decides.
	let self_pgid = unsafe { libc::getpgid(0) };
	self_pgid > 0 && self_pgid == pgid
}

pub fn is_current_process_group(pgid: i32) -> bool {
	is_self_process_group(pgid)
}

#[cfg(not(unix))]
const fn is_self_process_group(_pgid: i32) -> bool {
	false
}

/// POSIX `SIGTERM` / Windows polite termination sentinel.
pub const TERM_SIGNAL: i32 = 15;

/// POSIX uncatchable stop used to freeze an externally-owned command group.
#[cfg(unix)]
pub const STOP_SIGNAL: i32 = libc::SIGSTOP;
#[cfg(not(unix))]
pub const STOP_SIGNAL: i32 = 0;

/// POSIX `SIGKILL` / Windows hard-termination sentinel.
pub const KILL_SIGNAL: i32 = 9;

/// A collection of process groups and process trees scheduled for
/// termination together.
///
/// Built incrementally from job records or PTY metadata, then signalled
/// in escalating waves (typically `TERM_SIGNAL` followed by
/// `KILL_SIGNAL` after a grace period). Process-group calls are no-ops
/// on platforms that do not expose process groups.
#[derive(Default)]
pub struct TerminationTargets {
	pgids:     Vec<i32>,
	processes: Vec<Process>,
	seen_pids: HashSet<i32>,
}

impl TerminationTargets {
	const MAX_STABLE_PROCESSES: usize = 4096;

	/// Create an empty target set.
	pub fn new() -> Self {
		Self::default()
	}

	/// Record a process group id. Duplicates are ignored.
	pub fn add_pgid(&mut self, pgid: i32) {
		if pgid > 0 && !self.pgids.contains(&pgid) {
			self.pgids.push(pgid);
		}
	}

	/// Record a pid. Duplicates are ignored. If the pid is alive, opens
	/// a stable [`Process`] reference so the descendant tree can be
	/// killed even if the original pid is reused later.
	pub fn add_pid(&mut self, pid: i32) {
		if self.processes.len() < Self::MAX_STABLE_PROCESSES
			&& self.seen_pids.insert(pid)
			&& let Some(process) = Process::from_pid(pid)
		{
			self.processes.push(process);
		}
	}

	/// Record an already observed stable process authority without reopening its
	/// PID.
	pub fn add_process(&mut self, process: Process) {
		if self.processes.len() < Self::MAX_STABLE_PROCESSES && self.seen_pids.insert(process.pid()) {
			self.processes.push(process);
		}
	}

	/// True when no targets have been recorded.
	pub const fn is_empty(&self) -> bool {
		self.pgids.is_empty() && self.processes.is_empty()
	}

	/// First recorded process group id, if any.
	pub fn first_pgid(&self) -> Option<i32> {
		self.pgids.first().copied()
	}

	/// Return a live process group proven by an incarnation-bound member.
	pub fn first_owned_process_group(&self) -> Option<i32> {
		self
			.processes
			.iter()
			.filter(|process| process.status() == ProcessStatus::Running)
			.filter_map(Process::group_id)
			.find(|&pgid| pgid > 0 && !is_current_process_group(pgid))
	}

	/// Whether an incarnation-bound process authority was captured for `pid`.
	pub fn owns_pid(&self, pid: i32) -> bool {
		self.processes.iter().any(|process| {
			process.pid() == pid
				&& process.status() == ProcessStatus::Running
				&& process.group_id() == Some(pid)
		})
	}

	/// Whether a live incarnation-bound member pins this process-group identity.
	pub fn owns_process_group(&self, pgid: i32) -> bool {
		pgid > 0
			&& !is_current_process_group(pgid)
			&& self.processes.iter().any(|process| {
				process.status() == ProcessStatus::Running && process.group_id() == Some(pgid)
			})
	}

	/// Whether a captured group leader still proves the numeric group identity.
	/// A live replacement at the leader PID invalidates the authority; when no
	/// process currently owns that PID, any surviving group members still belong
	/// to the captured leader because a new group cannot be created without it.
	pub fn owns_process_group_identity(&self, pgid: i32) -> bool {
		if pgid <= 0 || is_current_process_group(pgid) {
			return false;
		}
		let Some(recorded) = self.processes.iter().find(|process| process.pid() == pgid) else {
			return false;
		};
		Process::from_pid(pgid).is_none_or(|current| current.incarnation() == recorded.incarnation())
	}

	/// Drop numeric process-group targets while retaining stable process
	/// authorities. Use this after the polite wave: a vacated PGID can be reused
	/// before escalation, while retained process handles remain
	/// incarnation-bound.
	pub fn clear_pgids(&mut self) {
		self.pgids.clear();
	}

	/// Send `signal` to every recorded target. Failures are swallowed:
	/// targets routinely exit between collection and signalling, and
	/// the caller's policy is "best effort".
	pub fn signal(&self, signal: i32) {
		for &pgid in &self.pgids {
			let _ = kill_process_group(pgid, signal);
		}
		for process in &self.processes {
			let _ = process.signal_tree(signal);
		}
	}

	/// Signal only incarnation-bound process trees, never numeric process
	/// groups.
	pub fn signal_processes(&self, signal: i32) {
		for process in &self.processes {
			let _ = process.signal_tree_without_group(signal);
		}
	}

	/// Retain currently visible descendants of already owned process roots.
	pub fn retain_owned_descendants(&mut self) {
		let descendants: Vec<Process> = self
			.processes
			.iter()
			.flat_map(Process::live_descendants)
			.collect();
		for process in descendants {
			self.add_process(process);
		}
	}

	/// Reap retained descendants adopted by this Linux init or child subreaper.
	/// The direct PTY child is omitted because its `Child` handle owns that
	/// wait.
	#[cfg(target_os = "linux")]
	pub fn reap_adopted_descendants(&self, direct_child_pid: Option<i32>, timeout: Duration) {
		if !platform::is_child_reaper() {
			return;
		}
		let deadline = std::time::Instant::now() + timeout;
		loop {
			let mut pending = false;
			for process in self
				.processes
				.iter()
				.filter(|process| Some(process.pid()) != direct_child_pid)
			{
				let Some(reaped) = process.inner.reap_if_child() else {
					// P_PIDFD waitid is unavailable or failed; never fall back to a
					// numeric-PID wait that could reap a replacement process.
					return;
				};
				if reaped {
					continue;
				}
				if process.inner.same_incarnation_is_present() != Some(false) {
					pending = true;
				}
			}
			if !pending || std::time::Instant::now() >= deadline {
				return;
			}
			std::thread::sleep(
				deadline
					.saturating_duration_since(std::time::Instant::now())
					.min(Duration::from_millis(10)),
			);
		}
	}
}

/// Pin every currently visible member of an owned process group.
/// Returns false when the process table could not be observed.
pub fn add_process_group_members(targets: &mut TerminationTargets, pgid: i32) -> bool {
	let Some(processes) = platform::processes_in_group(pgid) else {
		return false;
	};
	for process in processes {
		targets.add_process(Process::from_inner(process));
	}
	true
}

#[cfg(unix)]
pub fn add_new_session_members<S: std::hash::BuildHasher>(
	targets: &mut TerminationTargets,
	baseline: &HashSet<i32, S>,
) -> bool {
	let self_pid = i32::try_from(std::process::id()).unwrap_or_default();
	let parent_pid = Process::from_pid(self_pid).and_then(|process| process.ppid());
	// SAFETY: getsid(0) queries the current process and touches no caller memory.
	let sid = unsafe { libc::getsid(0) };
	let Some(processes) = platform::processes_in_session(sid) else {
		return false;
	};
	for process in processes {
		if process.pid() != self_pid
			&& Some(process.pid()) != parent_pid
			&& !baseline.contains(&process.pid())
		{
			targets.add_process(Process::from_inner(process));
		}
	}
	true
}

#[cfg(not(unix))]
pub fn add_new_session_members<S: std::hash::BuildHasher>(
	_targets: &mut TerminationTargets,
	_baseline: &HashSet<i32, S>,
) -> bool {
	false
}

#[must_use]
pub fn current_descendant_pids() -> HashSet<i32> {
	current_descendant_pids_observed().unwrap_or_default()
}

/// `None` when the process tree could not be completely observed, i.e. the
/// returned set would be an unproven baseline rather than a genuinely complete
/// one.
#[must_use]
pub fn current_descendant_pids_observed() -> Option<HashSet<i32>> {
	let process = Process::from_pid(i32::try_from(std::process::id()).unwrap_or_default())?;
	Some(
		process
			.live_descendants_complete()?
			.into_iter()
			.map(|child| child.pid())
			.collect(),
	)
}

/// A snapshot of the descendants that existed before a command started, plus
/// whether that snapshot was actually observed.
///
/// An unproven baseline is dangerous in the opposite direction from an unproven
/// descendant walk: an empty-because-unreadable baseline makes every
/// pre-existing helper look like a newly spawned target, so cleanup could
/// signal unrelated processes. Callers MUST consult [`Self::observed`] before
/// acting on any pid difference derived from it.
#[derive(Debug, Clone, Default)]
pub struct DescendantBaseline {
	pids:     HashSet<i32>,
	observed: bool,
}

impl DescendantBaseline {
	/// Captures the current descendant set, retrying a bounded number of times
	/// before giving up.
	///
	/// Process-table reads fail transiently (a momentary libproc/Toolhelp
	/// hiccup), and an unproven baseline degrades cleanup for the entire command
	/// — on Windows it disables it outright, since there is no process group to
	/// fall back to. Retrying converts almost every transient failure into a
	/// proven baseline instead of paying that cost for the whole command.
	#[must_use]
	pub fn capture() -> Self {
		const ATTEMPTS: u32 = 3;
		for attempt in 0..ATTEMPTS {
			if let (Some(mut pids), Some(session_pids)) =
				(current_descendant_pids_observed(), current_session_pids_observed())
			{
				pids.extend(session_pids);
				return Self { pids, observed: true };
			}
			if attempt + 1 < ATTEMPTS {
				std::thread::sleep(std::time::Duration::from_millis(2));
			}
		}
		Self { pids: HashSet::new(), observed: false }
	}

	#[must_use]
	pub const fn observed(&self) -> bool {
		self.observed
	}

	#[must_use]
	pub const fn pids(&self) -> &HashSet<i32> {
		&self.pids
	}
}

fn current_session_pids_observed() -> Option<HashSet<i32>> {
	#[cfg(unix)]
	{
		// SAFETY: getsid(0) queries the calling process's session.
		let sid = unsafe { libc::getsid(0) };
		Some(
			platform::processes_in_session(sid)?
				.into_iter()
				.map(|process| process.pid())
				.collect(),
		)
	}
	#[cfg(not(unix))]
	{
		Some(HashSet::new())
	}
}

/// Adds every descendant that is not in `baseline` to `targets`.
///
/// Returns `false` when the process tree could not be observed, meaning the
/// target set is incomplete. Callers MUST NOT treat an empty `targets` from an
/// unobserved tree as "nothing to terminate".
pub fn add_new_descendants<S: std::hash::BuildHasher>(
	targets: &mut TerminationTargets,
	baseline: &HashSet<i32, S>,
) -> bool {
	let self_pid = i32::try_from(std::process::id()).unwrap_or_default();
	let Some(process) = Process::from_pid(self_pid) else {
		return false;
	};
	let Some(descendants) = process.live_descendants_observed() else {
		return false;
	};
	let descendants_info: Vec<DescendantInfo> = descendants
		.iter()
		.map(|child| DescendantInfo { pid: child.pid(), pgid: child.group_id() })
		.collect();

	let selection = select_termination_targets(&descendants_info, baseline);
	for pgid in selection.pgids {
		targets.add_pgid(pgid);
	}
	for pid in selection.pids {
		targets.add_pid(pid);
	}
	true
}

/// Light view of a descendant for target classification — just enough to
/// decide which pgids/pids belong in the kill set without holding any
/// platform-specific process handles.
#[derive(Debug, Clone, Copy)]
struct DescendantInfo {
	pid:  i32,
	pgid: Option<i32>,
}

/// Classified termination targets returned by [`select_termination_targets`].
#[derive(Debug, Default)]
struct TargetSelection {
	pgids: Vec<i32>,
	pids:  Vec<i32>,
}

/// Pure target-classifier separated from process discovery so it is testable
/// without depending on the platform's process-listing primitives (libproc on
/// macOS, `/proc` on Linux).
///
/// **Critical**: a `pgid` is only adopted when its leader is itself one of the
/// new descendants. Without that check, a descendant that inherited the
/// harness's pgid — any subprocess started via APIs that do not call `setpgid`,
/// such as a sibling LSP/MCP helper spawned outside of brush — would drag
/// `harness.pgid` into the kill set, and the subsequent
/// `kill(-harness.pgid, SIGTERM)` would terminate the harness alongside the
/// intended targets. Pids of new descendants are still tracked individually so
/// the descendant tree can be reaped via `signal_tree`.
fn select_termination_targets<S: std::hash::BuildHasher>(
	descendants: &[DescendantInfo],
	baseline: &HashSet<i32, S>,
) -> TargetSelection {
	let new_descendant_pids: HashSet<i32> = descendants
		.iter()
		.map(|info| info.pid)
		.filter(|pid| !baseline.contains(pid))
		.collect();

	let mut selection = TargetSelection::default();
	let mut seen_pgids: HashSet<i32> = HashSet::new();
	for info in descendants {
		if !new_descendant_pids.contains(&info.pid) {
			continue;
		}
		if let Some(pgid) = info.pgid
			&& pgid > 0
			&& new_descendant_pids.contains(&pgid)
			&& seen_pgids.insert(pgid)
		{
			selection.pgids.push(pgid);
		}
		selection.pids.push(info.pid);
	}
	selection
}

#[cfg(test)]
mod tests {
	use super::*;

	/// Regression test for the cancellation-kills-harness bug.
	///
	/// When the descendant walk harvested each descendant's `pgid` and pushed
	/// it onto the kill list, a descendant that inherited the harness's pgid
	/// — any subprocess started via APIs that do not call `setpgid`, such as a
	/// sibling LSP/MCP helper — dragged `harness.pgid` into the kill set, and
	/// the subsequent `kill(-harness.pgid, SIGTERM)` killed the harness.
	///
	/// Encode the dangerous shape directly: a new descendant whose `pgid`
	/// resolves to something the harness owns (not in the new descendant set)
	/// must contribute its pid for individual cleanup but **must not** drag its
	/// pgid into the group-signal list.
	#[test]
	fn select_targets_drops_inherited_harness_pgid() {
		const HARNESS_PGID: i32 = 1000;
		const BASELINE_HELPER_PID: i32 = 1500;

		// Harness pgid is *not* a new descendant; a baseline helper happens to
		// lead a group that a new descendant inherited. Neither pgid is safe to
		// signal as a group.
		let descendants = [DescendantInfo { pid: 2000, pgid: Some(HARNESS_PGID) }, DescendantInfo {
			pid:  2001,
			pgid: Some(BASELINE_HELPER_PID),
		}];
		let baseline: HashSet<i32> = std::iter::once(BASELINE_HELPER_PID).collect();

		let selection = select_termination_targets(&descendants, &baseline);

		assert!(
			selection.pgids.is_empty(),
			"no pgid should be added when leaders live outside the new descendant set; got {:?}",
			selection.pgids,
		);
		assert_eq!(
			selection.pids,
			vec![2000, 2001],
			"new descendant pids must still be tracked individually for tree cleanup",
		);
	}

	#[test]
	fn select_targets_adopts_owned_process_group() {
		// A new descendant that *is* the group leader — brush's `NewProcessGroup`
		// path — contributes both its pid and its pgid, so grandchildren in the
		// same group get reaped in one signal wave.
		let leader = DescendantInfo { pid: 3000, pgid: Some(3000) };
		let grandchild = DescendantInfo { pid: 3001, pgid: Some(3000) };
		let baseline: HashSet<i32> = HashSet::new();

		let selection = select_termination_targets(&[leader, grandchild], &baseline);

		assert_eq!(selection.pgids, vec![3000]);
		assert_eq!(selection.pids, vec![3000, 3001]);
	}

	#[test]
	fn select_targets_skips_baseline_descendants() {
		let old = DescendantInfo { pid: 4000, pgid: Some(4000) };
		let fresh = DescendantInfo { pid: 4100, pgid: Some(4100) };
		let baseline: HashSet<i32> = std::iter::once(4000).collect();

		let selection = select_termination_targets(&[old, fresh], &baseline);

		assert_eq!(selection.pgids, vec![4100]);
		assert_eq!(selection.pids, vec![4100]);
	}

	#[test]
	fn select_targets_dedupes_shared_process_group() {
		let a = DescendantInfo { pid: 5000, pgid: Some(5000) };
		let b = DescendantInfo { pid: 5001, pgid: Some(5000) };
		let c = DescendantInfo { pid: 5002, pgid: Some(5000) };
		let baseline: HashSet<i32> = HashSet::new();

		let selection = select_termination_targets(&[a, b, c], &baseline);

		assert_eq!(
			selection.pgids,
			vec![5000],
			"each pgid should be recorded exactly once even when many descendants share it",
		);
		assert_eq!(selection.pids, vec![5000, 5001, 5002]);
	}

	/// `kill_process_group` is the last line of defense: even if a future
	/// caller manages to feed the harness's own pgid into the signal path,
	/// this wrapper must refuse to deliver the signal.
	#[cfg(unix)]
	#[test]
	fn kill_process_group_refuses_self_pgroup() {
		// SAFETY: `getpgid(0)` queries the calling process and does not touch
		// caller-owned memory.
		let self_pgid = unsafe { libc::getpgid(0) };
		assert!(self_pgid > 0, "getpgid(0) failed");
		assert!(
			!kill_process_group(self_pgid, TERM_SIGNAL),
			"kill_process_group must refuse the harness pgid; otherwise the test process would have \
			 been SIGTERMed",
		);
		assert!(
			!kill_process_group(0, TERM_SIGNAL),
			"kill_process_group must reject non-positive pgids",
		);
	}

	#[test]
	fn termination_targets_refuse_current_process() {
		let current_pid = i32::try_from(std::process::id()).expect("current pid should fit i32");
		let mut targets = TerminationTargets::new();
		targets.add_pid(current_pid);
		targets.signal_processes(KILL_SIGNAL);
		assert!(Process::from_pid(current_pid).is_some());
	}

	/// Regression test for the macOS `proc_listchildpids` brokenness: on
	/// darwin 25.4+ the kernel returns no entries when a process queries its
	/// own children via that API, so `Process::descendants` produced an empty
	/// list and termination cleanup silently became a no-op. The replacement
	/// path scans `proc_listallpids` and groups by `pbi_ppid`, which actually
	/// works. Linux has always worked via `/proc`.
	#[cfg(unix)]
	#[test]
	fn descendants_includes_freshly_spawned_child() {
		use std::{process::Command, thread, time::Duration};

		let mut child = Command::new("sleep")
			.arg("10")
			.spawn()
			.expect("spawn sleep");
		let child_pid = i32::try_from(child.id()).expect("child pid fits in i32");

		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let harness = Process::from_pid(self_pid).expect("harness Process ref");

		// Allow a few polling iterations so the kernel's process-table query
		// settles on a loaded host. proc_listallpids reflects newly forked pids
		// within milliseconds in practice; 1s is a comfortable upper bound.
		let mut found = false;
		for _ in 0..40 {
			if harness
				.live_descendants()
				.iter()
				.any(|descendant| descendant.pid() == child_pid)
			{
				found = true;
				break;
			}
			thread::sleep(Duration::from_millis(25));
		}

		let _ = child.kill();
		let _ = child.wait();

		assert!(
			found,
			"freshly spawned child pid {child_pid} must appear in `live_descendants` so the \
			 cancellation cleanup can reach it; this regressed on macOS when the walk relied on the \
			 broken `proc_listchildpids`",
		);
	}

	/// Darwin's stable process reference must refuse the fallback signal because
	/// macOS has no atomic identity-bound signal primitive.
	#[cfg(target_os = "macos")]
	#[test]
	fn signal_root_terminates_the_pinned_child() {
		use std::process::Command;

		let mut child = Command::new("sleep")
			.arg("10")
			.spawn()
			.expect("spawn sleep");
		let pid = i32::try_from(child.id()).expect("child pid fits in i32");
		let process = Process::from_pid(pid).expect("child process reference");
		assert!(!process.signal_root(TERM_SIGNAL));
		assert!(child.try_wait().expect("poll child").is_none());
		child.kill().expect("cleanup child");
		let _ = child.wait();
	}

	/// Regression test for entitlement-restricted children on macOS. `/bin/ps`
	/// and `/usr/bin/top` carry private entitlements, so
	/// `proc_pidinfo(PROC_PIDTBSDINFO)` on them fails with `EPERM` even for
	/// their own parent. The ownership ledger treats "cannot open a stable
	/// reference to a child we just spawned" as a fatal integrity failure
	/// (`exit(70)`), which turned every `ps`, `top`, or `sudo` invocation in
	/// the bash tool into a dead shell runtime. `top -l 0` samples forever, so
	/// the child is guaranteed alive while it is inspected.
	#[cfg(target_os = "macos")]
	#[test]
	fn from_pid_opens_entitled_child() {
		use std::process::{Command, Stdio};

		let mut child = Command::new("/usr/bin/top")
			.args(["-l", "0", "-s", "1", "-n", "0"])
			.stdout(Stdio::null())
			.stderr(Stdio::null())
			.spawn()
			.expect("spawn top");
		let pid = i32::try_from(child.id()).expect("child pid fits in i32");
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let process = Process::from_pid(pid);
		let ppid = process.as_ref().and_then(Process::ppid);
		let pgid = process
			.as_ref()
			.and_then(|process| process.inner.group_id());
		let _ = child.kill();
		let _ = child.wait();
		let process = process.expect("stable reference to an entitlement-restricted child");
		assert_eq!(process.pid(), pid);
		assert!(process.incarnation().starts_with("darwin:"));
		assert_eq!(ppid, Some(self_pid));
		assert!(pgid.is_some_and(|pgid| pgid > 0));
	}

	/// `Process::observe` on the current live process must report `Present`
	/// with the same incarnation `Process::from_pid` proves, never `Absent` or
	/// `Unknown` for a process that is unambiguously alive and self-queryable.
	#[test]
	fn observe_reports_present_for_self() {
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let observation = Process::observe(self_pid);
		let ProcessObservation::Present { incarnation } = observation else {
			panic!("expected Present for the current live process, got {observation:?}");
		};
		let reference = Process::from_pid(self_pid).expect("stable reference to self");
		assert_eq!(incarnation, reference.incarnation());
	}

	/// `Process::observe` must positively confirm death for an owned child this
	/// test spawns, kills, and waits on itself — never signalling, reaping, or
	/// waiting on any process it does not own.
	#[test]
	fn observe_reports_absent_for_owned_exited_child() {
		use std::{process::Command, thread, time::Duration as StdDuration};

		let mut child = Command::new("sleep")
			.arg("10")
			.spawn()
			.expect("spawn sleep");
		let pid = i32::try_from(child.id()).expect("child pid fits in i32");

		// Confirm the fixture is genuinely alive before killing it, so the
		// absence assertion below proves a real live-to-dead transition.
		assert!(
			matches!(Process::observe(pid), ProcessObservation::Present { .. }),
			"owned child must observe as present before it is killed",
		);

		child.kill().expect("kill owned child");
		child.wait().expect("reap owned child");
		// `child` stays alive here: on Windows its handle keeps the exited process
		// object queryable, and `observe` must still report it as `Absent`.

		// Process-table absence is not guaranteed to be visible to the very next
		// observation on every platform; poll briefly for the confirmed-dead
		// result before failing.
		let mut observation = Process::observe(pid);
		for _ in 0..100 {
			if matches!(observation, ProcessObservation::Absent) {
				break;
			}
			thread::sleep(StdDuration::from_millis(20));
			observation = Process::observe(pid);
		}

		assert_eq!(
			observation,
			ProcessObservation::Absent,
			"owned exited child must observe as positively absent",
		);
	}

	/// Non-positive pids can never name a single process (0 is reserved,
	/// negatives are the POSIX process-group form), so they must classify as
	/// `Unknown`, never as `Absent` — an invalid query is not an OS death proof.
	#[test]
	fn observe_classifies_invalid_pids_as_unknown_not_absent() {
		for invalid_pid in [0, -1, -12345] {
			let observation = Process::observe(invalid_pid);
			assert_eq!(
				observation,
				ProcessObservation::Unknown { reason_code: "invalid_pid".to_owned() },
				"pid {invalid_pid} must classify as Unknown(invalid_pid), got {observation:?}",
			);
		}
	}

	/// A syntactically valid positive pid far outside any plausible allocation
	/// range is still a definite OS answer (kill(pid, 0) still returns a crisp
	/// ESRCH-equivalent for it), not an inconclusive one.
	#[test]
	fn observe_reports_absent_for_implausible_pid() {
		const IMPLAUSIBLE_PID: i32 = i32::MAX - 1000;
		assert_eq!(Process::observe(IMPLAUSIBLE_PID), ProcessObservation::Absent);
		assert!(Process::from_pid(IMPLAUSIBLE_PID).is_none());
	}

	/// Shared POSIX `kill(pid, 0)` probe: `ESRCH` is the only errno that proves
	/// absence; `EPERM` proves the opposite (present, but owned by another
	/// user); every other outcome is a query failure. Exercised directly since
	/// this is the primitive `observe_pid` corroborates `from_pid` failures
	/// against on Linux and macOS.
	#[cfg(unix)]
	#[test]
	fn posix_existence_probe_classifies_correctly() {
		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		assert_eq!(posix_existence_probe(self_pid), PosixExistenceProbe::ConfirmedPresent);

		const IMPLAUSIBLE_PID: i32 = i32::MAX - 1000;
		assert_eq!(posix_existence_probe(IMPLAUSIBLE_PID), PosixExistenceProbe::ConfirmedAbsent);
	}

	#[test]
	fn format_utc_lstart_matches_ctime_calendar_cases() {
		assert_eq!(format_utc_lstart(0).as_deref(), Some("Thu Jan  1 00:00:00 1970"));
		assert_eq!(format_utc_lstart(951_782_400).as_deref(), Some("Tue Feb 29 00:00:00 2000"));
		assert_eq!(format_utc_lstart(1_709_251_199).as_deref(), Some("Thu Feb 29 23:59:59 2024"));
		assert_eq!(format_utc_lstart(1_798_264_692).as_deref(), Some("Sat Dec 26 05:58:12 2026"));
		assert_eq!(format_utc_lstart(1_736_215_323).as_deref(), Some("Tue Jan  7 02:02:03 2025"));
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn start_time_utc_matches_macos_ps_lstart_byte_for_byte() {
		use std::process::Command;

		let self_pid = i32::try_from(std::process::id()).expect("self pid fits in i32");
		let native_lstart =
			Process::start_time_utc_lstart(self_pid).expect("native start_time_utc_lstart for self");
		let native_ms =
			Process::start_time_utc_ms(self_pid).expect("native start_time_utc_ms for self");

		let output = Command::new("ps")
			.args(["-o", "lstart=", "-p", &self_pid.to_string()])
			.env("LC_ALL", "C")
			.env("LANG", "C")
			.env("TZ", "UTC")
			.output()
			.expect("run ps -o lstart=");
		assert!(output.status.success());
		let ps_lstart = String::from_utf8(output.stdout).expect("utf8 ps output");
		assert_eq!(native_lstart, ps_lstart.trim());
		assert!(native_ms > 0.0 && native_ms.fract() == 0.0);

		const IMPLAUSIBLE_PID: i32 = i32::MAX - 1000;
		assert_eq!(Process::start_time_utc_lstart(0), None);
		assert_eq!(Process::start_time_utc_lstart(-1), None);
		assert_eq!(Process::start_time_utc_lstart(IMPLAUSIBLE_PID), None);
		assert_eq!(Process::start_time_utc_ms(0), None);
		assert_eq!(Process::start_time_utc_ms(IMPLAUSIBLE_PID), None);
	}
}
