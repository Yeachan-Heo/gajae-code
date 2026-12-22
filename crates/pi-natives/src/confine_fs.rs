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
/// The bytes are staged through the pinned parent descriptor, synced, and
/// published by an exclusive rename or a rename exchange against that same
/// descriptor. A new file is staged beside its final name; a replacement is
/// staged in an owner-only directory there, and keeps the target's mode,
/// ownership, and ACL. A symlinked,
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

#[cfg(unix)]
pub(crate) use unix::ReplacementTarget;
#[cfg(all(test, unix))]
pub(crate) use unix::{set_before_exchange_hook, set_before_write_hook};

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
		static BEFORE_DISCARD: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
		static BEFORE_MODE: std::cell::RefCell<Option<Box<dyn FnOnce(libc::c_int)>>> =
			const { std::cell::RefCell::new(None) };
		static AFTER_STAGE: std::cell::RefCell<Option<Box<dyn FnOnce(libc::c_int, libc::c_int)>>> =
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
	pub fn set_before_write_hook(hook: Box<dyn FnOnce(libc::c_int)>) {
		BEFORE_WRITE.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	/// Called with the private directory and the staged file it now holds.
	#[cfg(test)]
	pub(super) fn set_after_stage_hook(hook: Box<dyn FnOnce(libc::c_int, libc::c_int)>) {
		AFTER_STAGE.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	#[cfg(test)]
	fn after_stage(dir: libc::c_int, fd: libc::c_int) {
		AFTER_STAGE.with(|slot| {
			if let Some(hook) = slot.borrow_mut().take() {
				hook(dir, fd);
			}
		});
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
	pub(super) fn set_before_discard_hook(hook: Box<dyn FnOnce()>) {
		BEFORE_DISCARD.with(|slot| *slot.borrow_mut() = Some(hook));
	}

	#[cfg(test)]
	fn before_discard() {
		BEFORE_DISCARD.with(|slot| {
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

	/// Remove `name` from the private directory if it is the regular file `id`.
	///
	/// No system call unlinks by identity, so a name other writers use must
	/// never be removed this way: the entry could be replaced after the check.
	fn unlink_private(private: &PrivateDir<'_>, name: &CString, id: (u64, u64)) {
		if names_file(&private.dir, name, id) {
			// SAFETY: the descriptor is live and name is NUL-terminated.
			unsafe { libc::unlinkat(private.dir.0, name.as_ptr(), 0) };
		}
	}

	/// An owner-only directory created beside a file being written.
	///
	/// Nobody else can look a name up in it, so a file staged there cannot be
	/// opened before it carries its final access policy, and no other writer's
	/// save lands on a name that is checked and then removed there.
	struct PrivateDir<'a> {
		parent: &'a Fd,
		name:   CString,
		dir:    Fd,
	}

	impl<'a> PrivateDir<'a> {
		fn create(parent: &'a Fd, leaf: &CString) -> Result<Self, ConfineError> {
			for _ in 0..TEMP_CREATE_ATTEMPTS {
				let name = temp_name(leaf)?;
				// SAFETY: parent is live and name is NUL-terminated.
				if unsafe { libc::mkdirat(parent.0, name.as_ptr(), 0o700) } != 0 {
					let err = io::Error::last_os_error();
					if err.raw_os_error() == Some(libc::EEXIST) {
						continue;
					}
					return Err(classify(err));
				}
				let private = Self { parent, dir: open_dir_at(parent, &name)?, name };
				let stat = fstat(&private.dir)?;
				// SAFETY: geteuid cannot fail.
				if stat.st_uid != unsafe { libc::geteuid() } || stat.st_mode & 0o077 != 0 {
					return Err(ConfineError::Io(io::Error::other(
						"cannot create a private staging directory",
					)));
				}
				// A macOS ACL entry inherited from the parent grants access whatever the
				// mode says, and files created here would inherit it in turn. A descriptor
				// opened before this does not help: each lookup checks the directory again.
				#[cfg(target_os = "macos")]
				FileAcl::clear(private.dir.0).map_err(ConfineError::Io)?;
				return Ok(private);
			}
			Err(ConfineError::Io(io::Error::from_raw_os_error(libc::EEXIST)))
		}

		/// How to find the entry `name` from the parent directory.
		fn describe(&self, name: &CString) -> String {
			format!("{}/{}", self.name.to_string_lossy(), name.to_string_lossy())
		}
	}

	impl Drop for PrivateDir<'_> {
		fn drop(&mut self) {
			// A directory that still holds a file is left in place.
			// SAFETY: parent is live and name is NUL-terminated.
			unsafe { libc::unlinkat(self.parent.0, self.name.as_ptr(), libc::AT_REMOVEDIR) };
		}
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
	fn rename_noreplace(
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
	fn rename_noreplace(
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
	fn rename_noreplace(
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

	/// Publish `staged`, the entry `leaf` of `private`, over the existing target
	/// `target`, the entry `leaf` of the parent.
	///
	/// Both are open files, so neither inode number can be reused while it is
	/// compared here.
	///
	/// The exchange leaves the displaced entry in the private directory. Only
	/// the staged file and the original target are ever moved back or removed:
	/// any other entry was put there by a concurrent writer and is kept.
	fn publish_replacement(
		private: &PrivateDir<'_>,
		leaf: &CString,
		staged: &Fd,
		target: &Fd,
	) -> Result<(), ConfineError> {
		let (dir, tmp) = (private.parent, &private.dir);
		let staged_id = stat_identity(&fstat(staged)?);
		let target_id = stat_identity(&fstat(target)?);
		#[cfg(test)]
		before_exchange();
		rename_exchange(tmp, leaf, dir, leaf)?;
		#[cfg(test)]
		after_publish();
		let indeterminate = || ConfineError::Indeterminate(private.describe(leaf));
		let displaced_target = names_file(tmp, leaf, target_id);
		if !names_file(dir, leaf, staged_id) {
			// Either another writer saved over the published file, or the staged entry
			// was replaced just before the exchange and that entry was published. The
			// two look the same, and in the second the private directory now holds the
			// only copy of the original, so nothing is moved or removed.
			return Err(indeterminate());
		}
		if displaced_target {
			unlink_private(private, leaf, target_id);
			return Ok(());
		}
		// The destination was replaced while staging, so the exchange displaced a
		// concurrent writer's file. Swap it back.
		#[cfg(test)]
		before_rollback();
		if rename_exchange(tmp, leaf, dir, leaf).is_err() {
			return Err(indeterminate());
		}
		if !names_file(tmp, leaf, staged_id) {
			// A later save landed before the swap and was moved to the private
			// directory. Put it back at the destination; both files are kept.
			let _ = rename_exchange(tmp, leaf, dir, leaf);
			return Err(indeterminate());
		}
		Err(ConfineError::Io(io::Error::other(
			"destination was replaced while staging; refusing to overwrite a different file",
		)))
	}

	/// An existing file opened for replacement by [`Self::replace`].
	pub struct ReplacementTarget {
		dir:    Fd,
		leaf:   CString,
		target: ExistingTarget,
	}

	impl ReplacementTarget {
		/// Open the canonical path `target`.
		pub fn open(target: &Path) -> io::Result<Self> {
			use std::os::fd::IntoRawFd;
			let parent = target.parent().ok_or(io::ErrorKind::InvalidInput)?;
			let name = target.file_name().ok_or(io::ErrorKind::InvalidInput)?;
			let dir = Fd(std::fs::File::open(parent)?.into_raw_fd());
			let leaf = CString::new(name.as_bytes())?;
			let target = existing_target(&dir, &leaf)
				.and_then(|target| target.ok_or(ConfineError::NotFound))
				.map_err(to_io)?;
			Ok(Self { dir, leaf, target })
		}

		/// Replace the file's contents with `data`, as [`write_atomic`] does.
		pub fn replace(&self, data: &[u8]) -> io::Result<()> {
			replace_file(&self.dir, &self.leaf, &self.target, data).map_err(to_io)
		}
	}

	fn to_io(error: ConfineError) -> io::Error {
		match error {
			ConfineError::Io(err) => err,
			other => io::Error::other(to_napi(other).reason),
		}
	}

	/// Create the file `name` in `dir`, or `None` when that name is taken.
	fn create_file(
		dir: &Fd,
		name: &CString,
		mode: libc::mode_t,
	) -> Result<Option<Fd>, ConfineError> {
		// SAFETY: dir is live and name is NUL-terminated. O_EXCL|O_NOFOLLOW never
		// reuses or follows a pre-existing entry.
		let fd = unsafe {
			libc::openat(
				dir.0,
				name.as_ptr(),
				libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW,
				libc::c_uint::from(mode),
			)
		};
		if fd >= 0 {
			return Ok(Some(Fd(fd)));
		}
		let err = io::Error::last_os_error();
		if err.raw_os_error() == Some(libc::EEXIST) {
			return Ok(None);
		}
		Err(classify(err))
	}

	fn set_mode(fd: &Fd, mode: libc::mode_t) -> Result<(), ConfineError> {
		// SAFETY: fd is live.
		if unsafe { libc::fchmod(fd.0, mode) } != 0 {
			return Err(last_os_error());
		}
		Ok(())
	}

	/// Sync the staged file and check that its name still refers to it:
	/// publication moves whatever that name holds.
	fn finish_staging(dir: &Fd, name: &CString, staged: &Fd) -> Result<(), ConfineError> {
		// SAFETY: staged is live.
		if unsafe { libc::fsync(staged.0) } != 0 {
			return Err(last_os_error());
		}
		#[cfg(test)]
		before_publish();
		if !names_file(dir, name, stat_identity(&fstat(staged)?)) {
			return Err(ConfineError::Io(io::Error::other(
				"staging entry was replaced before publication; refusing to publish a different file",
			)));
		}
		Ok(())
	}

	/// Replace `target`, the entry `leaf` of `dir`, with a file holding `data`
	/// and the target's ownership, mode, and ACL.
	fn replace_file(
		dir: &Fd,
		leaf: &CString,
		target: &ExistingTarget,
		data: &[u8],
	) -> Result<(), ConfineError> {
		let private = PrivateDir::create(dir, leaf)?;
		let staged = create_file(&private.dir, leaf, 0o600)?
			.ok_or_else(|| ConfineError::Io(io::Error::from_raw_os_error(libc::EEXIST)))?;
		let staged_id = stat_identity(&fstat(&staged)?);
		#[cfg(test)]
		after_stage(private.dir.0, staged.0);
		let mode = target.stat.st_mode & 0o7777;
		let result = (|| {
			let created = fstat(&staged)?;
			if created.st_uid != target.uid || created.st_gid != target.gid {
				// SAFETY: staged is live; ownership comes from the target being
				// replaced. Failure fails before publication.
				if unsafe { libc::fchown(staged.0, target.uid, target.gid) } != 0 {
					return Err(last_os_error());
				}
			}
			// Install the target ACL before the mode and before any payload bytes. A
			// mode change widens the mask of an ACL inherited on Linux.
			target.acl.apply(staged.0).map_err(ConfineError::Io)?;
			#[cfg(test)]
			before_mode(staged.0);
			set_mode(&staged, mode)?;
			let applied = fstat(&staged)?;
			if applied.st_uid != target.uid || applied.st_gid != target.gid {
				return Err(ConfineError::Io(io::Error::other(
					"cannot preserve existing file ownership",
				)));
			}
			#[cfg(test)]
			before_write(staged.0);
			write_all(&staged, data)?;
			// Writing clears setuid/setgid bits on POSIX; restore the documented full
			// mode, and the ACL whose mask a mode change can alter.
			set_mode(&staged, mode)?;
			target.acl.apply(staged.0).map_err(ConfineError::Io)?;
			finish_staging(&private.dir, leaf, &staged)?;
			publish_replacement(&private, leaf, &staged, &target.file)
		})();
		if result.is_err() {
			unlink_private(&private, leaf, staged_id);
		}
		result
	}

	/// Remove the staged file `tmp` after a failed creation.
	///
	/// Another writer may have renamed its own file onto the name, so whatever
	/// the name holds is first moved where it can be checked and removed safely,
	/// and moved back when it is not the staged file.
	fn discard_staged(dir: &Fd, tmp: &CString, staged: &Fd) -> Result<(), ConfineError> {
		let staged_id = stat_identity(&fstat(staged)?);
		if !names_file(dir, tmp, staged_id) {
			return Ok(());
		}
		// A full volume may have no room for the directory while the bytes remain.
		// SAFETY: staged is live and was never published.
		unsafe { libc::ftruncate(staged.0, 0) };
		let private = PrivateDir::create(dir, tmp)?;
		#[cfg(test)]
		before_discard();
		// SAFETY: both directories are live and tmp is NUL-terminated.
		if unsafe { libc::renameat(dir.0, tmp.as_ptr(), private.dir.0, tmp.as_ptr()) } != 0 {
			return Err(last_os_error());
		}
		if names_file(&private.dir, tmp, staged_id) {
			unlink_private(&private, tmp, staged_id);
			return Ok(());
		}
		rename_noreplace(&private.dir, tmp, dir, tmp)
			.map_err(|_| ConfineError::Indeterminate(private.describe(tmp)))
	}

	/// Create `leaf` in `dir`, where it does not exist, with `data`.
	///
	/// The file is staged beside its final name, with the mode and the inherited
	/// ACL it keeps.
	fn create_new(dir: &Fd, leaf: &CString, data: &[u8]) -> Result<(), ConfineError> {
		for _ in 0..TEMP_CREATE_ATTEMPTS {
			let tmp = temp_name(leaf)?;
			let Some(staged) = create_file(dir, &tmp, DEFAULT_FILE_MODE)? else {
				continue;
			};
			let staged_id = stat_identity(&fstat(&staged)?);
			#[cfg(test)]
			before_write(staged.0);
			let written = write_all(&staged, data).and_then(|()| finish_staging(dir, &tmp, &staged));
			let result = written.and_then(|()| rename_noreplace(dir, &tmp, dir, leaf));
			if let Err(error) = result {
				return Err(match discard_staged(dir, &tmp, &staged) {
					Err(lost @ ConfineError::Indeterminate(_)) => lost,
					_ => error,
				});
			}
			#[cfg(test)]
			after_publish();
			if !names_file(dir, leaf, staged_id) {
				return Err(ConfineError::Io(io::Error::other(
					"destination was replaced after publication; the entry now there was left in place",
				)));
			}
			return Ok(());
		}
		Err(ConfineError::Io(io::Error::from_raw_os_error(libc::EEXIST)))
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
		match existing_target(&dir, &leaf)? {
			Some(target) => replace_file(&dir, &leaf, &target, data),
			None => create_new(&dir, &leaf, data),
		}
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
			let staging = staging_entries(&hook_root).pop().expect("staging entry");
			fs::rename(&hook_substitute, staging).expect("replace staging entry");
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
			let staging = staging_entries(&hook_root).pop().expect("staging entry");
			fs::rename(&hook_replacement, staging).expect("replace staging entry");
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

	/// Staged and displaced files: beside the target, or in a private directory
	/// there.
	pub fn staging_entries(root: &Path) -> Vec<PathBuf> {
		let list = |dir: &Path| -> Vec<PathBuf> {
			fs::read_dir(dir)
				.expect("list directory")
				.map(|entry| entry.expect("entry").path())
				.collect()
		};
		let mut entries: Vec<PathBuf> = list(root)
			.into_iter()
			.filter(|path| path.to_string_lossy().ends_with(".gjc-confine.tmp"))
			.flat_map(|path| {
				if path.is_dir() {
					list(&path)
				} else {
					vec![path]
				}
			})
			.collect();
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
		let message = reason(err);
		assert!(message.contains("confine:indeterminate"));
		assert_eq!(
			fs::read_to_string(&target).expect("the later save must remain"),
			"concurrent",
			"rollback must not swap the later save away"
		);
		assert_eq!(staging_contents(root.path()), vec!["old".to_owned()], "the original is kept too");
		let kept = staging_entries(root.path()).pop().expect("kept original");
		let kept = kept
			.strip_prefix(root.path())
			.unwrap()
			.to_string_lossy()
			.into_owned();
		assert!(message.contains(&kept), "the error names the kept file: {message}");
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
			let displaced = staging_entries(&root_for_cleanup)
				.pop()
				.expect("displaced entry");
			fs::remove_file(displaced).expect("remove displaced entry before rollback");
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

	#[test]
	fn write_atomic_discards_nothing_but_its_own_staged_file() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		let foreign = root.path().join("foreign.txt");
		fs::write(&foreign, "foreign").expect("write foreign file");
		let hook_target = target.clone();
		unix::set_before_publish_hook(Box::new(move || {
			fs::write(&hook_target, "concurrent").expect("create the target first");
		}));
		let hook_root = root.path().to_path_buf();
		unix::set_before_discard_hook(Box::new(move || {
			// The identity check has passed; removal by name would delete this file.
			let staging = staging_entries(&hook_root).pop().expect("staging entry");
			fs::rename(&foreign, staging).expect("replace staging entry");
		}));
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect_err("concurrent creation must fail publication");
		assert_eq!(fs::read_to_string(&target).expect("read target"), "concurrent");
		assert_eq!(staging_contents(root.path()), vec!["foreign".to_owned()]);
		assert_eq!(fs::read_dir(root.path()).expect("list root").count(), 2, "no directory is left");
	}

	#[test]
	fn write_atomic_leaves_nothing_beside_the_target() {
		let root = Root::new();
		let root_id = root.id();
		let long_name = "n".repeat(255);
		for name in ["target.txt", long_name.as_str()] {
			for data in ["created", "replaced"] {
				unix::write_atomic(root.str(), &root_id, name, data.as_bytes(), false).expect("write");
				assert_eq!(fs::read_to_string(root.path().join(name)).expect("read"), data);
			}
		}
		assert_eq!(fs::read_dir(root.path()).expect("list root").count(), 2);
	}

	/// A reader that opens the staged file before the target's ACL is on it
	/// keeps a descriptor to the bytes written later, so no grant may ever be
	/// there.
	#[cfg(target_os = "macos")]
	#[test]
	fn write_atomic_stages_where_no_inherited_acl_applies() {
		let root = Root::new();
		let root_id = root.id();
		let target = root.path().join("target.txt");
		fs::write(&target, "old").expect("write target");
		let granted = std::process::Command::new("/bin/chmod")
			.args(["+a", "everyone allow read,search,list,file_inherit,directory_inherit"])
			.arg(root.path())
			.status()
			.expect("run chmod");
		if !granted.success() {
			return;
		}
		let checked = std::rc::Rc::new(std::cell::Cell::new(false));
		let hook_checked = checked.clone();
		let hook_root = root.path().to_path_buf();
		unix::set_after_stage_hook(Box::new(move |dir, fd| {
			assert_eq!(macos_acl_entries(dir), 0, "the private directory must grant nobody access");
			let staging = staging_entries(&hook_root).pop().expect("staged file");
			let private = fs::metadata(staging.parent().unwrap()).expect("private directory");
			assert_eq!(private.permissions().mode() & 0o777, 0o700);
			assert_eq!(macos_acl_entries(fd), 0, "the staged file must be created without a grant");
			hook_checked.set(true);
		}));
		unix::write_atomic(root.str(), &root_id, "target.txt", b"new", false)
			.expect("atomic replace under an inheriting parent");
		assert!(checked.get());
		assert_eq!(fs::read_to_string(&target).expect("read target"), "new");
		// A new file has no policy of its own and keeps what the parent hands down.
		unix::write_atomic(root.str(), &root_id, "created.txt", b"new", false).expect("create");
		let created = fs::File::open(root.path().join("created.txt")).expect("open created");
		assert!(macos_acl_entries(std::os::fd::AsRawFd::as_raw_fd(&created)) > 0);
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
}
