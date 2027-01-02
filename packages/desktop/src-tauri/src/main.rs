#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
	collections::HashSet,
	process::Stdio,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::Duration,
};

use serde_json::{Value, json};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;
use tokio::{
	io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
	process::{Child, ChildStdin, Command},
	sync::{mpsc, oneshot, watch},
};

const MAX_FRAME: usize = 8 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const EXIT_GRACE: Duration = Duration::from_secs(3);

const UPDATE_CHECK_MAX_AGE: Duration = Duration::from_secs(15 * 60);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateStatus {
	current_version:     String,
	bundled_gjc_version: &'static str,
	available:           bool,
	#[serde(skip_serializing_if = "Option::is_none")]
	version:             Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	reason:              Option<String>,
}

#[derive(Default)]
struct DesktopUpdates {
	cached:    Option<(tauri_plugin_updater::Update, std::time::Instant)>,
	installed: bool,
}

fn desktop_update_configuration() -> Result<(tauri::Url, &'static str), String> {
	parse_desktop_update_configuration(
		option_env!("GJC_DESKTOP_UPDATE_ENDPOINT"),
		option_env!("GJC_DESKTOP_UPDATE_PUBLIC_KEY"),
	)
}

fn parse_desktop_update_configuration<'a>(
	endpoint: Option<&str>,
	public_key: Option<&'a str>,
) -> Result<(tauri::Url, &'a str), String> {
	let endpoint = endpoint
		.filter(|value| !value.trim().is_empty())
		.ok_or("App updates unavailable: release update endpoint is not configured")?;
	let public_key = public_key
		.filter(|value| !value.trim().is_empty())
		.ok_or("App updates unavailable: release verification public key is not configured")?;
	let endpoint = validate_external_url(endpoint).map_err(|_| {
		"App updates unavailable: release update endpoint must be HTTPS without credentials"
	})?;
	Ok((endpoint, public_key))
}

#[tauri::command]
async fn desktop_update_check(
	window: tauri::WebviewWindow,
	app: tauri::AppHandle,
	updates: tauri::State<'_, tokio::sync::Mutex<DesktopUpdates>>,
) -> Result<DesktopUpdateStatus, String> {
	if window.label() != "main" {
		return Err("Only the main window may check app updates".into());
	}
	let mut updates = updates
		.try_lock()
		.map_err(|_| "An app update operation is already in progress")?;
	// Failed/repeated checks must never leave an older install candidate usable.
	updates.cached = None;
	let mut status = DesktopUpdateStatus {
		current_version:     app.package_info().version.to_string(),
		bundled_gjc_version: env!("GJC_DESKTOP_BUNDLED_GJC_VERSION"),
		available:           false,
		version:             None,
		reason:              None,
	};
	if updates.installed {
		status.reason =
			Some("An app update is installed; restart the app before checking again".into());
		return Ok(status);
	}
	let (endpoint, public_key) = match desktop_update_configuration() {
		Ok(configuration) => configuration,
		Err(reason) => {
			status.reason = Some(reason);
			return Ok(status);
		},
	};
	let updater = app
		.updater_builder()
		.endpoints(vec![endpoint])
		.map_err(|error| error.to_string())?
		.pubkey(public_key)
		.timeout(Duration::from_secs(120))
		// The plugin's check timeout is not carried into Update::download. Bound
		// the shared HTTP client too, and enforce HTTPS across redirects.
		.configure_client(|client| client.https_only(true).timeout(Duration::from_secs(120)))
		// Never inherit an allow-downgrades setting from plugin configuration.
		.version_comparator(|current, release| release.version > current)
		.build()
		.map_err(|error| error.to_string())?;
	if let Some(update) = updater.check().await.map_err(|error| error.to_string())? {
		validate_external_url(update.download_url.as_str())
			.map_err(|_| "Update artifact must use HTTPS without credentials")?;
		if update.signature.trim().is_empty() {
			return Err("Update manifest has no artifact signature".into());
		}
		status.available = true;
		status.version = Some(update.version.clone());
		updates.cached = Some((update, std::time::Instant::now()));
	}
	Ok(status)
}

fn validate_desktop_update_install(installed: bool, age: Option<Duration>) -> Result<(), String> {
	if installed {
		return Err("An app update is already installed; restart the app".into());
	}
	let age = age.ok_or("Check for an available app update before installing")?;
	if age > UPDATE_CHECK_MAX_AGE {
		return Err("App update check expired; check again before installing".into());
	}
	Ok(())
}

#[tauri::command]
async fn desktop_update_install(
	window: tauri::WebviewWindow,
	updates: tauri::State<'_, tokio::sync::Mutex<DesktopUpdates>>,
) -> Result<(), String> {
	if window.label() != "main" {
		return Err("Only the main window may install app updates".into());
	}
	let mut updates = updates
		.try_lock()
		.map_err(|_| "An app update operation is already in progress")?;
	desktop_update_configuration()?;
	let candidate = updates.cached.take();
	validate_desktop_update_install(
		updates.installed,
		candidate
			.as_ref()
			.map(|(_, checked_at)| checked_at.elapsed()),
	)?;
	let (update, _) = candidate.ok_or("Check for an available app update before installing")?;
	// The plugin verifies the downloaded artifact using the compiled-in public
	// key before replacing the entire application, including the bundled engine.
	// Never install a renderer-provided URL, byte buffer, or individual gjc binary.
	update
		.download_and_install(|_, _| {}, || {})
		.await
		.map_err(|error| error.to_string())?;
	updates.installed = true;
	Ok(())
}

struct WriteRequest {
	bytes: Vec<u8>,
	reply: oneshot::Sender<Result<(), String>>,
}

struct Engine {
	requests: mpsc::Sender<WriteRequest>,
	shutdown: watch::Sender<bool>,
	stopped:  watch::Receiver<bool>,
	quitting: AtomicBool,
	cleaned:  AtomicBool,
}

fn emit(app: &tauri::AppHandle, frame: Value) -> Result<(), String> {
	app.emit_to(tauri::EventTarget::webview_window("main"), "engine-frame", frame)
		.map_err(|error| error.to_string())
}

fn fatal(app: &tauri::AppHandle, error: &str) {
	// Engine failures otherwise exist only in the webview; keep them in the
	// process log so a broken engine can be diagnosed after the app is gone.
	eprintln!("desktop engine fatal: {error}");
	let _ = emit(app, json!({"type": "fatal", "error": error}));
}

/// Release launches own both executables in Contents/MacOS. Prepend that
/// directory for workflow shell commands and SDK task subprocesses; never
/// require a separately installed Bun or gjc, and never mutate the user's
/// global PATH.
#[cfg(any(not(debug_assertions), test))]
fn bundled_command(
	directory: &std::path::Path,
	inherited_path: Option<&std::ffi::OsStr>,
) -> Result<Command, String> {
	let binary = if cfg!(windows) {
		"gjc-desktop-host.exe"
	} else {
		"gjc-desktop-host"
	};
	let mut paths = vec![directory.to_path_buf()];
	let inherited =
		inherited_path.unwrap_or_else(|| std::ffi::OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"));
	paths.extend(std::env::split_paths(inherited));
	let path = std::env::join_paths(paths)
		.map_err(|error| format!("Cannot assemble bundled command PATH: {error}"))?;
	let mut command = Command::new(directory.join(binary));
	command.env("PATH", path);
	Ok(command)
}

fn command() -> Result<Command, String> {
	#[cfg(debug_assertions)]
	{
		let bun = option_env!("GJC_DESKTOP_BUN").ok_or(
			"Set GJC_DESKTOP_BUN to the absolute workspace Bun executable before compiling the \
			 desktop app",
		)?;
		let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
		let mut command = Command::new(bun);
		command.arg(root.join("packages/desktop-host/src/index.ts"));
		command.current_dir(root);
		Ok(command)
	}
	#[cfg(not(debug_assertions))]
	{
		// Tauri externalBin bundles the target-suffixed source beside the app
		// executable.
		let executable = std::env::current_exe().map_err(|error| error.to_string())?;
		let directory = executable
			.parent()
			.ok_or("Cannot locate desktop executable directory")?;
		bundled_command(directory, std::env::var_os("PATH").as_deref())
	}
}

async fn write_frame(stdin: &mut ChildStdin, bytes: &[u8]) -> Result<(), String> {
	tokio::time::timeout(IO_TIMEOUT, stdin.write_all(bytes))
		.await
		.map_err(|_| "Engine write timed out; request outcome is unknown".to_string())?
		.map_err(|error| format!("Engine write failed; request outcome is unknown: {error}"))
}

fn valid_delivery_receipt(value: &Value) -> bool {
	let Some(receipt) = value.as_object() else {
		return false;
	};
	receipt.get("id").is_some_and(Value::is_string)
		&& receipt.get("sessionId").is_some_and(Value::is_string)
		&& matches!(
			receipt.get("disposition").and_then(Value::as_str),
			Some(
				"pending"
					| "accepted"
					| "queued" | "completed"
					| "failed" | "removed"
					| "cancelled"
					| "refused"
					| "unknown"
			)
		) && ["sdkSubmissionId", "error"]
		.iter()
		.all(|key| receipt.get(*key).is_none_or(Value::is_string))
}

fn valid_task_completion(value: &Value) -> bool {
	let Some(frame) = value.as_object() else {
		return false;
	};
	frame.len() == 3
		&& frame.get("type").and_then(Value::as_str) == Some("task-completed")
		&& [("id", 2048), ("sessionId", 128)]
			.iter()
			.all(|(key, limit)| {
				frame
					.get(*key)
					.and_then(Value::as_str)
					.is_some_and(|value| {
						!value.trim().is_empty()
							&& value.chars().count() <= *limit
							&& !value.chars().any(char::is_control)
					})
			})
}

/// Never restore notifications from history. Reconnecting to the same target
/// does not make a previously delivered run a new completion.
#[derive(Default)]
struct TaskNotifications {
	seen: HashSet<(Option<String>, String)>,
}

impl TaskNotifications {
	fn deliver<F>(&mut self, frame: &Value, send: F)
	where
		F: FnOnce() -> Result<(), String>,
	{
		let (target, completion) = if frame["type"] == "remote-frame" {
			let Some(target) = frame["target"].as_str().filter(|s| !s.is_empty() && s.len() <= 512) else {
				return;
			};
			(Some(target), &frame["frame"])
		} else {
			(None, frame)
		};
		if !valid_task_completion(completion) {
			return;
		}
		let id = completion["id"].as_str().expect("validated task completion ID");
		if self.seen.insert((target.map(str::to_owned), id.to_owned())) {
			if let Err(error) = send() {
				// Notification/OS failures never become engine or delivery failures. Do
				// not retry a denied/failed notification after permissions change.
				eprintln!("Task completion notification unavailable: {error}");
			}
		}
	}
}

/// Reader and supervisor share ownership of the single terminal publication
/// attempt, including when delivery fails or a request write is still pending.
fn deliver_engine_frame<F>(terminal: &AtomicBool, frame: Value, deliver: F) -> Result<(), String>
where
	F: FnOnce(Value) -> Result<(), String>,
{
	if frame.get("type").and_then(Value::as_str) == Some("fatal")
		&& terminal.swap(true, Ordering::AcqRel)
	{
		return Ok(());
	}
	deliver(frame)
}

enum FrameReaderEnd {
	/// The host's fatal frame has reached the terminal publication boundary.
	Fatal,
	Failed(String),
}

async fn read_frames(
	stdout: tokio::process::ChildStdout,
	app: tauri::AppHandle,
	terminal: Arc<AtomicBool>,
) -> FrameReaderEnd {
	let mut notifications = TaskNotifications::default();
	read_frames_from(stdout, |value| {
		notifications.deliver(&value, || {
			app.notification()
				.builder()
				.title("Gajae Code")
				.body(if value["type"] == "remote-frame" { "Remote task completed." } else { "Task completed." })
				.show()
				.map_err(|error| error.to_string())
		});
		deliver_engine_frame(&terminal, value, |frame| emit(&app, frame))
	})
	.await
}

/// Frame reader shared by the supervisor and its tests. `deliver` receives one
/// complete frame at a time; a delivered fatal frame ends the reader
/// immediately.
async fn read_frames_from<R, F>(stdout: R, mut deliver: F) -> FrameReaderEnd
where
	R: tokio::io::AsyncRead + Unpin,
	F: FnMut(Value) -> Result<(), String>,
{
	let mut reader = BufReader::new(stdout);
	let mut frame = Vec::new();
	loop {
		let available = match reader.fill_buf().await {
			Ok(bytes) if bytes.is_empty() => {
				return FrameReaderEnd::Failed("Engine stdout closed unexpectedly".into());
			},
			Ok(bytes) => bytes,
			Err(error) => return FrameReaderEnd::Failed(format!("Engine stdout failed: {error}")),
		};
		let newline = available.iter().position(|byte| *byte == b'\n');
		let count = newline.map_or(available.len(), |index| index);
		if frame.len() + count > MAX_FRAME {
			return FrameReaderEnd::Failed("Engine frame exceeds 8 MiB".into());
		}
		frame.extend_from_slice(&available[..count]);
		reader.consume(count + usize::from(newline.is_some()));
		if newline.is_some() {
			let value = match serde_json::from_slice::<Value>(&frame) {
				Ok(value)
					if match value.get("type").and_then(Value::as_str) {
						Some("delivery") => value.get("receipt").is_some_and(valid_delivery_receipt),
						Some("task-completed") => valid_task_completion(&value),
						Some("response") => value.get("deliveryDisposition").is_none_or(|disposition| {
							value.get("ok") == Some(&Value::Bool(false))
								&& matches!(disposition.as_str(), Some("refused" | "failed" | "unknown"))
						}),
						Some("remote-status") => value.get("state").is_some_and(Value::is_object),
						Some("remote-frame") => {
							value.get("target").is_some_and(Value::is_string)
								&& value.get("generation").is_some_and(Value::is_string)
								&& value.get("frame").is_some_and(Value::is_object)
						},
						Some("fatal") => value.get("error").is_some_and(Value::is_string),
						Some(
							"snapshot" | "session" | "auth" | "activity" | "gate" | "operator" | "btw",
						) => true,
						_ => false,
					} =>
				{
					value
				},
				Ok(_) => {
					return FrameReaderEnd::Failed("Engine emitted an invalid frame envelope".into());
				},
				Err(error) => {
					let head = String::from_utf8_lossy(&frame[..frame.len().min(160)]);
					let tail = String::from_utf8_lossy(&frame[frame.len().saturating_sub(160)..]);
					return FrameReaderEnd::Failed(format!(
						"Engine emitted invalid JSON at {} bytes: {error}; head={head:?} tail={tail:?}",
						frame.len()
					));
				},
			};
			let terminal = value.get("type").and_then(Value::as_str) == Some("fatal");
			if let Err(error) = deliver(value) {
				return FrameReaderEnd::Failed(format!("Cannot deliver engine frame: {error}"));
			}
			if terminal {
				return FrameReaderEnd::Fatal;
			}
			frame.clear();
		}
	}
}

async fn stop_child(child: &mut Child, stdin: &mut ChildStdin) {
	let shutdown = b"{\"id\":\"native-shutdown\",\"method\":\"shutdown\",\"params\":{}}\n";
	let _ = tokio::time::timeout(EXIT_GRACE, async {
		stdin.write_all(shutdown).await?;
		stdin.shutdown().await?;
		child.wait().await
	})
	.await;
	// Kill then reap within a second bounded interval. Tokio's kill-on-drop
	// process guard remains responsible for OS cleanup if that interval expires.
	if !matches!(child.try_wait(), Ok(Some(_))) {
		let _ = child.start_kill();
		match tokio::time::timeout(EXIT_GRACE, child.wait()).await {
			Ok(Ok(_)) => {},
			Ok(Err(error)) => eprintln!("Cannot reap desktop engine: {error}"),
			Err(_) => eprintln!("Desktop engine reap timed out after kill"),
		}
	}
}

async fn supervise(
	app: tauri::AppHandle,
	mut requests: mpsc::Receiver<WriteRequest>,
	mut shutdown: watch::Receiver<bool>,
	stopped: watch::Sender<bool>,
) {
	let first = tokio::select! {
		 biased;
		 _ = shutdown.changed() => None,
		 request = requests.recv() => request,
	};
	let Some(first) = first else {
		let _ = stopped.send(true);
		return;
	};
	let spawned = command().and_then(|mut command| {
		command
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::inherit())
			.kill_on_drop(true)
			.spawn()
			.map_err(|error| format!("Cannot start desktop engine: {error}"))
	});
	let mut child = match spawned {
		Ok(child) => child,
		Err(error) => {
			fatal(&app, &error);
			let _ = first.reply.send(Err(error));
			let _ = stopped.send(true);
			return;
		},
	};
	let Some(mut stdin) = child.stdin.take() else {
		let error = "Engine stdin pipe unavailable";
		fatal(&app, error);
		let _ = first.reply.send(Err(error.into()));
		let _ = child.start_kill();
		let _ = tokio::time::timeout(EXIT_GRACE, child.wait()).await;
		let _ = stopped.send(true);
		return;
	};
	let Some(stdout) = child.stdout.take() else {
		let error = "Engine stdout pipe unavailable";
		fatal(&app, error);
		let _ = first.reply.send(Err(error.into()));
		stop_child(&mut child, &mut stdin).await;
		let _ = stopped.send(true);
		return;
	};
	let terminal = Arc::new(AtomicBool::new(false));
	let mut reader = tauri::async_runtime::spawn(read_frames(stdout, app.clone(), terminal.clone()));
	let result = write_frame(&mut stdin, &first.bytes).await;
	let mut failure = result.as_ref().err().cloned();
	let _ = first.reply.send(result);
	while failure.is_none() && !*shutdown.borrow() {
		tokio::select! {
			 biased;
			 _ = shutdown.changed() => break,
			 result = &mut reader => failure = Some(match result {
				  Ok(FrameReaderEnd::Fatal) => "Engine emitted a fatal frame".into(),
				  Ok(FrameReaderEnd::Failed(error)) => error,
				  Err(error) => format!("Engine stdout reader failed: {error}"),
			 }),
			 status = child.wait() => {
				  failure = Some(match status {
						Ok(status) => format!("Desktop engine exited unexpectedly: {status}"),
						Err(error) => format!("Cannot supervise desktop engine: {error}"),
				  });
			 }
			 request = requests.recv() => {
				  let Some(request) = request else { break; };
				  let result = write_frame(&mut stdin, &request.bytes).await;
				  failure = result.as_ref().err().cloned();
				  let _ = request.reply.send(result);
			 }
		}
	}
	requests.close();
	if let Some(error) = &failure {
		let _ = deliver_engine_frame(&terminal, json!({"type": "fatal", "error": error}), |_| {
			fatal(&app, error);
			Ok(())
		});
	}
	while let Ok(request) = requests.try_recv() {
		let _ = request.reply.send(Err(
			failure
				.clone()
				.unwrap_or_else(|| "Desktop engine is shutting down".into()),
		));
	}
	stop_child(&mut child, &mut stdin).await;
	reader.abort();
	let _ = stopped.send(true);
}

fn encode_engine_request(request: &Value) -> Result<Vec<u8>, String> {
	let object = request.as_object().ok_or("Invalid request envelope")?;
	let id = object
		.get("id")
		.and_then(Value::as_str)
		.ok_or("Request id must be a string")?;
	if id.encode_utf16().count() > 128 {
		return Err("Request id exceeds 128 characters".into());
	}
	if !object.get("params").is_some_and(Value::is_object) {
		return Err("Request params must be an object".into());
	}
	let method = object
		.get("method")
		.and_then(Value::as_str)
		.ok_or("Request method must be a string")?;
	if !matches!(
		method,
		"bootstrap"
			| "remote"
			| "project.open"
			| "session.create"
			| "session.select"
			| "session.rename"
			| "session.delete"
			| "session.star"
			| "session.fork"
			| "session.revision"
			| "session.compact"
			| "session.retry"
			| "session.export"
			| "session.release"
			| "session.continue"
			| "app.focus"
			| "media.upload"
			| "prompt"
			| "abort"
			| "models.list"
			| "model.set"
			| "thinking.set"
			| "settings.get"
			| "settings.set"
			| "auth.setKey"
			| "auth.providers"
			| "auth.keyProviders"
			| "auth.login"
			| "auth.state"
			| "auth.answer"
			| "auth.cancel"
			| "auth.accounts.list"
			| "auth.accounts.remove"
			| "auth.import.discover"
			| "auth.import.apply"
			| "provider.presets.list"
			| "provider.preset.add"
			| "provider.custom.add"
			| "provider.endpoint.get"
			| "provider.endpoint.set"
			| "question.answer"
			| "command.list"
			| "command.run"
			| "composer.complete"
			| "history.get"
			| "message.copyText"
			| "message.body"
			| "activity.get"
			| "activity.detail"
			| "activity.operate"
			| "activity.acknowledge"
			| "preferences.get"
			| "preferences.apply"
			| "gate.present"
			| "gate.presented"
			| "gate.answer"
			| "gate.withdraw"
			| "gate.retired"
			| "operator.execute"
			| "operator.get"
			| "operator.abort"
			| "operator.fold"
			| "btw.open"
			| "btw.get"
			| "btw.submit"
			| "btw.cancel"
			| "btw.close"
			| "mcp.get"
			| "mcp.operate"
			| "session.info"
			| "session.pullRequest"
			| "queue.cancel"
			| "delivery.ack"
			| "diff.get"
			| "tools.list"
			| "tools.set"
			| "tool.detail"
			| "goal.operate"
			| "project.close"
			| "project.reorder"
			| "session.reorder"
			| "shutdown"
	) {
		return Err("Unknown engine method".into());
	}
	if method == "delivery.ack" {
		let delivery_id = object["params"].get("deliveryId").and_then(Value::as_str);
		if !delivery_id.is_some_and(|id| {
			!id.trim().is_empty() && id.encode_utf16().count() <= 128 && !id.contains('\0')
		}) {
			return Err("Invalid deliveryId".into());
		}
	}
	let mut bytes = serde_json::to_vec(request).map_err(|error| error.to_string())?;
	if bytes.len() > MAX_FRAME {
		return Err("Request exceeds 8 MiB".into());
	}
	bytes.push(b'\n');
	Ok(bytes)
}

#[tauri::command]
async fn engine_request(
	window: tauri::WebviewWindow,
	engine: tauri::State<'_, Arc<Engine>>,
	request: Value,
) -> Result<(), String> {
	if window.label() != "main" {
		return Err("Only the main window may use the engine".into());
	}
	if engine.quitting.load(Ordering::Acquire) {
		return Err("Desktop app is quitting".into());
	}
	let bytes = encode_engine_request(&request)?;
	let (reply, response) = oneshot::channel();
	engine
		.requests
		.try_send(WriteRequest { bytes, reply })
		.map_err(|error| match error {
			mpsc::error::TrySendError::Full(_) => {
				"Engine request queue is full; request was not sent".to_string()
			},
			mpsc::error::TrySendError::Closed(_) => {
				"Engine transport is closed; reopen the application to start a new engine".to_string()
			},
		})?;
	response.await.map_err(|_| {
		"Engine transport stopped before confirming the write; request outcome is unknown".to_string()
	})?
}

fn is_unicode_format_control(value: char) -> bool {
	matches!(
		value,
		'\u{00AD}'
			| '\u{0600}'..='\u{0605}'
			| '\u{061C}'
			| '\u{06DD}'
			| '\u{070F}'
			| '\u{0890}'..='\u{0891}'
			| '\u{08E2}'
			| '\u{180E}'
			| '\u{200B}'..='\u{200F}'
			| '\u{202A}'..='\u{202E}'
			| '\u{2060}'..='\u{2064}'
			| '\u{2066}'..='\u{206F}'
			| '\u{FEFF}'
			| '\u{FFF9}'..='\u{FFFB}'
			| '\u{110BD}'
			| '\u{110CD}'
			| '\u{13430}'..='\u{1343F}'
			| '\u{1BCA0}'..='\u{1BCA3}'
			| '\u{1D173}'..='\u{1D17A}'
			| '\u{E0001}'
			| '\u{E0020}'..='\u{E007F}'
	)
}

fn validate_external_url(value: &str) -> Result<tauri::Url, String> {
	if value.len() > 8192
		|| value
			.chars()
			.any(|c| c.is_control() || is_unicode_format_control(c))
	{
		return Err("Invalid external URL".into());
	}
	let url = tauri::Url::parse(value).map_err(|_| "Invalid external URL".to_string())?;
	if url.scheme() != "https"
		|| url.host_str().is_none()
		|| !url.username().is_empty()
		|| url.password().is_some()
	{
		return Err("Only an HTTPS URL without user information can be opened".into());
	}
	Ok(url)
}

#[tauri::command]
async fn open_external_url(
	window: tauri::WebviewWindow,
	app: tauri::AppHandle,
	url: String,
) -> Result<(), String> {
	if window.label() != "main" {
		return Err("Only the main window may open external URLs".into());
	}
	let url = validate_external_url(&url)?;
	app.opener()
		.open_url(url.as_str(), None::<&str>)
		.map_err(|_| "Cannot open the browser".to_string())
}

#[tauri::command]
async fn select_project(
	window: tauri::WebviewWindow,
	app: tauri::AppHandle,
) -> Result<Option<String>, String> {
	if window.label() != "main" {
		return Err("Only the main window may select a project".into());
	}
	let (sender, receiver) = oneshot::channel();
	app.dialog()
		.file()
		.set_title("Open project")
		.pick_folder(move |folder| {
			let result = folder
				.map(|path| {
					path
						.into_path()
						.map_err(|error| error.to_string())
						.and_then(|path| {
							path
								.into_os_string()
								.into_string()
								.map_err(|_| "Project path is not UTF-8".to_string())
						})
				})
				.transpose();
			let _ = sender.send(result);
		});
	receiver
		.await
		.map_err(|_| "Folder dialog closed without a result".to_string())?
}

#[cfg(test)]
mod tests {
	use std::{
		pin::Pin,
		task::{Context, Poll},
	};

	use serde_json::{Value, json};
	use tokio::io::{AsyncRead, AsyncWriteExt, ReadBuf};

	use super::{bundled_command, encode_engine_request, validate_external_url};

	#[test]
	fn update_configuration_requires_nonblank_endpoint_and_key() {
		for endpoint in [None, Some(""), Some(" \t\n")] {
			let error =
				super::parse_desktop_update_configuration(endpoint, Some("public-key")).unwrap_err();
			assert_eq!(error, "App updates unavailable: release update endpoint is not configured");
		}
		for key in [None, Some(""), Some(" \t\n")] {
			let error = super::parse_desktop_update_configuration(
				Some("https://updates.example.com/latest.json"),
				key,
			)
			.unwrap_err();
			assert_eq!(
				error,
				"App updates unavailable: release verification public key is not configured"
			);
		}
	}

	#[test]
	fn update_configuration_rejects_unsafe_endpoints() {
		let oversized = format!("https://updates.example.com/{}", "x".repeat(8192));
		for endpoint in [
			"http://updates.example.com/latest.json",
			"https://user@updates.example.com/latest.json",
			"https://user:password@updates.example.com/latest.json",
			"https://updates.example.com/\nlatest.json",
			"https://updates.example.com/\tlatest.json",
			"not-a-url",
			oversized.as_str(),
		] {
			assert_eq!(
				super::parse_desktop_update_configuration(Some(endpoint), Some("public-key"))
					.unwrap_err(),
				"App updates unavailable: release update endpoint must be HTTPS without credentials",
				"accepted {endpoint}",
			);
		}
	}

	#[test]
	fn update_configuration_preserves_https_endpoint_and_public_key() {
		let endpoint = "https://updates.example.com/releases/latest.json?channel=stable";
		let (url, key) =
			super::parse_desktop_update_configuration(Some(endpoint), Some("release-public-key"))
				.unwrap();
		assert_eq!(url.as_str(), endpoint);
		assert_eq!(key, "release-public-key");
	}

	#[test]
	fn unavailable_update_status_serializes_versions_and_reason_without_candidate() {
		let reason = super::parse_desktop_update_configuration(None, None).unwrap_err();
		let status = super::DesktopUpdateStatus {
			current_version:     "0.19.0".into(),
			bundled_gjc_version: "0.19.3",
			available:           false,
			version:             None,
			reason:              Some(reason),
		};
		assert_eq!(
			serde_json::to_value(status).unwrap(),
			json!({
				"currentVersion": "0.19.0",
				"bundledGjcVersion": "0.19.3",
				"available": false,
				"reason": "App updates unavailable: release update endpoint is not configured",
			})
		);
	}

	#[test]
	fn update_install_requires_candidate_and_restart_after_install() {
		assert_eq!(
			super::validate_desktop_update_install(false, None).unwrap_err(),
			"Check for an available app update before installing"
		);
		for age in [None, Some(std::time::Duration::ZERO), Some(super::UPDATE_CHECK_MAX_AGE)] {
			assert_eq!(
				super::validate_desktop_update_install(true, age).unwrap_err(),
				"An app update is already installed; restart the app"
			);
		}
	}

	#[test]
	fn update_install_enforces_cache_age_boundary() {
		for age in [std::time::Duration::ZERO, super::UPDATE_CHECK_MAX_AGE] {
			assert_eq!(super::validate_desktop_update_install(false, Some(age)), Ok(()));
		}
		assert_eq!(
			super::validate_desktop_update_install(
				false,
				Some(super::UPDATE_CHECK_MAX_AGE + std::time::Duration::from_nanos(1))
			)
			.unwrap_err(),
			"App update check expired; check again before installing"
		);
	}

	#[test]
	fn bundled_host_prefers_app_local_cli_without_losing_system_tools() {
		let directory = std::path::Path::new("/Applications/Gajae Code.app/Contents/MacOS");
		let inherited = std::ffi::OsStr::new("/usr/bin:/bin:/some/older/gjc/bin");
		let command = bundled_command(directory, Some(inherited)).unwrap();
		let command = command.as_std();
		assert_eq!(command.get_program(), directory.join("gjc-desktop-host"));
		let path = command
			.get_envs()
			.find(|(key, _)| *key == "PATH")
			.and_then(|(_, value)| value)
			.unwrap();
		assert_eq!(std::env::split_paths(path).collect::<Vec<_>>(), vec![
			directory.to_path_buf(),
			"/usr/bin".into(),
			"/bin".into(),
			"/some/older/gjc/bin".into()
		]);
	}

	#[test]
	fn bundled_host_can_supply_cli_when_finder_provides_no_path() {
		let directory = std::path::Path::new("/Applications/Gajae Code.app/Contents/MacOS");
		let command = bundled_command(directory, None).unwrap();
		let path = command
			.as_std()
			.get_envs()
			.find(|(key, _)| *key == "PATH")
			.and_then(|(_, value)| value)
			.unwrap();
		assert_eq!(std::env::split_paths(path).collect::<Vec<_>>(), vec![
			directory.to_path_buf(),
			"/usr/bin".into(),
			"/bin".into(),
			"/usr/sbin".into(),
			"/sbin".into()
		]);
	}

	/// Feeds at most `limit` bytes per `poll_read`, the way a pipe hands the
	/// reader an 8 KiB `BufReader` fill at a time.
	struct Chunked {
		data:  Vec<u8>,
		at:    usize,
		limit: usize,
	}

	impl AsyncRead for Chunked {
		fn poll_read(
			mut self: Pin<&mut Self>,
			_cx: &mut Context<'_>,
			buf: &mut ReadBuf<'_>,
		) -> Poll<std::io::Result<()>> {
			let remaining = self.data.len() - self.at;
			if remaining == 0 {
				return Poll::Ready(Ok(()));
			}
			let count = remaining.min(self.limit).min(buf.remaining());
			let start = self.at;
			let end = start + count;
			buf.put_slice(&self.data[start..end]);
			self.at = end;
			Poll::Ready(Ok(()))
		}
	}

	/// Fixture streams end with EOF, which the production reader reports as a
	/// closed pipe; tests treat that terminator as a clean end.
	async fn frames(input: &[u8], limit: usize) -> (String, Vec<Value>) {
		let mut delivered = Vec::new();
		let end = super::read_frames_from(Chunked { data: input.to_vec(), at: 0, limit }, |value| {
			delivered.push(value);
			Ok(())
		})
		.await;
		let super::FrameReaderEnd::Failed(error) = end else {
			panic!("nonfatal fixture unexpectedly emitted a fatal frame");
		};
		let error = if error == "Engine stdout closed unexpectedly" {
			String::new()
		} else {
			error
		};
		(error, delivered)
	}

	#[test]
	fn admits_every_advertised_host_method_through_the_native_encoder() {
		let protocol = include_str!("../../../desktop-host/src/protocol.ts");
		let methods = protocol
			.split_once("export const DESKTOP_METHODS = [")
			.expect("host protocol must declare its method catalog")
			.1
			.split_once("] as const;")
			.expect("host method catalog must have a closing declaration")
			.0;
		let mut count = 0;
		for line in methods
			.lines()
			.map(str::trim)
			.filter(|line| !line.is_empty())
		{
			let method: String = serde_json::from_str(line.trim_end_matches(',')).unwrap();
			let request = json!({"id": "native-contract", "method": method,
				"params": {"sessionId": "native-owner", "deliveryId": "delivery", "text": "/usage", "offset": 0, "limit": 500}});
			let bytes = encode_engine_request(&request).unwrap_or_else(|error| {
				panic!("Advertised method {} was rejected: {error}", request["method"])
			});
			assert_eq!(bytes.last(), Some(&b'\n'));
			assert_eq!(serde_json::from_slice::<Value>(&bytes[..bytes.len() - 1]).unwrap(), request);
			count += 1;
		}
		assert!(count > 0, "method catalog must not be empty");
	}

	#[test]
	fn refuses_unknown_methods_and_invalid_request_envelopes() {
		assert!(
			encode_engine_request(&json!({
				"id": "𠮷".repeat(64), "method": "command.run", "params": {"text": "/usage"}
			}))
			.is_ok()
		);
		for (request, expected) in [
			(
				json!({"id": "native-contract", "method": "untrusted.execute", "params": {}}),
				"Unknown engine method",
			),
			(
				json!({"id": "native-contract", "method": "prompt", "params": []}),
				"Request params must be an object",
			),
			(json!({"id": 1, "method": "prompt", "params": {}}), "Request id must be a string"),
			(
				json!({"id": "𠮷".repeat(65), "method": "prompt", "params": {}}),
				"Request id exceeds 128 characters",
			),
			(
				json!({"id": "native-contract", "method": "prompt", "params": {"text": "x".repeat(super::MAX_FRAME)}}),
				"Request exceeds 8 MiB",
			),
			(json!([]), "Invalid request envelope"),
		] {
			assert_eq!(encode_engine_request(&request).err().as_deref(), Some(expected));
		}
	}

	#[test]
	fn admits_workspace_layout_methods() {
		// The renderer's workspace menu and drag reorder depend on these three methods;
		// a method missing from this admission list fails in the shipping app even
		// though the host supports it.
		for (method, params) in [
			("project.close", json!({"projectId": "11111111-1111-4111-8111-111111111111"})),
			("project.reorder", json!({"ids": ["11111111-1111-4111-8111-111111111111"]})),
			(
				"session.reorder",
				json!({"projectId": "11111111-1111-4111-8111-111111111111", "ids": []}),
			),
		] {
			let request = json!({"id": "layout", "method": method, "params": params});
			let bytes = encode_engine_request(&request).expect(method);
			assert_eq!(serde_json::from_slice::<Value>(&bytes[..bytes.len() - 1]).unwrap(), request);
		}
	}

	#[test]
	fn encodes_delivery_ack_and_rejects_invalid_delivery_ids() {
		let request =
			json!({"id": "ack", "method": "delivery.ack", "params": {"deliveryId": "delivery-1"}});
		let bytes = encode_engine_request(&request).unwrap();
		assert_eq!(bytes.last(), Some(&b'\n'));
		assert_eq!(serde_json::from_slice::<Value>(&bytes[..bytes.len() - 1]).unwrap(), request);
		assert!(
			encode_engine_request(
				&json!({"id": "ack", "method": "delivery.ack", "params": {"deliveryId": "𠮷".repeat(64)}})
			)
			.is_ok()
		);
		for params in [
			json!({}),
			json!({"deliveryId": null}),
			json!({"deliveryId": 1}),
			json!({"deliveryId": "  "}),
			json!({"deliveryId": "bad\0id"}),
			json!({"deliveryId": "𠮷".repeat(65)}),
		] {
			assert_eq!(
				encode_engine_request(
					&json!({"id": "ack", "method": "delivery.ack", "params": params})
				)
				.err()
				.as_deref(),
				Some("Invalid deliveryId")
			);
		}
	}

	#[tokio::test]
	async fn delivers_receipts_and_continues_processing_following_frames() {
		let mut expected = vec![json!({"type": "snapshot", "snapshot": {
			"deliveries": [{"id": "delivery", "sessionId": "owner", "disposition": "unknown"}],
			"sessions": [{"id": "owner", "errorOwner": "delivery"}]
		}})];
		for disposition in [
			"pending",
			"accepted",
			"queued",
			"completed",
			"failed",
			"removed",
			"cancelled",
			"refused",
			"unknown",
		] {
			expected.push(json!({"type": "delivery", "receipt": {"id": "delivery", "sessionId": "owner", "disposition": disposition, "sdkSubmissionId": "sdk-id", "error": "detail"}}));
		}
		expected.push(json!({"type": "delivery", "receipt": {"id": "minimal", "sessionId": "owner", "disposition": "pending"}}));
		for disposition in ["refused", "failed", "unknown"] {
			expected.push(json!({"type": "response", "id": "delivery", "ok": false, "error": "failed", "deliveryDisposition": disposition}));
		}
		expected.push(json!({"type": "response", "id": "other", "ok": false, "error": "failed"}));
		let mut input = Vec::new();
		for frame in &expected {
			input.extend(serde_json::to_vec(frame).unwrap());
			input.push(b'\n');
		}
		for limit in [1, 7, 8192] {
			let (error, delivered) = frames(&input, limit).await;
			assert!(error.is_empty(), "limit {limit}: {error}");
			assert_eq!(delivered, expected, "limit {limit}");
		}
	}

	#[tokio::test]
	async fn rejects_malformed_response_delivery_dispositions() {
		for frame in [
			json!({"type": "response", "id": "delivery", "ok": false, "error": "failed", "deliveryDisposition": null}),
			json!({"type": "response", "id": "delivery", "ok": false, "error": "failed", "deliveryDisposition": 1}),
			json!({"type": "response", "id": "delivery", "ok": false, "error": "failed", "deliveryDisposition": "pending"}),
			json!({"type": "response", "id": "delivery", "ok": true, "result": null, "deliveryDisposition": "failed"}),
			json!({"type": "response", "id": "delivery", "error": "failed", "deliveryDisposition": "unknown"}),
		] {
			let mut input = serde_json::to_vec(&frame).unwrap();
			input.push(b'\n');
			let (error, delivered) = frames(&input, 7).await;
			assert_eq!(error, "Engine emitted an invalid frame envelope");
			assert!(delivered.is_empty());
		}
	}

	#[tokio::test]
	async fn rejects_malformed_delivery_receipts() {
		for receipt in [
			json!(null),
			json!([]),
			json!({}),
			json!({"id": 1, "sessionId": "owner", "disposition": "pending"}),
			json!({"id": "delivery", "sessionId": null, "disposition": "pending"}),
			json!({"id": "delivery", "sessionId": "owner", "disposition": "invalid"}),
			json!({"id": "delivery", "sessionId": "owner", "disposition": "pending", "sdkSubmissionId": null}),
			json!({"id": "delivery", "sessionId": "owner", "disposition": "pending", "error": false}),
		] {
			let mut input =
				serde_json::to_vec(&json!({"type": "delivery", "receipt": receipt})).unwrap();
			input.push(b'\n');
			let (error, delivered) = frames(&input, 7).await;
			assert_eq!(error, "Engine emitted an invalid frame envelope");
			assert!(delivered.is_empty());
		}
		let (error, delivered) = frames(b"{\"type\":\"delivery\"}\n", 7).await;
		assert_eq!(error, "Engine emitted an invalid frame envelope");
		assert!(delivered.is_empty());
	}

	#[tokio::test]
	async fn rejects_malformed_task_completion_before_delivery() {
		for frame in [
			json!({"type": "task-completed"}),
			json!({"type": "task-completed", "id": "", "sessionId": "owner"}),
			json!({"type": "task-completed", "id": "   ", "sessionId": "owner"}),
			json!({"type": "task-completed", "id": "bad\nrun", "sessionId": "owner"}),
			json!({"type": "task-completed", "id": "run", "sessionId": null}),
			json!({"type": "task-completed", "id": "run", "sessionId": "bad\0owner"}),
			json!({"type": "task-completed", "id": "x".repeat(2049), "sessionId": "owner"}),
			json!({"type": "task-completed", "id": "run", "sessionId": "x".repeat(129)}),
			json!({"type": "task-completed", "id": "run", "sessionId": "owner", "body": "untrusted"}),
		] {
			let mut input = serde_json::to_vec(&frame).unwrap();
			input.push(b'\n');
			let (error, delivered) = frames(&input, 3).await;
			assert_eq!(error, "Engine emitted an invalid frame envelope");
			assert!(delivered.is_empty(), "accepted {frame}");
		}
	}

	#[test]
	fn notifications_deduplicate_actual_runs_but_allow_distinct_runs_and_sessions() {
		let mut notifications = super::TaskNotifications::default();
		let mut sent = Vec::new();
		for (id, session) in
			[("run-1", "a"), ("run-1", "a"), ("run-2", "a"), ("run-3", "b"), ("run-2", "a")]
		{
			notifications.deliver(
				&json!({"type": "task-completed", "id": id, "sessionId": session}),
				|| {
					sent.push((id, session));
					Ok(())
				},
			);
		}
		assert_eq!(sent, [("run-1", "a"), ("run-2", "a"), ("run-3", "b")]);
	}

	#[test]
	fn remote_notifications_are_scoped_to_the_target_and_ignore_untrusted_bodies() {
		let mut notifications = super::TaskNotifications::default();
		let mut sent = 0;
		let run = json!({"type":"task-completed", "id":"same", "sessionId":"session"});
		let mut invalid = run.clone();
		invalid["body"] = json!("untrusted");
		for frame in [
			run.clone(),
			json!({"type":"remote-frame", "target":"one", "generation":"a", "frame":run}),
			json!({"type":"remote-frame", "target":"one", "generation":"b", "frame":run}),
			json!({"type":"remote-frame", "target":"two", "generation":"a", "frame":run}),
			json!({"type":"remote-frame", "target":"three", "generation":"a", "frame":invalid}),
		] {
			notifications.deliver(&frame, || { sent += 1; Ok(()) });
		}
		assert_eq!(sent, 3);
	}

	#[test]
	fn historical_state_and_delivery_admission_never_trigger_notifications() {
		let mut notifications = super::TaskNotifications::default();
		let mut sent = 0;
		for frame in [
			json!({"type": "snapshot", "snapshot": {"sessions": [{"id": "a", "status": "done"}], "deliveries": [{"id": "history", "sessionId": "a", "disposition": "completed"}]}}),
			json!({"type": "session", "session": {"id": "a", "status": "done"}}),
			json!({"type": "delivery", "receipt": {"id": "a", "sessionId": "a", "disposition": "accepted"}}),
			json!({"type": "delivery", "receipt": {"id": "b", "sessionId": "a", "disposition": "completed"}}),
			json!({"type": "response", "id": "command", "ok": true, "result": {"consumed": true}}),
		] {
			notifications.deliver(&frame, || {
				sent += 1;
				Ok(())
			});
		}
		assert_eq!(sent, 0);
		notifications.deliver(
			&json!({"type": "task-completed", "id": "actual-run", "sessionId": "a"}),
			|| {
				sent += 1;
				Ok(())
			},
		);
		assert_eq!(sent, 1);
	}

	#[tokio::test]
	async fn notification_failure_does_not_break_following_engine_frames_or_retry() {
		let expected = vec![
			json!({"type": "task-completed", "id": "run-1", "sessionId": "a"}),
			json!({"type": "response", "id": "send", "ok": true, "result": null}),
			json!({"type": "task-completed", "id": "run-1", "sessionId": "a"}),
			json!({"type": "session", "session": {"id": "a", "status": "done"}}),
			json!({"type": "task-completed", "id": "run-2", "sessionId": "a"}),
		];
		let mut bytes = Vec::new();
		for frame in &expected {
			bytes.extend(serde_json::to_vec(frame).unwrap());
			bytes.push(b'\n');
		}
		let mut notifications = super::TaskNotifications::default();
		let mut attempts = 0;
		let mut delivered = Vec::new();
		let error = super::read_frames_from(Chunked { data: bytes, at: 0, limit: 7 }, |frame| {
			notifications.deliver(&frame, || {
				attempts += 1;
				Err("OS notifications unavailable".into())
			});
			delivered.push(frame);
			Ok(())
		})
		.await;
		assert!(
			matches!(error, super::FrameReaderEnd::Failed(error) if error == "Engine stdout closed unexpectedly")
		);
		assert_eq!(attempts, 2);
		assert_eq!(delivered, expected);
	}

	#[tokio::test]
	async fn preserves_activity_gate_and_operator_frames_in_native_order() {
		let expected = vec![
			json!({"type": "activity", "update": {"sessionId": "owner", "revision": 2,
				"activity": {"available": false, "reason": "unavailable"}}}),
			json!({"type": "gate", "sessionId": "owner", "event": {"type": "presented",
				"presentation": {"id": "surface", "gate": {"kind": "approval"}}}}),
			json!({"type": "gate", "sessionId": "owner", "event": {"type": "retire",
				"presentationId": "surface", "nonce": "exact-retirement"}}),
			json!({"type": "operator", "sessionId": "owner", "event": {"type": "operator.updated",
				"operation": {"operationId": "operation", "status": "running", "output": "확인"}}}),
			json!({"type": "btw", "sessionId": "owner", "sessionGeneration": 1, "event": {"type": "updated"}}),
		];
		let mut input = Vec::new();
		for frame in &expected {
			input.extend(serde_json::to_vec(frame).unwrap());
			input.push(b'\n');
		}
		for limit in [1, 7, 64, input.len()] {
			let (error, delivered) = frames(&input, limit).await;
			assert!(error.is_empty(), "limit {limit}: {error}");
			assert_eq!(delivered, expected, "limit {limit}");
		}
		let (error, delivered) = frames(b"{\"type\":\"untrusted.control\"}\n", 1).await;
		assert_eq!(error, "Engine emitted an invalid frame envelope");
		assert!(delivered.is_empty());
	}

	#[tokio::test]
	async fn delivers_a_frame_larger_than_a_pipe_buffer() {
		let payload = "x".repeat(400_000);
		let frame = json!({"type": "snapshot", "snapshot": {"blob": payload}});
		let mut input = serde_json::to_vec(&frame).unwrap();
		let expected = input.len();
		input.push(b'\n');
		for limit in [1024, 8192, 65_536, expected] {
			let (error, delivered) = frames(&input, limit).await;
			assert!(error.is_empty(), "limit {limit}: {error}");
			assert_eq!(delivered.len(), 1, "limit {limit}");
			assert_eq!(delivered[0], frame, "limit {limit}");
		}
	}

	#[tokio::test]
	async fn keeps_frame_order_and_boundaries() {
		let first = json!({"type": "snapshot", "snapshot": {"blob": "y".repeat(200_000)}});
		let second = json!({"type": "response", "id": "1", "ok": true, "result": null});
		// An ordinary request failure is not a terminal host failure.
		let third = json!({"type": "response", "id": "2", "ok": false, "error": "boom"});
		let mut input = Vec::new();
		for frame in [&first, &second, &third] {
			input.extend(serde_json::to_vec(frame).unwrap());
			input.push(b'\n');
		}
		let (error, delivered) = frames(&input, 8192).await;
		assert!(error.is_empty(), "{error}");
		assert_eq!(delivered, vec![first, second, third]);
	}

	#[tokio::test]
	async fn fatal_is_delivered_once_and_rejects_following_frames() {
		let fatal = json!({"type": "fatal", "error": "Response exceeds frame limit"});
		let following = json!({"type": "response", "id": "too-late", "ok": true, "result": null});
		let input = format!("{fatal}\n{following}\n").into_bytes();
		for limit in [1, 7, input.len()] {
			let mut delivered = Vec::new();
			let end =
				super::read_frames_from(Chunked { data: input.clone(), at: 0, limit }, |frame| {
					delivered.push(frame);
					Ok(())
				})
				.await;
			assert!(matches!(end, super::FrameReaderEnd::Fatal), "limit {limit}");
			assert_eq!(delivered, vec![fatal.clone()], "limit {limit}");
		}

		// Do not depend on EOF: the host can remain alive with its pipe open.
		let (mut writer, reader) = tokio::io::duplex(4096);
		writer.write_all(&input).await.unwrap();
		let mut delivered = Vec::new();
		let end = tokio::time::timeout(
			std::time::Duration::from_secs(1),
			super::read_frames_from(reader, |frame| {
				delivered.push(frame);
				Ok(())
			}),
		)
		.await
		.expect("fatal must end the reader without waiting for pipe closure");
		assert!(matches!(end, super::FrameReaderEnd::Fatal));
		assert_eq!(delivered, vec![fatal]);
		drop(writer);
	}

	#[test]
	fn concurrent_write_failure_cannot_republish_an_in_flight_reader_fatal() {
		use std::sync::{
			Arc,
			atomic::{AtomicUsize, Ordering},
			mpsc,
		};

		for delivery_fails in [false, true] {
			let terminal = Arc::new(super::AtomicBool::new(false));
			let attempts = Arc::new(AtomicUsize::new(0));
			let (publishing, published) = mpsc::channel();
			let (release, released) = mpsc::channel();
			let reader = {
				let terminal = terminal.clone();
				let attempts = attempts.clone();
				std::thread::spawn(move || {
					tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(
						super::read_frames_from(
							Chunked { data: b"{\"type\":\"fatal\",\"error\":\"host failed\"}\n{\"type\":\"response\",\"id\":\"late\",\"ok\":true}\n".to_vec(), at: 0, limit: 7 },
							|frame| super::deliver_engine_frame(&terminal, frame, |_| {
								attempts.fetch_add(1, Ordering::AcqRel);
								publishing.send(()).unwrap();
								released.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
								if delivery_fails { Err("renderer unavailable".into()) } else { Ok(()) }
							}),
						),
					)
				})
			};
			// The reader has claimed publication but has not returned its outcome.
			// A failed initial/request write must not need to observe the reader task.
			published
				.recv_timeout(std::time::Duration::from_secs(5))
				.unwrap();
			let fallback = super::deliver_engine_frame(
				&terminal,
				json!({"type": "fatal", "error": "Engine stdin failed"}),
				|_| {
					attempts.fetch_add(1, Ordering::AcqRel);
					Ok(())
				},
			);
			release.send(()).unwrap();
			let end = reader.join().unwrap();
			assert_eq!(fallback, Ok(()));
			assert_eq!(attempts.load(Ordering::Acquire), 1);
			if delivery_fails {
				assert!(
					matches!(end, super::FrameReaderEnd::Failed(error) if error == "Cannot deliver engine frame: renderer unavailable")
				);
			} else {
				assert!(matches!(end, super::FrameReaderEnd::Fatal));
			}
			// Publication ownership applies only to fatal, never ordinary errors.
			let response =
				json!({"type": "response", "id": "ordinary", "ok": false, "error": "refused"});
			let mut delivered = Vec::new();
			super::deliver_engine_frame(&terminal, response.clone(), |frame| {
				delivered.push(frame);
				Ok(())
			})
			.unwrap();
			assert_eq!(delivered, vec![response]);
		}
	}

	#[tokio::test]
	async fn rejects_malformed_fatal_without_delivering_it() {
		for input in [b"{\"type\":\"fatal\"}\n".as_slice(), b"{\"type\":\"fatal\",\"error\":null}\n"]
		{
			let (error, delivered) = frames(input, 1).await;
			assert_eq!(error, "Engine emitted an invalid frame envelope");
			assert!(delivered.is_empty());
		}
	}

	#[tokio::test]
	async fn failed_fatal_delivery_remains_a_transport_failure() {
		let end = super::read_frames_from(
			Chunked {
				data:  b"{\"type\":\"fatal\",\"error\":\"boom\"}\n".to_vec(),
				at:    0,
				limit: 7,
			},
			|_| Err("renderer unavailable".into()),
		)
		.await;
		assert!(
			matches!(end, super::FrameReaderEnd::Failed(error) if error == "Cannot deliver engine frame: renderer unavailable")
		);
	}

	#[tokio::test]
	async fn rejects_truncated_json_and_unknown_envelopes() {
		let (error, delivered) =
			frames(b"{\"type\":\"snapshot\",\"snapshot\":{\"blob\"\n", 8192).await;
		assert!(error.starts_with("Engine emitted invalid JSON"), "{error}");
		assert!(delivered.is_empty());
		let (error, _) = frames(b"{\"type\":\"unexpected\"}\n", 8192).await;
		assert_eq!(error, "Engine emitted an invalid frame envelope");
	}

	#[tokio::test]
	async fn rejects_a_frame_over_the_limit() {
		let mut input = b"{\"type\":\"fatal\",\"error\":\"".to_vec();
		input.extend(std::iter::repeat_n(b'z', super::MAX_FRAME + 1));
		input.extend(b"\"}");
		let (error, delivered) = frames(&input, 65_536).await;
		assert_eq!(error, "Engine frame exceeds 8 MiB");
		assert!(delivered.is_empty());
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn shutdown_delivers_protocol_frame_and_reaps_child() {
		let mut child = super::Command::new("/bin/sh")
			.arg("-c")
			.arg(
				r#"IFS= read -r line; case "$line" in *'"method":"shutdown"'*) exit 0;; *) exit 9;; esac"#,
			)
			.stdin(super::Stdio::piped())
			.stdout(super::Stdio::null())
			.stderr(super::Stdio::null())
			.kill_on_drop(true)
			.spawn()
			.unwrap();
		let mut stdin = child.stdin.take().unwrap();
		super::stop_child(&mut child, &mut stdin).await;
		assert_eq!(child.try_wait().unwrap().unwrap().code(), Some(0));
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn shutdown_kills_and_reaps_unresponsive_child() {
		let mut child = super::Command::new("/bin/sleep")
			.arg("60")
			.stdin(super::Stdio::piped())
			.stdout(super::Stdio::null())
			.stderr(super::Stdio::null())
			.kill_on_drop(true)
			.spawn()
			.unwrap();
		let mut stdin = child.stdin.take().unwrap();
		super::stop_child(&mut child, &mut stdin).await;
		assert!(!child.try_wait().unwrap().unwrap().success());
	}

	#[test]
	fn permits_https_provider_authorization_parameters() {
		let url = validate_external_url("https://auth.example.com/authorize?state=opaque&redirect_uri=http%3A%2F%2Flocalhost%3A1455").unwrap();
		assert_eq!(url.scheme(), "https");
		assert_eq!(url.host_str(), Some("auth.example.com"));
		assert!(url.query().unwrap().contains("state=opaque"));
	}

	#[test]
	fn rejects_non_web_schemes_credentials_and_controls() {
		for value in [
			"http://example.com",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"data:text/html,test",
			"https://user:secret@example.com/",
			"https://example.com/\nnext",
			"https://example.com/\u{200e}token",
			"https://example.com/\u{202e}token",
			"https://example.com/\u{200d}token",
			"not-a-url",
		] {
			assert!(validate_external_url(value).is_err(), "accepted {value}");
		}
		assert!(validate_external_url(&format!("https://example.com/{}", "x".repeat(8192))).is_err());
	}
}

fn main() {
	let mut context = tauri::generate_context!();
	// The plugin requires a pubkey config field even when updates are disabled.
	// An absent key remains unusable: both commands enforce configuration first.
	// Never inherit insecure TLS flags or unsigned-version policy from JSON config.
	context.config_mut().plugins.0.insert(
		"updater".into(),
		json!({
			"pubkey": option_env!("GJC_DESKTOP_UPDATE_PUBLIC_KEY").unwrap_or_default(),
			"requireSignedVersion": true,
		}),
	);
	let app = tauri::Builder::default()
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_notification::init())
		.plugin(tauri_plugin_opener::init())
		.plugin(tauri_plugin_updater::Builder::new().build())
		.manage(tokio::sync::Mutex::new(DesktopUpdates::default()))
		.invoke_handler(tauri::generate_handler![
			engine_request,
			select_project,
			open_external_url,
			desktop_update_check,
			desktop_update_install
		])
		.setup(|app| {
			let (requests, receiver) = mpsc::channel(8);
			let (shutdown, shutdown_receiver) = watch::channel(false);
			let (stopped_sender, stopped) = watch::channel(false);
			app.manage(Arc::new(Engine {
				requests,
				shutdown,
				stopped,
				quitting: AtomicBool::new(false),
				cleaned: AtomicBool::new(false),
			}));
			tauri::async_runtime::spawn(supervise(
				app.handle().clone(),
				receiver,
				shutdown_receiver,
				stopped_sender,
			));
			Ok(())
		})
		.on_window_event(|window, event| {
			if window.label() == "main" {
				if let tauri::WindowEvent::CloseRequested { api, .. } = event {
					api.prevent_close();
					let _ = window.hide();
				}
			}
		})
		.build(context)
		.expect("Cannot initialize Gajae Code desktop");
	app.run(|app, event| match event {
		tauri::RunEvent::ExitRequested { api, .. } => {
			let engine = app.state::<Arc<Engine>>().inner().clone();
			if engine.cleaned.load(Ordering::Acquire) {
				return;
			}
			api.prevent_exit();
			if engine.quitting.swap(true, Ordering::AcqRel) {
				return;
			}
			let app = app.clone();
			tauri::async_runtime::spawn(async move {
				let _ = engine.shutdown.send(true);
				let mut stopped = engine.stopped.clone();
				while !*stopped.borrow_and_update() {
					if stopped.changed().await.is_err() {
						break;
					}
				}
				engine.cleaned.store(true, Ordering::Release);
				app.exit(0);
			});
		},
		#[cfg(target_os = "macos")]
		tauri::RunEvent::Reopen { .. } => {
			if let Some(window) = app.get_webview_window("main") {
				let _ = window.show();
				let _ = window.set_focus();
			}
		},
		_ => {},
	});
}
