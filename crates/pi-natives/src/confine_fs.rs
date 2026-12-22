//! Descriptor-pinned file access beneath a `--confine` session root.
//!
//! A pathname check followed by a pathname open is a TOCTOU window: a process
//! inside the root can swap a parent directory for a symlink that points
//! outside it after the check and before the open. These helpers never resolve
//! a pathname below the root. They open the root once, check that the opened
//! descriptor is the directory identity (`"<dev>:<ino>"`) the caller pinned
//! when the session started, then walk every
//! component with `openat(..., O_NOFOLLOW)`. The final read or write uses
//! descriptors from that walk, so a symlink anywhere below the root fails the
//! operation instead of redirecting it.
//!
//! Errors carry a stable `confine:<reason>` prefix that the TypeScript caller
//! maps to filesystem error codes.

#[cfg(not(unix))]
use napi::Error;
use napi::{Result, bindgen_prelude::Buffer};
use napi_derive::napi;

/// Open `relative` beneath `root` for reading and return an owned descriptor.
///
/// `root_id` is the `"<dev>:<ino>"` identity pinned for `root`; every helper
/// rejects an opened root descriptor whose identity differs.
///
/// `relative` must be a normalized relative path with no `..` component. A
/// symlink at any component below `root` is rejected, and so is a file with
/// more than one hard link: another link to the same file may lie outside
/// `root`. The caller owns the returned descriptor and must close it.
#[napi]
pub fn confined_open_read(root: String, root_id: String, relative: String) -> Result<i32> {
	#[cfg(unix)]
	{
		unix::open_read(&root, &root_id, &relative).map_err(unix::to_napi)
	}
	#[cfg(not(unix))]
	{
		let _ = (root, root_id, relative);
		Err(Error::from_reason("confine:unsupported: confined file access requires a Unix host"))
	}
}

/// Atomically replace or create `relative` beneath `root` with `data`.
///
/// The bytes are staged in an exclusively created sibling temp file opened
/// through the pinned parent descriptor, synced, and published with
/// `renameat` against that same descriptor. An existing target keeps its
/// mode. A symlinked, hard-linked, or non-regular target is rejected. Missing
/// parent directories are created only when `create_parents` is set.
#[napi]
pub fn confined_write_file_atomic(
	root: String,
	root_id: String,
	relative: String,
	data: Buffer,
	create_parents: bool,
) -> Result<()> {
	#[cfg(unix)]
	{
		unix::write_atomic(&root, &root_id, &relative, &data, create_parents).map_err(unix::to_napi)
	}
	#[cfg(not(unix))]
	{
		let _ = (root, root_id, relative, data, create_parents);
		Err(Error::from_reason("confine:unsupported: confined file access requires a Unix host"))
	}
}

/// Remove the file `relative` beneath `root` through the pinned parent
/// descriptor.
#[napi]
pub fn confined_unlink(root: String, root_id: String, relative: String) -> Result<()> {
	#[cfg(unix)]
	{
		unix::unlink(&root, &root_id, &relative).map_err(unix::to_napi)
	}
	#[cfg(not(unix))]
	{
		let _ = (root, root_id, relative);
		Err(Error::from_reason("confine:unsupported: confined file access requires a Unix host"))
	}
}

/// Create `relative` and any missing ancestors beneath `root` without following
/// a symlink at any component.
#[napi]
pub fn confined_mkdir_all(root: String, root_id: String, relative: String) -> Result<()> {
	#[cfg(unix)]
	{
		unix::mkdir_all(&root, &root_id, &relative).map_err(unix::to_napi)
	}
	#[cfg(not(unix))]
	{
		let _ = (root, root_id, relative);
		Err(Error::from_reason("confine:unsupported: confined file access requires a Unix host"))
	}
}

#[cfg(unix)]
mod unix {
	use std::{
		ffi::CString,
		io,
		os::unix::ffi::OsStrExt,
		path::{Component, Path},
		sync::atomic::{AtomicU64, Ordering},
		time::{SystemTime, UNIX_EPOCH},
	};

	use napi::Error;

	const TEMP_CREATE_ATTEMPTS: u32 = 8;
	const DEFAULT_FILE_MODE: libc::mode_t = 0o666;
	const DIRECTORY_MODE: libc::mode_t = 0o777;
	/// Longest directory entry name, in bytes, on the Unix filesystems gjc
	/// supports.
	const TEMP_NAME_MAX: usize = 255;
	static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

	#[cfg(test)]
	std::thread_local! {
		static BEFORE_PUBLISH: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
		static AFTER_PUBLISH: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
		static BEFORE_ROLLBACK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
		static BEFORE_WRITE: std::cell::RefCell<Option<Box<dyn FnOnce(libc::c_int)>>> =
			const { std::cell::RefCell::new(None) };
	}

	#[cfg(test)]
	pub(super) fn set_before_publish_hook(hook: Box<dyn FnOnce()>) {
		BEFORE_PUBLISH.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	#[cfg(test)]
	pub(super) fn set_after_publish_hook(hook: Box<dyn FnOnce()>) {
		AFTER_PUBLISH.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	#[cfg(test)]
	pub(super) fn set_before_rollback_hook(hook: Box<dyn FnOnce()>) {
		BEFORE_ROLLBACK.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	#[cfg(test)]
	pub(super) fn set_before_write_hook(hook: Box<dyn FnOnce(libc::c_int)>) {
		BEFORE_WRITE.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	#[cfg(test)]
	fn before_publish() {
		BEFORE_PUBLISH.with(|slot| {
			if let Some(hook) = slot.borrow_mut().take() {
				hook();
			}
		});
	}

	#[cfg(test)]
	fn after_publish() {
		AFTER_PUBLISH.with(|slot| {
			if let Some(hook) = slot.borrow_mut().take() {
				hook();
			}
		});
	}

	#[cfg(test)]
	fn before_rollback() {
		BEFORE_ROLLBACK.with(|slot| {
			if let Some(hook) = slot.borrow_mut().take() {
				hook();
			}
		});
	}

	#[cfg(test)]
	fn before_write(fd: libc::c_int) {
		BEFORE_WRITE.with(|slot| {
			if let Some(hook) = slot.borrow_mut().take() {
				hook(fd);
			}
		});
	}

	#[cfg(target_os = "macos")]
	struct MacAcl(*mut libc::c_void);

	#[cfg(target_os = "macos")]
	impl Drop for MacAcl {
		fn drop(&mut self) {
			// SAFETY: this owns the ACL allocation returned by acl_get_fd.
			unsafe { acl_free(self.0) };
		}
	}

	#[cfg(target_os = "macos")]
	unsafe extern "C" {
		fn acl_get_fd(fd: libc::c_int) -> *mut libc::c_void;
		fn acl_init(count: libc::c_int) -> *mut libc::c_void;
		fn acl_set_fd(fd: libc::c_int, acl: *mut libc::c_void) -> libc::c_int;
		fn acl_free(object: *mut libc::c_void) -> libc::c_int;
	}

	struct UnixAcl {
		#[cfg(target_os = "linux")]
		access:  Option<Vec<u8>>,
		#[cfg(target_os = "linux")]
		selinux: Option<Vec<u8>>,
		#[cfg(target_os = "macos")]
		acl:     Option<MacAcl>,
	}

	#[cfg(target_os = "linux")]
	const POSIX_ACL_ACCESS_XATTR: &[u8] = b"system.posix_acl_access\0";

	#[cfg(target_os = "linux")]
	const SELINUX_CONTEXT_XATTR: &[u8] = b"security.selinux\0";

	#[cfg(target_os = "linux")]
	fn capture_linux_xattr(fd: libc::c_int, name: &[u8]) -> io::Result<Option<Vec<u8>>> {
		// SAFETY: fd is live and name is a static NUL-terminated xattr name; a null
		// zero-length buffer is a size query.
		let size = unsafe { libc::fgetxattr(fd, name.as_ptr().cast(), std::ptr::null_mut(), 0) };
		if size < 0 {
			let err = io::Error::last_os_error();
			return match err.raw_os_error() {
				Some(libc::ENODATA | libc::EOPNOTSUPP) => Ok(None),
				_ => Err(err),
			};
		}
		let mut value = vec![
			0u8;
			usize::try_from(size).map_err(|_| {
				io::Error::new(io::ErrorKind::InvalidData, "xattr value is too large")
			})?
		];
		if value.is_empty() {
			return Ok(Some(value));
		}
		// SAFETY: fd is live, name is NUL-terminated, and value is writable for its
		// full length.
		let read = unsafe {
			libc::fgetxattr(fd, name.as_ptr().cast(), value.as_mut_ptr().cast(), value.len())
		};
		if read < 0 {
			return Err(io::Error::last_os_error());
		}
		if read as usize != value.len() {
			return Err(io::Error::other("xattr changed while reading"));
		}
		Ok(Some(value))
	}

	#[cfg(target_os = "linux")]
	fn capture_unix_acl(fd: libc::c_int) -> io::Result<UnixAcl> {
		let access = match capture_linux_xattr(fd, POSIX_ACL_ACCESS_XATTR)? {
			Some(acl) if acl.is_empty() => {
				return Err(io::Error::new(
					io::ErrorKind::InvalidData,
					"POSIX access ACL has an empty value",
				));
			},
			value => value,
		};
		let selinux = capture_linux_xattr(fd, SELINUX_CONTEXT_XATTR)?;
		Ok(UnixAcl { access, selinux })
	}

	#[cfg(target_os = "macos")]
	fn capture_unix_acl(fd: libc::c_int) -> io::Result<UnixAcl> {
		// SAFETY: fd is live; a non-null result is an owned ACL allocation freed
		// by MacAcl.
		let acl = unsafe { acl_get_fd(fd) };
		if acl.is_null() {
			let err = io::Error::last_os_error();
			return match err.raw_os_error() {
				Some(libc::ENOENT | libc::ENOTSUP) => Ok(UnixAcl { acl: None }),
				_ => Err(err),
			};
		}
		Ok(UnixAcl { acl: Some(MacAcl(acl)) })
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	fn capture_unix_acl(_fd: libc::c_int) -> io::Result<UnixAcl> {
		Err(io::Error::new(io::ErrorKind::Unsupported, "cannot preserve POSIX ACL on this platform"))
	}

	impl UnixAcl {
		#[cfg(target_os = "linux")]
		fn apply(&self, fd: libc::c_int) -> io::Result<()> {
			for (name, value) in [
				(POSIX_ACL_ACCESS_XATTR, self.access.as_deref()),
				(SELINUX_CONTEXT_XATTR, self.selinux.as_deref()),
			] {
				let current = capture_linux_xattr(fd, name)?;
				if current.as_deref() == value {
					continue;
				}
				match value {
					Some(bytes) => {
						// SAFETY: fd is live, name is NUL-terminated, and bytes is
						// readable for its full length.
						if unsafe {
							libc::fsetxattr(
								fd,
								name.as_ptr().cast(),
								bytes.as_ptr().cast(),
								bytes.len(),
								0,
							)
						} != 0
						{
							return Err(io::Error::last_os_error());
						}
					},
					None => {
						// SAFETY: fd is live and name is NUL-terminated.
						if unsafe { libc::fremovexattr(fd, name.as_ptr().cast()) } != 0 {
							let err = io::Error::last_os_error();
							match err.raw_os_error() {
								Some(libc::ENODATA | libc::EOPNOTSUPP) => {},
								_ => return Err(err),
							}
						}
					},
				}
			}
			Ok(())
		}

		#[cfg(target_os = "macos")]
		fn apply(&self, fd: libc::c_int) -> io::Result<()> {
			let acl = match &self.acl {
				Some(acl) => acl.0,
				None => {
					// SAFETY: creates an empty owned ACL allocation cleared below.
					let empty = unsafe { acl_init(0) };
					if empty.is_null() {
						return Err(io::Error::last_os_error());
					}
					empty
				},
			};
			// SAFETY: fd is live and acl is a live ACL allocation.
			let result = unsafe { acl_set_fd(fd, acl) };
			let err = (result != 0).then(io::Error::last_os_error);
			if self.acl.is_none() {
				// SAFETY: this owns the empty ACL allocation created above.
				unsafe { acl_free(acl) };
			}
			match err {
				Some(err) if matches!(err.raw_os_error(), Some(libc::ENOTSUP)) => Ok(()),
				Some(err) => Err(err),
				None => Ok(()),
			}
		}

		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		fn apply(&self, _fd: libc::c_int) -> io::Result<()> {
			Err(io::Error::new(
				io::ErrorKind::Unsupported,
				"cannot preserve POSIX ACL on this platform",
			))
		}
	}

	#[derive(Debug)]
	pub enum ConfineError {
		/// A component below the root is a symlink or the path is not normalized.
		Escape,
		NotFound,
		IsDirectory,
		NotDirectory,
		NotFile,
		HardLinked,
		/// A read target has more than one hard link.
		MultiplyLinked,
		/// A concurrent replacement raced publication and rollback could not
		/// restore the previous entry; the staged bytes may remain published.
		Indeterminate,
		Io(io::Error),
	}

	pub fn to_napi(error: ConfineError) -> Error {
		let message = match error {
			ConfineError::Escape => "confine:escape: path leaves the confined session root".to_owned(),
			ConfineError::NotFound => "confine:not_found: no such file or directory".to_owned(),
			ConfineError::IsDirectory => "confine:is_directory: path is a directory".to_owned(),
			ConfineError::NotDirectory => {
				"confine:not_directory: a parent component is not a directory".to_owned()
			},
			ConfineError::NotFile => "confine:not_file: path is not a regular file".to_owned(),
			ConfineError::HardLinked => {
				"confine:hard_linked: replacement would split a hard-linked file".to_owned()
			},
			ConfineError::MultiplyLinked => "confine:multiply_linked: the file has another hard \
			                                 link, which may lie outside the confined session root"
				.to_owned(),
			ConfineError::Indeterminate => "confine:indeterminate: destination changed during \
			                                publication and rollback failed; staged data may remain \
			                                published"
				.to_owned(),
			ConfineError::Io(err) => {
				let code = err.raw_os_error().unwrap_or(0);
				let reason = match code {
					libc::EACCES | libc::EPERM => "permission_denied",
					libc::EROFS => "read_only",
					_ => "io",
				};
				format!("confine:{reason}: {err}")
			},
		};
		Error::from_reason(message)
	}

	fn last_os_error() -> ConfineError {
		classify(io::Error::last_os_error())
	}

	fn classify(err: io::Error) -> ConfineError {
		match err.raw_os_error() {
			Some(libc::ENOENT) => ConfineError::NotFound,
			// O_NOFOLLOW on a symlink reports ELOOP; O_DIRECTORY|O_NOFOLLOW on a
			// symlink reports ENOTDIR on some kernels, so it is checked by lstat
			// before the open instead of being read from the errno here.
			Some(libc::ELOOP) => ConfineError::Escape,
			Some(libc::EISDIR) => ConfineError::IsDirectory,
			Some(libc::ENOTDIR) => ConfineError::NotDirectory,
			_ => ConfineError::Io(err),
		}
	}

	/// Owned descriptor closed on drop.
	struct Fd(libc::c_int);

	impl Fd {
		const fn into_raw(self) -> libc::c_int {
			let fd = self.0;
			std::mem::forget(self);
			fd
		}
	}

	impl Drop for Fd {
		fn drop(&mut self) {
			// SAFETY: self owns this live descriptor and closes it exactly once.
			unsafe { libc::close(self.0) };
		}
	}

	fn c_name(segment: &[u8]) -> Result<CString, ConfineError> {
		CString::new(segment).map_err(|_| ConfineError::Escape)
	}

	/// Split a caller-supplied relative path into normal components.
	fn components(relative: &str) -> Result<Vec<CString>, ConfineError> {
		let path = Path::new(relative);
		if path.is_absolute() {
			return Err(ConfineError::Escape);
		}
		let mut names = Vec::new();
		for component in path.components() {
			match component {
				Component::Normal(segment) => names.push(c_name(segment.as_bytes())?),
				Component::CurDir => {},
				Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
					return Err(ConfineError::Escape);
				},
			}
		}
		Ok(names)
	}

	fn lstat_at(dir: &Fd, name: &CString) -> Result<libc::stat, ConfineError> {
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut st: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: dir is live, name is NUL-terminated, and st is writable.
		if unsafe { libc::fstatat(dir.0, name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
			return Err(last_os_error());
		}
		Ok(st)
	}

	fn fstat(fd: &Fd) -> Result<libc::stat, ConfineError> {
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut st: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: fd is live and st is writable.
		if unsafe { libc::fstat(fd.0, &mut st) } != 0 {
			return Err(last_os_error());
		}
		Ok(st)
	}

	const fn file_type(st: &libc::stat) -> libc::mode_t {
		st.st_mode & libc::S_IFMT
	}

	/// Parse the `"<dev>:<ino>"` identity the caller pinned for the root.
	fn parse_root_id(root_id: &str) -> Result<(u64, u64), ConfineError> {
		let (dev, ino) = root_id.split_once(':').ok_or(ConfineError::Escape)?;
		let dev = dev.parse::<u64>().map_err(|_| ConfineError::Escape)?;
		let ino = ino.parse::<u64>().map_err(|_| ConfineError::Escape)?;
		Ok((dev, ino))
	}

	fn open_root(root: &str, root_id: &str) -> Result<Fd, ConfineError> {
		let (expected_dev, expected_ino) = parse_root_id(root_id)?;
		let root = CString::new(root.as_bytes()).map_err(|_| ConfineError::Escape)?;
		// The root is opened by pathname, so the pathname may name a different
		// directory than the one pinned when the session started. The identity
		// is compared on the opened descriptor itself; a root replaced before
		// or during this open fails instead of becoming the walk origin.
		// SAFETY: root is NUL-terminated and the flags request a directory descriptor.
		let fd =
			unsafe { libc::open(root.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
		if fd < 0 {
			return Err(last_os_error());
		}
		let opened = Fd(fd);
		if stat_identity(&fstat(&opened)?) != (expected_dev, expected_ino) {
			return Err(ConfineError::Escape);
		}
		Ok(opened)
	}

	#[allow(clippy::unnecessary_cast, reason = "libc stat field widths differ between Unix targets")]
	const fn stat_identity(st: &libc::stat) -> (u64, u64) {
		(st.st_dev as u64, st.st_ino as u64)
	}

	fn open_dir_at(dir: &Fd, name: &CString) -> Result<Fd, ConfineError> {
		let st = lstat_at(dir, name)?;
		match file_type(&st) {
			libc::S_IFDIR => {},
			libc::S_IFLNK => return Err(ConfineError::Escape),
			_ => return Err(ConfineError::NotDirectory),
		}
		// SAFETY: dir is live and name is NUL-terminated. O_NOFOLLOW makes a
		// component swapped for a symlink after the lstat fail with ELOOP/ENOTDIR.
		let fd = unsafe {
			libc::openat(
				dir.0,
				name.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
			)
		};
		if fd < 0 {
			let err = io::Error::last_os_error();
			return Err(if err.raw_os_error() == Some(libc::ENOTDIR) {
				ConfineError::Escape
			} else {
				classify(err)
			});
		}
		let opened = Fd(fd);
		let current = fstat(&opened)?;
		if current.st_dev != st.st_dev || current.st_ino != st.st_ino {
			return Err(ConfineError::Escape);
		}
		Ok(opened)
	}

	fn mkdir_at(dir: &Fd, name: &CString) -> Result<(), ConfineError> {
		// SAFETY: dir is live and name is NUL-terminated. mkdirat never follows
		// a symlink at the final component; an existing entry reports EEXIST.
		if unsafe { libc::mkdirat(dir.0, name.as_ptr(), DIRECTORY_MODE) } != 0 {
			let err = io::Error::last_os_error();
			if err.raw_os_error() != Some(libc::EEXIST) {
				return Err(classify(err));
			}
		}
		Ok(())
	}

	/// Walk every directory component of `names` below `root`.
	fn walk_parents(root: Fd, names: &[CString], create: bool) -> Result<Fd, ConfineError> {
		let mut dir = root;
		for name in names {
			dir = match open_dir_at(&dir, name) {
				Ok(next) => next,
				Err(ConfineError::NotFound) if create => {
					mkdir_at(&dir, name)?;
					open_dir_at(&dir, name)?
				},
				Err(error) => return Err(error),
			};
		}
		Ok(dir)
	}

	fn split_leaf(relative: &str) -> Result<(Vec<CString>, CString), ConfineError> {
		let mut names = components(relative)?;
		let leaf = names.pop().ok_or(ConfineError::IsDirectory)?;
		Ok((names, leaf))
	}

	pub fn open_read(root: &str, root_id: &str, relative: &str) -> Result<i32, ConfineError> {
		let (parents, leaf) = split_leaf(relative)?;
		let dir = walk_parents(open_root(root, root_id)?, &parents, false)?;
		let st = lstat_at(&dir, &leaf)?;
		match file_type(&st) {
			libc::S_IFREG => {},
			libc::S_IFLNK => return Err(ConfineError::Escape),
			libc::S_IFDIR => return Err(ConfineError::IsDirectory),
			_ => return Err(ConfineError::NotFile),
		}
		// SAFETY: dir is live and leaf is NUL-terminated. O_NONBLOCK keeps a FIFO
		// swapped in after the lstat from blocking the open.
		let fd = unsafe {
			libc::openat(
				dir.0,
				leaf.as_ptr(),
				libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
			)
		};
		if fd < 0 {
			return Err(last_os_error());
		}
		let opened = Fd(fd);
		let current = fstat(&opened)?;
		if file_type(&current) != libc::S_IFREG
			|| current.st_dev != st.st_dev
			|| current.st_ino != st.st_ino
		{
			return Err(ConfineError::Escape);
		}
		// A hard link is a name for a file, not a path to it: one beneath the root can
		// name a file that is also linked outside it, and no path check can tell. The
		// count is read from the opened descriptor, so a link added after the lstat is
		// still seen.
		if current.st_nlink > 1 {
			return Err(ConfineError::MultiplyLinked);
		}
		// Reads use the descriptor in blocking mode.
		// SAFETY: opened is live; F_GETFL/F_SETFL only change status flags.
		unsafe {
			let flags = libc::fcntl(opened.0, libc::F_GETFL);
			if flags >= 0 {
				libc::fcntl(opened.0, libc::F_SETFL, flags & !libc::O_NONBLOCK);
			}
		}
		Ok(opened.into_raw())
	}

	pub fn unlink(root: &str, root_id: &str, relative: &str) -> Result<(), ConfineError> {
		let (parents, leaf) = split_leaf(relative)?;
		let dir = walk_parents(open_root(root, root_id)?, &parents, false)?;
		match file_type(&lstat_at(&dir, &leaf)?) {
			libc::S_IFLNK => return Err(ConfineError::Escape),
			libc::S_IFDIR => return Err(ConfineError::IsDirectory),
			_ => {},
		}
		// SAFETY: dir is live and leaf is NUL-terminated. unlinkat removes the
		// entry itself and never follows a symlink at the final component.
		if unsafe { libc::unlinkat(dir.0, leaf.as_ptr(), 0) } != 0 {
			return Err(last_os_error());
		}
		Ok(())
	}

	pub fn mkdir_all(root: &str, root_id: &str, relative: &str) -> Result<(), ConfineError> {
		walk_parents(open_root(root, root_id)?, &components(relative)?, true).map(drop)
	}

	fn temp_name(leaf: &CString) -> Result<CString, ConfineError> {
		let nanos = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.map_or(0, |elapsed| elapsed.as_nanos());
		let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
		let suffix = format!(".{}.{nanos:x}.{counter}.gjc-confine.tmp", std::process::id());
		// The temp file is a sibling entry, so its name must fit `TEMP_NAME_MAX` even
		// when the target's own name nearly fills it: keep only as much of the leaf as
		// fits.
		let budget = TEMP_NAME_MAX.saturating_sub(1 + suffix.len());
		let mut kept = leaf.as_bytes();
		if kept.len() > budget {
			let mut cut = budget;
			// Cut on a character boundary: APFS refuses names that are not UTF-8.
			while cut > 0 && kept[cut] & 0xc0 == 0x80 {
				cut -= 1;
			}
			kept = &kept[..cut];
		}
		let mut name = Vec::with_capacity(1 + kept.len() + suffix.len());
		name.push(b'.');
		name.extend_from_slice(kept);
		name.extend_from_slice(suffix.as_bytes());
		c_name(&name)
	}

	fn write_all(fd: &Fd, data: &[u8]) -> Result<(), ConfineError> {
		let mut written = 0;
		while written < data.len() {
			let rest = &data[written..];
			// SAFETY: fd is live and rest points to rest.len() readable bytes.
			let count = unsafe { libc::write(fd.0, rest.as_ptr().cast(), rest.len()) };
			if count < 0 {
				let err = io::Error::last_os_error();
				if err.kind() == io::ErrorKind::Interrupted {
					continue;
				}
				return Err(ConfineError::Io(err));
			}
			written += count as usize;
		}
		Ok(())
	}

	fn unlink_at(dir: &Fd, name: &CString) {
		// SAFETY: dir is live and name is NUL-terminated; cleanup is best effort.
		unsafe { libc::unlinkat(dir.0, name.as_ptr(), 0) };
	}

	struct ExistingTarget {
		stat: libc::stat,
		uid:  libc::uid_t,
		gid:  libc::gid_t,
		acl:  UnixAcl,
	}

	/// Existing target metadata, or `None` when the target does not exist.
	fn existing_target(dir: &Fd, leaf: &CString) -> Result<Option<ExistingTarget>, ConfineError> {
		let st = match lstat_at(dir, leaf) {
			Ok(st) => st,
			Err(ConfineError::NotFound) => return Ok(None),
			Err(error) => return Err(error),
		};
		match file_type(&st) {
			libc::S_IFREG => {},
			libc::S_IFLNK => return Err(ConfineError::Escape),
			libc::S_IFDIR => return Err(ConfineError::IsDirectory),
			_ => return Err(ConfineError::NotFile),
		}
		if st.st_nlink > 1 {
			return Err(ConfineError::HardLinked);
		}
		// rename(2) ignores the target's own permission bits. Opening it for
		// writing (without truncation) keeps a read-only file read-only.
		// SAFETY: dir is live and leaf is NUL-terminated.
		let probe = unsafe {
			libc::openat(
				dir.0,
				leaf.as_ptr(),
				libc::O_WRONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
			)
		};
		if probe < 0 {
			return Err(last_os_error());
		}
		let probe = Fd(probe);
		let current = fstat(&probe)?;
		if file_type(&current) != libc::S_IFREG
			|| current.st_dev != st.st_dev
			|| current.st_ino != st.st_ino
		{
			return Err(ConfineError::Escape);
		}
		if current.st_nlink > 1 {
			return Err(ConfineError::HardLinked);
		}
		let acl = capture_unix_acl(probe.0).map_err(ConfineError::Io)?;
		Ok(Some(ExistingTarget { stat: current, uid: current.st_uid, gid: current.st_gid, acl }))
	}

	#[cfg(target_os = "linux")]
	fn rename_noreplace(dir: &Fd, from: &CString, to: &CString) -> Result<(), ConfineError> {
		// SAFETY: dir is live and both names are NUL-terminated entries of it.
		if unsafe {
			libc::renameat2(dir.0, from.as_ptr(), dir.0, to.as_ptr(), libc::RENAME_NOREPLACE)
		} != 0
		{
			return Err(last_os_error());
		}
		Ok(())
	}

	#[cfg(target_os = "linux")]
	fn rename_exchange(dir: &Fd, from: &CString, to: &CString) -> Result<(), ConfineError> {
		// SAFETY: dir is live and both names are NUL-terminated entries of it.
		if unsafe { libc::renameat2(dir.0, from.as_ptr(), dir.0, to.as_ptr(), libc::RENAME_EXCHANGE) }
			!= 0
		{
			return Err(last_os_error());
		}
		Ok(())
	}

	#[cfg(target_os = "macos")]
	fn rename_noreplace(dir: &Fd, from: &CString, to: &CString) -> Result<(), ConfineError> {
		// SAFETY: dir is live and both names are NUL-terminated entries of it.
		if unsafe { libc::renameatx_np(dir.0, from.as_ptr(), dir.0, to.as_ptr(), libc::RENAME_EXCL) }
			!= 0
		{
			return Err(last_os_error());
		}
		Ok(())
	}

	#[cfg(target_os = "macos")]
	fn rename_exchange(dir: &Fd, from: &CString, to: &CString) -> Result<(), ConfineError> {
		// SAFETY: dir is live and both names are NUL-terminated entries of it.
		if unsafe { libc::renameatx_np(dir.0, from.as_ptr(), dir.0, to.as_ptr(), libc::RENAME_SWAP) }
			!= 0
		{
			return Err(last_os_error());
		}
		Ok(())
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	fn rename_noreplace(_dir: &Fd, _from: &CString, _to: &CString) -> Result<(), ConfineError> {
		Err(ConfineError::Io(io::Error::new(
			io::ErrorKind::Unsupported,
			"conditional exclusive rename is unsupported on this platform",
		)))
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	fn rename_exchange(_dir: &Fd, _from: &CString, _to: &CString) -> Result<(), ConfineError> {
		Err(ConfineError::Io(io::Error::new(
			io::ErrorKind::Unsupported,
			"conditional exchange rename is unsupported on this platform",
		)))
	}

	pub fn write_atomic(
		root: &str,
		root_id: &str,
		relative: &str,
		data: &[u8],
		create_parents: bool,
	) -> Result<(), ConfineError> {
		let (parents, leaf) = split_leaf(relative)?;
		let dir = walk_parents(open_root(root, root_id)?, &parents, create_parents)?;
		let existing = existing_target(&dir, &leaf)?;
		let mode = existing
			.as_ref()
			.map_or(DEFAULT_FILE_MODE, |target| target.stat.st_mode & 0o7777);
		// A replacement for an existing target is staged owner-only until the
		// target's mode and ACL are installed, so a parent default ACL cannot
		// expose the staged bytes first. A new target keeps the umask-applied
		// mode the final entry will have.
		let stage_mode = if existing.is_some() { 0o600 } else { mode };
		for _ in 0..TEMP_CREATE_ATTEMPTS {
			let tmp = temp_name(&leaf)?;
			// SAFETY: dir is live and tmp is NUL-terminated. O_EXCL|O_NOFOLLOW never
			// reuses or follows a pre-existing entry.
			let fd = unsafe {
				libc::openat(
					dir.0,
					tmp.as_ptr(),
					libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW,
					libc::c_uint::from(stage_mode),
				)
			};
			if fd < 0 {
				let err = io::Error::last_os_error();
				if err.raw_os_error() == Some(libc::EEXIST) {
					continue;
				}
				return Err(classify(err));
			}
			let staged = Fd(fd);
			let mut cleanup_temp = true;
			let result = (|| {
				if let Some(target) = existing.as_ref() {
					let created = fstat(&staged)?;
					if created.st_uid != target.uid || created.st_gid != target.gid {
						// SAFETY: staged is live; ownership comes from the target being
						// replaced. Failure fails before publication.
						if unsafe { libc::fchown(staged.0, target.uid, target.gid) } != 0 {
							return Err(last_os_error());
						}
					}
					// SAFETY: staged is live; restores the target mode the umask masked.
					if unsafe { libc::fchmod(staged.0, mode) } != 0 {
						return Err(last_os_error());
					}
					// Install the target ACL before any payload bytes exist, so a reader
					// admitted by an inherited parent ACL cannot observe staged contents.
					target.acl.apply(staged.0).map_err(ConfineError::Io)?;
					let applied = fstat(&staged)?;
					if applied.st_uid != target.uid || applied.st_gid != target.gid {
						return Err(ConfineError::Io(io::Error::other(
							"cannot preserve existing file ownership",
						)));
					}
				}
				#[cfg(test)]
				before_write(staged.0);
				write_all(&staged, data)?;
				if existing.is_some() {
					// Writing clears setuid/setgid bits on POSIX; restore the documented
					// full mode before publication.
					// SAFETY: staged is live.
					if unsafe { libc::fchmod(staged.0, mode) } != 0 {
						return Err(last_os_error());
					}
				}
				// SAFETY: staged is live.
				if unsafe { libc::fsync(staged.0) } != 0 {
					return Err(last_os_error());
				}
				#[cfg(test)]
				before_publish();
				match existing.as_ref() {
					None => {
						rename_noreplace(&dir, &tmp, &leaf)?;
						cleanup_temp = false;
						#[cfg(test)]
						after_publish();
						let staged_stat = fstat(&staged)?;
						let published = lstat_at(&dir, &leaf);
						let published_matches = matches!(
							published,
							Ok(current)
								if file_type(&current) == libc::S_IFREG
									&& current.st_dev == staged_stat.st_dev
									&& current.st_ino == staged_stat.st_ino
						);
						if !published_matches {
							return Err(ConfineError::Io(io::Error::other(
								"staging entry was replaced before or after publication; refusing to \
								 remove a different file",
							)));
						}
					},
					Some(target) => {
						rename_exchange(&dir, &tmp, &leaf)?;
						let displaced = lstat_at(&dir, &tmp);
						let matches = matches!(
							displaced,
							Ok(current)
								if file_type(&current) == libc::S_IFREG
									&& current.st_dev == target.stat.st_dev
									&& current.st_ino == target.stat.st_ino
						);
						let staged_stat = fstat(&staged)?;
						let published = lstat_at(&dir, &leaf);
						let published_matches = matches!(
							published,
							Ok(current)
								if file_type(&current) == libc::S_IFREG
									&& current.st_dev == staged_stat.st_dev
									&& current.st_ino == staged_stat.st_ino
						);
						if !matches || !published_matches {
							#[cfg(test)]
							before_rollback();
							if rename_exchange(&dir, &tmp, &leaf).is_err() {
								cleanup_temp = false;
								return Err(ConfineError::Indeterminate);
							}
							let message = if matches {
								"staging entry was replaced before publication; refusing to overwrite a \
								 different file"
							} else {
								"destination was replaced while staging; refusing to overwrite a different \
								 file"
							};
							return Err(ConfineError::Io(io::Error::other(message)));
						}
						unlink_at(&dir, &tmp);
						cleanup_temp = false;
					},
				}
				Ok(())
			})();
			drop(staged);
			if result.is_err() && cleanup_temp {
				unlink_at(&dir, &tmp);
			}
			return result;
		}
		Err(ConfineError::Io(io::Error::from_raw_os_error(libc::EEXIST)))
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::{
		fs,
		io::Read,
		os::unix::fs::{PermissionsExt, symlink},
		path::{Path, PathBuf},
	};

	use super::unix::{self, to_napi};

	struct Root(PathBuf);

	impl Root {
		fn new() -> Self {
			static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
			let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
			let path =
				std::env::temp_dir().join(format!("gjc-confine-fs-test-{}-{seq}", std::process::id()));
			fs::create_dir_all(&path).expect("create test root");
			Self(path)
		}

		fn path(&self) -> &Path {
			&self.0
		}

		fn id(&self) -> String {
			use std::os::unix::fs::MetadataExt;
			let meta = fs::metadata(&self.0).expect("root metadata");
			format!("{}:{}", meta.dev(), meta.ino())
		}

		fn str(&self) -> &str {
			self.0.to_str().expect("utf8 test root")
		}
	}

	impl Drop for Root {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	fn reason(err: unix::ConfineError) -> String {
		to_napi(err).reason
	}

	#[test]
	fn open_read_opens_regular_files_and_rejects_links_and_root_mismatch() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "confined").expect("write target");
		let fd = unix::open_read(root.str(), &root_id, "target.txt").expect("open regular file");
		// SAFETY: fd is an owned descriptor returned by open_read.
		let mut file = unsafe { <fs::File as std::os::fd::FromRawFd>::from_raw_fd(fd) };
		let mut contents = String::new();
		file
			.read_to_string(&mut contents)
			.expect("read opened file");
		assert_eq!(contents, "confined");

		let outside = std::env::temp_dir().join(format!(
			"gjc-confine-outside-{}-{}",
			root.path().file_name().unwrap().to_string_lossy(),
			target.file_name().unwrap().to_string_lossy()
		));
		fs::write(&outside, "secret").expect("write outside file");
		symlink(&outside, root.path().join("link.txt")).expect("create symlink");
		let err = unix::open_read(root.str(), &root_id, "link.txt").expect_err("symlink rejection");
		assert!(reason(err).contains("confine:escape"));

		fs::hard_link(&target, root.path().join("alias.txt")).expect("create hard link");
		let err =
			unix::open_read(root.str(), &root_id, "alias.txt").expect_err("hard-link rejection");
		assert!(reason(err).contains("confine:multiply_linked"));

		let err = unix::open_read(root.str(), "0:0", "target.txt").expect_err("root mismatch");
		assert!(reason(err).contains("confine:escape"));
		let _ = fs::remove_file(&outside);
	}

	#[test]
	fn write_atomic_preserves_mode_and_rejects_symlink_targets() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).expect("chmod target");
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect("atomic replace");
		assert_eq!(fs::read_to_string(&target).expect("read target"), "new");
		assert_eq!(
			fs::metadata(&target)
				.expect("target metadata")
				.permissions()
				.mode() & 0o777,
			0o600
		);

		let outside = root.path().join("outside.txt");
		fs::write(&outside, "outside").expect("write outside");
		symlink(&outside, root.path().join("link.txt")).expect("create symlink");
		let err = unix::write_atomic(root.str(), &root_id, "link.txt", b"overwrite", false)
			.expect_err("symlink target rejection");
		assert!(reason(err).contains("confine:escape"));
		assert_eq!(fs::read_to_string(&outside).expect("outside unchanged"), "outside");
	}

	#[test]
	fn unlink_and_mkdir_all_reject_final_and_ancestor_symlinks() {
		let root = Root::new();
		let root_id = root.id();
		let regular = root.path().join("regular.txt");
		fs::write(&regular, "remove me").expect("write regular");
		unix::unlink(root.str(), &root_id, "regular.txt").expect("unlink regular file");
		assert!(!regular.exists());

		let outside = root.path().join("outside.txt");
		fs::write(&outside, "outside").expect("write outside");
		symlink(&outside, root.path().join("link.txt")).expect("create final symlink");
		let err =
			unix::unlink(root.str(), &root_id, "link.txt").expect_err("final symlink rejection");
		assert!(reason(err).contains("confine:escape"));
		assert!(root.path().join("link.txt").symlink_metadata().is_ok());

		unix::mkdir_all(root.str(), &root_id, "a/b/c").expect("mkdir_all");
		assert!(root.path().join("a/b/c").is_dir());
		let outside_dir = root.path().join("outside-dir");
		fs::create_dir(&outside_dir).expect("create outside dir");
		symlink(&outside_dir, root.path().join("dir-link")).expect("create dir symlink");
		let err = unix::mkdir_all(root.str(), &root_id, "dir-link/child")
			.expect_err("symlink ancestor rejection");
		assert!(reason(err).contains("confine:escape"));
		assert!(!outside_dir.join("child").exists());
	}

	#[test]
	fn write_atomic_refuses_replaced_staging_entry() {
		let root = Root::new();
		let root_id = root.id();
		let substitute = root.path().join("substitute.txt");
		fs::write(&substitute, "substitute").expect("write substitute");
		let hook_root = root.path().to_path_buf();
		let hook_substitute = substitute.clone();
		unix::set_before_publish_hook(Box::new(move || {
			for entry in fs::read_dir(&hook_root).expect("list root") {
				let path = entry.expect("entry").path();
				if path
					.file_name()
					.and_then(|name| name.to_str())
					.is_some_and(|name| name.ends_with(".gjc-confine.tmp"))
				{
					fs::rename(&hook_substitute, &path).expect("replace staging entry");
				}
			}
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("replaced staging entry must not be published");
		assert!(reason(err).contains("staging entry was replaced"));
		assert_eq!(
			fs::read_to_string(&root.path().join("target.txt")).expect("substitute remains"),
			"substitute"
		);

		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		let replacement = root.path().join("replacement.txt");
		fs::write(&replacement, "replacement").expect("write replacement");
		let hook_root = root.path().to_path_buf();
		let hook_replacement = replacement.clone();
		unix::set_before_publish_hook(Box::new(move || {
			for entry in fs::read_dir(&hook_root).expect("list root") {
				let path = entry.expect("entry").path();
				if path
					.file_name()
					.and_then(|name| name.to_str())
					.is_some_and(|name| name.ends_with(".gjc-confine.tmp"))
				{
					fs::rename(&hook_replacement, &path).expect("replace staging entry");
				}
			}
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("replaced staging entry must not replace target");
		assert!(reason(err).contains("staging entry was replaced"));
		assert_eq!(fs::read_to_string(&target).expect("read restored target"), "old");
	}

	#[test]
	fn write_atomic_refuses_concurrent_destination_replacement() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		let replacement = root.path().join("replacement.txt");
		fs::write(&target, "old").expect("write target");
		fs::write(&replacement, "concurrent").expect("write replacement");
		let hook_target = target.clone();
		unix::set_before_publish_hook(Box::new(move || {
			fs::rename(&replacement, &hook_target).expect("replace target concurrently");
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("concurrent replacement must fail publication");
		assert!(reason(err).contains("replaced while staging"));
		assert_eq!(fs::read_to_string(&target).expect("read concurrent target"), "concurrent");
	}

	#[test]
	fn write_atomic_rollback_failure_reports_indeterminate() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		let replacement = root.path().join("replacement.txt");
		fs::write(&target, "old").expect("write target");
		fs::write(&replacement, "concurrent").expect("write replacement");
		let hook_target = target.clone();
		unix::set_before_publish_hook(Box::new(move || {
			fs::rename(&replacement, &hook_target).expect("replace target concurrently");
		}));
		let root_for_cleanup = root.path().to_path_buf();
		unix::set_before_rollback_hook(Box::new(move || {
			for entry in fs::read_dir(&root_for_cleanup).expect("list root") {
				let path = entry.expect("entry").path();
				let name = path.file_name().unwrap().to_string_lossy().into_owned();
				if name.ends_with(".gjc-confine.tmp") {
					fs::remove_file(&path).expect("remove displaced sibling before rollback");
				}
			}
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("failed rollback must not report an ordinary refusal");
		assert!(
			reason(err).contains("confine:indeterminate"),
			"failed rollback must report an indeterminate publication outcome"
		);
	}

	#[test]
	fn write_atomic_refuses_concurrent_creation() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		let hook_target = target.clone();
		unix::set_before_publish_hook(Box::new(move || {
			fs::write(&hook_target, "concurrent").expect("write concurrent creation");
		}));
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("concurrent creation must fail publication");
		assert_eq!(fs::read_to_string(&target).expect("read concurrent target"), "concurrent");
	}

	#[test]
	fn write_atomic_replacement_after_publication_is_not_deleted() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		let replacement = root.path().join("replacement.txt");
		fs::write(&replacement, "concurrent").expect("write replacement");
		let hook_target = target.clone();
		let hook_replacement = replacement.clone();
		unix::set_after_publish_hook(Box::new(move || {
			fs::rename(&hook_replacement, &hook_target).expect("replace published file");
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("post-publication replacement must fail verification");
		assert!(reason(err).contains("after publication"));
		assert_eq!(
			fs::read_to_string(&target).expect("concurrent replacement must remain"),
			"concurrent"
		);
	}

	#[test]
	fn write_atomic_preserves_special_mode_bits() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		fs::set_permissions(&target, fs::Permissions::from_mode(0o6755)).expect("chmod target");
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect("atomic replace");
		assert_eq!(fs::read_to_string(&target).expect("read target"), "new");
		assert_eq!(
			fs::metadata(&target)
				.expect("target metadata")
				.permissions()
				.mode() & 0o7777,
			0o6755
		);
	}

	#[cfg(target_os = "linux")]
	fn posix_acl_v2(entries: &[(u16, u16, u32)]) -> Vec<u8> {
		let mut acl = 2_u32.to_le_bytes().to_vec();
		for &(tag, perm, id) in entries {
			acl.extend(tag.to_le_bytes());
			acl.extend(perm.to_le_bytes());
			acl.extend(id.to_le_bytes());
		}
		acl
	}

	#[cfg(target_os = "linux")]
	fn linux_xattr(path: &Path, name: &[u8]) -> std::io::Result<Option<Vec<u8>>> {
		use std::{ffi::CString, os::unix::ffi::OsStrExt};
		let path = CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
		let cname = CString::new(name).map_err(std::io::Error::other)?;
		// SAFETY: path and name are NUL-terminated; null/0 is a size query.
		let size = unsafe { libc::getxattr(path.as_ptr(), cname.as_ptr(), std::ptr::null_mut(), 0) };
		if size < 0 {
			let err = std::io::Error::last_os_error();
			return match err.raw_os_error() {
				Some(libc::ENODATA) => Ok(None),
				_ => Err(err),
			};
		}
		let mut value = vec![0u8; usize::try_from(size).map_err(std::io::Error::other)?];
		// SAFETY: path/name are NUL-terminated and value is writable for its size.
		let read = unsafe {
			libc::getxattr(path.as_ptr(), cname.as_ptr(), value.as_mut_ptr().cast(), value.len())
		};
		if read < 0 {
			return Err(std::io::Error::last_os_error());
		}
		value.truncate(read as usize);
		Ok(Some(value))
	}

	#[cfg(target_os = "linux")]
	fn fd_xattr(fd: libc::c_int, name: &[u8]) -> std::io::Result<Option<Vec<u8>>> {
		use std::ffi::CString;
		let cname = CString::new(name).map_err(std::io::Error::other)?;
		// SAFETY: fd is live, name is NUL-terminated, and null/0 is a size query.
		let size = unsafe { libc::fgetxattr(fd, cname.as_ptr(), std::ptr::null_mut(), 0) };
		if size < 0 {
			let err = std::io::Error::last_os_error();
			return match err.raw_os_error() {
				Some(libc::ENODATA) => Ok(None),
				_ => Err(err),
			};
		}
		let mut value = vec![0u8; usize::try_from(size).map_err(std::io::Error::other)?];
		// SAFETY: fd is live, name is NUL-terminated, and value is writable for its
		// size.
		let read =
			unsafe { libc::fgetxattr(fd, cname.as_ptr(), value.as_mut_ptr().cast(), value.len()) };
		if read < 0 {
			return Err(std::io::Error::last_os_error());
		}
		value.truncate(read as usize);
		Ok(Some(value))
	}

	#[cfg(target_os = "linux")]
	fn set_linux_xattr(path: &Path, name: &[u8], value: &[u8]) -> std::io::Result<()> {
		use std::{ffi::CString, os::unix::ffi::OsStrExt};
		let path = CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
		let cname = CString::new(name).map_err(std::io::Error::other)?;
		// SAFETY: path/name are NUL-terminated and value is readable for its size.
		if unsafe {
			libc::setxattr(path.as_ptr(), cname.as_ptr(), value.as_ptr().cast(), value.len(), 0)
		} != 0
		{
			return Err(std::io::Error::last_os_error());
		}
		Ok(())
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn write_atomic_preserves_named_acl_and_denied_owning_group() {
		const ACCESS: &[u8] = b"system.posix_acl_access\0";
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		let acl = posix_acl_v2(&[
			(0x01, 6, u32::MAX),
			(0x02, 6, 65534),
			(0x04, 0, u32::MAX),
			(0x10, 6, u32::MAX),
			(0x20, 0, u32::MAX),
		]);
		if set_linux_xattr(&target, ACCESS, &acl).is_err() {
			return;
		}
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect("atomic replace with ACL");
		assert_eq!(fs::read_to_string(&target).expect("read target"), "new");
		let preserved = linux_xattr(&target, ACCESS)
			.expect("read ACL")
			.expect("ACL preserved");
		assert_eq!(preserved, acl, "named ACL and denied owning-group entry must be preserved");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn write_atomic_installs_target_acl_before_staging_bytes() {
		const ACCESS: &[u8] = b"system.posix_acl_access";
		const DEFAULT: &[u8] = b"system.posix_acl_default";
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");

		// The parent grants a named principal read by default; the target denies
		// it while leaving read in the ACL mask. Without an early target ACL the
		// staged sibling inherits the broader parent ACL and is readable.
		// Entries follow the kernel's required ACL order: user_obj, named user,
		// group_obj, mask, other.
		let default_acl = posix_acl_v2(&[
			(0x01, 7, u32::MAX),
			(0x02, 4, 65534),
			(0x04, 5, u32::MAX),
			(0x10, 5, u32::MAX),
			(0x20, 5, u32::MAX),
		]);
		let target_acl = posix_acl_v2(&[
			(0x01, 6, u32::MAX),
			(0x02, 0, 65534),
			(0x04, 4, u32::MAX),
			(0x10, 4, u32::MAX),
			(0x20, 4, u32::MAX),
		]);
		if set_linux_xattr(root.path(), DEFAULT, &default_acl).is_err()
			|| set_linux_xattr(&target, ACCESS, &target_acl).is_err()
		{
			return;
		}

		let expected = target_acl.clone();
		unix::set_before_write_hook(Box::new(move |fd| {
			assert_eq!(
				fd_xattr(fd, ACCESS).expect("read staged ACL"),
				Some(expected),
				"the target ACL must be installed before any staged bytes exist"
			);
			// SAFETY: zero is a valid initialized representation of stat.
			let mut staged: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: fd is live and staged is writable for its full size.
			assert_eq!(unsafe { libc::fstat(fd, &raw mut staged) }, 0);
			assert_eq!(staged.st_size, 0, "no payload may be staged before the ACL is applied");
		}));
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect("atomic replace with inherited default ACL");
		assert_eq!(fs::read_to_string(&target).expect("read target"), "new");
		assert_eq!(linux_xattr(&target, ACCESS).expect("read ACL"), Some(target_acl));
	}
}
