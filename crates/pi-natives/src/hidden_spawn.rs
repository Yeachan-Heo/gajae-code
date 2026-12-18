//! Hidden-console process spawn used by the Windows SDK session host.
//!
//! `Bun.spawn({ windowsHide: true })` without `detached` assigns the child to
//! Bun's kill-on-close global job on Windows, so the host dies with the broker.
//! `detached: true` skips that job but maps to `DETACHED_PROCESS`, which wins
//! over `CREATE_NO_WINDOW`, leaving the host without a console and forcing each
//! console-subsystem shell child to allocate a visible window. Creating the
//! process directly through `std::process::Command` with `CREATE_NO_WINDOW`
//! gives the host a headless console without adding it to Bun's job: Bun's
//! global job allows silent breakaway for children created outside its spawn
//! wrapper, so the host outlives the broker.

use std::process::{Command, ExitStatus, Stdio};

use napi::{
	Error, Result,
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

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
/// terminates.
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
		command.creation_flags(CREATE_NO_WINDOW);
	}
	let mut child = command
		.spawn()
		.map_err(|error| Error::from_reason(format!("spawn hidden process failed: {error}")))?;
	let pid = child.id();
	std::thread::spawn(move || match child.wait() {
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
	});
	Ok(pid)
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
