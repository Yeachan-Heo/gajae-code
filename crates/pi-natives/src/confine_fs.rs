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
//! operation instead of redirecting it; an unlink removes a final symlink
//! itself without following it.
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
/// through the pinned parent descriptor, synced, and published by an
/// exclusive rename or a rename exchange against that same descriptor. An
/// existing target keeps its mode, ownership, and ACL. A symlinked,
/// hard-linked, or non-regular target is rejected. Missing parent directories
/// are created only when `create_parents` is set. When another process replaces
/// the destination during publication, the call fails and keeps that process's
/// file; the error names a sibling entry that may hold another version. The
/// volume must support exclusive and exchange renames; one that does not fails
/// with `confine:unsupported`.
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
///
/// A symlink at a parent component fails the operation. A symlink at the final
/// component is removed itself and never followed, so its target, inside the
/// root or not, is left untouched.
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

#[cfg(all(test, unix))]
pub(crate) use unix::set_before_exchange_hook;
#[cfg(unix)]
pub(crate) use unix::{cleanup_staging_dir, discard_staged, file_identity, publish_staged};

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

	use crate::file_acl::FileAcl;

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
		static BEFORE_EXCHANGE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
		static BEFORE_ROLLBACK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
		static BEFORE_MODE: std::cell::RefCell<Option<Box<dyn FnOnce(libc::c_int)>>> =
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
	pub fn set_before_exchange_hook(hook: Box<dyn FnOnce()>) {
		BEFORE_EXCHANGE.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	#[cfg(test)]
	pub(super) fn set_before_rollback_hook(hook: Box<dyn FnOnce()>) {
		BEFORE_ROLLBACK.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	#[cfg(test)]
	pub(super) fn set_before_mode_hook(hook: Box<dyn FnOnce(libc::c_int)>) {
		BEFORE_MODE.with(|slot| *slot.borrow_mut() = Some(hook));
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
	fn before_exchange() {
		BEFORE_EXCHANGE.with(|slot| {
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
	fn before_mode(fd: libc::c_int) {
		BEFORE_MODE.with(|slot| {
			if let Some(hook) = slot.borrow_mut().take() {
				hook(fd);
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
		Indeterminate(String),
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
			ConfineError::Indeterminate(staging) => format!(
				"confine:indeterminate: another process changed the destination during publication; \
				 check the destination and {staging} beside it, which may hold another version"
			),
			ConfineError::Io(err) => {
				let code = err.raw_os_error().unwrap_or(0);
				let reason = match code {
					libc::EACCES | libc::EPERM => "permission_denied",
					libc::EROFS => "read_only",
					// The volume lacks the exclusive or exchange rename publication needs.
					libc::ENOTSUP => "unsupported",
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
		if file_type(&lstat_at(&dir, &leaf)?) == libc::S_IFDIR {
			return Err(ConfineError::IsDirectory);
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

	/// Create an owner-only, ACL-stripped private staging directory beneath
	/// `parent`. A named stage inside a shared parent can inherit a read ACE
	/// that the target denies, so macOS staging must stay in a non-searchable
	/// location until the target ACL is installed.
	fn create_private_stage_dir(parent: &Fd) -> Result<(Fd, CString), ConfineError> {
		for _ in 0..TEMP_CREATE_ATTEMPTS {
			let nanos = SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.map_or(0, |elapsed| elapsed.as_nanos());
			let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
			let name = c_name(
				format!(".gjc-confine-stage-{}-{nanos:x}-{counter}", std::process::id()).as_bytes(),
			)?;
			// SAFETY: parent is live and name is NUL-terminated.
			if unsafe { libc::mkdirat(parent.0, name.as_ptr(), 0o700) } != 0 {
				let err = io::Error::last_os_error();
				if err.raw_os_error() == Some(libc::EEXIST) {
					continue;
				}
				return Err(classify(err));
			}
			let dir = open_dir_at(parent, &name)?;
			FileAcl::clear_inherited(dir.0).map_err(ConfineError::Io)?;
			// SAFETY: dir is live; ensure the private directory stays owner-only.
			if unsafe { libc::fchmod(dir.0, 0o700) } != 0 {
				return Err(last_os_error());
			}
			return Ok((dir, name));
		}
		Err(ConfineError::Io(io::Error::from_raw_os_error(libc::EEXIST)))
	}

	fn remove_stage_dir(parent: &Fd, name: &CString) {
		// SAFETY: parent is live and name is NUL-terminated. AT_REMOVEDIR removes
		// only an empty directory and never follows a symlink.
		unsafe {
			libc::unlinkat(parent.0, name.as_ptr(), libc::AT_REMOVEDIR);
		}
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

	/// Whether `name` in `dir` is the regular file with identity `id`.
	fn names_file(dir: &Fd, name: &CString, id: (u64, u64)) -> bool {
		matches!(
			lstat_at(dir, name),
			Ok(st) if file_type(&st) == libc::S_IFREG && stat_identity(&st) == id
		)
	}

	/// Remove `name` from `dir` only while it names the regular file `id`, and
	/// report whether it was removed.
	///
	/// Another process may rename its own file onto a name this write uses, so
	/// cleanup never unlinks by name alone. No system call unlinks by identity;
	/// the window between the identity check and `unlinkat` is the residual.
	fn unlink_if_names(dir: &Fd, name: &CString, id: (u64, u64)) -> bool {
		// SAFETY: dir is live and name is NUL-terminated.
		names_file(dir, name, id) && unsafe { libc::unlinkat(dir.0, name.as_ptr(), 0) } == 0
	}

	struct ExistingTarget {
		/// Held through publication: while it is open the inode cannot be freed,
		/// so no other file can take over its number and pass for the original.
		file: Fd,
		stat: libc::stat,
		uid:  libc::uid_t,
		gid:  libc::gid_t,
		acl:  FileAcl,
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
		let acl = FileAcl::capture(probe.0).map_err(ConfineError::Io)?;
		Ok(Some(ExistingTarget {
			file: probe,
			stat: current,
			uid: current.st_uid,
			gid: current.st_gid,
			acl,
		}))
	}

	/// A Linux volume without `renameat2` flags answers `EINVAL`, an old kernel
	/// `ENOSYS`; both mean what macOS reports as `ENOTSUP`.
	#[cfg(target_os = "linux")]
	fn rename_flags_error() -> ConfineError {
		let err = io::Error::last_os_error();
		match err.raw_os_error() {
			Some(libc::EINVAL | libc::ENOSYS) => {
				ConfineError::Io(io::Error::from_raw_os_error(libc::ENOTSUP))
			},
			_ => classify(err),
		}
	}

	#[cfg(target_os = "linux")]
	fn rename_noreplace_across(
		from_dir: &Fd,
		from: &CString,
		to_dir: &Fd,
		to: &CString,
	) -> Result<(), ConfineError> {
		// SAFETY: both directories are live and both names are NUL-terminated.
		if unsafe {
			libc::renameat2(from_dir.0, from.as_ptr(), to_dir.0, to.as_ptr(), libc::RENAME_NOREPLACE)
		} != 0
		{
			return Err(rename_flags_error());
		}
		Ok(())
	}

	#[cfg(target_os = "linux")]
	fn rename_exchange(
		from_dir: &Fd,
		from: &CString,
		to_dir: &Fd,
		to: &CString,
	) -> Result<(), ConfineError> {
		// SAFETY: both directories are live and both names are NUL-terminated.
		if unsafe {
			libc::renameat2(from_dir.0, from.as_ptr(), to_dir.0, to.as_ptr(), libc::RENAME_EXCHANGE)
		} != 0
		{
			return Err(rename_flags_error());
		}
		Ok(())
	}

	#[cfg(target_os = "macos")]
	fn rename_noreplace_across(
		from_dir: &Fd,
		from: &CString,
		to_dir: &Fd,
		to: &CString,
	) -> Result<(), ConfineError> {
		// SAFETY: both directories are live and both names are NUL-terminated.
		if unsafe {
			libc::renameatx_np(from_dir.0, from.as_ptr(), to_dir.0, to.as_ptr(), libc::RENAME_EXCL)
		} != 0
		{
			return Err(last_os_error());
		}
		Ok(())
	}

	#[cfg(target_os = "macos")]
	fn rename_exchange(
		from_dir: &Fd,
		from: &CString,
		to_dir: &Fd,
		to: &CString,
	) -> Result<(), ConfineError> {
		// SAFETY: both directories are live and both names are NUL-terminated.
		if unsafe {
			libc::renameatx_np(from_dir.0, from.as_ptr(), to_dir.0, to.as_ptr(), libc::RENAME_SWAP)
		} != 0
		{
			return Err(last_os_error());
		}
		Ok(())
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	fn rename_noreplace_across(
		_from_dir: &Fd,
		_from: &CString,
		_to_dir: &Fd,
		_to: &CString,
	) -> Result<(), ConfineError> {
		Err(ConfineError::Io(io::Error::new(
			io::ErrorKind::Unsupported,
			"conditional exclusive rename is unsupported on this platform",
		)))
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	fn rename_exchange(
		_from_dir: &Fd,
		_from: &CString,
		_to_dir: &Fd,
		_to: &CString,
	) -> Result<(), ConfineError> {
		Err(ConfineError::Io(io::Error::new(
			io::ErrorKind::Unsupported,
			"conditional exchange rename is unsupported on this platform",
		)))
	}

	const REPLACED_AFTER_PUBLICATION: &str =
		"destination was replaced after publication; the entry now there was left in place";

	/// Publish the staged file `staged_id` at `leaf`, which did not exist.
	fn publish_new(
		stage_dir: &Fd,
		dir: &Fd,
		tmp: &CString,
		leaf: &CString,
		staged_id: (u64, u64),
	) -> Result<(), ConfineError> {
		rename_noreplace_across(stage_dir, tmp, dir, leaf)?;
		#[cfg(test)]
		after_publish();
		if !names_file(dir, leaf, staged_id) {
			return Err(ConfineError::Io(io::Error::other(REPLACED_AFTER_PUBLICATION)));
		}
		Ok(())
	}

	/// Publish the staged file `staged` over the existing target `target`.
	///
	/// Both are open files, so neither inode number can be reused while it is
	/// compared here.
	///
	/// The exchange leaves the displaced entry at the staging name. Only the
	/// staged file and the original target are ever moved back or removed: any
	/// other entry was put there by a concurrent writer and stays where it is.
	fn publish_replacement(
		stage_dir: &Fd,
		dir: &Fd,
		tmp: &CString,
		leaf: &CString,
		staged: &Fd,
		target: &Fd,
	) -> Result<(), ConfineError> {
		let staged_id = stat_identity(&fstat(staged)?);
		let target_id = stat_identity(&fstat(target)?);
		#[cfg(test)]
		before_exchange();
		rename_exchange(stage_dir, tmp, dir, leaf)?;
		#[cfg(test)]
		after_publish();
		let indeterminate = || ConfineError::Indeterminate(tmp.to_string_lossy().into_owned());
		let displaced_target = names_file(stage_dir, tmp, target_id);
		if !names_file(dir, leaf, staged_id) {
			// Either another writer saved over the published file, or the staging name
			// was replaced just before the exchange and that entry was published. The
			// two look the same, and in the second the staging name now holds the
			// only copy of the original, so nothing is moved or removed.
			return Err(indeterminate());
		}
		if displaced_target {
			// The displaced original is inside this operation's private staging
			// directory, not the shared destination directory.
			if !unlink_if_names(stage_dir, tmp, target_id) {
				return Err(indeterminate());
			}
			return Ok(());
		}
		// The destination was replaced while staging, so the exchange displaced a
		// concurrent writer's file. Swap it back.
		#[cfg(test)]
		before_rollback();
		if rename_exchange(stage_dir, tmp, dir, leaf).is_err() {
			return Err(indeterminate());
		}
		if !names_file(stage_dir, tmp, staged_id) {
			// A later save landed before the swap and was moved to the staging name.
			// Put it back at the destination; both files are kept.
			let _ = rename_exchange(stage_dir, tmp, dir, leaf);
			return Err(indeterminate());
		}
		Err(ConfineError::Io(io::Error::other(
			"destination was replaced while staging; refusing to overwrite a different file",
		)))
	}

	/// `(dev, ino)` of an open file.
	pub fn file_identity(file: &std::fs::File) -> io::Result<(u64, u64)> {
		use std::os::unix::fs::MetadataExt;
		let metadata = file.metadata()?;
		Ok((metadata.dev(), metadata.ino()))
	}

	fn sibling_names(parent: &std::fs::File, tmp: &std::path::Path) -> io::Result<(Fd, CString)> {
		use std::os::unix::ffi::OsStrExt;
		let name = tmp.file_name().ok_or(io::ErrorKind::InvalidInput)?;
		Ok((owned_fd(parent)?, CString::new(name.as_bytes())?))
	}

	fn owned_fd(file: &std::fs::File) -> io::Result<Fd> {
		use std::os::fd::IntoRawFd;
		Ok(Fd(file.try_clone()?.into_raw_fd()))
	}

	/// Publish the staged sibling `tmp`, open as `staged`, over `target`, open
	/// as `target_file`. Both are entries of `parent`. The identity checks and
	/// race handling are those of [`write_atomic`].
	pub fn publish_staged(
		parent: &std::fs::File,
		tmp: &std::path::Path,
		target: &std::path::Path,
		staged: &std::fs::File,
		target_file: &std::fs::File,
	) -> io::Result<()> {
		let tmp_parent = std::fs::File::open(
			tmp.parent()
				.ok_or_else(|| io::Error::other("staging path has no parent"))?,
		)?;
		let (stage_dir, tmp_name) = sibling_names(&tmp_parent, tmp)?;
		let (dir, leaf) = sibling_names(parent, target)?;
		if !names_file(&stage_dir, &tmp_name, file_identity(staged)?) {
			return Err(io::Error::other(
				"staging entry was replaced before publication; refusing to publish a different file",
			));
		}
		publish_replacement(
			&stage_dir,
			&dir,
			&tmp_name,
			&leaf,
			&owned_fd(staged)?,
			&owned_fd(target_file)?,
		)
		.map_err(|err| match err {
			ConfineError::Io(err) => err,
			other => io::Error::other(to_napi(other).reason),
		})
	}

	/// Remove the staged sibling `tmp` only while it still names `staged_id`.
	pub fn discard_staged(parent: &std::fs::File, tmp: &std::path::Path, staged_id: (u64, u64)) {
		if let Ok(tmp_parent) = std::fs::File::open(match tmp.parent() {
			Some(parent) => parent,
			None => return,
		}) && let Ok((dir, name)) = sibling_names(&tmp_parent, tmp)
		{
			unlink_if_names(&dir, &name, staged_id);
		}
		let _ = parent;
	}

	/// Remove the now-empty private staging directory that held `tmp`, if it is
	/// distinct from the target's parent directory.
	pub fn cleanup_staging_dir(parent: &std::fs::File, tmp: &std::path::Path) {
		use std::os::unix::fs::MetadataExt;
		let Some(tmp_parent) = tmp.parent() else {
			return;
		};
		let same = match (
			tmp_parent
				.metadata()
				.ok()
				.map(|meta| (meta.dev(), meta.ino())),
			parent.metadata().ok().map(|meta| (meta.dev(), meta.ino())),
		) {
			(Some(left), Some(right)) => left == right,
			_ => false,
		};
		if !same {
			let _ = std::fs::remove_dir(tmp_parent);
		}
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
		let (stage_dir, stage_name) = create_private_stage_dir(&dir)?;
		for _ in 0..TEMP_CREATE_ATTEMPTS {
			let tmp = temp_name(&leaf)?;
			// SAFETY: stage_dir is private and live, and tmp is NUL-terminated.
			// O_EXCL|O_NOFOLLOW never reuses or follows a pre-existing entry.
			let fd = unsafe {
				libc::openat(
					stage_dir.0,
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
			// Every later move or removal of the staging name is bound to this
			// identity. Without it the entry cannot be told from a substitute, so it
			// is left in place.
			let staged_id = stat_identity(&fstat(&staged)?);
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
					// Install the target ACL before the mode and before any payload bytes.
					// The staged inode may carry an ACL inherited from the parent; a mode
					// change widens that ACL's mask and would briefly admit a principal the
					// target denies, who could keep the descriptor and read later bytes.
					target.acl.apply(staged.0).map_err(ConfineError::Io)?;
					#[cfg(test)]
					before_mode(staged.0);
					// SAFETY: staged is live; restores the target mode the umask masked.
					if unsafe { libc::fchmod(staged.0, mode) } != 0 {
						return Err(last_os_error());
					}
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
				// Publication moves whatever the staging name holds, and any process that
				// can write the parent can rename its own file onto that name.
				if !names_file(&stage_dir, &tmp, staged_id) {
					return Err(ConfineError::Io(io::Error::other(
						"staging entry was replaced before publication; refusing to publish a different \
						 file",
					)));
				}
				match existing.as_ref() {
					None => publish_new(&stage_dir, &dir, &tmp, &leaf, staged_id),
					Some(target) => {
						publish_replacement(&stage_dir, &dir, &tmp, &leaf, &staged, &target.file)
					},
				}
			})();
			if result.is_err() {
				// Only the unpublished staged file is this write's to remove. Whatever
				// else the staging name holds now came from another writer. `staged` is
				// still open, so its inode number cannot have been reused.
				unlink_if_names(&stage_dir, &tmp, staged_id);
			}
			drop(staged);
			remove_stage_dir(&dir, &stage_name);
			return result;
		}
		remove_stage_dir(&dir, &stage_name);
		Err(ConfineError::Io(io::Error::from_raw_os_error(libc::EEXIST)))
	}
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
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
	fn unlink_removes_a_final_symlink_itself_and_mkdir_all_rejects_symlink_ancestors() {
		let root = Root::new();
		let root_id = root.id();
		let regular = root.path().join("regular.txt");
		fs::write(&regular, "remove me").expect("write regular");
		unix::unlink(root.str(), &root_id, "regular.txt").expect("unlink regular file");
		assert!(!regular.exists());

		let outside = std::env::temp_dir().join(format!(
			"gjc-confine-unlink-target-{}",
			root.path().file_name().unwrap().to_string_lossy()
		));
		fs::write(&outside, "outside").expect("write outside");
		symlink(&outside, root.path().join("link.txt")).expect("create final symlink");
		unix::unlink(root.str(), &root_id, "link.txt").expect("remove the final symlink");
		assert!(root.path().join("link.txt").symlink_metadata().is_err());
		assert_eq!(fs::read_to_string(&outside).expect("the link target is not followed"), "outside");
		fs::remove_file(&outside).expect("remove outside target");

		let inner = root.path().join("inner");
		fs::create_dir(&inner).expect("create inner dir");
		fs::write(inner.join("kept.txt"), "kept").expect("write kept");
		symlink(&inner, root.path().join("inner-link")).expect("create dir symlink ancestor");
		let err = unix::unlink(root.str(), &root_id, "inner-link/kept.txt")
			.expect_err("symlink ancestor rejection");
		assert!(reason(err).contains("confine:escape"));
		assert!(inner.join("kept.txt").exists());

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
			for path in staging_entries(&hook_root) {
				fs::rename(&hook_substitute, &path).expect("replace staging entry");
			}
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("replaced staging entry must not be published");
		assert!(reason(err).contains("staging entry was replaced"));
		assert!(!root.path().join("target.txt").exists(), "the substitute must not be published");
		assert_eq!(
			staging_contents(root.path()),
			vec!["substitute".to_owned()],
			"the substitute is another writer's file and must not be removed"
		);
		for path in staging_entries(root.path()) {
			fs::remove_file(path).expect("clear substitute");
		}

		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		let replacement = root.path().join("replacement.txt");
		fs::write(&replacement, "replacement").expect("write replacement");
		let hook_root = root.path().to_path_buf();
		let hook_replacement = replacement.clone();
		unix::set_before_publish_hook(Box::new(move || {
			for path in staging_entries(&hook_root) {
				fs::rename(&hook_replacement, &path).expect("replace staging entry");
			}
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("replaced staging entry must not replace target");
		assert!(reason(err).contains("staging entry was replaced"));
		assert_eq!(fs::read_to_string(&target).expect("read untouched target"), "old");
		assert_eq!(staging_contents(root.path()), vec!["replacement".to_owned()]);
	}

	/// Removes `target` and creates another file there, as a concurrent save
	/// may. Filesystems such as ext4 give the new file the old inode number at
	/// once unless the original is still open, so this also checks that it is.
	pub fn recreate_and_assert_pinned(target: PathBuf) -> Box<dyn FnOnce()> {
		use std::os::unix::fs::MetadataExt;
		Box::new(move || {
			let original = fs::metadata(&target).expect("stat target");
			fs::remove_file(&target).expect("remove target");
			fs::write(&target, "concurrent").expect("recreate target");
			let pinned = (0..1024).any(|fd| {
				// SAFETY: zero is a valid initialized representation of stat.
				let mut st: libc::stat = unsafe { std::mem::zeroed() };
				// SAFETY: st is writable; a closed descriptor only fails with EBADF.
				let open = unsafe { libc::fstat(fd, &raw mut st) } == 0;
				#[allow(clippy::unnecessary_cast, reason = "st_dev is i32 on macOS and u64 on Linux")]
				let same = st.st_dev as u64 == original.dev() && st.st_ino as u64 == original.ino();
				open && same
			});
			assert!(pinned, "the original must stay open until publication ends");
		})
	}

	fn staging_entries(root: &Path) -> Vec<PathBuf> {
		fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
			for entry in fs::read_dir(dir).expect("list root") {
				let path = entry.expect("entry").path();
				if path.is_dir() {
					walk(&path, out);
				} else if path
					.file_name()
					.and_then(|name| name.to_str())
					.is_some_and(|name| name.ends_with(".gjc-confine.tmp"))
				{
					out.push(path);
				}
			}
		}
		let mut entries = Vec::new();
		walk(root, &mut entries);
		entries.sort();
		entries
	}

	fn staging_contents(root: &Path) -> Vec<String> {
		staging_entries(root)
			.iter()
			.map(|path| fs::read_to_string(path).expect("read staging entry"))
			.collect()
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
		assert!(staging_entries(root.path()).is_empty(), "the rolled-back staged file is removed");
	}

	#[test]
	fn write_atomic_keeps_a_file_recreated_at_the_target_while_staging() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		unix::set_before_exchange_hook(recreate_and_assert_pinned(target.clone()));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("a recreated target must fail publication");
		assert!(reason(err).contains("replaced while staging"));
		assert_eq!(fs::read_to_string(&target).expect("read target"), "concurrent");
		assert!(staging_entries(root.path()).is_empty());
	}

	#[test]
	fn write_atomic_keeps_a_replacement_made_after_the_exchange() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		let replacement = root.path().join("replacement.txt");
		fs::write(&target, "old").expect("write target");
		fs::write(&replacement, "concurrent").expect("write replacement");
		let hook_target = target.clone();
		unix::set_after_publish_hook(Box::new(move || {
			fs::rename(&replacement, &hook_target).expect("save over the published file");
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("a replacement after publication must be reported");
		assert!(reason(err).contains("confine:indeterminate"));
		assert_eq!(
			fs::read_to_string(&target).expect("the later save must remain"),
			"concurrent",
			"rollback must not swap the later save away"
		);
		assert_eq!(staging_contents(root.path()), vec!["old".to_owned()], "the original is kept too");
	}

	#[test]
	fn write_atomic_keeps_the_original_when_staging_is_replaced_before_the_exchange() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		let foreign = root.path().join("foreign.txt");
		fs::write(&target, "old").expect("write target");
		fs::write(&foreign, "foreign").expect("write foreign file");
		let hook_root = root.path().to_path_buf();
		unix::set_before_exchange_hook(Box::new(move || {
			let staging = staging_entries(&hook_root).pop().expect("staging entry");
			fs::rename(&foreign, staging).expect("replace staging entry");
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("a replaced staging entry must be reported");
		assert!(reason(err).contains("confine:indeterminate"));
		assert_eq!(fs::read_to_string(&target).expect("read target"), "foreign");
		assert_eq!(
			staging_contents(root.path()),
			vec!["old".to_owned()],
			"the only copy of the original must not be removed"
		);
	}

	#[test]
	fn write_atomic_cleanup_spares_a_file_moved_onto_the_staging_name() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		let replacement = root.path().join("replacement.txt");
		let foreign = root.path().join("foreign.txt");
		fs::write(&target, "old").expect("write target");
		fs::write(&replacement, "concurrent").expect("write replacement");
		fs::write(&foreign, "foreign").expect("write foreign file");
		let hook_target = target.clone();
		unix::set_before_publish_hook(Box::new(move || {
			fs::rename(&replacement, &hook_target).expect("replace target concurrently");
		}));
		// A third writer saves over the published name before the rollback, so the
		// swap back moves its file onto the staging name.
		let published = target.clone();
		unix::set_before_rollback_hook(Box::new(move || {
			fs::rename(&foreign, &published).expect("save over the published file");
		}));
		let err = unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("an interrupted rollback must be reported");
		assert!(reason(err).contains("confine:indeterminate"));
		assert_eq!(
			fs::read_to_string(&target).expect("read target"),
			"foreign",
			"the newest save is live"
		);
		assert_eq!(staging_contents(root.path()), vec!["concurrent".to_owned()]);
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
			for path in staging_entries(&root_for_cleanup) {
				fs::remove_file(&path).expect("remove displaced sibling before rollback");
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
		unix::set_before_mode_hook(Box::new(move |fd| {
			assert_eq!(
				fd_xattr(fd, ACCESS).expect("read staged ACL"),
				Some(expected),
				"a mode change on the inherited ACL would widen its mask; the target ACL must come \
				 first"
			);
		}));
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

	/// Number of entries in the extended ACL of `fd`.
	#[cfg(target_os = "macos")]
	fn macos_acl_entries(fd: libc::c_int) -> usize {
		unsafe extern "C" {
			fn acl_get_fd(fd: libc::c_int) -> *mut libc::c_void;
			fn acl_get_entry(
				acl: *mut libc::c_void,
				entry_id: libc::c_int,
				entry: *mut *mut libc::c_void,
			) -> libc::c_int;
			fn acl_free(object: *mut libc::c_void) -> libc::c_int;
		}
		const ACL_FIRST_ENTRY: libc::c_int = 0;
		const ACL_NEXT_ENTRY: libc::c_int = -1;
		// SAFETY: fd is live; a non-null result is an owned ACL freed below.
		let acl = unsafe { acl_get_fd(fd) };
		if acl.is_null() {
			return 0;
		}
		let mut entry = std::ptr::null_mut();
		let mut count = 0;
		// SAFETY: acl is live and entry is writable.
		while unsafe {
			acl_get_entry(
				acl,
				if count == 0 {
					ACL_FIRST_ENTRY
				} else {
					ACL_NEXT_ENTRY
				},
				&raw mut entry,
			)
		} == 0
		{
			count += 1;
		}
		// SAFETY: acl is the allocation returned by acl_get_fd.
		unsafe { acl_free(acl) };
		count
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn write_atomic_installs_target_acl_before_mode_and_bytes_on_macos() {
		use std::os::fd::AsRawFd;
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		// Every file created in the root inherits an entry granting everyone read;
		// the target, created before it, carries no ACL.
		let granted = std::process::Command::new("/bin/chmod")
			.args(["+a", "everyone allow read,file_inherit"])
			.arg(root.path())
			.status()
			.expect("run chmod");
		let probe = root.path().join("probe");
		fs::write(&probe, "").expect("write probe");
		let inherits = macos_acl_entries(fs::File::open(&probe).expect("open probe").as_raw_fd()) > 0;
		if !granted.success() || !inherits {
			return;
		}
		unix::set_before_mode_hook(Box::new(|fd| {
			assert_eq!(macos_acl_entries(fd), 0, "the inherited grant must be gone before the mode");
		}));
		unix::set_before_write_hook(Box::new(|fd| {
			assert_eq!(macos_acl_entries(fd), 0, "the inherited grant must be gone before the bytes");
		}));
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect("atomic replace under an inheriting parent");
		assert_eq!(fs::read_to_string(&target).expect("read target"), "new");
		assert_eq!(macos_acl_entries(fs::File::open(&target).expect("open target").as_raw_fd()), 0);
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn macos_staging_hides_inherited_read_ace_from_parent_on_macos() {
		use std::os::fd::AsRawFd;
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		let granted = std::process::Command::new("/bin/chmod")
			.args(["+a", "everyone allow read,file_inherit"])
			.arg(root.path())
			.status()
			.expect("run chmod");
		if !granted.success() {
			return;
		}
		let probe = root.path().join("probe");
		fs::write(&probe, "").expect("write probe");
		if macos_acl_entries(fs::File::open(&probe).expect("open probe").as_raw_fd()) == 0 {
			return;
		}
		let hook_root = root.path().to_path_buf();
		unix::set_before_mode_hook(Box::new(move |fd| {
			assert_eq!(macos_acl_entries(fd), 0, "staging must not inherit the parent read ACE");
			// The staging file lives inside an owner-only, ACL-free private directory,
			// so a principal denied by the target policy cannot open it (or retain a
			// pre-policy descriptor) before the target ACL is installed.
			assert!(
				staging_entries(&hook_root).is_empty(),
				"no staging entry may be visible in the shared parent before policy installation"
			);
			let stages: Vec<PathBuf> = fs::read_dir(&hook_root)
				.expect("list root")
				.map(|entry| entry.expect("entry").path())
				.filter(|path| {
					path
						.file_name()
						.and_then(|name| name.to_str())
						.is_some_and(|name| name.starts_with(".gjc-confine-stage-"))
				})
				.collect();
			assert_eq!(stages.len(), 1, "one private staging directory");
			let metadata = fs::metadata(&stages[0]).expect("stage metadata");
			assert_eq!(metadata.permissions().mode() & 0o777, 0o700);
			let dir = fs::File::open(&stages[0]).expect("open stage directory");
			assert_eq!(macos_acl_entries(dir.as_raw_fd()), 0, "stage directory must have no ACL");
		}));
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect("atomic replace under an inheriting parent");
		assert_eq!(fs::read_to_string(&target).expect("read target"), "new");
	}
}
