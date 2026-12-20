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

	/// Existing target metadata, or `None` when the target does not exist.
	fn existing_target(dir: &Fd, leaf: &CString) -> Result<Option<libc::stat>, ConfineError> {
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
		drop(Fd(probe));
		Ok(Some(st))
	}

	fn same_target(
		dir: &Fd,
		leaf: &CString,
		expected: Option<&libc::stat>,
	) -> Result<bool, ConfineError> {
		match (lstat_at(dir, leaf), expected) {
			(Err(ConfineError::NotFound), None) => Ok(true),
			(Ok(_), None) | (Err(ConfineError::NotFound), Some(_)) => Ok(false),
			(Ok(current), Some(expected)) => Ok(file_type(&current) == libc::S_IFREG
				&& current.st_dev == expected.st_dev
				&& current.st_ino == expected.st_ino),
			(Err(error), _) => Err(error),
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
			.map_or(DEFAULT_FILE_MODE, |st| st.st_mode & 0o7777);
		for _ in 0..TEMP_CREATE_ATTEMPTS {
			let tmp = temp_name(&leaf)?;
			// SAFETY: dir is live and tmp is NUL-terminated. O_EXCL|O_NOFOLLOW never
			// reuses or follows a pre-existing entry.
			let fd = unsafe {
				libc::openat(
					dir.0,
					tmp.as_ptr(),
					libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW,
					libc::c_uint::from(mode),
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
			let result = (|| {
				write_all(&staged, data)?;
				if existing.is_some() {
					// SAFETY: staged is live; restores the target mode the umask masked.
					if unsafe { libc::fchmod(staged.0, mode) } != 0 {
						return Err(last_os_error());
					}
				}
				// SAFETY: staged is live.
				if unsafe { libc::fsync(staged.0) } != 0 {
					return Err(last_os_error());
				}
				if !same_target(&dir, &leaf, existing.as_ref())? {
					return Err(ConfineError::Io(io::Error::other(
						"destination was replaced while staging; refusing to overwrite a different file",
					)));
				}
				// SAFETY: dir is live and both names are NUL-terminated entries of it.
				if unsafe { libc::renameat(dir.0, tmp.as_ptr(), dir.0, leaf.as_ptr()) } != 0 {
					return Err(last_os_error());
				}
				Ok(())
			})();
			drop(staged);
			if result.is_err() {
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
}
