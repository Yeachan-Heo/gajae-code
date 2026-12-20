//! Ending the processes a `--confine` session's shell left running.
//!
//! A command can detach a process from the shell (`setsid`, a double fork),
//! after which it is no longer in the shell's process tree or session and can
//! drop any environment marker. It still runs under the Seatbelt profile the
//! command started with, which no process can leave. These helpers find such
//! processes by that profile: the kernel's `sandbox_check` reports what a given
//! process may do, so a process allowed to read the session's private container
//! directory but denied the directory that holds it can only be running under a
//! profile built for that container. Unsandboxed processes are allowed both,
//! and processes of other sessions, which have other containers, are denied
//! both.

use napi::Result;
use napi_derive::napi;

/// Detect every process of the current user that runs under a confined-shell
/// profile granting `inside` but not `outside`, and return how many were
/// signalled.
///
/// The calling process is always excluded from the sweep and must run outside
/// the target profile; a caller that matches the target profile is left alive.
///
/// `inside` is an existing directory only the profile grants (the container's
/// home) and `outside` an existing directory the profile denies but an
/// unsandboxed process may read (the directory that holds the container). Both
/// must be canonical. Targeting is bound to the validated process incarnation;
/// platforms without such an identity-bound signal primitive fail closed when a
/// matching process exists instead of signalling a raw PID. The scan repeats
/// until a pass finds none, so children forked during the sweep are caught too.
/// Other platforms have no confined shell and return zero.
///
/// macOS has no identity-bound signal primitive, so this function never
/// terminates a process there: it returns an `Unsupported` error when a
/// matching process exists, and the caller must end it by other means. The
/// advertised capability is detection plus fail-closed refusal, not cleanup.
#[napi]
pub fn confined_sandbox_kill(inside: String, outside: String) -> Result<u32> {
	#[cfg(target_os = "macos")]
	{
		macos::kill_sandboxed(&inside, &outside)
			.map_err(|err| napi::Error::from_reason(err.to_string()))
	}
	#[cfg(not(target_os = "macos"))]
	{
		let _ = (inside, outside);
		Ok(0)
	}
}

#[cfg(target_os = "macos")]
mod macos {
	use std::{
		ffi::{CString, c_char, c_int},
		io,
	};

	unsafe extern "C" {
		/// `libsystem_sandbox`: whether `pid` may perform `operation`; 0 allowed,
		/// 1 denied, -1 error. Variadic: the filter argument follows
		/// `filter_type`.
		fn sandbox_check(
			pid: libc::pid_t,
			operation: *const c_char,
			filter_type: c_int,
			...
		) -> c_int;
		fn proc_listpids(
			kind: u32,
			typeinfo: u32,
			buffer: *mut libc::c_void,
			buffersize: c_int,
		) -> c_int;
		fn proc_pidinfo(
			pid: libc::pid_t,
			flavor: c_int,
			arg: u64,
			buffer: *mut libc::c_void,
			buffersize: c_int,
		) -> c_int;
	}

	const SANDBOX_FILTER_PATH: c_int = 1;
	/// Ask without logging a violation for the probed process.
	const SANDBOX_CHECK_NO_REPORT: c_int = 0x4000_0000;
	const PROC_UID_ONLY: u32 = 4;
	const PROC_PIDTBSDINFO: c_int = 3;
	/// A process tree forking faster than it is killed is given this many
	/// passes.
	const MAX_PASSES: usize = 64;

	/// Darwin `struct proc_bsdinfo` prefix through the creation timestamp.
	#[repr(C)]
	struct ProcBsdInfo {
		pbi_flags:        u32,
		pbi_status:       u32,
		pbi_xstatus:      u32,
		pbi_pid:          u32,
		pbi_ppid:         u32,
		pbi_uid:          libc::uid_t,
		pbi_gid:          libc::gid_t,
		pbi_ruid:         libc::uid_t,
		pbi_rgid:         libc::gid_t,
		pbi_svuid:        libc::uid_t,
		pbi_svgid:        libc::gid_t,
		rfu_1:            u32,
		pbi_comm:         [c_char; 16],
		pbi_name:         [c_char; 32],
		pbi_nfiles:       u32,
		pbi_pgid:         u32,
		pbi_pjobc:        u32,
		e_tdev:           u32,
		e_tpgid:          u32,
		pbi_nice:         i32,
		pbi_start_tvsec:  u64,
		pbi_start_tvusec: u64,
	}

	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub(super) struct ProcessIdentity {
		pub(super) pid:        libc::pid_t,
		pub(super) uid:        libc::uid_t,
		pub(super) start_sec:  u64,
		pub(super) start_usec: u64,
	}

	pub(super) fn process_identity(pid: libc::pid_t) -> Option<ProcessIdentity> {
		// SAFETY: zero is a valid initialized representation for this C struct.
		let mut info: ProcBsdInfo = unsafe { std::mem::zeroed() };
		// SAFETY: info is writable for its full size and proc_pidinfo writes at most
		// that many bytes.
		let filled = unsafe {
			proc_pidinfo(
				pid,
				PROC_PIDTBSDINFO,
				0,
				(&raw mut info).cast(),
				c_int::try_from(size_of::<ProcBsdInfo>()).ok()?,
			)
		};
		if filled as usize != size_of::<ProcBsdInfo>() || info.pbi_pid != pid as u32 {
			return None;
		}
		Some(ProcessIdentity {
			pid,
			uid: info.pbi_uid,
			start_sec: info.pbi_start_tvsec,
			start_usec: info.pbi_start_tvusec,
		})
	}

	struct Probe {
		operation: CString,
		inside:    CString,
		outside:   CString,
	}

	impl Probe {
		fn allows(&self, pid: libc::pid_t, path: &CString) -> Option<bool> {
			// SAFETY: every pointer is a live NUL-terminated string; the variadic
			// argument is the path `SANDBOX_FILTER_PATH` expects.
			let verdict = unsafe {
				sandbox_check(
					pid,
					self.operation.as_ptr(),
					SANDBOX_FILTER_PATH | SANDBOX_CHECK_NO_REPORT,
					path.as_ptr(),
				)
			};
			match verdict {
				0 => Some(true),
				1 => Some(false),
				_ => None,
			}
		}

		fn confined_status(&self, pid: libc::pid_t) -> Option<bool> {
			let inside = self.allows(pid, &self.inside);
			let outside = self.allows(pid, &self.outside);
			match (inside, outside) {
				(Some(true), Some(false)) => Some(true),
				(None, _) | (_, None) => None,
				_ => Some(false),
			}
		}
	}

	fn user_pids() -> io::Result<Vec<libc::pid_t>> {
		// SAFETY: getuid cannot fail.
		let uid = unsafe { libc::getuid() };
		let mut pids: Vec<libc::pid_t> = vec![0; 1024];
		loop {
			let capacity = c_int::try_from(pids.len() * size_of::<libc::pid_t>())
				.map_err(|_| io::Error::other("process table too large"))?;
			// SAFETY: the buffer holds `capacity` bytes.
			let filled =
				unsafe { proc_listpids(PROC_UID_ONLY, uid, pids.as_mut_ptr().cast(), capacity) };
			if filled < 0 {
				return Err(io::Error::last_os_error());
			}
			let count = usize::try_from(filled).unwrap_or(0) / size_of::<libc::pid_t>();
			// A full buffer may have been truncated; grow and list again.
			if count < pids.len() {
				pids.truncate(count);
				pids.retain(|pid| *pid > 0);
				return Ok(pids);
			}
			pids.resize(pids.len() * 2, 0);
		}
	}

	pub(super) fn kill_sweep<FList, FIdentity, FConfined, FKill>(
		mut list_pids: FList,
		mut identity: FIdentity,
		mut confined: FConfined,
		mut kill: FKill,
		own: libc::pid_t,
		uid: libc::uid_t,
	) -> io::Result<u32>
	where
		FList: FnMut() -> io::Result<Vec<libc::pid_t>>,
		FIdentity: FnMut(libc::pid_t) -> Option<ProcessIdentity>,
		FConfined: FnMut(libc::pid_t) -> Option<bool>,
		FKill: FnMut(libc::pid_t, ProcessIdentity) -> io::Result<bool>,
	{
		let mut killed = 0u32;
		for _ in 0..MAX_PASSES {
			let mut found = false;
			let mut incomplete = false;
			for pid in list_pids()? {
				if pid == own {
					continue;
				}
				let Some(identity) = identity(pid) else {
					// The process vanished or its identity is unavailable. A child it
					// forked after the snapshot may still be confined, so this pass
					// cannot prove the session is clean.
					incomplete = true;
					continue;
				};
				if identity.uid != uid {
					continue;
				}
				let Some(is_confined) = confined(pid) else {
					incomplete = true;
					continue;
				};
				if !is_confined {
					continue;
				}
				found = true;
				if kill(pid, identity)? {
					killed += 1;
				}
			}
			if !found && !incomplete {
				return Ok(killed);
			}
		}
		Err(io::Error::other("confined processes kept appearing after repeated kills"))
	}

	pub fn kill_sandboxed(inside: &str, outside: &str) -> io::Result<u32> {
		let probe = Probe {
			operation: CString::new("file-read-data").map_err(io::Error::other)?,
			inside:    CString::new(inside).map_err(io::Error::other)?,
			outside:   CString::new(outside).map_err(io::Error::other)?,
		};
		// SAFETY: getpid cannot fail.
		let own = unsafe { libc::getpid() };
		// SAFETY: getuid cannot fail.
		let uid = unsafe { libc::getuid() };
		kill_sweep(
			user_pids,
			process_identity,
			|pid| probe.confined_status(pid),
			|_pid, _identity| {
				// Darwin has no atomic signal primitive bound to a process
				// incarnation (no pidfd equivalent): a kill by numeric PID after an
				// identity recheck can still land on a reused PID. Fail closed when a
				// matching confined process exists rather than signalling a raw PID.
				Err(io::Error::new(
					io::ErrorKind::Unsupported,
					"confined sandbox cleanup is unsupported on Darwin: no identity-bound signal \
					 primitive is available, so a matching process is detected but never signalled",
				))
			},
			own,
			uid,
		)
	}
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
	use std::{
		path::{Path, PathBuf},
		process::{Command, Stdio},
		thread,
		time::{Duration, Instant, SystemTime, UNIX_EPOCH},
	};

	use super::macos::{kill_sandboxed, process_identity};

	struct TempDirGuard(PathBuf);

	impl TempDirGuard {
		fn new() -> Self {
			let nanos = SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.unwrap()
				.as_nanos();
			let path = std::env::temp_dir()
				.join(format!("pi-confine-proc-test-{}-{nanos}", std::process::id()));
			std::fs::create_dir_all(&path).unwrap();
			Self(path)
		}
	}

	impl Drop for TempDirGuard {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	fn alive(pid: i32) -> bool {
		// SAFETY: signal 0 only checks for existence.
		unsafe { libc::kill(pid, 0) == 0 }
	}

	fn canonical(path: &Path) -> String {
		std::fs::canonicalize(path)
			.unwrap()
			.to_string_lossy()
			.into_owned()
	}

	fn wait_for_pid(file: &Path) -> i32 {
		let deadline = Instant::now() + Duration::from_secs(10);
		while Instant::now() < deadline {
			if let Ok(text) = std::fs::read_to_string(file)
				&& let Ok(pid) = text.trim().parse()
			{
				return pid;
			}
			thread::sleep(Duration::from_millis(20));
		}
		panic!("detached process did not report its pid");
	}

	/// Start `sh` under a profile that grants `home` and denies its parent, and
	/// have it detach a process into a new session that writes its pid to
	/// `pidfile`.
	fn spawn_detached(container: &Path, home: &Path, pidfile: &Path) -> std::process::Child {
		let profile = format!(
			"(version 1)(allow default)(deny file-read-data (subpath \"{}\"))(allow file-read-data \
			 (subpath \"{}\"))",
			canonical(container),
			canonical(home)
		);
		let script = format!(
			"perl -e 'use POSIX; fork and exit; POSIX::setsid(); fork and exit; open(F, \">{}\"); \
			 print F $$; close F; sleep 60' & wait; sleep 60",
			pidfile.display()
		);
		Command::new("/usr/bin/sandbox-exec")
			.args(["-p", &profile, "/bin/sh", "-c", &script])
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null())
			.spawn()
			.unwrap()
	}

	#[test]
	fn process_identity_is_stable_and_rejects_a_reaped_pid() {
		let mut child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
		let pid = child.id() as libc::pid_t;
		let first = process_identity(pid).expect("live process identity");
		assert_eq!(process_identity(pid), Some(first));
		child.kill().unwrap();
		let _ = child.wait();
		assert!(
			process_identity(pid).is_none_or(|current| current != first),
			"a reaped pid must not retain its old identity"
		);
	}

	#[test]
	fn fails_closed_without_signalling_a_matching_confined_process() {
		let base = TempDirGuard::new();
		let ours = base.0.join("ours");
		std::fs::create_dir_all(ours.join("home")).unwrap();
		let mut shell = spawn_detached(&ours, &ours.join("home"), &ours.join("home/pid"));
		let detached = wait_for_pid(&ours.join("home/pid"));

		let err = kill_sandboxed(&canonical(&ours.join("home")), &canonical(&ours))
			.expect_err("Darwin must fail closed without an identity-bound signal primitive");
		assert!(
			err.to_string().contains("detected but never signalled"),
			"unexpected fail-closed error: {err}"
		);
		assert!(alive(detached), "the confined process must not be signalled by raw PID");
		assert!(shell.try_wait().unwrap().is_none(), "the sandbox shell must remain alive");

		// SAFETY: test cleanup signals the detached pid it spawned.
		unsafe { libc::kill(detached, libc::SIGKILL) };
		let _ = shell.kill();
		let _ = shell.wait();
	}

	#[test]
	fn disappeared_snapshot_entry_forces_another_inventory_pass() {
		use super::macos::kill_sweep;
		let own = unsafe { libc::getpid() };
		let uid = unsafe { libc::getuid() };
		let vanished = own + 1;
		let child = own + 2;
		let mut snapshots = vec![vec![vanished], vec![child], vec![]].into_iter();
		let mut kills = 0u32;
		let killed = kill_sweep(
			|| Ok(snapshots.next().unwrap_or_default()),
			|pid| {
				(pid == child).then_some(ProcessIdentity {
					pid: child,
					uid,
					start_sec: 1,
					start_usec: 2,
				})
			},
			|pid| (pid == child).then_some(true),
			|pid, _| {
				assert_eq!(pid, child);
				kills += 1;
				Ok(true)
			},
			own,
			uid,
		)
		.expect("a disappeared entry must trigger a fresh pass, not clean completion");
		assert_eq!(killed, 1);
		assert_eq!(kills, 1);
	}

	#[test]
	fn persistent_indeterminate_snapshot_entry_fails_closed() {
		use super::macos::kill_sweep;
		let own = unsafe { libc::getpid() };
		let uid = unsafe { libc::getuid() };
		let vanished = own + 1;
		let result =
			kill_sweep(|| Ok(vec![vanished]), |_| None, |_| None, |_, _| Ok(false), own, uid);
		assert!(result.is_err(), "a stable pass with indeterminate entries must fail");
	}
}
