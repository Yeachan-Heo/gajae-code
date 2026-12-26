//! Native resident-cache blob persistence and symlink-safe tree removal.
//!
//! Collapses multi-syscall JavaScript sequences (`openSync` + `fstatSync` +
//! `fchmodSync` + `writeFileSync` + `fstatSync` + `closeSync`, and recursive
//! `lstatSync` + `readdirSync` + `unlinkSync` + `rmdirSync`) into single N-API
//! calls while preserving the exact owner-only, `O_NOFOLLOW`, and SHA-256
//! content-verification invariants of `blob-store.ts`.

use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;

/// Result of [`put_resident_cache_blob`].
#[napi(object)]
pub struct NativePutResidentBlobResult {
	pub ok:      bool,
	pub hash:    Option<String>,
	pub code:    Option<String>,
	pub os_code: Option<String>,
	pub message: Option<String>,
}

/// Result of [`remove_tree_no_follow`].
#[napi(object)]
pub struct NativeRemoveTreeResult {
	pub ok:      bool,
	pub code:    Option<String>,
	pub message: Option<String>,
}

/// Result of [`sweep_resident_cache_root`].
#[napi(object)]
pub struct NativeSweepResidentCacheResult {
	pub ok:       bool,
	pub examined: u32,
	pub reaped:   u32,
	pub code:     Option<String>,
	pub message:  Option<String>,
}

impl NativePutResidentBlobResult {
	const fn success(hash: String) -> Self {
		Self { ok: true, hash: Some(hash), code: None, os_code: None, message: None }
	}

	fn failure(code: &str, os_code: Option<&str>, message: Option<String>) -> Self {
		Self {
			ok: false,
			hash: None,
			code: Some(code.to_owned()),
			os_code: os_code.map(str::to_owned),
			message,
		}
	}
}

impl NativeRemoveTreeResult {
	const fn success() -> Self {
		Self { ok: true, code: None, message: None }
	}

	fn failure(code: &str, message: Option<String>) -> Self {
		Self { ok: false, code: Some(code.to_owned()), message }
	}
}

/// Write a content-addressed resident-cache blob under `dir` with owner-only
/// `0600` permissions and `O_NOFOLLOW`, or verify an existing `EEXIST` blob in
/// place without copying bytes back into JavaScript.
#[napi]
pub fn put_resident_cache_blob(
	dir: String,
	data: Uint8Array,
	expected_uid: u32,
) -> NativePutResidentBlobResult {
	if dir.is_empty() || dir.contains('\0') {
		return NativePutResidentBlobResult::failure("blob_create_failed", None, None);
	}
	#[cfg(unix)]
	{
		unix::put_resident_cache_blob(&dir, data.as_ref(), expected_uid)
	}
	#[cfg(not(unix))]
	{
		let _ = (data, expected_uid);
		NativePutResidentBlobResult::failure("unsupported_platform", None, None)
	}
}

/// Recursively remove a directory tree or single entry without following
/// symlinks, using descriptor-relative `openat`/`unlinkat` on Unix.
#[napi]
pub fn remove_tree_no_follow(pathname: String) -> NativeRemoveTreeResult {
	if pathname.is_empty() || pathname.contains('\0') {
		return NativeRemoveTreeResult::failure("invalid_path", None);
	}
	#[cfg(unix)]
	{
		unix::remove_tree_no_follow(&pathname)
	}
	#[cfg(not(unix))]
	{
		NativeRemoveTreeResult::failure("unsupported_platform", None)
	}
}

/// Best-effort native sweep of abandoned resident-cache instance directories
/// under a verified owner-only root.
#[napi]
pub fn sweep_resident_cache_root(
	root: String,
	expected_uid: u32,
	owned_names: Vec<String>,
	max_directories: u32,
	max_duration_ms: u32,
) -> NativeSweepResidentCacheResult {
	if root.is_empty() || root.contains('\0') {
		return NativeSweepResidentCacheResult {
			ok:       false,
			examined: 0,
			reaped:   0,
			code:     Some("invalid_path".to_owned()),
			message:  None,
		};
	}
	#[cfg(any(target_os = "macos", target_os = "linux"))]
	{
		unix::sweep_resident_cache_root(
			&root,
			expected_uid,
			&owned_names,
			max_directories,
			max_duration_ms,
		)
	}
	#[cfg(not(any(target_os = "macos", target_os = "linux")))]
	{
		let _ = (expected_uid, owned_names, max_directories, max_duration_ms);
		NativeSweepResidentCacheResult {
			ok:       false,
			examined: 0,
			reaped:   0,
			code:     Some("unsupported_platform".to_owned()),
			message:  None,
		}
	}
}

#[cfg(unix)]
mod unix {
	use std::{
		collections::{HashMap, HashSet},
		ffi::{CStr, CString},
		fs::File,
		io::{self, Read, Write},
		mem::MaybeUninit,
		os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
		path::Path,
		sync::atomic::{AtomicU64, Ordering},
		time::{Duration, Instant, SystemTime, UNIX_EPOCH},
	};

	use sha2::{Digest, Sha256};

	use super::{
		NativePutResidentBlobResult, NativeRemoveTreeResult, NativeSweepResidentCacheResult,
	};

	const BLOB_FILE_MODE: libc::mode_t = 0o600;
	const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

	fn encode_sha256_hex(digest: &[u8]) -> String {
		let mut buf = [0u8; 64];
		for (idx, &byte) in digest.iter().enumerate() {
			buf[idx * 2] = HEX_LOWER[(byte >> 4) as usize];
			buf[idx * 2 + 1] = HEX_LOWER[(byte & 0x0f) as usize];
		}
		// SAFETY: `HEX_LOWER` contains only ASCII bytes.
		unsafe { String::from_utf8_unchecked(buf.to_vec()) }
	}

	#[allow(clippy::unnecessary_cast, reason = "libc mode_t width differs across Unix targets")]
	const fn is_regular_owner_only(stat: &libc::stat, expected_uid: u32) -> bool {
		(stat.st_mode & libc::S_IFMT) == libc::S_IFREG
			&& stat.st_uid == expected_uid
			&& (stat.st_mode & 0o077) == 0
	}

	const fn is_trusted_blob_stat(stat: &libc::stat, expected_uid: u32, byte_len: usize) -> bool {
		is_regular_owner_only(stat, expected_uid)
			&& stat.st_size >= 0
			&& (stat.st_size as u64) == (byte_len as u64)
	}

	const fn same_fs_identity(left: &libc::stat, right: &libc::stat) -> bool {
		left.st_dev == right.st_dev && left.st_ino == right.st_ino
	}

	fn fstat_fd(fd: RawFd) -> io::Result<libc::stat> {
		let mut stat = MaybeUninit::<libc::stat>::uninit();
		// SAFETY: `stat` points to valid writable storage for `libc::stat`.
		let rc = unsafe { libc::fstat(fd, stat.as_mut_ptr()) };
		if rc != 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: `libc::fstat` succeeded and initialized `stat`.
		Ok(unsafe { stat.assume_init() })
	}

	fn lstat_path(c_path: &CStr) -> io::Result<libc::stat> {
		let mut stat = MaybeUninit::<libc::stat>::uninit();
		// SAFETY: `c_path` is NUL-terminated and `stat` is valid writable storage.
		let rc = unsafe { libc::lstat(c_path.as_ptr(), stat.as_mut_ptr()) };
		if rc != 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: `libc::lstat` succeeded and initialized `stat`.
		Ok(unsafe { stat.assume_init() })
	}

	fn remove_new_blob_if_same(c_path: &CStr, expected: &libc::stat) {
		if let Ok(current) = lstat_path(c_path)
			&& (current.st_mode & libc::S_IFMT) == libc::S_IFREG
			&& same_fs_identity(&current, expected)
		{
			// SAFETY: `c_path` is NUL-terminated.
			unsafe {
				libc::unlink(c_path.as_ptr());
			}
		}
	}

	fn errno_name(err: &io::Error) -> Option<&'static str> {
		match err.raw_os_error() {
			Some(libc::ENOENT) => Some("ENOENT"),
			Some(libc::ELOOP) => Some("ELOOP"),
			Some(libc::EACCES) => Some("EACCES"),
			Some(libc::EPERM) => Some("EPERM"),
			Some(libc::EEXIST) => Some("EEXIST"),
			Some(libc::ENOTDIR) => Some("ENOTDIR"),
			Some(libc::EISDIR) => Some("EISDIR"),
			Some(libc::ENOSPC) => Some("ENOSPC"),
			Some(libc::EROFS) => Some("EROFS"),
			Some(libc::EMFILE) => Some("EMFILE"),
			Some(libc::ENFILE) => Some("ENFILE"),
			Some(libc::EIO) => Some("EIO"),
			_ => None,
		}
	}

	fn verify_existing_blob(
		c_path: &CStr,
		hash: String,
		expected_digest: &[u8],
		expected_uid: u32,
		byte_len: usize,
	) -> NativePutResidentBlobResult {
		let before = match lstat_path(c_path) {
			Ok(stat) => stat,
			Err(err) => {
				return NativePutResidentBlobResult::failure(
					"blob_unverifiable",
					errno_name(&err),
					Some(err.to_string()),
				);
			},
		};
		if !is_trusted_blob_stat(&before, expected_uid, byte_len) {
			return NativePutResidentBlobResult::failure("blob_untrusted", None, None);
		}
		// SAFETY: `c_path` is NUL-terminated; `O_NOFOLLOW` refuses symlinks.
		let fd = unsafe {
			libc::open(c_path.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
		};
		if fd < 0 {
			let err = io::Error::last_os_error();
			return NativePutResidentBlobResult::failure(
				"blob_content_unverifiable",
				errno_name(&err),
				Some(err.to_string()),
			);
		}
		// SAFETY: `fd` is a freshly opened valid descriptor owned exclusively here.
		let mut file = unsafe { File::from_raw_fd(fd) };
		let mut hasher = Sha256::new();
		let mut buf = [0u8; 16 * 1024];
		let mut total_read = 0usize;
		loop {
			match file.read(&mut buf) {
				Ok(0) => break,
				Ok(n) => {
					total_read = total_read.saturating_add(n);
					hasher.update(&buf[..n]);
				},
				Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
				Err(err) => {
					return NativePutResidentBlobResult::failure(
						"blob_content_unverifiable",
						errno_name(&err),
						Some(err.to_string()),
					);
				},
			}
		}
		drop(file);
		if total_read != byte_len || hasher.finalize().as_slice() != expected_digest {
			return NativePutResidentBlobResult::failure(
				"blob_content_unverifiable",
				None,
				Some("Resident cache blob digest mismatch".to_owned()),
			);
		}
		let after = match lstat_path(c_path) {
			Ok(stat) => stat,
			Err(err) => {
				return NativePutResidentBlobResult::failure(
					"blob_unverifiable",
					errno_name(&err),
					Some(err.to_string()),
				);
			},
		};
		if !is_trusted_blob_stat(&after, expected_uid, byte_len) {
			return NativePutResidentBlobResult::failure("blob_untrusted", None, None);
		}
		if !same_fs_identity(&before, &after) {
			return NativePutResidentBlobResult::failure("blob_identity_changed", None, None);
		}
		NativePutResidentBlobResult::success(hash)
	}

	#[allow(clippy::unnecessary_cast, reason = "libc mode_t width differs across Unix targets")]
	pub(super) fn put_resident_cache_blob(
		dir: &str,
		data: &[u8],
		expected_uid: u32,
	) -> NativePutResidentBlobResult {
		let digest = Sha256::digest(data);
		let hash = encode_sha256_hex(digest.as_slice());
		let blob_path = Path::new(dir).join(&hash);
		let Ok(c_path) = CString::new(blob_path.as_os_str().as_encoded_bytes()) else {
			return NativePutResidentBlobResult::failure("blob_create_failed", None, None);
		};

		// SAFETY: `c_path` is NUL-terminated; mode is passed as `c_uint` for variadic
		// `open`.
		let fd = unsafe {
			libc::open(
				c_path.as_ptr(),
				libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
				libc::c_uint::from(BLOB_FILE_MODE),
			)
		};
		if fd < 0 {
			let err = io::Error::last_os_error();
			if err.raw_os_error() == Some(libc::EEXIST) {
				return verify_existing_blob(
					&c_path,
					hash,
					digest.as_slice(),
					expected_uid,
					data.len(),
				);
			}
			return NativePutResidentBlobResult::failure(
				"blob_create_failed",
				errno_name(&err),
				Some(err.to_string()),
			);
		}

		// SAFETY: `fd` is a freshly created valid descriptor owned exclusively here.
		let mut file = unsafe { File::from_raw_fd(fd) };
		let created = match fstat_fd(file.as_raw_fd()) {
			Ok(stat) => stat,
			Err(err) => {
				drop(file);
				return NativePutResidentBlobResult::failure(
					"blob_write_failed",
					errno_name(&err),
					Some(err.to_string()),
				);
			},
		};
		if (created.st_mode & libc::S_IFMT) != libc::S_IFREG || created.st_uid != expected_uid {
			drop(file);
			remove_new_blob_if_same(&c_path, &created);
			return NativePutResidentBlobResult::failure("blob_descriptor_untrusted", None, None);
		}
		if (created.st_mode & 0o777) != BLOB_FILE_MODE {
			// SAFETY: `file` holds a live owned descriptor and mode is `0600`.
			let rc = unsafe { libc::fchmod(file.as_raw_fd(), BLOB_FILE_MODE) };
			if rc != 0 {
				let err = io::Error::last_os_error();
				drop(file);
				remove_new_blob_if_same(&c_path, &created);
				return NativePutResidentBlobResult::failure(
					"blob_write_failed",
					errno_name(&err),
					Some(err.to_string()),
				);
			}
		}
		if let Err(err) = file.write_all(data) {
			drop(file);
			remove_new_blob_if_same(&c_path, &created);
			return NativePutResidentBlobResult::failure(
				"blob_write_failed",
				errno_name(&err),
				Some(err.to_string()),
			);
		}
		let written = match fstat_fd(file.as_raw_fd()) {
			Ok(stat) => stat,
			Err(err) => {
				drop(file);
				remove_new_blob_if_same(&c_path, &created);
				return NativePutResidentBlobResult::failure(
					"blob_write_failed",
					errno_name(&err),
					Some(err.to_string()),
				);
			},
		};
		if !is_trusted_blob_stat(&written, expected_uid, data.len()) {
			drop(file);
			remove_new_blob_if_same(&c_path, &created);
			return NativePutResidentBlobResult::failure("blob_write_untrusted", None, None);
		}
		drop(file);
		NativePutResidentBlobResult::success(hash)
	}

	fn remove_dir_contents(dir_fd: OwnedFd) -> io::Result<()> {
		// `fdopendir` takes ownership of the raw fd on success.
		let raw = dir_fd.as_raw_fd();
		// SAFETY: `raw` is a valid open directory descriptor.
		let dir = unsafe { libc::fdopendir(raw) };
		if dir.is_null() {
			return Err(io::Error::last_os_error());
		}
		// `dir` now owns `raw`; forget `OwnedFd` so it is closed solely via `closedir`.
		std::mem::forget(dir_fd);

		struct DirGuard(*mut libc::DIR);
		impl Drop for DirGuard {
			fn drop(&mut self) {
				// SAFETY: `self.0` was returned by `fdopendir` and has not been closed yet.
				unsafe {
					libc::closedir(self.0);
				}
			}
		}
		let guard = DirGuard(dir);

		loop {
			// SAFETY: `guard.0` is a live `DIR*`. Clear errno before `readdir` to
			// distinguish end-of-stream from an I/O error.
			#[cfg(target_os = "macos")]
			// SAFETY: `__error()` returns the current thread's errno pointer; clearing it
			// before `readdir` distinguishes end-of-stream from an I/O error.
			unsafe {
				*libc::__error() = 0;
			}
			#[cfg(target_os = "linux")]
			// SAFETY: `__errno_location()` returns the current thread's errno pointer;
			// clearing it before `readdir` distinguishes end-of-stream from an I/O error.
			unsafe {
				*libc::__errno_location() = 0;
			}
			// SAFETY: `guard.0` is a live `DIR*` accessed exclusively by this call.
			let entry = unsafe { libc::readdir(guard.0) };
			if entry.is_null() {
				let err = io::Error::last_os_error();
				if err.raw_os_error() != Some(0) {
					return Err(err);
				}
				break;
			}
			// SAFETY: `entry` is non-null and its `d_name` is NUL-terminated.
			let name_cstr = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
			let name_bytes = name_cstr.to_bytes();
			if name_bytes == b"." || name_bytes == b".." {
				continue;
			}
			// SAFETY: `entry` is non-null.
			let d_type = unsafe { (*entry).d_type };
			let is_dir = match d_type {
				libc::DT_DIR => true,
				libc::DT_REG
				| libc::DT_LNK
				| libc::DT_FIFO
				| libc::DT_SOCK
				| libc::DT_BLK
				| libc::DT_CHR => false,
				_ => {
					let mut st = MaybeUninit::<libc::stat>::uninit();
					// SAFETY: `raw` is live until `guard` drops, `name_cstr` is NUL-terminated,
					// and `st` is valid writable storage.
					let rc = unsafe {
						libc::fstatat(raw, name_cstr.as_ptr(), st.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW)
					};
					if rc != 0 {
						let err = io::Error::last_os_error();
						if err.raw_os_error() == Some(libc::ENOENT) {
							continue;
						}
						return Err(err);
					}
					// SAFETY: `fstatat` succeeded and initialized `st`.
					(unsafe { st.assume_init() }.st_mode & libc::S_IFMT) == libc::S_IFDIR
				},
			};
			if is_dir {
				// SAFETY: `raw` is live and `name_cstr` is NUL-terminated.
				let child_fd = unsafe {
					libc::openat(
						raw,
						name_cstr.as_ptr(),
						libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
					)
				};
				if child_fd < 0 {
					let err = io::Error::last_os_error();
					if err.raw_os_error() == Some(libc::ENOENT) {
						continue;
					}
					return Err(err);
				}
				// SAFETY: `child_fd` is a freshly opened valid descriptor.
				remove_dir_contents(unsafe { OwnedFd::from_raw_fd(child_fd) })?;
				// SAFETY: `raw` is live and `name_cstr` is NUL-terminated.
				if unsafe { libc::unlinkat(raw, name_cstr.as_ptr(), libc::AT_REMOVEDIR) } != 0 {
					let err = io::Error::last_os_error();
					if err.raw_os_error() != Some(libc::ENOENT) {
						return Err(err);
					}
				}
			} else {
				// SAFETY: `raw` is live and `name_cstr` is NUL-terminated.
				if unsafe { libc::unlinkat(raw, name_cstr.as_ptr(), 0) } != 0 {
					let err = io::Error::last_os_error();
					if err.raw_os_error() != Some(libc::ENOENT) {
						return Err(err);
					}
				}
			}
		}
		Ok(())
	}

	pub(super) fn remove_tree_no_follow(pathname: &str) -> NativeRemoveTreeResult {
		let Ok(c_path) = CString::new(pathname.as_bytes()) else {
			return NativeRemoveTreeResult::failure("invalid_path", None);
		};
		let stat = match lstat_path(&c_path) {
			Ok(stat) => stat,
			Err(err) => {
				return NativeRemoveTreeResult::failure("lstat_failed", Some(err.to_string()));
			},
		};
		if (stat.st_mode & libc::S_IFMT) == libc::S_IFDIR {
			// SAFETY: `c_path` is NUL-terminated.
			let dir_fd = unsafe {
				libc::open(
					c_path.as_ptr(),
					libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
				)
			};
			if dir_fd < 0 {
				return NativeRemoveTreeResult::failure(
					"open_failed",
					Some(io::Error::last_os_error().to_string()),
				);
			}
			// SAFETY: `dir_fd` is a freshly opened valid descriptor.
			if let Err(err) = remove_dir_contents(unsafe { OwnedFd::from_raw_fd(dir_fd) }) {
				return NativeRemoveTreeResult::failure("remove_failed", Some(err.to_string()));
			}
			// SAFETY: `c_path` is NUL-terminated.
			if unsafe { libc::rmdir(c_path.as_ptr()) } != 0 {
				return NativeRemoveTreeResult::failure(
					"rmdir_failed",
					Some(io::Error::last_os_error().to_string()),
				);
			}
			return NativeRemoveTreeResult::success();
		}
		// SAFETY: `c_path` is NUL-terminated.
		if unsafe { libc::unlink(c_path.as_ptr()) } != 0 {
			return NativeRemoveTreeResult::failure(
				"unlink_failed",
				Some(io::Error::last_os_error().to_string()),
			);
		}
		NativeRemoveTreeResult::success()
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	#[allow(clippy::unnecessary_cast, reason = "libc mode_t width differs across Unix targets")]
	const fn is_trusted_dir(stat: &libc::stat, expected_uid: u32) -> bool {
		(stat.st_mode & libc::S_IFMT) == libc::S_IFDIR
			&& stat.st_uid == expected_uid
			&& (stat.st_mode & 0o077) == 0
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	fn is_resident_cache_instance_dir_name(name: &[u8]) -> bool {
		if let Some(rest) = name.strip_prefix(b"i-") {
			return !rest.is_empty()
				&& rest
					.iter()
					.all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
		}
		if let Some(rest) = name.strip_prefix(b"s-") {
			return rest.len() == 32
				&& rest
					.iter()
					.all(|&b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
		}
		false
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	#[derive(PartialEq)]
	struct OwnerToken {
		pid:              i32,
		start_time_ms:    Option<f64>,
		start_time_basis: Option<String>,
		nonce:            String,
		created_at:       Option<f64>,
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	struct OwnerSnapshot {
		owner: OwnerToken,
		stat:  libc::stat,
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	fn parse_owner_token(bytes: &[u8]) -> Option<OwnerToken> {
		let val: serde_json::Value = serde_json::from_slice(bytes).ok()?;
		let obj = val.as_object()?;
		let pid_val = obj.get("pid")?;
		let pid_i64 = pid_val.as_i64()?;
		if pid_i64 <= 0 || pid_i64 > i64::from(i32::MAX) {
			return None;
		}
		let pid = pid_i64 as i32;
		let start_time_ms = match obj.get("startTimeMs")? {
			serde_json::Value::Null => None,
			serde_json::Value::Number(n) => {
				let f = n.as_f64()?;
				if !f.is_finite() {
					return None;
				}
				Some(f)
			},
			_ => return None,
		};
		let start_time_basis = match obj.get("startTimeBasis") {
			None => None,
			Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
			_ => return None,
		};
		let nonce = obj.get("nonce")?.as_str()?;
		if nonce.is_empty() {
			return None;
		}
		let created_at = match obj.get("createdAt") {
			None => None,
			Some(serde_json::Value::Number(n)) => {
				let f = n.as_f64()?;
				if !f.is_finite() {
					return None;
				}
				Some(f)
			},
			_ => return None,
		};
		Some(OwnerToken { pid, start_time_ms, start_time_basis, nonce: nonce.to_owned(), created_at })
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	fn open_verified_dir(
		c_path: &CStr,
		expected_uid: u32,
	) -> Result<(OwnedFd, libc::stat), &'static str> {
		let before = lstat_path(c_path).map_err(|_| "directory_unverifiable")?;
		if !is_trusted_dir(&before, expected_uid) {
			return Err("directory_untrusted");
		}
		// SAFETY: `c_path` is NUL-terminated; `O_NOFOLLOW | O_DIRECTORY` enforces exact
		// directory opening.
		let fd = unsafe {
			libc::open(
				c_path.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
			)
		};
		if fd < 0 {
			return Err("directory_open_failed");
		}
		// SAFETY: `fd` is a freshly opened valid descriptor.
		let owned = unsafe { OwnedFd::from_raw_fd(fd) };
		let opened = fstat_fd(owned.as_raw_fd()).map_err(|_| "directory_descriptor_unverifiable")?;
		if !is_trusted_dir(&opened, expected_uid) || !same_fs_identity(&before, &opened) {
			return Err("directory_identity_changed");
		}
		Ok((owned, opened))
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	fn verify_path_matches_stat(
		c_path: &CStr,
		expected: &libc::stat,
		expected_uid: u32,
	) -> Result<(), &'static str> {
		let current = lstat_path(c_path).map_err(|_| "directory_unverifiable")?;
		if !is_trusted_dir(&current, expected_uid) || !same_fs_identity(&current, expected) {
			return Err("directory_identity_changed");
		}
		Ok(())
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	fn read_owner_snapshot(
		root_fd: RawFd,
		entry_cstr: &CStr,
		instance_cpath: &CStr,
		expected_uid: u32,
	) -> Option<OwnerSnapshot> {
		let before = lstat_path(instance_cpath).ok()?;
		if !is_trusted_dir(&before, expected_uid) {
			return None;
		}
		// SAFETY: `root_fd` is live and `entry_cstr` is NUL-terminated.
		let dir_fd = unsafe {
			libc::openat(
				root_fd,
				entry_cstr.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
			)
		};
		if dir_fd < 0 {
			return None;
		}
		// SAFETY: `dir_fd` is a freshly opened valid descriptor.
		let dir_owned = unsafe { OwnedFd::from_raw_fd(dir_fd) };
		let dir_stat = fstat_fd(dir_owned.as_raw_fd()).ok()?;
		if !is_trusted_dir(&dir_stat, expected_uid) || !same_fs_identity(&before, &dir_stat) {
			return None;
		}
		verify_path_matches_stat(instance_cpath, &dir_stat, expected_uid).ok()?;
		let owner_name = c"owner.json";
		// SAFETY: `dir_owned` is live and `owner_name` is a static CStr.
		let owner_fd = unsafe {
			libc::openat(
				dir_owned.as_raw_fd(),
				owner_name.as_ptr(),
				libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
			)
		};
		if owner_fd < 0 {
			return None;
		}
		// SAFETY: `owner_fd` is a freshly opened valid descriptor.
		let owner_file = unsafe { File::from_raw_fd(owner_fd) };
		let owner_stat = fstat_fd(owner_file.as_raw_fd()).ok()?;
		if !is_regular_owner_only(&owner_stat, expected_uid)
			|| owner_stat.st_size < 0
			|| owner_stat.st_size > 16 * 1024
		{
			return None;
		}
		let mut buf = Vec::with_capacity((owner_stat.st_size as usize).min(16 * 1024));
		let mut bounded = Read::take(owner_file, 16 * 1024 + 1);
		if bounded.read_to_end(&mut buf).is_err() || buf.len() > 16 * 1024 {
			return None;
		}
		let owner = parse_owner_token(&buf)?;
		Some(OwnerSnapshot { owner, stat: dir_stat })
	}

	#[cfg(target_os = "linux")]
	fn read_linux_proc_start_ticks(pid: i32) -> Option<f64> {
		let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
		let rparen = text.rfind(')')?;
		let rest = text.get(rparen + 2..)?;
		let field22 = rest.split_ascii_whitespace().nth(19)?;
		let ticks: u64 = field22.parse().ok()?;
		let f = ticks as f64;
		// Keep within IEEE-754 safe integer range matching JS `Number.isSafeInteger`.
		(ticks <= 9_007_199_254_740_991).then_some(f)
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	fn query_process_start(
		pid: i32,
		#[cfg(target_os = "linux")] linux_boot_id: Option<&str>,
	) -> (Option<f64>, String) {
		#[cfg(target_os = "macos")]
		{
			(pi_shell::process::Process::start_time_utc_ms(pid), "utc".to_owned())
		}
		#[cfg(target_os = "linux")]
		{
			let Some(boot_id) = linux_boot_id else {
				return (None, "linux-proc-ticks:".to_owned());
			};
			let basis = format!("linux-proc-ticks:{boot_id}");
			(read_linux_proc_start_ticks(pid), basis)
		}
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	fn owner_is_stale(
		owner: &OwnerToken,
		start_cache: &mut HashMap<i32, (Option<f64>, String)>,
		#[cfg(target_os = "linux")] linux_boot_id: Option<&str>,
	) -> bool {
		// SAFETY: `kill(pid, 0)` performs only error checking and delivers no signal.
		let rc = unsafe { libc::kill(owner.pid, 0) };
		if rc != 0 {
			match io::Error::last_os_error().raw_os_error() {
				Some(libc::ESRCH) => return true,
				Some(libc::EPERM) => {},
				_ => return false,
			}
		}
		let Some(owner_ms) = owner.start_time_ms else {
			return false;
		};
		let (current_ms, current_basis) = start_cache.entry(owner.pid).or_insert_with(|| {
			query_process_start(
				owner.pid,
				#[cfg(target_os = "linux")]
				linux_boot_id,
			)
		});
		if owner.start_time_basis.as_deref() != Some(current_basis.as_str()) {
			return false;
		}
		current_ms.is_some_and(|ms| ms != owner_ms)
	}

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	static REAP_COUNTER: AtomicU64 = AtomicU64::new(0);

	#[cfg(any(target_os = "macos", target_os = "linux"))]
	pub(super) fn sweep_resident_cache_root(
		root: &str,
		expected_uid: u32,
		owned_names: &[String],
		max_directories: u32,
		max_duration_ms: u32,
	) -> NativeSweepResidentCacheResult {
		if max_directories == 0 || max_duration_ms == 0 {
			return NativeSweepResidentCacheResult {
				ok:       true,
				examined: 0,
				reaped:   0,
				code:     None,
				message:  None,
			};
		}
		let Ok(root_cpath) = CString::new(root.as_bytes()) else {
			return NativeSweepResidentCacheResult {
				ok:       false,
				examined: 0,
				reaped:   0,
				code:     Some("invalid_path".to_owned()),
				message:  None,
			};
		};
		let (root_fd, root_stat) = match open_verified_dir(&root_cpath, expected_uid) {
			Ok(v) => v,
			Err(code) => {
				return NativeSweepResidentCacheResult {
					ok:       false,
					examined: 0,
					reaped:   0,
					code:     Some(code.to_owned()),
					message:  None,
				};
			},
		};
		if let Err(code) = verify_path_matches_stat(&root_cpath, &root_stat, expected_uid) {
			return NativeSweepResidentCacheResult {
				ok:       false,
				examined: 0,
				reaped:   0,
				code:     Some(code.to_owned()),
				message:  None,
			};
		}

		// Duplicate root_fd for `fdopendir` so `root_fd` remains open for `openat`
		// and `renameat`.
		// SAFETY: `root_fd` is a valid open directory descriptor.
		let scan_raw = unsafe { libc::fcntl(root_fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
		if scan_raw < 0 {
			return NativeSweepResidentCacheResult {
				ok:       false,
				examined: 0,
				reaped:   0,
				code:     Some("scan_open_failed".to_owned()),
				message:  Some(io::Error::last_os_error().to_string()),
			};
		}
		// SAFETY: `scan_raw` is a freshly duplicated valid descriptor.
		let dir_ptr = unsafe { libc::fdopendir(scan_raw) };
		if dir_ptr.is_null() {
			// SAFETY: `fdopendir` failed, so we still own `scan_raw`.
			unsafe {
				libc::close(scan_raw);
			}
			return NativeSweepResidentCacheResult {
				ok:       false,
				examined: 0,
				reaped:   0,
				code:     Some("scan_open_failed".to_owned()),
				message:  Some(io::Error::last_os_error().to_string()),
			};
		}
		struct DirGuard(*mut libc::DIR);
		impl Drop for DirGuard {
			fn drop(&mut self) {
				// SAFETY: `self.0` is owned by this guard.
				unsafe {
					libc::closedir(self.0);
				}
			}
		}
		let dir_guard = DirGuard(dir_ptr);

		let owned_set: HashSet<&[u8]> = owned_names.iter().map(String::as_bytes).collect();
		let started = Instant::now();
		let budget = Duration::from_millis(u64::from(max_duration_ms));
		let mut start_cache: HashMap<i32, (Option<f64>, String)> = HashMap::new();
		#[cfg(target_os = "linux")]
		let linux_boot_id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
			.ok()
			.map(|s| s.trim().to_owned())
			.filter(|s| {
				s.len() == 36
					&& s
						.bytes()
						.all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
			});
		let root_path = Path::new(root);
		let mut examined = 0u32;
		let mut reaped = 0u32;

		loop {
			if examined >= max_directories || started.elapsed() >= budget {
				break;
			}
			#[cfg(target_os = "macos")]
			// SAFETY: `__error()` returns the current thread's errno pointer; clearing it
			// before `readdir` distinguishes end-of-stream from an I/O error.
			unsafe {
				*libc::__error() = 0;
			}
			#[cfg(target_os = "linux")]
			// SAFETY: `__errno_location()` returns the current thread's errno pointer;
			// clearing it before `readdir` distinguishes end-of-stream from an I/O error.
			unsafe {
				*libc::__errno_location() = 0;
			}
			// SAFETY: `dir_guard.0` is live and exclusively accessed.
			let entry = unsafe { libc::readdir(dir_guard.0) };
			if entry.is_null() {
				let err = io::Error::last_os_error();
				if err.raw_os_error() != Some(0) {
					return NativeSweepResidentCacheResult {
						ok: false,
						examined,
						reaped,
						code: Some("scan_read_failed".to_owned()),
						message: Some(err.to_string()),
					};
				}
				break;
			}
			// SAFETY: `entry` is non-null and `d_name` is NUL-terminated.
			let name_cstr = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
			let name_bytes = name_cstr.to_bytes();
			if !is_resident_cache_instance_dir_name(name_bytes) || owned_set.contains(name_bytes) {
				continue;
			}
			if let Err(code) = verify_path_matches_stat(&root_cpath, &root_stat, expected_uid) {
				return NativeSweepResidentCacheResult {
					ok: false,
					examined,
					reaped,
					code: Some(code.to_owned()),
					message: None,
				};
			}
			examined += 1;
			let Ok(name_str) = std::str::from_utf8(name_bytes) else {
				continue;
			};
			let instance_path = root_path.join(name_str);
			let Ok(instance_cpath) = CString::new(instance_path.as_os_str().as_encoded_bytes()) else {
				continue;
			};
			let Some(expected) =
				read_owner_snapshot(root_fd.as_raw_fd(), name_cstr, &instance_cpath, expected_uid)
			else {
				continue;
			};
			if !owner_is_stale(
				&expected.owner,
				&mut start_cache,
				#[cfg(target_os = "linux")]
				linux_boot_id.as_deref(),
			) {
				continue;
			}

			// Re-verify immediately before rename (compare-before-delete).
			let Some(current) =
				read_owner_snapshot(root_fd.as_raw_fd(), name_cstr, &instance_cpath, expected_uid)
			else {
				continue;
			};
			if current.owner != expected.owner || !same_fs_identity(&current.stat, &expected.stat) {
				continue;
			}
			let Ok(before_rename) = lstat_path(&instance_cpath) else {
				continue;
			};
			if !is_trusted_dir(&before_rename, expected_uid)
				|| !same_fs_identity(&before_rename, &current.stat)
			{
				continue;
			}
			if verify_path_matches_stat(&root_cpath, &root_stat, expected_uid).is_err() {
				continue;
			}

			let seq = REAP_COUNTER.fetch_add(1, Ordering::Relaxed);
			let nanos = SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.unwrap_or_default()
				.as_nanos();
			let quarantine_name = format!("{name_str}.reap.{}-{seq}-{nanos}", std::process::id());
			let quarantine_path = root_path.join(&quarantine_name);
			let (Ok(q_name_cstr), Ok(q_cpath)) = (
				CString::new(quarantine_name.as_bytes()),
				CString::new(quarantine_path.as_os_str().as_encoded_bytes()),
			) else {
				continue;
			};
			match lstat_path(&q_cpath) {
				Err(err) if err.raw_os_error() == Some(libc::ENOENT) => {},
				_ => continue,
			}
			// SAFETY: `root_fd` is live and both names are NUL-terminated.
			if unsafe {
				libc::renameat(
					root_fd.as_raw_fd(),
					name_cstr.as_ptr(),
					root_fd.as_raw_fd(),
					q_name_cstr.as_ptr(),
				)
			} != 0
			{
				continue;
			}
			let Ok(moved) = lstat_path(&q_cpath) else {
				continue;
			};
			if !is_trusted_dir(&moved, expected_uid) || !same_fs_identity(&moved, &current.stat) {
				continue;
			}
			if let Some(q_str) = quarantine_path.to_str()
				&& remove_tree_no_follow(q_str).ok
			{
				reaped += 1;
			}
		}

		NativeSweepResidentCacheResult { ok: true, examined, reaped, code: None, message: None }
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::os::unix::fs::PermissionsExt;

	use super::unix;

	#[test]
	fn put_and_dedupe_resident_cache_blob_and_remove_tree() {
		let base = std::env::temp_dir().join(format!(
			"pi-natives-resident-cache-test-{}-{}",
			std::process::id(),
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.unwrap_or_default()
				.as_nanos()
		));
		std::fs::create_dir_all(&base).expect("mkdir base");
		let dir = base.join("resident");
		std::fs::create_dir(&dir).expect("mkdir");
		std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("chmod");
		// SAFETY: geteuid has no preconditions.
		let uid = unsafe { libc::geteuid() };

		let payload = b"hello resident cache native blob";
		let first = unix::put_resident_cache_blob(dir.to_str().unwrap(), payload, uid);
		assert!(first.ok, "first put failed: {:?}", first.code);
		let hash = first.hash.expect("hash");
		assert_eq!(hash.len(), 64);

		// Second put with identical bytes must verify existing blob and succeed.
		let second = unix::put_resident_cache_blob(dir.to_str().unwrap(), payload, uid);
		assert!(second.ok, "second put failed: {:?}", second.code);
		assert_eq!(second.hash.as_deref(), Some(hash.as_str()));

		// Corrupting existing blob must fail closed.
		let blob_path = dir.join(&hash);
		std::fs::write(&blob_path, b"corrupted resident cache native!").expect("corrupt");
		let corrupted = unix::put_resident_cache_blob(dir.to_str().unwrap(), payload, uid);
		assert!(!corrupted.ok);
		assert_eq!(corrupted.code.as_deref(), Some("blob_content_unverifiable"));

		// Symlink inside tree must be unlinked without touching its target.
		let outside = base.join("outside.txt");
		std::fs::write(&outside, b"keep me").expect("write outside");
		std::os::unix::fs::symlink(&outside, dir.join("link")).expect("symlink");
		let nested = dir.join("sub");
		std::fs::create_dir(&nested).expect("nested");
		std::fs::write(nested.join("leaf.txt"), b"leaf").expect("leaf");

		let removed = unix::remove_tree_no_follow(dir.to_str().unwrap());
		assert!(removed.ok, "remove failed: {:?}", removed.code);
		assert!(!dir.exists());
		assert!(outside.exists(), "symlink target must not be deleted");
		let _ = std::fs::remove_dir_all(&base);
	}
}
