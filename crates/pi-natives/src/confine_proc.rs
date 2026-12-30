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
//!
//! A process is signalled by its incarnation, never by a bare pid: Darwin's
//! `proc_signal_with_audittoken` resolves the pid and compares its pid version
//! in the kernel, so a pid freed and reused after the profile check is refused
//! instead of signalled.

use napi::Result;
use napi_derive::napi;

/// Kill every process of the current user that runs under a confined-shell
/// profile granting `inside` but not `outside`, and return how many
/// distinct processes were signalled.
///
/// On macOS each match is sent `SIGKILL` bound to the incarnation whose profile
/// was checked (its pid and pid version). Where that primitive is unavailable,
/// the call fails with an `Unsupported` error when a matching process exists
/// and signals nothing.
///
/// The calling process is always excluded from the sweep and must run outside
/// the target profile; a caller that matches the target profile is left alive.
///
/// `inside` is an existing directory only the profile grants (the container's
/// home) and `outside` an existing directory the profile denies but an
/// unsandboxed process may read (the directory that holds the container). Both
/// must be canonical. The scan repeats until a pass finds none, so children
/// forked during the sweep are caught too. Other platforms have no confined
/// shell and return zero.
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
		collections::HashSet,
		ffi::{CString, c_char, c_int, c_void},
		io,
		sync::OnceLock,
		thread,
		time::Duration,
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
	/// `struct kinfo_proc` begins with `struct extern_proc`, whose `p_stat` and
	/// `p_pid` sit at these byte offsets on 64-bit Darwin.
	const KINFO_PROC_STAT_OFFSET: usize = 36;
	const KINFO_PROC_PID_OFFSET: usize = 40;
	/// `proc_pidinfo` flavor returning `struct proc_uniqidentifierinfo`.
	const PROC_PIDUNIQIDENTIFIERINFO: c_int = 17;
	/// A process tree forking faster than it is killed is given this many
	/// passes.
	const MAX_PASSES: usize = 64;
	/// Wait between passes, for a killed process to finish exiting.
	const PASS_INTERVAL: Duration = Duration::from_millis(5);

	/// Darwin `struct proc_bsdinfo`.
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

	/// Darwin `struct proc_uniqidentifierinfo`.
	#[repr(C)]
	#[allow(clippy::struct_field_names, reason = "mirrors the Darwin C field names")]
	struct ProcUniqIdentifierInfo {
		p_uuid:             [u8; 16],
		p_uniqueid:         u64,
		p_puniqueid:        u64,
		/// The pid version: set when the process is created and again when it
		/// execs, and never shared with another process that has the same pid.
		p_idversion:        i32,
		p_orig_ppidversion: i32,
		p_reserve2:         u64,
		p_reserve3:         u64,
	}

	/// Darwin `audit_token_t`; `val[5]` is the pid and `val[7]` its version.
	#[repr(C)]
	struct AuditToken {
		val: [u32; 8],
	}

	type SignalWithAuditToken = unsafe extern "C" fn(*mut AuditToken, c_int) -> c_int;

	/// One incarnation of a process: its pid and the pid version the kernel
	/// assigned when it was created.
	#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
	pub(super) struct ProcessIdentity {
		pub(super) pid:     libc::pid_t,
		pub(super) uid:     libc::uid_t,
		pub(super) version: i32,
		/// The process has exited and only waits to be reaped; it runs nothing.
		pub(super) exited:  bool,
	}

	fn pid_version(pid: libc::pid_t) -> Option<i32> {
		// SAFETY: zero is a valid initialized representation for this C struct.
		let mut info: ProcUniqIdentifierInfo = unsafe { std::mem::zeroed() };
		// SAFETY: info is writable for its full size and proc_pidinfo writes at most
		// that many bytes.
		let filled = unsafe {
			proc_pidinfo(
				pid,
				PROC_PIDUNIQIDENTIFIERINFO,
				0,
				(&raw mut info).cast(),
				c_int::try_from(size_of::<ProcUniqIdentifierInfo>()).ok()?,
			)
		};
		// A kernel without a pid version leaves the field zero.
		(filled as usize == size_of::<ProcUniqIdentifierInfo>() && info.p_idversion != 0)
			.then_some(info.p_idversion)
	}

	/// Whether `pid` names a process that has exited and waits to be reaped.
	/// `proc_pidinfo` refuses such a process, so this reads `kern.proc.pid`.
	fn exited_awaiting_reap(pid: libc::pid_t) -> bool {
		let mut info = [0u8; 1024];
		let mut len = info.len();
		let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
		// SAFETY: mib names four integers and info is writable for len bytes; sysctl
		// writes at most len bytes and stores the length it wrote.
		let read = unsafe {
			libc::sysctl(
				mib.as_mut_ptr(),
				mib.len() as libc::c_uint,
				info.as_mut_ptr().cast(),
				&raw mut len,
				std::ptr::null_mut(),
				0,
			)
		};
		const PID_END: usize = KINFO_PROC_PID_OFFSET + size_of::<libc::pid_t>();
		if read != 0 || len < PID_END {
			return false;
		}
		let mut named = [0u8; size_of::<libc::pid_t>()];
		named.copy_from_slice(&info[KINFO_PROC_PID_OFFSET..PID_END]);
		libc::pid_t::from_ne_bytes(named) == pid
			&& u32::from(info[KINFO_PROC_STAT_OFFSET]) == libc::SZOMB
	}

	/// The owner of `pid` and whether it has exited.
	fn process_owner(pid: libc::pid_t) -> Option<(libc::uid_t, bool)> {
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
		(filled as usize == size_of::<ProcBsdInfo>() && info.pbi_pid == pid as u32)
			.then_some((info.pbi_uid, info.pbi_status == libc::SZOMB))
	}

	/// The current incarnation of `pid`, or `None` when it is gone or cannot be
	/// identified. The version is read on both sides of the owner, so both
	/// describe the same incarnation.
	pub(super) fn process_identity(pid: libc::pid_t) -> Option<ProcessIdentity> {
		let version = pid_version(pid);
		let Some((uid, exited)) = process_owner(pid) else {
			// An exited process runs nothing; only its reaping is pending.
			return exited_awaiting_reap(pid).then_some(ProcessIdentity {
				pid,
				uid: 0,
				version: 0,
				exited: true,
			});
		};
		if exited {
			return Some(ProcessIdentity { pid, uid, version: 0, exited: true });
		}
		let version = version?;
		(pid_version(pid)? == version).then_some(ProcessIdentity { pid, uid, version, exited: false })
	}

	/// libproc's `proc_signal_with_audittoken`, looked up at run time so the
	/// addon still loads on a system that lacks it.
	fn signal_with_audit_token() -> Option<SignalWithAuditToken> {
		static RESOLVED: OnceLock<Option<SignalWithAuditToken>> = OnceLock::new();
		*RESOLVED.get_or_init(|| {
			// SAFETY: the name is NUL-terminated; RTLD_DEFAULT searches the loaded
			// images, which include libSystem.
			let symbol: *mut c_void =
				unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"proc_signal_with_audittoken".as_ptr()) };
			// SAFETY: the libproc symbol has this C signature.
			(!symbol.is_null())
				.then(|| unsafe { std::mem::transmute::<*mut c_void, SignalWithAuditToken>(symbol) })
		})
	}

	/// Send `signal` to the incarnation `identity` and report whether it was
	/// delivered. The kernel resolves the pid and compares its version under one
	/// reference, so a pid that now names another process is refused (`false`).
	pub(super) fn signal_incarnation(identity: ProcessIdentity, signal: c_int) -> io::Result<bool> {
		let Some(signal_with_token) = signal_with_audit_token() else {
			return Err(io::Error::new(
				io::ErrorKind::Unsupported,
				"this macOS has no proc_signal_with_audittoken, so a confined process is detected but \
				 never signalled by a bare pid",
			));
		};
		let mut token = AuditToken { val: [0; 8] };
		token.val[5] = identity.pid as u32;
		token.val[7] = identity.version as u32;
		// SAFETY: token is a live audit_token_t for the duration of the call.
		let result = unsafe { signal_with_token(&raw mut token, signal) };
		if result == 0 {
			return Ok(true);
		}
		// The wrapper reports the error code itself; -1 defers to errno.
		let err = if result == -1 {
			io::Error::last_os_error()
		} else {
			io::Error::from_raw_os_error(result)
		};
		if err.raw_os_error() == Some(libc::ESRCH) {
			Ok(false)
		} else {
			Err(err)
		}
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
			// libproc reports a failure as zero; this process is always listed.
			if filled <= 0 {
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
		// A signalled process may still be listed on the next pass; count it once.
		let mut signalled = HashSet::new();
		let mut seen_exited = HashSet::new();
		for pass in 0..MAX_PASSES {
			if pass > 0 {
				thread::sleep(PASS_INTERVAL);
			}
			let mut found = false;
			let mut incomplete = false;
			for pid in list_pids()? {
				if pid == own {
					continue;
				}
				let Some(checked) = identity(pid) else {
					// The process vanished or its identity is unavailable. A child it
					// forked after the snapshot may still be confined, so this pass
					// cannot prove the session is clean.
					incomplete = true;
					continue;
				};
				if checked.exited {
					// It may have forked a confined child after the snapshot, which only
					// the next pass lists. One seen exited before has no such child.
					incomplete |= seen_exited.insert(pid);
					continue;
				}
				if checked.uid != uid {
					continue;
				}
				let Some(is_confined) = confined(pid) else {
					incomplete = true;
					continue;
				};
				if !is_confined {
					// `sandbox_check` also denies both paths for a process that has exited, so
					// the verdict counts only while the pid still names the process checked. A
					// confined one that forked and then exited leaves a child for the next pass.
					incomplete |= identity(pid) != Some(checked);
					continue;
				}
				found = true;
				if kill(pid, checked)? {
					signalled.insert(checked);
				}
			}
			if !found && !incomplete {
				return Ok(u32::try_from(signalled.len()).unwrap_or(u32::MAX));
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
			|pid, identity| {
				// The profile was checked against the incarnation read before it only
				// if the pid still names that incarnation now; otherwise the next pass
				// classifies whatever the pid names.
				if process_identity(pid) != Some(identity) {
					return Ok(false);
				}
				signal_incarnation(identity, libc::SIGKILL)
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

	use super::macos::{
		ProcessIdentity, kill_sandboxed, kill_sweep, process_identity, signal_incarnation,
	};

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

	fn wait_until_gone(pid: i32) -> bool {
		let deadline = Instant::now() + Duration::from_secs(10);
		while Instant::now() < deadline {
			if !alive(pid) {
				return true;
			}
			thread::sleep(Duration::from_millis(20));
		}
		false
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
	fn an_unreaped_exited_child_is_identified_as_exited() {
		let mut child = Command::new("/usr/bin/true").spawn().unwrap();
		let pid = child.id() as libc::pid_t;
		let deadline = Instant::now() + Duration::from_secs(10);
		loop {
			if process_identity(pid).is_some_and(|identity| identity.exited) {
				break;
			}
			assert!(
				Instant::now() < deadline,
				"an exited, unreaped child must be classified as exited"
			);
			thread::sleep(Duration::from_millis(10));
		}
		let _ = child.wait();
	}

	#[test]
	fn signal_incarnation_refuses_another_incarnation_of_the_pid() {
		let mut child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
		let pid = child.id() as libc::pid_t;
		let identity = process_identity(pid).expect("live process identity");
		let other = ProcessIdentity { version: identity.version.wrapping_add(1), ..identity };
		assert!(
			!signal_incarnation(other, libc::SIGKILL).expect("a stale version is refused"),
			"a pid version that is not the current one must not be signalled"
		);
		assert!(child.try_wait().unwrap().is_none(), "the live process must not be signalled");
		assert!(signal_incarnation(identity, libc::SIGKILL).expect("signal the incarnation"));
		let status = child.wait().unwrap();
		assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(libc::SIGKILL));
	}

	#[test]
	fn kills_a_detached_confined_process_and_spares_the_rest() {
		let base = TempDirGuard::new();
		let ours = base.0.join("ours");
		let theirs = base.0.join("theirs");
		std::fs::create_dir_all(ours.join("home")).unwrap();
		std::fs::create_dir_all(theirs.join("home")).unwrap();
		let mut our_shell = spawn_detached(&ours, &ours.join("home"), &ours.join("home/pid"));
		let mut their_shell = spawn_detached(&theirs, &theirs.join("home"), &theirs.join("home/pid"));
		let mut unsandboxed = Command::new("/bin/sleep").arg("60").spawn().unwrap();
		let detached = wait_for_pid(&ours.join("home/pid"));
		let other = wait_for_pid(&theirs.join("home/pid"));

		let killed = kill_sandboxed(&canonical(&ours.join("home")), &canonical(&ours))
			.expect("the sweep completes");
		assert!(killed >= 2, "the detached process and its sandboxed shell are killed, got {killed}");
		assert!(wait_until_gone(detached), "the detached confined process must end");
		assert!(our_shell.wait().is_ok());
		assert!(alive(other), "another container's process must survive");
		assert!(their_shell.try_wait().unwrap().is_none(), "another container's shell must survive");
		assert!(unsandboxed.try_wait().unwrap().is_none(), "an unsandboxed process must survive");

		// SAFETY: test cleanup signals the detached pid it spawned.
		unsafe { libc::kill(other, libc::SIGKILL) };
		let _ = their_shell.kill();
		let _ = their_shell.wait();
		let _ = unsandboxed.kill();
		let _ = unsandboxed.wait();
	}

	#[test]
	fn disappeared_snapshot_entry_forces_another_inventory_pass() {
		// SAFETY: getpid and getuid cannot fail.
		let (own, uid) = unsafe { (libc::getpid(), libc::getuid()) };
		let vanished = own + 1;
		let child = own + 2;
		let mut snapshots = vec![vec![vanished], vec![child], vec![]].into_iter();
		let mut kills = 0u32;
		let killed = kill_sweep(
			|| Ok(snapshots.next().unwrap_or_default()),
			|pid| {
				(pid == child).then_some(ProcessIdentity { pid: child, uid, version: 7, exited: false })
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
	fn a_process_still_listed_after_its_signal_is_counted_once() {
		// SAFETY: getpid and getuid cannot fail.
		let (own, uid) = unsafe { (libc::getpid(), libc::getuid()) };
		let (lingering, reused) = (own + 1, own + 2);
		let mut snapshots =
			vec![vec![lingering, reused], vec![lingering, reused], vec![]].into_iter();
		let mut signals = 0;
		let mut reused_version = 0;
		let killed = kill_sweep(
			|| Ok(snapshots.next().unwrap_or_default()),
			|pid| {
				// Another process takes over the second pid between the passes.
				let version = if pid == reused {
					reused_version += 1;
					reused_version
				} else {
					7
				};
				Some(ProcessIdentity { pid, uid, version, exited: false })
			},
			|_| Some(true),
			|_, _| {
				signals += 1;
				Ok(true)
			},
			own,
			uid,
		)
		.expect("the third pass finds none");
		assert_eq!(signals, 4);
		assert_eq!(killed, 3);
	}

	#[test]
	fn a_child_forked_by_a_process_first_seen_exited_is_still_killed() {
		// SAFETY: getpid and getuid cannot fail.
		let (own, uid) = unsafe { (libc::getpid(), libc::getuid()) };
		let (parent, child) = (own + 1, own + 2);
		// The parent stays unreaped throughout, which must not fail the sweep.
		let mut snapshots = vec![vec![parent], vec![parent, child]].into_iter();
		let killed = kill_sweep(
			|| Ok(snapshots.next().unwrap_or_else(|| vec![parent])),
			|pid| Some(ProcessIdentity { pid, uid, version: 7, exited: pid == parent }),
			|_| Some(true),
			|pid, _| {
				assert_eq!(pid, child);
				Ok(true)
			},
			own,
			uid,
		)
		.expect("a lasting zombie does not fail the sweep");
		assert_eq!(killed, 1);
	}

	#[test]
	fn a_process_that_exits_before_its_profile_check_forces_another_pass() {
		// SAFETY: getpid and getuid cannot fail.
		let (own, uid) = unsafe { (libc::getpid(), libc::getuid()) };
		let (parent, child) = (own + 1, own + 2);
		let mut snapshots = vec![vec![parent], vec![parent, child]].into_iter();
		let mut parent_reads = 0;
		let killed = kill_sweep(
			|| Ok(snapshots.next().unwrap_or_else(|| vec![parent])),
			|pid| {
				if pid == parent {
					parent_reads += 1;
				}
				let exited = pid == parent && parent_reads > 1;
				Some(ProcessIdentity { pid, uid, version: 7, exited })
			},
			// An exited process reads as denied both paths, like an unrelated sandbox.
			|pid| Some(pid == child),
			|pid, _| {
				assert_eq!(pid, child);
				Ok(true)
			},
			own,
			uid,
		)
		.expect("the sweep completes");
		assert_eq!(killed, 1, "the child forked before the exit must be killed");
	}

	#[test]
	fn persistent_indeterminate_snapshot_entry_fails_closed() {
		// SAFETY: getpid and getuid cannot fail.
		let (own, uid) = unsafe { (libc::getpid(), libc::getuid()) };
		let vanished = own + 1;
		let result =
			kill_sweep(|| Ok(vec![vanished]), |_| None, |_| None, |_, _| Ok(false), own, uid);
		assert!(result.is_err(), "a stable pass with indeterminate entries must fail");
	}
}
