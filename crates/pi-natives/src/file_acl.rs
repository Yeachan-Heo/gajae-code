//! A file's extended access policy, carried from a target to its replacement.
//!
//! An atomic replacement stages a sibling file and renames it over the target.
//! The staged inode starts with whatever ACL the parent directory hands down,
//! not the target's, so a replacement installs the target's ACL (and, on
//! Linux, its `security.selinux` label) before any payload bytes exist.

use std::io;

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

#[cfg(target_os = "linux")]
const POSIX_ACL_ACCESS_XATTR: &[u8] = b"system.posix_acl_access\0";

#[cfg(target_os = "linux")]
const POSIX_ACL_DEFAULT_XATTR: &[u8] = b"system.posix_acl_default\0";

#[cfg(target_os = "linux")]
const SELINUX_CONTEXT_XATTR: &[u8] = b"security.selinux\0";

/// The extended access policy captured from an open file.
pub struct FileAcl {
	#[cfg(target_os = "linux")]
	access:  Option<Vec<u8>>,
	#[cfg(target_os = "linux")]
	selinux: Option<Vec<u8>>,
	#[cfg(target_os = "macos")]
	acl:     Option<MacAcl>,
}

#[cfg(target_os = "linux")]
fn read_xattr(fd: libc::c_int, name: &[u8]) -> io::Result<Option<Vec<u8>>> {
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
	let mut value =
		vec![
			0u8;
			usize::try_from(size)
				.map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "xattr value is too large"))?
		];
	if value.is_empty() {
		return Ok(Some(value));
	}
	// SAFETY: fd is live, name is NUL-terminated, and value is writable for its
	// full length.
	let read =
		unsafe { libc::fgetxattr(fd, name.as_ptr().cast(), value.as_mut_ptr().cast(), value.len()) };
	if read < 0 {
		return Err(io::Error::last_os_error());
	}
	if read as usize != value.len() {
		return Err(io::Error::other("xattr changed while reading"));
	}
	Ok(Some(value))
}

impl FileAcl {
	/// Remove inherited ACL state from the open directory `fd` so entries
	/// created inside it start without an inherited access grant.
	#[cfg(target_os = "linux")]
	pub fn clear_inherited(fd: libc::c_int) -> io::Result<()> {
		for name in [POSIX_ACL_ACCESS_XATTR, POSIX_ACL_DEFAULT_XATTR] {
			// SAFETY: fd is live and name is NUL-terminated.
			if unsafe { libc::fremovexattr(fd, name.as_ptr().cast()) } != 0 {
				let err = io::Error::last_os_error();
				if !matches!(err.raw_os_error(), Some(libc::ENODATA | libc::EOPNOTSUPP)) {
					return Err(err);
				}
			}
		}
		Ok(())
	}

	/// Remove inherited ACL state from the open directory `fd` so entries
	/// created inside it start without an inherited access grant.
	#[cfg(target_os = "macos")]
	pub fn clear_inherited(fd: libc::c_int) -> io::Result<()> {
		// SAFETY: creates an empty owned ACL allocation freed below.
		let empty = unsafe { acl_init(0) };
		if empty.is_null() {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: fd is live and empty is a live ACL allocation.
		let result = unsafe { acl_set_fd(fd, empty) };
		let err = (result != 0).then(io::Error::last_os_error);
		// SAFETY: this owns the empty ACL allocation.
		unsafe { acl_free(empty) };
		match err {
			Some(err) if err.raw_os_error() != Some(libc::ENOTSUP) => Err(err),
			_ => Ok(()),
		}
	}

	/// Remove inherited ACL state from the open directory `fd` so entries
	/// created inside it start without an inherited access grant.
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	pub fn clear_inherited(_fd: libc::c_int) -> io::Result<()> {
		Ok(())
	}

	/// Capture the ACL of the open file `fd`.
	#[cfg(target_os = "linux")]
	pub fn capture(fd: libc::c_int) -> io::Result<Self> {
		let access = match read_xattr(fd, POSIX_ACL_ACCESS_XATTR)? {
			Some(acl) if acl.is_empty() => {
				return Err(io::Error::new(
					io::ErrorKind::InvalidData,
					"POSIX access ACL has an empty value",
				));
			},
			value => value,
		};
		let selinux = read_xattr(fd, SELINUX_CONTEXT_XATTR)?;
		Ok(Self { access, selinux })
	}

	/// Capture the ACL of the open file `fd`.
	#[cfg(target_os = "macos")]
	pub fn capture(fd: libc::c_int) -> io::Result<Self> {
		// SAFETY: fd is live; a non-null result is an owned ACL allocation freed
		// by MacAcl.
		let acl = unsafe { acl_get_fd(fd) };
		if acl.is_null() {
			let err = io::Error::last_os_error();
			return match err.raw_os_error() {
				Some(libc::ENOENT | libc::ENOTSUP) => Ok(Self { acl: None }),
				_ => Err(err),
			};
		}
		Ok(Self { acl: Some(MacAcl(acl)) })
	}

	/// Capture the ACL of the open file `fd`.
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	pub fn capture(_fd: libc::c_int) -> io::Result<Self> {
		Err(io::Error::new(io::ErrorKind::Unsupported, "cannot preserve POSIX ACL on this platform"))
	}

	/// Install this ACL on the open file `fd`, replacing the one it has.
	#[cfg(target_os = "linux")]
	pub fn apply(&self, fd: libc::c_int) -> io::Result<()> {
		for (name, value) in [
			(POSIX_ACL_ACCESS_XATTR, self.access.as_deref()),
			(SELINUX_CONTEXT_XATTR, self.selinux.as_deref()),
		] {
			if read_xattr(fd, name)?.as_deref() == value {
				continue;
			}
			if let Some(bytes) = value {
				// SAFETY: fd is live, name is NUL-terminated, and bytes is readable for
				// its full length.
				if unsafe {
					libc::fsetxattr(fd, name.as_ptr().cast(), bytes.as_ptr().cast(), bytes.len(), 0)
				} != 0
				{
					return Err(io::Error::last_os_error());
				}
				continue;
			}
			// SAFETY: fd is live and name is NUL-terminated.
			if unsafe { libc::fremovexattr(fd, name.as_ptr().cast()) } != 0 {
				let err = io::Error::last_os_error();
				if !matches!(err.raw_os_error(), Some(libc::ENODATA | libc::EOPNOTSUPP)) {
					return Err(err);
				}
			}
		}
		Ok(())
	}

	/// Install this ACL on the open file `fd`, replacing the one it has.
	#[cfg(target_os = "macos")]
	pub fn apply(&self, fd: libc::c_int) -> io::Result<()> {
		let acl = if let Some(acl) = &self.acl {
			acl.0
		} else {
			// SAFETY: creates an empty owned ACL allocation freed below.
			let empty = unsafe { acl_init(0) };
			if empty.is_null() {
				return Err(io::Error::last_os_error());
			}
			empty
		};
		// SAFETY: fd is live and acl is a live ACL allocation.
		let result = unsafe { acl_set_fd(fd, acl) };
		let err = (result != 0).then(io::Error::last_os_error);
		if self.acl.is_none() {
			// SAFETY: this owns the empty ACL allocation created above.
			unsafe { acl_free(acl) };
		}
		match err {
			// Without an ACL to restore, a volume that has none is already right.
			Some(err) if self.acl.is_some() || err.raw_os_error() != Some(libc::ENOTSUP) => Err(err),
			_ => Ok(()),
		}
	}

	/// Install this ACL on the open file `fd`, replacing the one it has.
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	pub fn apply(&self, _fd: libc::c_int) -> io::Result<()> {
		Err(io::Error::new(io::ErrorKind::Unsupported, "cannot preserve POSIX ACL on this platform"))
	}
}
