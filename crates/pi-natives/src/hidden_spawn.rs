//! Hidden-console process spawn used by the Windows SDK session host.
//!
//! `Bun.spawn({ windowsHide: true })` without `detached` assigns the child to
//! Bun's kill-on-close global job on Windows, so the host dies with the broker.
//! `detached: true` skips that job but maps to `DETACHED_PROCESS`, which wins
//! over hidden-console flags, leaving the host without a console and forcing
//! each console-subsystem shell child to allocate a visible window.
//!
//! `CREATE_NO_WINDOW` is not enough either: Win32 documents that it runs a
//! console application without a console window and leaves the console handle
//! unset, so a default-flags console grandchild launched by a shell child can
//! still allocate a visible console. Instead, create the process directly
//! through `std::process::Command` with `CREATE_NEW_CONSOLE` and
//! `STARTF_USESHOWWINDOW`/`SW_HIDE`: the host owns a real but hidden console
//! that every console descendant inherits, without adding the host to Bun's
//! job (Bun's global job allows silent breakaway for children created outside
//! its spawn wrapper, so the host outlives the broker).

use std::{
	process::{Child, Command, ExitStatus, Stdio},
	sync::Arc,
};

use napi::{
	Error, Result,
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use parking_lot::Mutex;

#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
#[cfg(windows)]
const SW_HIDE: u16 = 0;

/// One environment entry passed to [`spawn_hidden_process`].
#[napi(object)]
pub struct HiddenProcessEnvEntry {
	pub key:   String,
	pub value: String,
}

/// Exit outcome reported when a hidden-console child ends.
#[napi(object)]
pub struct HiddenProcessExit {
	/// Exit code, or `null` when the process ended on a POSIX signal.
	pub code:   Option<i32>,
	/// POSIX signal name, if any. Always `null` on Windows.
	pub signal: Option<String>,
}

/// Spawns `exe` with a hidden console (Windows) and no Bun job ownership.
///
/// `env`, when present, replaces the inherited environment. Standard input,
/// output and error are connected to the null device. The returned pid is the
/// spawned process itself; `on_exit` receives its exit status once it
/// terminates. The console is a real hidden console inherited by console
/// descendants, not a windowless `CREATE_NO_WINDOW` console.
#[napi]
pub fn spawn_hidden_process(
	exe: String,
	args: Vec<String>,
	cwd: Option<String>,
	env: Option<Vec<HiddenProcessEnvEntry>>,
	#[napi(ts_arg_type = "((error: Error | null, exit: HiddenProcessExit) => void)")]
	on_exit: ThreadsafeFunction<HiddenProcessExit>,
) -> Result<u32> {
	let mut command = Command::new(&exe);
	command
		.args(&args)
		.stdin(Stdio::null())
		.stdout(Stdio::null())
		.stderr(Stdio::null());
	if let Some(cwd) = cwd {
		command.current_dir(cwd);
	}
	if let Some(env) = env {
		command.env_clear();
		for entry in env {
			command.env(entry.key, entry.value);
		}
	}
	#[cfg(windows)]
	{
		use std::os::windows::process::CommandExt as _;
		command
			.creation_flags(CREATE_NEW_CONSOLE)
			.show_window(SW_HIDE);
	}
	let child = command
		.spawn()
		.map_err(|error| Error::from_reason(format!("spawn hidden process failed: {error}")))?;
	let pid = child.id();
	let child_slot = Arc::new(Mutex::new(Some(child)));
	let waiter_slot = Arc::clone(&child_slot);
	let waiter = std::thread::Builder::new()
		.name("hidden-spawn-wait".to_string())
		.spawn(move || {
			let Some(mut child) = waiter_slot.lock().take() else {
				return;
			};
			match child.wait() {
				Ok(status) => {
					let _ = on_exit.call(
						Ok(HiddenProcessExit { code: status.code(), signal: exit_signal(&status) }),
						ThreadsafeFunctionCallMode::NonBlocking,
					);
				},
				Err(error) => {
					let _ = on_exit.call(
						Err(Error::from_reason(format!("wait hidden process failed: {error}"))),
						ThreadsafeFunctionCallMode::NonBlocking,
					);
				},
			}
		});
	finish_waiter_start(child_slot, waiter)?;
	Ok(pid)
}

fn finish_waiter_start(
	child_slot: Arc<Mutex<Option<Child>>>,
	waiter: std::io::Result<std::thread::JoinHandle<()>>,
) -> Result<()> {
	match waiter {
		Ok(_) => Ok(()),
		Err(error) => {
			let child = child_slot.lock().take();
			if let Some(mut child) = child {
				let _ = child.kill();
				let _ = child.wait();
			}
			Err(Error::from_reason(format!("spawn hidden process failed: wait thread: {error}")))
		},
	}
}

/// Terminates a process started by [`spawn_hidden_process`].
#[napi]
pub fn kill_hidden_process(pid: u32) -> bool {
	#[cfg(windows)]
	{
		use windows_sys::Win32::{
			Foundation::CloseHandle,
			System::Threading::{OpenProcess, PROCESS_TERMINATE, TerminateProcess},
		};
		// SAFETY: OpenProcess returns an owned handle (or null) with no memory-safety
		// preconditions.
		let handle = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
		if handle.is_null() {
			return false;
		}
		// SAFETY: the handle was just returned non-null by OpenProcess and is valid for
		// TerminateProcess.
		let killed = unsafe { TerminateProcess(handle, 1) } != 0;
		// SAFETY: the handle is uniquely owned here and is not used after this call.
		unsafe {
			CloseHandle(handle);
		}
		killed
	}
	#[cfg(not(windows))]
	{
		let Ok(pid) = i32::try_from(pid) else {
			return false;
		};
		// SAFETY: kill(2) with a valid signal and integer pid has no memory-safety
		// preconditions.
		unsafe { libc::kill(pid, libc::SIGTERM) == 0 }
	}
}

#[cfg(unix)]
fn exit_signal(status: &ExitStatus) -> Option<String> {
	use std::os::unix::process::ExitStatusExt as _;
	let signal = status.signal()?;
	let name = match signal {
		libc::SIGHUP => "SIGHUP",
		libc::SIGINT => "SIGINT",
		libc::SIGQUIT => "SIGQUIT",
		libc::SIGABRT => "SIGABRT",
		libc::SIGKILL => "SIGKILL",
		libc::SIGSEGV => "SIGSEGV",
		libc::SIGPIPE => "SIGPIPE",
		libc::SIGALRM => "SIGALRM",
		libc::SIGTERM => "SIGTERM",
		_ => return None,
	};
	Some(name.to_string())
}

#[cfg(not(unix))]
fn exit_signal(_status: &ExitStatus) -> Option<String> {
	None
}

#[cfg(all(test, unix))]
mod tests {
	use super::*;

	#[test]
	fn failed_waiter_setup_terminates_and_reaps_started_child() {
		let child = Command::new("sh")
			.args(["-c", "sleep 30"])
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null())
			.spawn()
			.expect("spawn sleeper");
		let pid = child.id();
		let child_slot = Arc::new(Mutex::new(Some(child)));
		let waiter: std::io::Result<std::thread::JoinHandle<()>> =
			Err(std::io::Error::other("waiter thread unavailable"));
		let error =
			finish_waiter_start(child_slot, waiter).expect_err("waiter setup failure must surface");
		assert!(error.reason.contains("wait thread"), "unexpected error: {}", error.reason);
		// SAFETY: signal 0 only probes whether the exact child pid we spawned and
		// reaped still exists; it does not deliver a signal.
		let alive = unsafe { libc::kill(pid as i32, 0) } == 0;
		assert!(!alive, "child {pid} survived failed waiter setup");
	}
}
