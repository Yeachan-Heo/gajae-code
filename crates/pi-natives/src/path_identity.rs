//! Canonical directory identity and fail-closed path security helpers.

#[cfg(any(unix, test))]
use std::io::{self, Read};
use std::{
	ffi::{OsStr, OsString},
	panic::{AssertUnwindSafe, catch_unwind},
	path::{Component, Path, PathBuf},
	sync::{
		Arc, OnceLock,
		atomic::{AtomicBool, Ordering},
		mpsc::{SyncSender, sync_channel},
	},
};

use napi::{
	JsString,
	bindgen_prelude::{BigInt, Either, Uint8Array},
};
use napi_derive::napi;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

use crate::{recovery_fs::RecoveryFsIdentity, task};

#[cfg(any(windows, test))]
#[repr(align(4))]
struct WindowsSid([u8; 16]);

#[cfg(any(windows, test))]
const WINDOWS_BUILTIN_ADMINISTRATORS_SID: WindowsSid = WindowsSid([
	0x01, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x20, 0x00, 0x00, 0x00, 0x20, 0x02, 0x00, 0x00,
]);

/// Windows may create a managed root while elevated, leaving it owned by the
/// built-in Administrators group. The DACL is validated separately before use.
#[cfg(any(windows, test))]
fn is_trusted_windows_owner_sid(
	mut owner_matches_sid: impl FnMut(&[u8]) -> bool,
	current_user_sid: &[u8],
) -> bool {
	owner_matches_sid(current_user_sid)
		|| owner_matches_sid(WINDOWS_BUILTIN_ADMINISTRATORS_SID.0.as_slice())
}

#[cfg(any(windows, test))]
const WINDOWS_LOCAL_SYSTEM_SID: WindowsSid = WindowsSid([
	0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x12, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

/// Access bits that let a principal change an executable's bytes, metadata, or
/// security. `SYNCHRONIZE`, `READ_CONTROL`, and the read/execute bits are
/// deliberately absent: deriving this mask from `FILE_ALL_ACCESS` (which
/// carries `SYNCHRONIZE`) made every ordinary `(RX)` ACE look write-capable
/// (#6096). Generic bits are listed explicitly because an ACE may store them
/// unmapped.
#[cfg(any(windows, test))]
const EXECUTABLE_WRITE_CAPABLE_MASK: u32 = 0x0000_0002 // FILE_WRITE_DATA
	| 0x0000_0004 // FILE_APPEND_DATA
	| 0x0000_0010 // FILE_WRITE_EA
	| 0x0000_0040 // FILE_DELETE_CHILD
	| 0x0000_0100 // FILE_WRITE_ATTRIBUTES
	| 0x0001_0000 // DELETE
	| 0x0004_0000 // WRITE_DAC
	| 0x0008_0000 // WRITE_OWNER
	| 0x0200_0000 // MAXIMUM_ALLOWED
	| 0x1000_0000 // GENERIC_ALL
	| 0x4000_0000; // GENERIC_WRITE

/// Whether an ACCESS_ALLOWED ACE for `ace_sid` is acceptable on an executable
/// the updater will publish or retire. Read/execute grants are acceptable for
/// any principal. Write-capable grants are acceptable only for principals that
/// already hold full authority over the user's profile: the current user, the
/// built-in Administrators group, and LocalSystem — exactly what a default
/// `%LOCALAPPDATA%` DACL inherits. Any other write grant (Users, Authenticated
/// Users, Everyone, a sandbox capability SID, …) is a shared-write exposure.
#[cfg(any(windows, test))]
fn executable_ace_is_safe(
	mask: u32,
	mut ace_matches_sid: impl FnMut(&[u8]) -> bool,
	current_user_sid: &[u8],
) -> bool {
	mask & EXECUTABLE_WRITE_CAPABLE_MASK == 0
		|| is_trusted_windows_owner_sid(&mut ace_matches_sid, current_user_sid)
		|| ace_matches_sid(WINDOWS_LOCAL_SYSTEM_SID.0.as_slice())
}

#[cfg(test)]
mod windows_executable_ace_tests {
	use super::{
		WINDOWS_BUILTIN_ADMINISTRATORS_SID, WINDOWS_LOCAL_SYSTEM_SID, executable_ace_is_safe,
	};

	const CURRENT_USER_SID: [u8; 12] =
		[0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x15, 0x00, 0x00, 0x00];
	// S-1-5-32-545 BUILTIN\Users and S-1-1-0 Everyone.
	const USERS_SID: [u8; 16] = [
		0x01, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x20, 0x00, 0x00, 0x00, 0x21, 0x02, 0x00,
		0x00,
	];
	const EVERYONE_SID: [u8; 12] =
		[0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00];

	const FILE_ALL_ACCESS: u32 = 0x001f_01ff;
	// What icacls prints as (RX): FILE_GENERIC_READ | FILE_GENERIC_EXECUTE.
	const READ_EXECUTE: u32 = 0x0012_00a9;
	const MODIFY: u32 = 0x0013_01bf;
	const GENERIC_READ_EXECUTE: u32 = 0x8000_0000 | 0x2000_0000;
	const GENERIC_WRITE: u32 = 0x4000_0000;
	const GENERIC_ALL: u32 = 0x1000_0000;

	fn safe_for(mask: u32, ace_sid: &[u8]) -> bool {
		executable_ace_is_safe(mask, |trusted| trusted == ace_sid, &CURRENT_USER_SID)
	}

	#[test]
	fn read_execute_grants_are_safe_for_any_principal() {
		// #6096: SYNCHRONIZE inside (RX) must not make a read-only ACE write-capable.
		for sid in [USERS_SID.as_slice(), EVERYONE_SID.as_slice()] {
			assert!(safe_for(READ_EXECUTE, sid));
			assert!(safe_for(GENERIC_READ_EXECUTE, sid));
			assert!(safe_for(0x0010_0000, sid), "SYNCHRONIZE alone is not a write grant");
			assert!(safe_for(0x0002_0000, sid), "READ_CONTROL alone is not a write grant");
		}
	}

	#[test]
	fn default_profile_full_control_principals_are_trusted() {
		// A default %LOCALAPPDATA% DACL inherits SYSTEM:(F) and Administrators:(F).
		for sid in [
			CURRENT_USER_SID.as_slice(),
			WINDOWS_BUILTIN_ADMINISTRATORS_SID.0.as_slice(),
			WINDOWS_LOCAL_SYSTEM_SID.0.as_slice(),
		] {
			assert!(safe_for(FILE_ALL_ACCESS, sid));
			assert!(safe_for(GENERIC_ALL, sid));
		}
	}

	#[test]
	fn write_grants_to_other_principals_stay_refused() {
		for mask in [
			FILE_ALL_ACCESS,
			MODIFY,
			GENERIC_WRITE,
			GENERIC_ALL,
			0x0000_0002, // FILE_WRITE_DATA
			0x0000_0004, // FILE_APPEND_DATA
			0x0000_0010, // FILE_WRITE_EA
			0x0000_0100, // FILE_WRITE_ATTRIBUTES
			0x0001_0000, // DELETE
			0x0004_0000, // WRITE_DAC
			0x0008_0000, // WRITE_OWNER
			READ_EXECUTE | 0x0000_0002,
		] {
			assert!(!safe_for(mask, &USERS_SID), "0x{mask:08X} for Users must be refused");
			assert!(!safe_for(mask, &EVERYONE_SID), "0x{mask:08X} for Everyone must be refused");
		}
	}
}

#[cfg(test)]
mod windows_owner_sid_tests {
	use super::{WINDOWS_BUILTIN_ADMINISTRATORS_SID, is_trusted_windows_owner_sid};

	const CURRENT_USER_SID: [u8; 12] =
		[0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x15, 0x00, 0x00, 0x00];
	const UNTRUSTED_OWNER_SID: [u8; 12] =
		[0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x16, 0x00, 0x00, 0x00];
	const BUILTIN_ADMINISTRATORS_SID: [u8; 16] = [
		0x01, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x20, 0x00, 0x00, 0x00, 0x20, 0x02, 0x00,
		0x00,
	];
	const NEARBY_UNTRUSTED_GROUP_SID: [u8; 16] = [
		0x01, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x20, 0x00, 0x00, 0x00, 0x30, 0x02, 0x00,
		0x00,
	];

	fn is_trusted_owner(owner_sid: &[u8]) -> bool {
		is_trusted_windows_owner_sid(|trusted_sid| trusted_sid == owner_sid, &CURRENT_USER_SID)
	}

	#[test]
	fn accepts_current_user_and_builtin_administrators_but_rejects_other_owners() {
		assert_eq!(WINDOWS_BUILTIN_ADMINISTRATORS_SID.0, BUILTIN_ADMINISTRATORS_SID,);
		assert!(is_trusted_owner(&CURRENT_USER_SID));
		assert!(is_trusted_owner(&BUILTIN_ADMINISTRATORS_SID));
		assert!(!is_trusted_owner(&UNTRUSTED_OWNER_SID));
		assert!(!is_trusted_owner(&NEARBY_UNTRUSTED_GROUP_SID));
	}
}

/// Classification of a read-only retained-publication observation.
#[napi(object)]
pub struct NativeBrokerPublicationObservation {
	pub kind: String,
}

/// Result of a retained positional heartbeat write or sync.
#[napi(object)]
pub struct NativeBrokerPublicationOperation {
	pub kind: String,
}
#[napi(object)]
pub struct NativeBrokerRestartIntent {
	pub request_id: String,
	pub lease:      String,
	pub expires_at: i64,
}

/// Existing file-identity cross-bind (never a secret) that authorizes a
/// successor to remove a predecessor's restart-intent slot it never itself
/// prepared.
#[napi(object)]
pub struct NativeBrokerRestartIntentIdentity {
	pub dev: BigInt,
	pub ino: BigInt,
}

/// Retained descriptors plus the serialization state for the two blocking
/// primitives.
///
/// `writer` is acquired **only** on the libuv blocking pool. It is held across
/// an unbounded `pwrite`/`fsync`, so any JS-thread path that took it would
/// inherit that stall -- which is the whole failure this type exists to avoid
/// (#4704). Observation and close therefore never touch it: they need the
/// descriptors, not the write ordering.
struct RetainedPublicationHandle {
	publication: publication::RetainedPublication,
	writer:      Mutex<()>,
	closed:      AtomicBool,
}

impl RetainedPublicationHandle {
	/// Run one blocking primitive under the single-writer lock. Never call this
	/// from the JS thread.
	fn write_serialized(
		&self,
		operation: impl FnOnce(&publication::RetainedPublication) -> String,
	) -> String {
		let _writer = self.writer.lock();
		// Close wins every race it enters: an unresolved worker must not commit a
		// heartbeat against authority the owner has already given up.
		if self.closed.load(Ordering::Acquire) {
			return "closed".to_owned();
		}
		operation(&self.publication)
	}
}

/// Retained no-follow authority for the SDK publication namespace.
#[napi]
pub struct NativeRetainedBrokerPublication {
	/// Locked only long enough to clone or take the pointer, never across native
	/// I/O, so acquiring it is bounded by memory access alone.
	handle: Mutex<Option<Arc<RetainedPublicationHandle>>>,
}

impl NativeRetainedBrokerPublication {
	fn retain(publication: publication::RetainedPublication) -> Self {
		Self {
			handle: Mutex::new(Some(Arc::new(RetainedPublicationHandle {
				publication,
				writer: Mutex::new(()),
				closed: AtomicBool::new(false),
			}))),
		}
	}

	fn acquire(&self) -> Option<Arc<RetainedPublicationHandle>> {
		self.handle.lock().clone()
	}

	/// Drive the pool's heartbeat body on the calling thread. Test-only: nothing
	/// in production may run this off the blocking pool.
	#[cfg(test)]
	fn heartbeat_blocking(&self, heartbeat_at: &str) -> String {
		run_heartbeat(self.acquire(), heartbeat_at)
	}

	/// Drive the pool's sync body on the calling thread. Test-only.
	#[cfg(test)]
	fn sync_blocking(&self) -> String {
		run_sync(self.acquire())
	}
}

/// The heartbeat body the blocking pool runs, shared with native lifecycle
/// tests so they exercise the production path rather than a copy of it.
fn run_heartbeat(handle: Option<Arc<RetainedPublicationHandle>>, heartbeat_at: &str) -> String {
	handle.map_or_else(
		|| "closed".to_owned(),
		|handle| handle.write_serialized(|publication| publication.heartbeat(heartbeat_at)),
	)
}

/// The sync body the blocking pool runs.
fn run_sync(handle: Option<Arc<RetainedPublicationHandle>>) -> String {
	handle.map_or_else(
		|| "closed".to_owned(),
		|handle| handle.write_serialized(publication::RetainedPublication::sync),
	)
}

/// The read-only observation body the blocking pool runs for the watchdog.
fn run_observe(handle: Option<Arc<RetainedPublicationHandle>>) -> String {
	handle.map_or_else(
		|| "ambiguous".to_owned(),
		|handle| {
			if handle.closed.load(Ordering::Acquire) {
				"ambiguous".to_owned()
			} else {
				handle.publication.observe()
			}
		},
	)
}

#[napi]
impl NativeRetainedBrokerPublication {
	/// Read-only observation. Deliberately synchronous: it is the authority
	/// boundary that must not admit an await between proof and effect. It reads
	/// descriptor identity only -- no write, no fsync -- and never takes the
	/// writer lock, so an unresolved heartbeat cannot block it.
	#[napi]
	pub fn observe(&self) -> NativeBrokerPublicationObservation {
		NativeBrokerPublicationObservation {
			kind: self.acquire().map_or_else(
				|| "ambiguous".to_owned(),
				|handle| {
					if handle.closed.load(Ordering::Acquire) {
						"ambiguous".to_owned()
					} else {
						handle.publication.observe()
					}
				},
			),
		}
	}

	/// Read-only observation on the libuv blocking pool for watchdog paths.
	#[napi]
	pub fn observe_async(&self) -> task::Promise<NativeBrokerPublicationObservation> {
		let handle = self.acquire();
		task::blocking("broker_publication_observe", (), move |_| {
			Ok(NativeBrokerPublicationObservation { kind: run_observe(handle) })
		})
	}

	/// Positional heartbeat write on the libuv blocking pool. The write is an
	/// unbounded `pwrite` against retained authority: on the JS thread a stalled
	/// filesystem would freeze the whole process, including the timers that are
	/// supposed to notice the stall.
	#[napi]
	pub fn heartbeat_async(
		&self,
		heartbeat_at: String,
	) -> task::Promise<NativeBrokerPublicationOperation> {
		let handle = self.acquire();
		task::blocking("broker_publication_heartbeat", (), move |_| {
			Ok(NativeBrokerPublicationOperation { kind: run_heartbeat(handle, &heartbeat_at) })
		})
	}

	/// `fsync` on the libuv blocking pool. It returns when the device says so,
	/// which is never bounded, so it may not run on the JS thread either.
	#[napi]
	pub fn sync_async(&self) -> task::Promise<NativeBrokerPublicationOperation> {
		let handle = self.acquire();
		task::blocking("broker_publication_sync", (), move |_| {
			Ok(NativeBrokerPublicationOperation { kind: run_sync(handle) })
		})
	}

	/// Give up discovery, owner record, lock directory, and SDK root authority.
	///
	/// Detaches the handle without waiting for anything: an unresolved worker
	/// keeps its own `Arc` alive, observes the closed flag, and returns `closed`
	/// without committing, and the descriptors are released when that last
	/// reference drops on the pool thread. A shutdown blocked behind an
	/// unbounded write is exactly the wedge this must not reproduce.
	#[napi]
	pub fn close(&self) -> NativeBrokerPublicationOperation {
		// The guard is dropped on this statement, before the flag store, so the
		// handle lock is never held across anything but the take itself.
		let detached = self.handle.lock().take();
		if let Some(handle) = detached {
			handle.closed.store(true, Ordering::Release);
		}
		NativeBrokerPublicationOperation { kind: "closed".to_owned() }
	}

	/// Owner-side prepare: exclusively creates the retained restart-intent slot
	/// and keeps its descriptor open, so a later commit/cancel from this same
	/// process never reopens by name.
	#[napi]
	pub fn prepare_restart_intent_async(
		&self,
		intent: NativeBrokerRestartIntent,
	) -> task::Promise<NativeBrokerPublicationOperation> {
		let payload = encode_restart_intent(&intent, "prepared");
		let handle = self.acquire();
		task::blocking("broker_publication_prepare_restart", (), move |_| {
			Ok(NativeBrokerPublicationOperation { kind: run_prepare_restart_intent(handle, payload) })
		})
	}

	/// Owner-side commit: rewrites the SAME retained descriptor from prepare, so
	/// the transition can never race a different file occupying the name.
	#[napi]
	pub fn commit_restart_intent_async(
		&self,
		intent: NativeBrokerRestartIntent,
	) -> task::Promise<NativeBrokerPublicationOperation> {
		let payload = encode_restart_intent(&intent, "committed");
		let handle = self.acquire();
		task::blocking("broker_publication_commit_restart", (), move |_| {
			Ok(NativeBrokerPublicationOperation { kind: run_commit_restart_intent(handle, payload) })
		})
	}

	/// Owner-side cancel: exact-identity unlink of this process's own retained
	/// slot. A lease expiry (no live owner to call this) leaves the file for the
	/// successor's verified `clear_restart_intent_async` instead.
	#[napi]
	pub fn cancel_restart_intent_async(&self) -> task::Promise<NativeBrokerPublicationOperation> {
		let handle = self.acquire();
		task::blocking("broker_publication_cancel_restart", (), move |_| {
			Ok(NativeBrokerPublicationOperation { kind: run_cancel_restart_intent(handle) })
		})
	}

	/// Successor-side clear: exact-identity unlink of a predecessor's restart
	/// slot this process never prepared itself. Only removes the name when its
	/// current on-disk identity still matches the caller-proven dev/ino.
	#[napi]
	pub fn clear_restart_intent_async(
		&self,
		identity: NativeBrokerRestartIntentIdentity,
	) -> task::Promise<NativeBrokerPublicationOperation> {
		let (dev_negative, dev, dev_lossless) = identity.dev.get_u64();
		let (ino_negative, ino, ino_lossless) = identity.ino.get_u64();
		let valid = !dev_negative && !ino_negative && dev_lossless && ino_lossless;
		let handle = self.acquire();
		task::blocking("broker_publication_clear_restart", (), move |_| {
			Ok(NativeBrokerPublicationOperation {
				kind: if valid {
					run_clear_foreign_restart_intent(handle, dev, ino)
				} else {
					"ambiguous".to_owned()
				},
			})
		})
	}
}

fn valid_restart_token(value: &str) -> bool {
	!value.is_empty()
		&& value.len() <= 256
		&& value
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// Encodes one restart-intent record. `phase` is server-chosen per operation,
/// never caller-supplied, so a caller cannot lie its own record into a
/// transition it did not durably reach.
fn encode_restart_intent(
	intent: &NativeBrokerRestartIntent,
	phase: &'static str,
) -> Option<String> {
	if intent.expires_at <= 0
		|| !valid_restart_token(&intent.request_id)
		|| !valid_restart_token(&intent.lease)
	{
		return None;
	}
	Some(format!(
		"{{\"requestId\":\"{}\",\"lease\":\"{}\",\"expiresAt\":{},\"phase\":\"{}\"}}\n",
		intent.request_id, intent.lease, intent.expires_at, phase
	))
}

fn run_prepare_restart_intent(
	handle: Option<Arc<RetainedPublicationHandle>>,
	payload: Option<String>,
) -> String {
	let Some(payload) = payload else {
		return "ambiguous".to_owned();
	};
	handle.map_or_else(
		|| "closed".to_owned(),
		|handle| handle.write_serialized(|publication| publication.prepare_restart_intent(&payload)),
	)
}

fn run_commit_restart_intent(
	handle: Option<Arc<RetainedPublicationHandle>>,
	payload: Option<String>,
) -> String {
	let Some(payload) = payload else {
		return "ambiguous".to_owned();
	};
	handle.map_or_else(
		|| "closed".to_owned(),
		|handle| handle.write_serialized(|publication| publication.commit_restart_intent(&payload)),
	)
}

fn run_cancel_restart_intent(handle: Option<Arc<RetainedPublicationHandle>>) -> String {
	handle.map_or_else(
		|| "closed".to_owned(),
		|handle| handle.write_serialized(publication::RetainedPublication::cancel_restart_intent),
	)
}

fn run_clear_foreign_restart_intent(
	handle: Option<Arc<RetainedPublicationHandle>>,
	dev: u64,
	ino: u64,
) -> String {
	handle.map_or_else(
		|| "closed".to_owned(),
		|handle| {
			handle.write_serialized(|publication| publication.clear_foreign_restart_intent(dev, ino))
		},
	)
}

/// Retain the existing no-follow SDK publication objects after one-time
/// publication.
#[napi]
pub fn retain_broker_publication(
	agent_dir: String,
) -> napi::Result<NativeRetainedBrokerPublication> {
	let publication =
		publication::RetainedPublication::open(Path::new(&agent_dir)).map_err(|failure| {
			napi::Error::from_reason(format!(
				"Retained broker publication authority is unavailable. [retained-publication \
				 object={}; reason={}]",
				failure.object, failure.reason
			))
		})?;
	Ok(NativeRetainedBrokerPublication::retain(publication))
}

/// Result of resolving an existing directory to its stable platform identity.
#[napi(object)]
pub struct NativeCanonicalDirectoryIdentity {
	pub ok:             bool,
	pub platform:       Option<String>,
	pub canonical_path: Option<String>,
	pub dev:            Option<String>,
	pub ino:            Option<String>,
	pub file_id:        Option<String>,
	pub file_system:    Option<String>,
	pub code:           Option<String>,
}

/// Evidence for one Linux POSIX ACL attribute.
#[napi(object)]
pub struct NativeAclAttributeEvidence {
	pub clear: String,
	pub query: String,
}

/// Bounded Linux POSIX ACL evidence for an owner-only result.
#[napi(object)]
pub struct NativeAclEvidence {
	pub access:  NativeAclAttributeEvidence,
	pub default: Option<NativeAclAttributeEvidence>,
}

/// Result of applying or checking owner-only path security.
#[napi(object)]
pub struct NativeOwnerOnlySecurityResult {
	pub ok:           bool,
	pub platform:     Option<String>,
	pub kind:         Option<String>,
	pub protocol:     Option<String>,
	pub acl_evidence: Option<NativeAclEvidence>,
	pub code:         Option<String>,
	pub operation:    Option<String>,
	pub attribute:    Option<String>,
}

/// Result of removing group/other permission bits from one exact config file.
#[napi(object)]
pub struct NativePermissionRepairResult {
	pub status:   String,
	pub changed:  bool,
	pub verified: bool,
	pub code:     Option<String>,
}

/// Caller-supplied identity and preauthorized quarantine evidence for exact
/// deletion.

#[napi(object)]
pub struct NativeExactFileIdentity {
	pub dev:                    BigInt,
	pub ino:                    BigInt,
	pub nlink:                  Option<BigInt>,
	pub parent_dev:             Option<BigInt>,
	pub parent_ino:             Option<BigInt>,
	pub size:                   BigInt,
	pub mtime_ns:               BigInt,
	/// Optional POSIX metadata-change timestamp (ctime) for atomic metadata
	/// generation validation. Ignored on platforms without ctime semantics.
	pub ctime_ns:               Option<BigInt>,
	/// When true, atomically detach a directory rather than deleting a regular
	/// file.
	pub directory:              Option<bool>,
	/// Keep a regular file in quarantine after its identity has been verified
	/// instead of unlinking it. This makes cross-device retirement recoverable.
	pub detach_only:            Option<bool>,
	/// A caller-persisted, single-component no-replace quarantine destination.
	/// Required for every exact deletion so authority survives a post-detach
	/// crash.
	pub quarantine_name:        Option<String>,
	/// SHA-256 of regular-file bytes. Required for regular-file deletion and
	/// verified from the detached object before unlinking it.
	pub sha256:                 Option<String>,
	/// Permit removing exactly this authorized pathname when the inode has other
	/// hard links. Remaining links are retained after exact quarantine cleanup.
	pub allow_hard_link:        Option<bool>,
	/// Require the authorized regular file to retain at least two hard links at
	/// every identity check. This is used by cleanup paths that remove only a
	/// surplus alias while preserving the live transcript link.
	pub require_hard_link:      Option<bool>,
	/// Best-effort Unix cleanup of receipt-free append locks after scrubbing.
	pub reclaim_lock:           Option<bool>,
	/// Retire an owner-only publication through an exclusive private directory
	/// without requiring rename flags. Requires a complete single-link receipt.
	pub retire_publication:     Option<bool>,
	/// Permit the verified single-link direct-unlink fallback when the
	/// filesystem lacks no-replace rename support. Used only for inert managed
	/// remnants.
	pub direct_unlink_fallback: Option<bool>,
}

#[derive(Clone)]
struct ExactFileIdentity {
	dev:               u64,
	ino:               u64,
	nlink:             Option<u64>,
	parent_dev:        Option<u64>,
	parent_ino:        Option<u64>,
	size:              u64,
	mtime_ns:          i64,
	ctime_ns:          Option<i64>,
	directory:         bool,
	detach_only:       bool,
	quarantine_name:   Option<String>,
	sha256:            Option<[u8; 32]>,
	allow_hard_link:   bool,
	require_hard_link: bool,
}
/// Typed result of an identity-bound regular-file deletion or directory detach.
#[napi(object)]
pub struct NativeExactUnlinkResult {
	/// Terminal generation of a verified replacement, after staging cleanup.
	pub identity: Option<RecoveryFsIdentity>,
	pub ok: bool,
	pub code: Option<String>,
	/// True only when every retained directory payload or retained regular-file
	/// payload was descriptor-scrubbed to zero bytes (or already matched an
	/// authorized zero-byte identity) and every retained file plus containing
	/// directory namespace was fsynced before return.
	pub payload_durable: Option<bool>,
	/// On Windows this is returned in the caller's namespace; retained handle
	/// operations continue to use the volume-GUID canonical path internally.
	pub detached_path: Option<String>,
	pub retained_successor_path: Option<String>,
	/// An internal exchange-placeholder cleanup entry retained after cleanup
	/// could not complete. This is never a canonical publisher successor and
	/// remains recoverable only at this path.
	pub retained_placeholder_path: Option<String>,
	/// A retained cleanup entry whose identity could not be verified. This is
	/// neither a stale detached object nor a publisher successor.
	pub retained_unknown_path: Option<String>,
	/// Hex-formatted Windows NTSTATUS of the underlying pre-mutation failure
	/// (e.g. `0xC0000043` for `STATUS_SHARING_VIOLATION`). Path-free by design;
	/// always absent on success, on non-Windows platforms, and after any
	/// namespace mutation.
	pub windows_error_code: Option<String>,
	/// ACL failure details: offending principal (account name or SID string).
	/// Present only when code is `acl_present` on Windows exact-replace
	/// pre-mutation failures.
	pub acl_failure_principal: Option<String>,
	/// ACL failure detail: whether the offending ACE is inherited from a parent
	/// directory. Present only when code is `acl_present` on Windows
	/// exact-replace pre-mutation failures.
	pub acl_failure_inherited: Option<bool>,
	/// ACL failure detail: identifies which path failed ACL validation
	/// (`source` or `destination`). Present only when code is `acl_present` on
	/// Windows exact-replace pre-mutation failures.
	pub acl_failure_side: Option<String>,
}

/// Bounded, path-free evidence for one publish operation.
#[napi(object)]
pub struct NativePublishSyncFailure {
	pub phase:       String,
	pub parent_role: String,
	pub os_code:     i32,
	pub kind:        String,
}

/// Bounded, path-free evidence for one publish operation.
#[napi(object)]
pub struct NativePublishDiagnostic {
	pub schema_version:   u32,
	pub collection_state: String,
	pub os_code:          Option<i32>,
	pub sync_failures:    Option<Vec<NativePublishSyncFailure>>,
}

/// Dedicated result for an atomic no-replace namespace publication.
#[napi(object)]
pub struct NativeNoReplaceResult {
	pub ok:               bool,
	pub identity:         Option<RecoveryFsIdentity>,
	pub code:             Option<String>,
	pub mutation_state:   String,
	pub durability_state: String,
	pub reason:           String,
	pub primitive:        String,
	pub phase:            String,
	pub diagnostic:       NativePublishDiagnostic,
}

impl NativeNoReplaceResult {
	fn from_exact(result: NativeExactUnlinkResult) -> Self {
		Self::from_exact_with_primitive(result, None)
	}

	fn from_exact_with_primitive(result: NativeExactUnlinkResult, primitive: Option<&str>) -> Self {
		let (mutation_state, durability_state, reason) = if result.ok {
			// A direct no-replace rename commits the namespace mutation, but does not
			// fsync either parent directory.
			("committed", "not_attempted", "none")
		} else {
			match result.code.as_deref() {
				Some("quarantine_collision" | "already_exists") => {
					("not_committed", "not_attempted", "destination_exists")
				},
				Some("atomic_unavailable") => ("not_committed", "not_attempted", "atomic_unavailable"),
				Some("cross_device") => ("not_committed", "not_attempted", "cross_device"),
				Some("permission_denied") => ("not_committed", "not_attempted", "permission_denied"),
				// Windows can reject NtSetInformationFile before any rename occurs
				// because an open child handle does not permit delete sharing.
				Some("access_denied") => ("not_committed", "not_attempted", "access_denied"),
				Some("not_found" | "invalid_request") => {
					("not_committed", "not_attempted", "invalid_request")
				},
				Some("retirement_unavailable" | "destination_busy" | "lock_failed")
					if primitive == Some("linkat_noreplace") =>
				{
					("not_committed", "not_attempted", "io_failure")
				},
				Some("durability_not_provable") if primitive == Some("linkat_noreplace") => {
					("committed", "not_provable", "durability_not_provable")
				},
				Some("destination_identity_changed") => {
					("committed", "not_provable", "identity_violation")
				},
				Some("reparse_point" | "identity_mismatch" | "not_directory" | "not_regular_file") => {
					("not_committed", "not_attempted", "identity_violation")
				},
				// A signal landing before the syscall entered the kernel (or between
				// retries exhausting the bounded restart loop) never mutates the
				// filesystem: rename()/renameat2()/renameatx_np() are not partially
				// observable on EINTR for local filesystems, unlike e.g. close().
				Some("interrupted") => ("not_committed", "not_attempted", "interrupted"),
				// Windows reports STATUS_SHARING_VIOLATION before a no-replace
				// rename commits its namespace change. The caller may safely retry
				// the same staged source while the conflicting handle drains.
				Some("sharing_violation") => ("not_committed", "not_attempted", "sharing_violation"),
				// Unclassified failures leave the syscall's namespace effect
				// ambiguous. Never authorize staging cleanup from them.
				_ => ("unknown", "not_provable", "unknown"),
			}
		};
		Self {
			ok:               result.ok,
			identity:         None,
			code:             result.code,
			mutation_state:   mutation_state.to_owned(),
			durability_state: durability_state.to_owned(),
			reason:           reason.to_owned(),
			primitive:        primitive.map_or_else(
				|| {
					if cfg!(target_os = "linux") {
						"renameat2_noreplace"
					} else if cfg!(target_os = "macos") {
						"renameatx_np_excl"
					} else if cfg!(windows) {
						"windows_rename_noreplace"
					} else {
						"unsupported"
					}
					.to_owned()
				},
				str::to_owned,
			),
			phase:            if reason == "durability_not_provable" {
				"destination_parent_sync"
			} else if mutation_state == "committed" && !result.ok {
				"terminal_identity"
			} else if mutation_state == "committed" {
				"complete"
			} else if matches!(reason, "invalid_request" | "identity_violation") {
				"preflight"
			} else {
				"rename"
			}
			.to_owned(),
			diagnostic:       NativePublishDiagnostic {
				schema_version:   1,
				collection_state: "unavailable".to_owned(),
				os_code:          None,
				sync_failures:    None,
			},
		}
	}
}

#[cfg(test)]
mod no_replace_access_denied_tests {
	use super::{NativeExactUnlinkResult, NativeNoReplaceResult};

	#[test]
	fn access_denied_rename_is_reported_as_pre_mutation() {
		let result =
			NativeNoReplaceResult::from_exact(NativeExactUnlinkResult::failure("access_denied"));
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("access_denied"));
		assert_eq!(result.mutation_state, "not_committed");
		assert_eq!(result.durability_state, "not_attempted");
		assert_eq!(result.reason, "access_denied");
		assert_eq!(result.phase, "rename");
	}
}

/// A deterministic, no-follow description of a directory tree. `relative_path`
/// is UTF-8, uses `/` separators, and is empty only for the root entry.
#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]

pub struct NativeDirectoryTreeEntry {
	pub relative_path:  String,
	pub kind:           String,
	pub dev:            String,
	/// Original device identifier used for existing quarantine names after a
	/// verified serial rebind.
	pub quarantine_dev: Option<String>,
	pub ino:            String,
	pub nlink:          String,
	pub size:           String,
	pub mtime_ns:       String,
	pub ctime_ns:       String,
	pub sha256:         Option<String>,
}

/// Stable evidence returned by `snapshot_directory_tree` and consumed verbatim
/// by `exact_remove_directory_tree`.
#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeDirectoryTreeSnapshot {
	pub root_dev: String,
	pub root_ino: String,
	pub entries:  Vec<NativeDirectoryTreeEntry>,
}

#[napi(object)]
pub struct NativeDirectoryParentIdentity {
	pub dev: BigInt,
	pub ino: BigInt,
}

#[napi(object)]
pub struct NativeDirectoryTreeResult {
	pub ok:       bool,
	pub code:     Option<String>,
	pub snapshot: Option<NativeDirectoryTreeSnapshot>,
}

impl NativeDirectoryTreeResult {
	const fn success(snapshot: NativeDirectoryTreeSnapshot) -> Self {
		Self { ok: true, code: None, snapshot: Some(snapshot) }
	}

	fn failure(code: &str) -> Self {
		Self { ok: false, code: Some(code.to_owned()), snapshot: None }
	}
}
impl NativeExactUnlinkResult {
	const fn success() -> Self {
		Self {
			ok: true,
			code: None,
			identity: None,
			payload_durable: None,
			detached_path: None,
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	const fn detached(path: String) -> Self {
		Self {
			ok: true,
			code: None,
			identity: None,
			payload_durable: None,
			detached_path: Some(path),
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(any(unix, windows))]
	const fn retained_durable_success(path: String) -> Self {
		Self {
			ok: true,
			code: None,
			identity: None,
			payload_durable: Some(true),
			detached_path: Some(path),
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	fn detached_failure(code: &str, path: String) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: None,
			detached_path: Some(path),
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(unix)]
	fn detached_failure_with_durable_payload(code: &str, path: String) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: Some(true),
			detached_path: Some(path),
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(unix)]
	fn detached_failure_with_durable_payload_and_placeholder(
		code: &str,
		path: String,
		placeholder_path: String,
	) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: Some(true),
			detached_path: Some(path),
			retained_successor_path: None,
			retained_placeholder_path: Some(placeholder_path),
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(unix)]
	fn detached_failure_with_durable_payload_and_unknown(
		code: &str,
		path: String,
		unknown_path: String,
	) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: Some(true),
			detached_path: Some(path),
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: Some(unknown_path),
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(windows)]
	fn detached_failure_with_successor_and_placeholder(
		code: &str,
		path: String,
		successor_path: String,
		placeholder_path: String,
	) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: None,
			detached_path: Some(path),
			retained_successor_path: Some(successor_path),
			retained_placeholder_path: Some(placeholder_path),
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(unix)]
	fn with_retained_successor_and_expected_detached(
		mut self,
		successor_path: String,
		expected_detached_path: String,
	) -> Self {
		self.retained_successor_path = Some(successor_path);
		if self.detached_path.is_none() {
			self.detached_path = Some(expected_detached_path);
		}
		self
	}

	#[cfg(unix)]
	fn detached_failure_with_placeholder(
		code: &str,
		path: String,
		placeholder_path: String,
	) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: None,
			detached_path: Some(path),
			retained_successor_path: None,
			retained_placeholder_path: Some(placeholder_path),
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(unix)]
	fn detached_failure_with_unknown(code: &str, path: String, unknown_path: String) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: None,
			detached_path: Some(path),
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: Some(unknown_path),
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(unix)]
	fn retained_successor_failure(code: &str, successor_path: String) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: None,
			detached_path: None,
			retained_successor_path: Some(successor_path),
			retained_placeholder_path: None,
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(unix)]
	fn retained_placeholder_failure(code: &str, placeholder_path: String) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: None,
			detached_path: None,
			retained_successor_path: None,
			retained_placeholder_path: Some(placeholder_path),
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[cfg(unix)]
	fn retained_unknown_failure(code: &str, unknown_path: String) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: None,
			detached_path: None,
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: Some(unknown_path),
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	fn failure(code: &str) -> Self {
		Self {
			ok: false,
			code: Some(code.to_owned()),
			identity: None,
			payload_durable: None,
			detached_path: None,
			retained_successor_path: None,
			retained_placeholder_path: None,
			retained_unknown_path: None,
			windows_error_code: None,
			acl_failure_principal: None,
			acl_failure_inherited: None,
			acl_failure_side: None,
		}
	}

	#[allow(dead_code, reason = "used only by the Windows exact-replace retry path")]
	/// Attach path-free Windows NTSTATUS evidence to a pre-mutation failure.
	/// Only call sites that have not touched the namespace may use this; a
	/// post-mutation failure already carries its detached/retained paths.
	fn with_windows_error_code(mut self, windows_error_code: String) -> Self {
		self.windows_error_code = Some(windows_error_code);
		self
	}

	#[cfg(windows)]
	/// Attach the offending ACL principal (DOMAIN\name or SID string) when code
	/// is "acl_present".
	fn with_acl_failure_principal(mut self, principal: String) -> Self {
		self.acl_failure_principal = Some(principal);
		self
	}

	#[cfg(windows)]
	/// Attach the inherited flag (true if ACE is inherited from parent) when
	/// code is "acl_present".
	fn with_acl_failure_inherited(mut self, inherited: bool) -> Self {
		self.acl_failure_inherited = Some(inherited);
		self
	}

	#[cfg(windows)]
	/// Attach the failing side ("source" or "destination") when code is
	/// "acl_present".
	fn with_acl_failure_side(mut self, side: String) -> Self {
		self.acl_failure_side = Some(side);
		self
	}
}

#[cfg(any(windows, test))]
/// `STATUS_SHARING_VIOLATION`: a concurrent handle denies the share mode this
/// open requested. This is the Windows transient conflict issue #4330 exists
/// for: another holder without delete sharing makes the exact-replace
/// destination `NtCreateFile` fail before any namespace mutation, and the
/// failure disappears as soon as the holder releases. Every other NTSTATUS is
/// surfaced unchanged.
const STATUS_SHARING_VIOLATION: i32 = 0xc000_0043u32 as i32;

#[cfg(any(windows, test))]
/// `STATUS_ACCESS_DENIED`: the requested access or a rename was refused. On
/// Windows this is routinely transient contention, not an owner-identity
/// failure: renaming a directory fails with it while any handle is open on a
/// child, even one opened with full sharing. It is reported as
/// `access_denied`; only the owner-only security APIs keep their historical
/// `owner_mismatch` contract (see [`owner_only_open_status_code`]).
const STATUS_ACCESS_DENIED: i32 = 0xc000_0022u32 as i32;

#[cfg(any(windows, test))]
/// `STATUS_FILE_IS_A_DIRECTORY`: a non-directory open named a directory.
const STATUS_FILE_IS_A_DIRECTORY: i32 = 0xc000_00bau32 as i32;

#[cfg(any(windows, test))]
const WIN32_ERROR_FILE_NOT_FOUND: u32 = 2;
#[cfg(any(windows, test))]
const WIN32_ERROR_PATH_NOT_FOUND: u32 = 3;
#[cfg(any(windows, test))]
const WIN32_ERROR_ACCESS_DENIED: u32 = 5;
#[cfg(any(windows, test))]
const WIN32_ERROR_SHARING_VIOLATION: u32 = 32;

#[cfg(any(windows, test))]
fn windows_error_code(error: u32) -> &'static str {
	match error {
		WIN32_ERROR_FILE_NOT_FOUND | WIN32_ERROR_PATH_NOT_FOUND => "not_found",
		WIN32_ERROR_ACCESS_DENIED => "access_denied",
		WIN32_ERROR_SHARING_VIOLATION => "sharing_violation",
		_ => "io_error",
	}
}

#[cfg(any(windows, test))]
fn ntstatus_code(status: i32) -> &'static str {
	match status as u32 {
		0xc000_0034 | 0xc000_003a => "not_found",
		0xc000_0035 => "quarantine_collision",
		0xc000_0043 => "sharing_violation",
		0xc000_0022 => "access_denied",
		0xc000_050b => "reparse_point",
		0xc000_00d4 => "atomic_unavailable",
		_ => "io_error",
	}
}

#[cfg(any(windows, test))]
/// Code for a denied open inside the owner-only security APIs (apply, verify,
/// and repair of owner-only path/fd security). Their callers route
/// `owner_mismatch` to repair or skip another user's owner-only directory,
/// whose protected DACL denies this user's `READ_CONTROL`/`FILE_TRAVERSE`
/// opens. Every other path-identity operation reports the denial as
/// `access_denied` through [`ntstatus_code`].
fn owner_only_open_status_code(status: i32) -> &'static str {
	if status == STATUS_ACCESS_DENIED {
		"owner_mismatch"
	} else {
		ntstatus_code(status)
	}
}

#[cfg(any(windows, test))]
/// Status to report when a tree-snapshot child failed both its file open and
/// its directory reopen. The file open is attempted first, so its status
/// describes the real object (a sharing violation, a denial, a delete-pending
/// child) unless it only said the child is a directory; then the directory
/// open's status is the one about the object.
const fn snapshot_child_open_failure(file_status: i32, directory_status: i32) -> i32 {
	if file_status == STATUS_FILE_IS_A_DIRECTORY {
		directory_status
	} else {
		file_status
	}
}

#[cfg(any(windows, test))]
/// True only for pre-mutation Windows failures that are transient and safe to
/// retry at the exact-replace destination open. Sharing violations and access
/// denials are raised by the open itself, before anything was renamed or
/// unlinked, so a bounded retry cannot publish twice; path, disk-full, and
/// identity failures are never retried. A denial during a binary replace is the
/// status a scanner or a briefly held image lock produces (#6760), and the
/// budget below already documents it as the denial allowance, so the open now
/// retries it exactly like the rename does.
const fn is_retryable_exact_replace_status(status: i32) -> bool {
	status == STATUS_SHARING_VIOLATION || status == STATUS_ACCESS_DENIED
}

#[cfg(windows)]
/// STATUS_INVALID_PARAMETER: the synthetic NTSTATUS used for early,
/// pre-syscall name validation rejections in the status-returning open/rename
/// paths (e.g. an embedded NUL or an oversized name), which never reach the
/// underlying syscall and so have no real NTSTATUS to report. Distinct from
/// transient publication statuses and never retried.
const STATUS_INVALID_PARAMETER: i32 = 0xc000_000du32 as i32;

/// Bound on transient retries for pre-mutation exact-replace operations on
/// Windows. Thirty attempts with 100 ms between them bounds a persistent
/// denial to about three seconds without busy-spinning.
#[cfg(any(windows, test))]
const EXACT_REPLACE_RETRY_LIMIT: u32 = 30;
#[cfg(any(windows, test))]
const EXACT_REPLACE_RETRY_DELAY_MS: u64 = 100;

#[cfg(any(windows, test))]
/// Open a Windows handle with bounded retry on sharing violations.
/// `open` returns the raw NTSTATUS on failure; only
/// [`is_retryable_exact_replace_status`] failures are retried, and only up to
/// [`EXACT_REPLACE_RETRY_LIMIT`] attempts with a bounded delay
/// between them. This is the narrow pre-mutation syscall boundary: the caller
/// must ensure nothing has been renamed or unlinked before the open.
fn open_with_transient_retry<T>(open: impl FnMut() -> Result<T, i32>) -> Result<T, i32> {
	open_with_transient_retry_limit(open, EXACT_REPLACE_RETRY_LIMIT - 1)
}

#[cfg(any(windows, test))]
/// Open a Windows handle with a caller-bounded number of retries after the
/// first attempt. `0` performs only the single pre-mutation open. Retries are
/// capped at the default bound so a caller can shorten, but never extend, the
/// synchronous wait.
fn open_with_transient_retry_limit<T>(
	mut open: impl FnMut() -> Result<T, i32>,
	transient_retry_limit: u32,
) -> Result<T, i32> {
	let attempts = transient_retry_limit.min(EXACT_REPLACE_RETRY_LIMIT - 1) + 1;
	for attempt in 0..attempts {
		match open() {
			Ok(handle) => return Ok(handle),
			Err(status) if is_retryable_exact_replace_status(status) && attempt + 1 < attempts => {
				std::thread::sleep(std::time::Duration::from_millis(EXACT_REPLACE_RETRY_DELAY_MS));
			},
			Err(status) => return Err(status),
		}
	}
	unreachable!("the retry bound guarantees at least one attempt")
}

#[cfg(any(windows, test))]
const fn is_retryable_exact_replace_rename_status(status: i32) -> bool {
	status == STATUS_ACCESS_DENIED || status == STATUS_SHARING_VIOLATION
}

#[cfg(any(windows, test))]
/// Retry exact-replace rename failures only for bounded transient statuses.
/// Both statuses are returned before the requested rename takes effect, so
/// the caller can safely retry this one operation without publishing twice.
fn rename_with_transient_retry<T>(mut rename: impl FnMut() -> Result<T, i32>) -> Result<T, i32> {
	for attempt in 0..EXACT_REPLACE_RETRY_LIMIT {
		match rename() {
			Ok(result) => return Ok(result),
			Err(status)
				if is_retryable_exact_replace_rename_status(status)
					&& attempt + 1 < EXACT_REPLACE_RETRY_LIMIT =>
			{
				std::thread::sleep(std::time::Duration::from_millis(EXACT_REPLACE_RETRY_DELAY_MS));
			},
			Err(status) => return Err(status),
		}
	}
	unreachable!("the retry bound guarantees at least one attempt")
}

#[cfg(any(windows, test))]
/// Path-free, hex-formatted Windows NTSTATUS evidence for a pre-mutation
/// failure, e.g. `0xC0000043` for `STATUS_SHARING_VIOLATION`.
fn native_windows_error_code(status: i32) -> String {
	format!("0x{status:08X}")
}

#[cfg(test)]
mod exact_replace_windows_retry_policy_tests {
	use super::{
		EXACT_REPLACE_RETRY_DELAY_MS, EXACT_REPLACE_RETRY_LIMIT, NativeExactUnlinkResult,
		STATUS_ACCESS_DENIED, STATUS_FILE_IS_A_DIRECTORY, STATUS_SHARING_VIOLATION,
		is_retryable_exact_replace_rename_status, is_retryable_exact_replace_status,
		native_windows_error_code, ntstatus_code, open_with_transient_retry,
		open_with_transient_retry_limit, owner_only_open_status_code, rename_with_transient_retry,
		snapshot_child_open_failure, windows_error_code,
	};

	#[test]
	fn retry_policy_accepts_only_pre_mutation_transient_statuses() {
		assert!(is_retryable_exact_replace_status(STATUS_SHARING_VIOLATION));
		// A denied open happens before any rename, so it retries inside the same
		// bounded budget the rename path already grants it (#6760).
		assert!(is_retryable_exact_replace_status(STATUS_ACCESS_DENIED));
		assert!(is_retryable_exact_replace_rename_status(STATUS_ACCESS_DENIED));
		// Path-not-found, disk-full, and identity failures are never retried: none
		// of them is a transient holder release.
		for status in [
			0xc000_0034u32 as i32,
			0xc000_003au32 as i32,
			0xc000_007fu32 as i32,
			0xc000_000du32 as i32,
		] {
			assert!(!is_retryable_exact_replace_status(status), "0x{status:08X} must not retry");
		}
		assert!(!is_retryable_exact_replace_status(0));
	}

	#[test]
	fn retry_budget_and_delay_are_bounded() {
		assert_eq!(EXACT_REPLACE_RETRY_LIMIT, 30);
		assert_eq!(EXACT_REPLACE_RETRY_DELAY_MS, 100);
	}

	#[test]
	fn exact_replace_rename_retries_access_denied_and_sharing_violations_only() {
		assert!(is_retryable_exact_replace_rename_status(STATUS_ACCESS_DENIED));
		assert!(is_retryable_exact_replace_rename_status(STATUS_SHARING_VIOLATION));
		for status in [0xc000_0034u32 as i32, 0xc000_007fu32 as i32, 0xc000_000du32 as i32] {
			assert!(
				!is_retryable_exact_replace_rename_status(status),
				"0x{status:08X} must not retry",
			);
		}
	}

	#[test]
	fn windows_error_code_is_hex_and_path_free() {
		assert_eq!(native_windows_error_code(STATUS_SHARING_VIOLATION), "0xC0000043");
		assert_eq!(native_windows_error_code(STATUS_ACCESS_DENIED as i32), "0xC0000022");
	}

	#[test]
	fn win32_access_denied_stays_distinct_for_exact_cleanup() {
		assert_eq!(windows_error_code(5), "access_denied");
		assert_eq!(windows_error_code(32), "sharing_violation");
		assert_eq!(windows_error_code(2), "not_found");
		assert_eq!(windows_error_code(5_000), "io_error");
	}

	#[test]
	fn status_access_denied_is_distinct_from_owner_mismatch() {
		// A child handle held open makes a directory rename fail with
		// STATUS_ACCESS_DENIED; reporting it as `owner_mismatch` made file-lock
		// callers treat transient contention as a permanent identity failure.
		assert_eq!(native_windows_error_code(STATUS_ACCESS_DENIED), "0xC0000022");
		assert_eq!(ntstatus_code(STATUS_ACCESS_DENIED), "access_denied");
		assert_eq!(ntstatus_code(STATUS_SHARING_VIOLATION), "sharing_violation");
	}

	#[test]
	fn owner_only_security_opens_keep_the_owner_mismatch_contract() {
		// Another user's owner-only directory denies this user's READ_CONTROL and
		// traversal opens; managed-session repair routing and the tmux foreign-owner
		// skip depend on that denial reading as `owner_mismatch`.
		assert_eq!(owner_only_open_status_code(STATUS_ACCESS_DENIED), "owner_mismatch");
		assert_eq!(owner_only_open_status_code(STATUS_SHARING_VIOLATION), "sharing_violation");
		assert_eq!(owner_only_open_status_code(0xc000_0034u32 as i32), "not_found");
		assert_eq!(owner_only_open_status_code(0xc000_050bu32 as i32), "reparse_point");
		assert_eq!(owner_only_open_status_code(0xc000_007fu32 as i32), "io_error");
	}

	#[test]
	fn snapshot_child_open_reports_the_first_failure() {
		const STATUS_NOT_A_DIRECTORY: i32 = 0xc000_0103u32 as i32;
		// A file child that is held or denied must not be reported as the
		// directory reopen's "not a directory" io_error.
		for status in [STATUS_SHARING_VIOLATION, STATUS_ACCESS_DENIED, 0xc000_0056u32 as i32] {
			assert_eq!(snapshot_child_open_failure(status, STATUS_NOT_A_DIRECTORY), status);
		}
		// A directory child fails the file open only because it is a directory;
		// the directory open's status describes the object.
		assert_eq!(
			snapshot_child_open_failure(STATUS_FILE_IS_A_DIRECTORY, STATUS_ACCESS_DENIED),
			STATUS_ACCESS_DENIED
		);
		assert_eq!(
			ntstatus_code(snapshot_child_open_failure(STATUS_ACCESS_DENIED, STATUS_NOT_A_DIRECTORY)),
			"access_denied"
		);
	}

	#[test]
	fn rename_retry_succeeds_after_transient_access_denied() {
		let mut failures = 2;
		let attempts = std::cell::Cell::new(0);
		let renamed = rename_with_transient_retry(|| {
			attempts.set(attempts.get() + 1);
			if failures > 0 {
				failures -= 1;
				Err(STATUS_ACCESS_DENIED)
			} else {
				Ok(())
			}
		});
		assert_eq!(renamed, Ok(()));
		assert_eq!(attempts.get(), 3, "2 transient failures then success");
	}

	#[test]
	fn rename_retry_exhausts_the_budget_and_preserves_access_denied() {
		let attempts = std::cell::Cell::new(0);
		let renamed: Result<(), i32> = rename_with_transient_retry(|| {
			attempts.set(attempts.get() + 1);
			Err(STATUS_ACCESS_DENIED)
		});
		assert_eq!(renamed, Err(STATUS_ACCESS_DENIED));
		assert_eq!(attempts.get(), EXACT_REPLACE_RETRY_LIMIT);
	}

	#[test]
	fn transient_retry_succeeds_once_the_holder_releases() {
		let mut failures = 3;
		let attempts = std::cell::Cell::new(0);
		let opened = open_with_transient_retry(|| {
			attempts.set(attempts.get() + 1);
			if failures > 0 {
				failures -= 1;
				Err(STATUS_SHARING_VIOLATION)
			} else {
				Ok(42u8)
			}
		});
		assert_eq!(opened, Ok(42u8));
		assert_eq!(attempts.get(), 4, "3 retryable failures then success");
	}

	#[test]
	fn exhausted_opens_preserve_distinct_failure_codes_and_raw_statuses() {
		for (status, code, raw_status) in [
			(STATUS_ACCESS_DENIED, "access_denied", "0xC0000022"),
			(STATUS_SHARING_VIOLATION, "sharing_violation", "0xC0000043"),
		] {
			let attempts = std::cell::Cell::new(0);
			let opened: Result<u8, i32> = open_with_transient_retry(|| {
				attempts.set(attempts.get() + 1);
				Err(status)
			});
			assert_eq!(opened, Err(status));
			assert_eq!(attempts.get(), EXACT_REPLACE_RETRY_LIMIT);
			// Retry eligibility must not determine the terminal publication category.
			let result = opened
				.map_err(|status| {
					NativeExactUnlinkResult::failure(ntstatus_code(status))
						.with_windows_error_code(native_windows_error_code(status))
				})
				.unwrap_err();
			assert!(!result.ok);
			assert_eq!(result.code.as_deref(), Some(code));
			assert_eq!(result.windows_error_code.as_deref(), Some(raw_status));
			assert_eq!(result.payload_durable, None);
			assert_eq!(result.detached_path, None);
			assert_eq!(result.retained_successor_path, None);
			assert_eq!(result.retained_placeholder_path, None);
			assert_eq!(result.retained_unknown_path, None);
		}
	}

	#[test]
	fn bounded_open_retry_limit_zero_performs_one_attempt() {
		let attempts = std::cell::Cell::new(0);
		let opened: Result<u8, i32> = open_with_transient_retry_limit(
			|| {
				attempts.set(attempts.get() + 1);
				Err(STATUS_SHARING_VIOLATION)
			},
			0,
		);
		assert_eq!(opened, Err(STATUS_SHARING_VIOLATION));
		assert_eq!(attempts.get(), 1, "retry limit 0 must not repeat the synchronous wait");
	}

	#[test]
	fn bounded_open_retry_limit_cannot_extend_the_default_budget() {
		let attempts = std::cell::Cell::new(0);
		let opened: Result<u8, i32> = open_with_transient_retry_limit(
			|| {
				attempts.set(attempts.get() + 1);
				Err(STATUS_SHARING_VIOLATION)
			},
			u32::MAX,
		);
		assert_eq!(opened, Err(STATUS_SHARING_VIOLATION));
		assert_eq!(attempts.get(), EXACT_REPLACE_RETRY_LIMIT);
	}

	#[test]
	fn non_retryable_failures_return_without_retrying() {
		let attempts = std::cell::Cell::new(0);
		let opened: Result<u8, i32> = open_with_transient_retry(|| {
			attempts.set(attempts.get() + 1);
			Err(0xc000_007fu32 as i32)
		});
		assert_eq!(opened, Err(0xc000_007fu32 as i32));
		assert_eq!(attempts.get(), 1, "disk-full and other non-transient failures are never retried");
	}
}

fn parse_sha256(value: Option<&String>) -> Option<[u8; 32]> {
	let value = value?;
	if value.len() != 64 {
		return None;
	}
	let mut digest = [0u8; 32];
	for (index, byte) in digest.iter_mut().enumerate() {
		let pair = value.get(index * 2..index * 2 + 2)?;
		*byte = u8::from_str_radix(pair, 16).ok()?;
	}
	Some(digest)
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
	let mut hasher = Sha256::new();
	hasher.update(bytes);
	hasher.finalize().into()
}

const DIRECTORY_TREE_TRANSITION_SUFFIX: &str = ".removing";
const MAX_DIRECTORY_TREE_COMPONENT_BYTES: usize = 255;

fn directory_tree_transition_name(original_basename: &OsStr) -> Option<OsString> {
	let original_basename_bytes = original_basename.as_encoded_bytes();
	if original_basename_bytes.ends_with(DIRECTORY_TREE_TRANSITION_SUFFIX.as_bytes()) {
		return Some(original_basename.to_os_string());
	}
	let derived_length = original_basename_bytes
		.len()
		.checked_add(DIRECTORY_TREE_TRANSITION_SUFFIX.len())?;
	if derived_length <= MAX_DIRECTORY_TREE_COMPONENT_BYTES {
		let mut transition_name = original_basename.to_os_string();
		transition_name.push(DIRECTORY_TREE_TRANSITION_SUFFIX);
		return Some(transition_name);
	}

	let mut hashed_name = String::with_capacity(10 + 64 + DIRECTORY_TREE_TRANSITION_SUFFIX.len());
	hashed_name.push_str(".gjc-lock-");
	for byte in sha256(original_basename_bytes) {
		hashed_name.push(char::from(b"0123456789abcdef"[usize::from(byte >> 4)]));
		hashed_name.push(char::from(b"0123456789abcdef"[usize::from(byte & 0x0f)]));
	}
	hashed_name.push_str(DIRECTORY_TREE_TRANSITION_SUFFIX);
	Some(OsString::from(hashed_name))
}

#[cfg(test)]
mod directory_tree_transition_name_tests {
	use std::ffi::{OsStr, OsString};

	use super::{
		DIRECTORY_TREE_TRANSITION_SUFFIX, MAX_DIRECTORY_TREE_COMPONENT_BYTES,
		directory_tree_transition_name, sha256,
	};

	#[test]
	fn transition_name_preserves_short_names_and_uses_utf8_byte_lengths() {
		assert_eq!(
			directory_tree_transition_name(OsStr::new("lock")),
			Some(OsString::from("lock.removing")),
		);

		let unicode_at_limit = "é".repeat(123);
		assert_eq!(unicode_at_limit.len() + DIRECTORY_TREE_TRANSITION_SUFFIX.len(), 255);
		assert_eq!(
			directory_tree_transition_name(OsStr::new(&unicode_at_limit)),
			Some(OsString::from(format!("{unicode_at_limit}{DIRECTORY_TREE_TRANSITION_SUFFIX}"))),
		);

		let unicode_over_limit = "é".repeat(124);
		assert_eq!(unicode_over_limit.len(), 248);
		let hashed = directory_tree_transition_name(OsStr::new(&unicode_over_limit))
			.expect("long UTF-8 basename should hash");
		let hashed = hashed.to_str().expect("hash name is UTF-8");
		assert!(hashed.starts_with(".gjc-lock-"));
		assert!(hashed.ends_with(DIRECTORY_TREE_TRANSITION_SUFFIX));
		assert!(hashed.len() <= MAX_DIRECTORY_TREE_COMPONENT_BYTES);
	}

	#[test]
	fn basenames_of_255_bytes_get_deterministic_distinct_hashes() {
		let first = "a".repeat(255);
		let second = "b".repeat(255);
		let first_name =
			directory_tree_transition_name(OsStr::new(&first)).expect("255-byte basename should hash");
		let repeated_first_name = directory_tree_transition_name(OsStr::new(&first))
			.expect("same basename should hash deterministically");
		let second_name = directory_tree_transition_name(OsStr::new(&second))
			.expect("second 255-byte basename should hash");

		assert_eq!(first_name, repeated_first_name);
		assert_ne!(first_name, second_name);
		let digest = sha256(first.as_bytes());
		let expected_hash: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
		let expected_name = format!(".gjc-lock-{expected_hash}{DIRECTORY_TREE_TRANSITION_SUFFIX}");
		assert_eq!(first_name.to_str(), Some(expected_name.as_str()));
		assert!(first_name.to_str().expect("hash name is UTF-8").len() <= 255);
	}

	#[test]
	fn transition_name_is_idempotent_for_replay_inputs() {
		let already_transition = OsStr::new(".gjc-lock-deadbeef.removing");
		assert_eq!(
			directory_tree_transition_name(already_transition),
			Some(OsString::from(already_transition)),
		);
	}

	#[cfg(unix)]
	#[test]
	fn transition_name_preserves_short_non_utf8_unix_names() {
		use std::os::unix::ffi::{OsStrExt, OsStringExt};

		let original = OsString::from_vec(vec![b'l', 0xff, b'k']);
		let mut expected = original.clone();
		expected.push(DIRECTORY_TREE_TRANSITION_SUFFIX);
		let derived = directory_tree_transition_name(&original).expect("short name should fit");
		assert_eq!(derived.as_os_str().as_bytes(), b"l\xffk.removing");
		assert_eq!(derived, expected);

		let mut already_transitioned = original;
		already_transitioned.push(DIRECTORY_TREE_TRANSITION_SUFFIX);
		assert_eq!(directory_tree_transition_name(&already_transitioned), Some(already_transitioned),);
	}
}

#[cfg(any(unix, test))]
pub(crate) fn digest_reader(reader: &mut impl Read) -> io::Result<[u8; 32]> {
	let mut hasher = Sha256::new();
	let mut chunk = [0u8; 16 * 1024];
	loop {
		let read = reader.read(&mut chunk)?;
		if read == 0 {
			return Ok(hasher.finalize().into());
		}
		hasher.update(&chunk[..read]);
	}
}

fn exact_file_identity(identity: &NativeExactFileIdentity) -> Option<ExactFileIdentity> {
	let (dev_negative, dev, dev_lossless) = identity.dev.get_u64();
	let (ino_negative, ino, ino_lossless) = identity.ino.get_u64();
	let nlink = match identity.nlink.as_ref() {
		Some(value) => {
			let (negative, value, lossless) = value.get_u64();
			if negative || !lossless {
				return None;
			}
			Some(value)
		},
		None => None,
	};
	let (parent_dev, parent_ino) = match (identity.parent_dev.as_ref(), identity.parent_ino.as_ref())
	{
		(Some(dev), Some(ino)) => {
			let (dev_negative, dev, dev_lossless) = dev.get_u64();
			let (ino_negative, ino, ino_lossless) = ino.get_u64();
			if dev_negative || ino_negative || !dev_lossless || !ino_lossless {
				return None;
			}
			(Some(dev), Some(ino))
		},
		(None, None) => (None, None),
		_ => return None,
	};
	let (size_negative, size, size_lossless) = identity.size.get_u64();
	let (mtime_ns, mtime_lossless) = identity.mtime_ns.get_i64();
	let ctime_ns = match identity.ctime_ns.as_ref() {
		Some(value) => {
			let (ctime_ns, ctime_lossless) = value.get_i64();
			if !ctime_lossless {
				return None;
			}
			Some(ctime_ns)
		},
		None => None,
	};
	if dev_negative
		|| ino_negative
		|| size_negative
		|| !dev_lossless
		|| !ino_lossless
		|| !size_lossless
		|| !mtime_lossless
	{
		return None;
	}
	let quarantine_name = identity.quarantine_name.as_ref().and_then(|name| {
		let path = Path::new(name);
		match path.components().next() {
			Some(Component::Normal(component)) if path.components().count() == 1 => component
				.to_str()
				.filter(|component| !component.is_empty())
				.map(str::to_owned),
			_ => None,
		}
	});
	let sha256 = if identity.directory.unwrap_or(false) {
		None
	} else {
		Some(parse_sha256(identity.sha256.as_ref())?)
	};

	Some(ExactFileIdentity {
		dev,
		ino,
		nlink,
		parent_dev,
		parent_ino,
		size,
		mtime_ns,
		ctime_ns,
		directory: identity.directory.unwrap_or(false),
		detach_only: identity.detach_only.unwrap_or(false),
		quarantine_name,
		sha256,
		allow_hard_link: identity.allow_hard_link.unwrap_or(false),
		require_hard_link: identity.require_hard_link.unwrap_or(false),
	})
}

fn validate_retained_backup_name(name: &str) -> Option<String> {
	if name.is_empty() || name.len() > 255 || name.contains('\0') {
		return None;
	}
	let path = Path::new(name);
	match path.components().next() {
		Some(Component::Normal(component)) if path.components().count() == 1 => component
			.to_str()
			.filter(|component| *component == name)
			.map(str::to_owned),
		_ => None,
	}
}

fn retained_file_identity_error(identity: &ExactFileIdentity) -> Option<&'static str> {
	if identity.directory
		|| identity.detach_only
		|| identity.allow_hard_link
		|| identity.require_hard_link
	{
		return Some("invalid_request");
	}
	if identity.nlink != Some(1) {
		return Some("hard_link_unsupported");
	}
	if identity.parent_dev.is_none() || identity.parent_ino.is_none() {
		return Some("parent_mismatch");
	}
	if identity.sha256.is_none() || identity.ctime_ns.is_none() {
		return Some("identity_mismatch");
	}
	match identity.quarantine_name.as_deref() {
		None => Some("quarantine_destination_required"),
		Some(name) if validate_retained_backup_name(name).is_none() => Some("invalid_request"),
		Some(_) => None,
	}
}
impl NativeCanonicalDirectoryIdentity {
	fn success(
		platform: &str,
		canonical_path: String,
		dev: String,
		ino: String,
		file_id: Option<String>,
		file_system: Option<String>,
	) -> Self {
		Self {
			ok: true,
			platform: Some(platform.to_owned()),
			canonical_path: Some(canonical_path),
			dev: Some(dev),
			ino: Some(ino),
			file_id,
			file_system,
			code: None,
		}
	}

	fn failure(code: &str) -> Self {
		Self {
			ok:             false,
			platform:       None,
			canonical_path: None,
			dev:            None,
			ino:            None,
			file_id:        None,
			file_system:    None,
			code:           Some(code.to_owned()),
		}
	}
}

impl NativeOwnerOnlySecurityResult {
	#[allow(dead_code, reason = "used by non-Linux platform implementations")]
	const fn success() -> Self {
		Self {
			ok:           true,
			platform:     None,
			kind:         None,
			protocol:     None,
			acl_evidence: None,
			code:         None,
			operation:    None,
			attribute:    None,
		}
	}

	#[cfg(target_os = "linux")]
	fn linux_success(
		kind: &str,
		access_clear: &str,
		access_query: &str,
		default_evidence: Option<(&str, &str)>,
	) -> Self {
		Self {
			ok:           true,
			platform:     Some("linux".to_owned()),
			kind:         Some(kind.to_owned()),
			protocol:     Some("apply".to_owned()),
			acl_evidence: Some(NativeAclEvidence {
				access:  NativeAclAttributeEvidence {
					clear: access_clear.to_owned(),
					query: access_query.to_owned(),
				},
				default: default_evidence.map(|(clear, query)| NativeAclAttributeEvidence {
					clear: clear.to_owned(),
					query: query.to_owned(),
				}),
			}),
			code:         None,
			operation:    None,
			attribute:    None,
		}
	}

	#[cfg(target_os = "linux")]
	fn linux_verified_success(kind: &str, access_query: &str, default_query: Option<&str>) -> Self {
		Self {
			ok:           true,
			platform:     Some("linux".to_owned()),
			kind:         Some(kind.to_owned()),
			protocol:     Some("verify".to_owned()),
			acl_evidence: Some(NativeAclEvidence {
				access:  NativeAclAttributeEvidence {
					clear: "not_run".to_owned(),
					query: access_query.to_owned(),
				},
				default: default_query.map(|query| NativeAclAttributeEvidence {
					clear: "not_run".to_owned(),
					query: query.to_owned(),
				}),
			}),
			code:         None,
			operation:    None,
			attribute:    None,
		}
	}

	fn failure(code: &str) -> Self {
		Self {
			ok:           false,
			platform:     None,
			kind:         None,
			protocol:     None,
			acl_evidence: None,
			code:         Some(code.to_owned()),
			operation:    None,
			attribute:    None,
		}
	}

	#[cfg(target_os = "linux")]
	fn acl_failure(operation: &str, attribute: &str, category: &str) -> Self {
		let code = match category {
			"denied" => "acl_denied",
			"io_error" => "acl_io_error",
			"present" => "acl_present",
			"malformed" => "acl_malformed",
			_ => "acl_unknown",
		};
		Self {
			ok:           false,
			platform:     None,
			kind:         None,
			protocol:     None,
			acl_evidence: None,
			code:         Some(code.to_owned()),
			operation:    Some(operation.to_owned()),
			attribute:    Some(attribute.to_owned()),
		}
	}
}

impl NativePermissionRepairResult {
	fn refused(code: &str) -> Self {
		Self {
			status:   "refused".to_owned(),
			changed:  false,
			verified: false,
			code:     Some(code.to_owned()),
		}
	}

	fn uncertain(code: &str) -> Self {
		Self {
			status:   "uncertain".to_owned(),
			changed:  true,
			verified: false,
			code:     Some(code.to_owned()),
		}
	}

	fn verified(changed: bool) -> Self {
		Self {
			status: if changed { "changed" } else { "verified" }.to_owned(),
			changed,
			verified: true,
			code: None,
		}
	}
}

#[cfg(unix)]
fn io_code(error: &io::Error) -> &'static str {
	match error.kind() {
		io::ErrorKind::NotFound => "not_found",
		io::ErrorKind::InvalidInput | io::ErrorKind::NotADirectory => "not_directory",
		_ => "io_error",
	}
}

#[cfg(unix)]
fn security_io_code(error: &io::Error) -> &'static str {
	match error.kind() {
		io::ErrorKind::NotFound => "not_found",
		io::ErrorKind::InvalidInput | io::ErrorKind::NotADirectory => "not_directory",
		_ => "io_error",
	}
}

#[napi]
pub fn canonical_existing_directory_identity(
	path: Either<JsString, Uint8Array>,
) -> NativeCanonicalDirectoryIdentity {
	let path = match path {
		Either::A(path) => match path
			.into_utf8()
			.and_then(|value| value.as_str().map(str::to_owned))
		{
			Ok(path) if !path.contains('\0') => PathBuf::from(path),
			_ => return NativeCanonicalDirectoryIdentity::failure("io_error"),
		},
		Either::B(path) => {
			#[cfg(unix)]
			let path = path_from_bytes(path.as_ref());
			#[cfg(not(unix))]
			let Some(path) = path_from_bytes(path.as_ref()) else {
				return NativeCanonicalDirectoryIdentity::failure("io_error");
			};
			path
		},
	};
	platform::canonical_existing_directory_identity(&path)
}

#[cfg(any(windows, test))]
const FILE_CASE_SENSITIVE_SEARCH_FLAG: u32 = 0x0000_0001;

#[cfg(any(windows, test))]
const fn volume_case_sensitivity_from_flags(file_system_flags: u32) -> Option<bool> {
	// This is a volume capability, not the current directory's mode. A missing
	// capability proves case-insensitivity; a present one leaves the mode unknown.
	if file_system_flags & FILE_CASE_SENSITIVE_SEARCH_FLAG == 0 {
		Some(false)
	} else {
		None
	}
}

#[cfg(test)]
mod volume_case_sensitivity_tests {
	use super::volume_case_sensitivity_from_flags;

	#[test]
	fn only_treats_a_volume_as_case_insensitive_when_it_lacks_case_sensitive_search() {
		assert_eq!(volume_case_sensitivity_from_flags(0), Some(false));
		assert_eq!(volume_case_sensitivity_from_flags(0x0000_0001), None);
	}
}

/// Returns whether the directory's child names are case-sensitive when the
/// platform can query that property.
#[napi]
pub fn directory_case_sensitive(path: String) -> Option<bool> {
	if path.contains('\0') {
		return None;
	}
	#[cfg(windows)]
	{
		platform::directory_case_sensitive(Path::new(&path))
	}
	#[cfg(not(windows))]
	{
		let _ = path;
		None
	}
}

/// Fold UTF-16 code units with Windows' ordinal case mapping, without Unicode
/// expansions.
#[allow(clippy::missing_const_for_fn, reason = "the Windows implementation calls an OS API")]
#[napi]
pub fn windows_ordinal_case_fold(value: String) -> String {
	#[cfg(windows)]
	{
		platform::windows_ordinal_case_fold(&value)
	}
	#[cfg(not(windows))]
	{
		value
	}
}

#[cfg(unix)]
pub(crate) fn verify_descriptor_acl_absent(
	file: &std::fs::File,
	directory: bool,
) -> Result<(), String> {
	platform::verify_descriptor_acl_absent(file, directory)
		.map_err(|result| result.code.unwrap_or_else(|| "acl_unavailable".to_owned()))
}

#[napi]
pub fn apply_owner_only_path_security(path: String, kind: String) -> NativeOwnerOnlySecurityResult {
	if path.contains('\0') {
		return NativeOwnerOnlySecurityResult::failure("io_error");
	}
	platform::apply_owner_only_path_security(Path::new(&path), &kind)
}

/// Bounded, read-only owner-private file bytes. Failures never contain paths or
/// bytes.
#[napi(object)]
pub struct NativeOwnerOnlyFileReadResult {
	pub ok:   bool,
	pub data: Option<Uint8Array>,
	pub code: Option<String>,
}

/// Read a private regular file under a private lifecycle directory on
/// macOS/Linux.
///
/// `max_bytes` must be an integer in 1..=65536. Both
/// same-descriptor reads are bounded; no path, digest, descriptor, or partial
/// bytes are returned on failure.
#[napi]
pub fn read_owner_only_file(path: String, max_bytes: f64) -> NativeOwnerOnlyFileReadResult {
	let result: Result<Vec<u8>, &'static str> = if !max_bytes.is_finite()
		|| max_bytes.fract() != 0.0
		|| !(1.0..=65536.0).contains(&max_bytes)
	{
		Err("invalid_limit")
	} else if path.is_empty() || path.contains('\0') {
		Err("invalid_path")
	} else {
		#[cfg(any(target_os = "linux", target_os = "macos"))]
		{
			platform::read_owner_only_file(Path::new(&path), max_bytes as usize)
		}
		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		{
			Err("unsupported_platform")
		}
	};
	match result {
		Ok(bytes) => NativeOwnerOnlyFileReadResult {
			ok:   true,
			data: Some(Uint8Array::new(bytes)),
			code: None,
		},
		Err(code) => {
			NativeOwnerOnlyFileReadResult { ok: false, data: None, code: Some(code.to_owned()) }
		},
	}
}

#[napi]
pub fn verify_owner_only_path_security(
	path: String,
	kind: String,
) -> NativeOwnerOnlySecurityResult {
	if path.contains('\0') {
		return NativeOwnerOnlySecurityResult::failure("io_error");
	}
	platform::verify_owner_only_path_security(Path::new(&path), &kind)
}

/// Remove only group/other permission bits from an exact, user-owned regular
/// file.
#[napi]
pub fn repair_config_file_permissions(
	path: String,
	identity: NativeExactFileIdentity,
	expected_mode: u32,
) -> NativePermissionRepairResult {
	if path.contains('\0') {
		return NativePermissionRepairResult::refused("io_error");
	}
	let Some(identity) = exact_file_identity(&identity) else {
		return NativePermissionRepairResult::refused("identity_mismatch");
	};
	platform::repair_config_file_permissions(Path::new(&path), &identity, expected_mode, true)
}

/// Validate the exact permission repair preconditions without changing
/// metadata.
#[napi]
pub fn inspect_config_file_permission_repair(
	path: String,
	identity: NativeExactFileIdentity,
	expected_mode: u32,
) -> NativePermissionRepairResult {
	if path.contains('\0') {
		return NativePermissionRepairResult::refused("io_error");
	}
	let Some(identity) = exact_file_identity(&identity) else {
		return NativePermissionRepairResult::refused("identity_mismatch");
	};
	platform::repair_config_file_permissions(Path::new(&path), &identity, expected_mode, false)
}
/// Verify owner-only ACL security without mutation only when the retained
/// no-follow handle identifies the expected object before and after inspection.
#[napi]
pub fn verify_owner_only_path_security_expected(
	path: String,
	kind: String,
	expected_dev: BigInt,
	expected_ino: BigInt,
) -> NativeOwnerOnlySecurityResult {
	if path.contains('\0') {
		return NativeOwnerOnlySecurityResult::failure("io_error");
	}
	let (dev_negative, expected_dev, dev_lossless) = expected_dev.get_u64();
	let (ino_negative, expected_ino, ino_lossless) = expected_ino.get_u64();
	if dev_negative || ino_negative || !dev_lossless || !ino_lossless {
		return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
	}
	platform::verify_owner_only_path_security_expected(
		Path::new(&path),
		&kind,
		expected_dev,
		expected_ino,
	)
}

/// Repair an owner-only ACL on a retained expected path.
///
/// Its no-follow handle must still identify the expected object before repair
/// and again after final ACL verification.
#[napi]
pub fn repair_owner_only_path_security_expected(
	path: String,
	kind: String,
	expected_dev: BigInt,
	expected_ino: BigInt,
) -> NativeOwnerOnlySecurityResult {
	if path.contains('\0') {
		return NativeOwnerOnlySecurityResult::failure("io_error");
	}
	let (dev_negative, expected_dev, dev_lossless) = expected_dev.get_u64();
	let (ino_negative, expected_ino, ino_lossless) = expected_ino.get_u64();
	if dev_negative || ino_negative || !dev_lossless || !ino_lossless {
		return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
	}
	platform::repair_owner_only_path_security_expected(
		Path::new(&path),
		&kind,
		expected_dev,
		expected_ino,
	)
}

/// Apply owner-only security to the exact caller descriptor and its retained
/// no-follow path. The descriptor is duplicated with close-on-exec and is never
/// returned to JavaScript.
#[napi]
pub fn apply_owner_only_fd_security(
	path: String,
	kind: String,
	caller_fd: i32,
) -> NativeOwnerOnlySecurityResult {
	if path.contains('\0') {
		return NativeOwnerOnlySecurityResult::failure("io_error");
	}
	platform::apply_owner_only_fd_security(Path::new(&path), &kind, caller_fd)
}

/// Verify owner-only security for the exact caller descriptor and retained
/// no-follow path. The descriptor is duplicated with close-on-exec and is never
/// returned to JavaScript.
#[napi]
pub fn verify_owner_only_fd_security(
	path: String,
	kind: String,
	caller_fd: i32,
) -> NativeOwnerOnlySecurityResult {
	if path.contains('\0') {
		return NativeOwnerOnlySecurityResult::failure("io_error");
	}
	platform::verify_owner_only_fd_security(Path::new(&path), &kind, caller_fd)
}

/// Delete only the regular file that still has the supplied platform identity.
///
/// This never follows a symlink or reparse point in the target path and reports
/// validation failures as typed results rather than deleting a replacement.
#[napi]
pub fn exact_unlink(path: String, identity: NativeExactFileIdentity) -> NativeExactUnlinkResult {
	if path.contains('\0') {
		return NativeExactUnlinkResult::failure("io_error");
	}
	#[cfg(unix)]
	let reclaim_lock = identity.reclaim_lock.unwrap_or(false);
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	let retire_publication = identity.retire_publication.unwrap_or(false);
	let Some(identity) = exact_file_identity(&identity) else {
		return NativeExactUnlinkResult::failure("identity_mismatch");
	};
	#[cfg(unix)]
	if reclaim_lock {
		return platform::unlink_append_lock(Path::new(&path), &identity);
	}
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	if retire_publication {
		return match platform::retire_publication(Path::new(&path), &identity) {
			Ok(()) => NativeExactUnlinkResult::success(),
			Err(code) => NativeExactUnlinkResult::failure(code),
		};
	}
	platform::exact_unlink(Path::new(&path), &identity)
}

/// Retire one staged transcript under a durable profile-local intent.
#[napi]
pub fn retire_transcript(
	path: String,
	identity: NativeExactFileIdentity,
	journal: String,
) -> NativeExactUnlinkResult {
	if path.contains('\0') || journal.contains('\0') {
		return NativeExactUnlinkResult::failure("io_error");
	}
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	{
		let Some(expected) = exact_file_identity(&identity) else {
			return NativeExactUnlinkResult::failure("identity_mismatch");
		};
		if identity.reclaim_lock.unwrap_or(false)
			|| identity.quarantine_name != expected.quarantine_name
		{
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		match platform::retire_transcript(Path::new(&path), &expected, Path::new(&journal)) {
			Ok(()) => NativeExactUnlinkResult::success(),
			Err(code) => NativeExactUnlinkResult::failure(code),
		}
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	{
		let _ = (path, identity, journal);
		NativeExactUnlinkResult::failure("unsupported")
	}
}

/// Replay only private retirements bound to the current transcript directory.
#[napi]
pub fn recover_transcript_retirements(parent: String, journal: String) -> NativeExactUnlinkResult {
	if parent.contains('\0') || journal.contains('\0') {
		return NativeExactUnlinkResult::failure("io_error");
	}
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	match platform::recover_transcript_retirements(Path::new(&parent), Path::new(&journal)) {
		Ok(()) => NativeExactUnlinkResult::success(),
		Err(code) => NativeExactUnlinkResult::failure(code),
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	{
		let _ = (parent, journal);
		NativeExactUnlinkResult::failure("unsupported")
	}
}

/// Delete only the empty regular file opened by the caller's retained
/// descriptor.
///
/// This is used when a newly created staging file cannot be statted through the
/// host API. Native code derives identity from the open descriptor and verifies
/// the public entry still names that object before using the platform's exact
/// unlink protocol.
#[napi]
pub fn exact_unlink_open_file(
	path: String,
	caller_fd: i32,
	quarantine_name: String,
) -> NativeExactUnlinkResult {
	if path.contains('\0') || quarantine_name.contains('\0') {
		return NativeExactUnlinkResult::failure("invalid_request");
	}
	platform::exact_unlink_open_file(Path::new(&path), caller_fd, &quarantine_name)
}

/// Delete only the regular file that still has the supplied platform identity,
/// without the exchange/quarantine protocol used by [`exact_unlink`].
///
/// This is reserved for already-detached inert debris: the operation first
/// moves the pathname to the caller's private no-replace quarantine, verifies
/// the moved object, and only then unlinks that private name. A successor
/// published at the original pathname is therefore never consumed by cleanup,
/// and this path cannot manufacture another exchange placeholder.
#[napi]
pub fn exact_unlink_direct(
	path: String,
	identity: NativeExactFileIdentity,
) -> NativeExactUnlinkResult {
	if path.contains('\0') {
		return NativeExactUnlinkResult::failure("io_error");
	}
	let direct_unlink_fallback = identity.direct_unlink_fallback.unwrap_or(false);
	let Some(identity) = exact_file_identity(&identity) else {
		return NativeExactUnlinkResult::failure("identity_mismatch");
	};
	platform::exact_unlink_direct_with_fallback(Path::new(&path), &identity, direct_unlink_fallback)
}

/// Read-only proof for a retained Windows file or directory. A zero-length
/// default stream alone cannot establish that there is no remaining payload.
#[napi]
pub fn windows_payload_absent_expected(
	path: String,
	dev: BigInt,
	ino: BigInt,
	directory: bool,
) -> bool {
	#[cfg(windows)]
	{
		let (false, dev, true) = dev.get_u64() else {
			return false;
		};
		let (false, ino, true) = ino.get_u64() else {
			return false;
		};
		!path.contains('\0')
			&& platform::windows_payload_absent(Path::new(&path), dev, ino, directory)
	}
	#[cfg(not(windows))]
	{
		let _ = (path, dev, ino, directory);
		false
	}
}

/// Quarantine and scrub one regular, single-link payload in its original
/// parent, preserving the original inode as durable zero-byte proof.
///
/// This never uses the exchange placeholder protocol. The caller must bind the
/// parent, link count, byte hash and ctime; aliases, missing parent evidence,
/// unbound metadata or filesystems without no-replace rename fail closed. When
/// `path` already names the quarantine entry (same basename), the caller must
/// supply a newly captured exact identity including the detached file's ctime;
/// that generation and hash are revalidated before an authorized zero-byte
/// payload may complete or any nonempty payload is scrubbed. Named Windows data
/// streams and stream-specifying paths fail closed before mutation.
#[napi]
pub fn exact_unlink_retained(
	path: String,
	identity: NativeExactFileIdentity,
) -> NativeExactUnlinkResult {
	if path.contains('\0') {
		return NativeExactUnlinkResult::failure("io_error");
	}
	if identity.directory == Some(true)
		|| identity.detach_only == Some(true)
		|| identity.allow_hard_link == Some(true)
		|| identity.require_hard_link == Some(true)
		|| identity.reclaim_lock == Some(true)
		|| identity.retire_publication == Some(true)
		|| identity.direct_unlink_fallback == Some(true)
	{
		return NativeExactUnlinkResult::failure("invalid_request");
	}
	let Some(identity) = exact_file_identity(&identity) else {
		return NativeExactUnlinkResult::failure("identity_mismatch");
	};
	if let Some(code) = retained_file_identity_error(&identity) {
		return NativeExactUnlinkResult::failure(code);
	}
	platform::exact_unlink_retained(Path::new(&path), &identity)
}

/// Atomically replace a staged regular file only after validating the exact
/// staged source and expected destination.
///
/// Both identities must describe regular files in the same retained parent, not
/// directories or detach-only requests. Publication uses an atomic namespace
/// exchange so a substituted source or destination is never overwritten.
/// `transientRetryLimit` bounds retries of the pre-mutation Windows destination
/// open (default 29 retries). Passing `0` performs one open attempt without
/// waiting.
#[napi]
pub fn exact_replace_path(
	source_path: String,
	destination_path: String,
	expected_source: NativeExactFileIdentity,
	expected_destination: NativeExactFileIdentity,
	transient_retry_limit: Option<u32>,
) -> NativeExactUnlinkResult {
	exact_replace_request(
		source_path,
		destination_path,
		expected_source,
		expected_destination,
		false,
		transient_retry_limit,
	)
}

/// Unix exact replacement requiring predecessor ctime and owner-only security
/// on the destination parent and locked predecessor immediately before
/// exchange.
#[napi]
pub fn exact_replace_owner_only_path(
	source_path: String,
	destination_path: String,
	expected_source: NativeExactFileIdentity,
	expected_destination: NativeExactFileIdentity,
) -> NativeExactUnlinkResult {
	exact_replace_request(
		source_path,
		destination_path,
		expected_source,
		expected_destination,
		true,
		None,
	)
}

fn exact_replace_request(
	source_path: String,
	destination_path: String,
	expected_source: NativeExactFileIdentity,
	expected_destination: NativeExactFileIdentity,
	owner_only: bool,
	transient_retry_limit: Option<u32>,
) -> NativeExactUnlinkResult {
	if owner_only && !cfg!(any(target_os = "linux", target_os = "macos")) {
		return NativeExactUnlinkResult::failure("unsupported_platform");
	}
	if owner_only && expected_destination.ctime_ns.is_none() {
		return NativeExactUnlinkResult::failure("invalid_request");
	}
	if source_path.contains('\0') || destination_path.contains('\0') {
		return NativeExactUnlinkResult::failure("invalid_request");
	}
	let Some(expected_source) = exact_file_identity(&expected_source) else {
		return NativeExactUnlinkResult::failure("identity_mismatch");
	};
	let Some(expected_destination) = exact_file_identity(&expected_destination) else {
		return NativeExactUnlinkResult::failure("identity_mismatch");
	};
	#[cfg(any(unix, windows))]
	{
		#[cfg(unix)]
		if owner_only {
			return platform::exact_replace_path_with_security(
				Path::new(&source_path),
				Path::new(&destination_path),
				&expected_source,
				&expected_destination,
				true,
			);
		}
		platform::exact_replace_path_with_retry_limit(
			Path::new(&source_path),
			Path::new(&destination_path),
			&expected_source,
			&expected_destination,
			transient_retry_limit,
		)
	}

	#[cfg(not(any(unix, windows)))]
	{
		let _ = (source_path, destination_path, expected_source, expected_destination);
		NativeExactUnlinkResult::failure("unsupported_platform")
	}
}

/// Take an exclusive POSIX `flock` on an already-open descriptor.
///
/// Waits at most `timeout_ms` for another holder. This is the inode-level fence
/// shared by plain transcript appends and [`exact_replace_path`]'s destination
/// lock, independent of any per-home lock namespace. Returns `""` on success,
/// `"busy"` when the wait ran out, `"ENOLCK"` if lock resources remain
/// unavailable after up to two short retries, `"io_error"` for other failures,
/// or `"unsupported"` on platforms with no advisory flock.
#[napi]
pub fn flock_exclusive_fd(fd: i32, timeout_ms: u32) -> String {
	#[cfg(unix)]
	{
		flock_exclusive_with(timeout_ms, || {
			// SAFETY: the caller owns `fd` and keeps it open until it unlocks or closes it.
			if unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } == 0 {
				Ok(())
			} else {
				Err(std::io::Error::last_os_error())
			}
		})
	}
	#[cfg(not(unix))]
	{
		let _ = (fd, timeout_ms);
		"unsupported".to_owned()
	}
}

#[cfg(unix)]
fn flock_exclusive_with(
	timeout_ms: u32,
	mut try_lock: impl FnMut() -> std::io::Result<()>,
) -> String {
	use std::time::{Duration, Instant};

	let deadline = Instant::now() + Duration::from_millis(u64::from(timeout_ms));
	let delay = Duration::from_millis(5);
	let mut enolck_retries = 2;
	loop {
		let Err(error) = try_lock() else {
			return String::new();
		};
		match error.raw_os_error() {
			Some(libc::ENOLCK) => {
				// Lock resources may be temporarily exhausted. The caller holds its append
				// lock on the JS thread, so don't spend the whole timeout on a broken lock
				// service. A per-home lock cannot substitute for the destination inode lock.
				if enolck_retries == 0 || deadline.saturating_duration_since(Instant::now()) <= delay {
					return "ENOLCK".to_owned();
				}
				enolck_retries -= 1;
				std::thread::sleep(delay);
				if Instant::now() >= deadline {
					return "ENOLCK".to_owned();
				}
			},
			Some(libc::EINTR) => {
				if Instant::now() >= deadline {
					return "busy".to_owned();
				}
			},
			Some(libc::EWOULDBLOCK) => {
				if Instant::now() >= deadline {
					return "busy".to_owned();
				}
				std::thread::sleep(delay);
			},
			_ => return "io_error".to_owned(),
		}
	}
}

/// Release the exclusive `flock` taken by [`flock_exclusive_fd`]. Returns `""`
/// on success or `"io_error"` if the kernel rejected the unlock.
#[napi]
pub fn flock_unlock_fd(fd: i32) -> String {
	#[cfg(unix)]
	{
		// SAFETY: the caller owns `fd` and keeps it live for the unlock.
		if unsafe { libc::flock(fd, libc::LOCK_UN) } == 0 {
			String::new()
		} else {
			"io_error".to_owned()
		}
	}
	#[cfg(not(unix))]
	{
		let _ = fd;
		String::new()
	}
}

/// Atomically replace an in-place executable (or other running-process
/// payload) only after validating the exact staged source and current
/// destination.
///
/// The old destination bytes are retired to a caller-preauthorized backup
/// name instead of being scrubbed or unlinked.
///
/// This exists for D4 self-replacement: [`exact_replace_path`] retires its
/// predecessor through the same descriptor-scrub/exchange-cleanup protocol
/// [`exact_unlink`] uses, which either truncates the old bytes in place
/// (POSIX, when the exchange succeeds) or deletes them outright (Windows).
/// Both are safe for a config file with no open executing mapping, but unsafe
/// for a binary a running process may still be mapped from or about to
/// re-exec: scrubbing or deleting those bytes out from under a live mapping
/// can crash the very process performing the update. `exact_replace_retained`
/// therefore never truncates or deletes the predecessor at all -- it commits
/// the atomic exchange (POSIX) or native rename swap (Windows) and then
/// renames the old destination to `backup_name` in the same parent, leaving
/// its bytes byte-for-byte intact and readable at that retained path.
///
/// `backup_name` must be a bounded (<=255 bytes), single-path-component,
/// separator-free, non-`.`/`..` name; it is used verbatim, with no
/// auto-suffixing, and an already-occupied backup name is refused rather than
/// overwritten -- the caller is responsible for choosing a name that will not
/// collide with a foreign object, and a collision leaves the retired
/// predecessor's replacement decision to a later caller rather than losing
/// data. Both identities must describe regular files in the same retained
/// parent, never directories or detach-only requests, and both are
/// CAS-checked (parent identity + dev/ino/size/mtime/hash + regular/
/// single-link ownership; hard-linked or symlinked source/destination are
/// rejected) before anything is mutated. On Windows a pre-mutation
/// `STATUS_SHARING_VIOLATION` on the destination open is reported as a
/// distinct `sharing_violation` code, while `STATUS_ACCESS_DENIED` on a
/// retained open or rename is reported as `access_denied`. Pre-mutation
/// failures include the original `windows_error_code`; only known-safe rename
/// operations retry transient access-denied or sharing-violation statuses.
#[napi]
pub fn exact_replace_retained(
	source_path: String,
	destination_path: String,
	backup_name: String,
	expected_source: NativeExactFileIdentity,
	expected_destination: NativeExactFileIdentity,
) -> NativeExactUnlinkResult {
	if source_path.contains('\0') || destination_path.contains('\0') {
		return NativeExactUnlinkResult::failure("invalid_request");
	}
	let Some(backup_name) = validate_retained_backup_name(&backup_name) else {
		return NativeExactUnlinkResult::failure("invalid_request");
	};
	let Some(expected_source) = exact_file_identity(&expected_source) else {
		return NativeExactUnlinkResult::failure("identity_mismatch");
	};
	let Some(expected_destination) = exact_file_identity(&expected_destination) else {
		return NativeExactUnlinkResult::failure("identity_mismatch");
	};
	#[cfg(any(unix, windows))]
	{
		platform::exact_replace_retained(
			Path::new(&source_path),
			Path::new(&destination_path),
			&backup_name,
			&expected_source,
			&expected_destination,
		)
	}

	#[cfg(not(any(unix, windows)))]
	{
		let _ = (source_path, destination_path, backup_name, expected_source, expected_destination);
		NativeExactUnlinkResult::failure("unsupported_platform")
	}
}

/// Start direct exact unlink without retaining an N-API task or promise.
///
/// Cleanup is best effort: the detached operation is intentionally abandoned
/// when the process exits, while the exact identity checks still protect any
/// pathname that remains alive long enough to be examined. A bounded queue
/// keeps cleanup bursts from spawning an unbounded number of OS threads; work
/// that cannot be queued is left for the owning reconciliation pass.
#[napi]
pub fn exact_unlink_direct_detached(path: String, identity: NativeExactFileIdentity) -> bool {
	let queue = detached_cleanup_sender();
	queue.worker_started && queue.sender.try_send((path, identity)).is_ok()
}

type DetachedCleanupJob = (String, NativeExactFileIdentity);

struct DetachedCleanupQueue {
	sender:         SyncSender<DetachedCleanupJob>,
	worker_started: bool,
}

fn detached_cleanup_sender() -> &'static DetachedCleanupQueue {
	static QUEUE: OnceLock<DetachedCleanupQueue> = OnceLock::new();
	QUEUE.get_or_init(|| {
		let (sender, receiver) = sync_channel::<DetachedCleanupJob>(64);
		let worker_started = std::thread::Builder::new()
			.name("pi-natives-exact-unlink-cleanup".to_owned())
			.spawn(move || {
				while let Ok((path, identity)) = receiver.recv() {
					let _ = catch_unwind(AssertUnwindSafe(|| {
						let _ = exact_unlink_direct(path, identity);
					}));
				}
			})
			.is_ok();
		DetachedCleanupQueue { sender, worker_started }
	})
}

/// Restore only the detached object that still has the supplied exact
#[cfg_attr(clippy, doc = "")]
/// identity. The detached and original paths must retain the same validated
/// parent, and restoration never replaces an existing original path.
#[napi]
pub fn exact_restore(
	detached_path: String,
	original_path: String,
	identity: NativeExactFileIdentity,
) -> NativeExactUnlinkResult {
	if detached_path.contains('\0') || original_path.contains('\0') {
		return NativeExactUnlinkResult::failure("io_error");
	}
	let Some(identity) = exact_file_identity(&identity) else {
		return NativeExactUnlinkResult::failure("identity_mismatch");
	};
	platform::exact_restore(Path::new(&detached_path), Path::new(&original_path), &identity)
}

/// Flush a directory entry change (creation, rename, or unlink) to durable
/// storage.
///
/// On Windows this calls `FlushFileBuffers` on a directory handle,
/// which Node's `FileHandle.sync` cannot provide for directories.
#[napi]
pub fn flush_directory_entry_path(path: String) -> NativeExactUnlinkResult {
	if path.contains('\0') {
		return NativeExactUnlinkResult::failure("invalid_request");
	}
	platform::flush_directory_entry_path(Path::new(&path))
}

#[napi]
pub fn rename_no_replace_path(
	source_path: String,
	destination_path: String,
) -> NativeNoReplaceResult {
	rename_with_receipt(&source_path, &destination_path, false, None)
}

fn rename_with_receipt(
	source_path: &str,
	destination_path: &str,
	capture_identity: bool,
	expected_source: Option<&ExactFileIdentity>,
) -> NativeNoReplaceResult {
	if expected_source.is_some_and(|expected| {
		expected.directory
			|| expected.detach_only
			|| expected.allow_hard_link
			|| expected.require_hard_link
			|| expected.nlink != Some(1)
			|| expected.ctime_ns.is_none()
			|| expected.sha256.is_none()
	}) {
		return NativeNoReplaceResult::from_exact(NativeExactUnlinkResult::failure(
			"identity_mismatch",
		));
	}
	if source_path.contains('\0') || destination_path.contains('\0') {
		return NativeNoReplaceResult::from_exact(NativeExactUnlinkResult::failure(
			"invalid_request",
		));
	}
	let mut identity = None;
	let result = platform::rename_path_no_replace(
		Path::new(source_path),
		Path::new(destination_path),
		capture_identity.then_some(&mut identity),
		expected_source,
	);
	if result.ok && capture_identity && identity.is_none() {
		return NativeNoReplaceResult::from_exact(NativeExactUnlinkResult::failure(
			"destination_identity_changed",
		));
	}
	let mut receipt = NativeNoReplaceResult::from_exact(result);
	receipt.identity = identity;
	receipt
}

/// Publish a staged directory under a destination name that must not already
/// exist.
///
/// Uses descriptor-relative `mkdirat` ownership followed by `renameat`.
/// This is the directory stand-in for `renameat2(RENAME_NOREPLACE)` on mounts
/// that reject rename flags with `EINVAL`/`ENOSYS`. The native implementation
/// validates every path component without following symlinks and never
/// overwrites a non-empty destination directory.
#[napi]
pub fn rename_directory_no_replace_path(
	source_path: String,
	destination_path: String,
) -> NativeNoReplaceResult {
	if source_path.contains('\0') || destination_path.contains('\0') {
		return NativeNoReplaceResult::from_exact_with_primitive(
			NativeExactUnlinkResult::failure("invalid_request"),
			Some("mkdirat_renameat_noreplace"),
		);
	}
	NativeNoReplaceResult::from_exact_with_primitive(
		platform::rename_directory_path_no_replace(
			Path::new(&source_path),
			Path::new(&destination_path),
		),
		Some("mkdirat_renameat_noreplace"),
	)
}

/// Publish a staged regular file under a destination name that must not already
#[cfg_attr(clippy, doc = "")]
/// exist, using `linkat(2)` instead of a rename flag. This is the stand-in for
/// `rename_no_replace_path` on filesystems that implement no rename flag at all
/// (NFS answers `EINVAL`, pre-3.15 kernels `ENOSYS`), and it carries the same
/// no-overwrite guarantee because `linkat` fails with `EEXIST`.
///
/// The source name survives the call. Callers holding a descriptor on the
/// staged object must keep it across this publication and unlink the staging
/// name only after releasing it: NFS silly-renames a still-open name instead of
/// removing it, leaving a second link on the published inode.
#[napi]
pub fn link_no_replace_path(
	source_path: String,
	destination_path: String,
) -> NativeNoReplaceResult {
	if source_path.contains('\0') || destination_path.contains('\0') {
		return NativeNoReplaceResult::from_exact(NativeExactUnlinkResult::failure(
			"invalid_request",
		));
	}
	NativeNoReplaceResult::from_exact(platform::link_path_no_replace(
		Path::new(&source_path),
		Path::new(&destination_path),
	))
}

/// Async variant of [`rename_no_replace_path`] scheduled on the libuv blocking
/// pool.
///
/// Managed output publication awaits this boundary so a rename that stalls in
/// the kernel (oversized APFS directory namespaces, issue #4394) blocks one
/// pool thread instead of the agent's event loop: await timeouts, sibling
/// subagents, and watchdogs keep running, and a hung publication degrades to
/// one unresolved receipt rather than a frozen process.
/// When requested, success requires a terminal single-link regular file
/// identity. An expected source binds the worker to the caller's single-link
/// generation, independently of whether a terminal identity is requested.
#[napi]
pub fn rename_no_replace_path_async(
	source_path: String,
	destination_path: String,
	capture_identity: Option<bool>,
	expected_source: Option<NativeExactFileIdentity>,
) -> task::Promise<NativeNoReplaceResult> {
	task::blocking("rename_no_replace_path", (), move |_| {
		let expected = expected_source.as_ref().and_then(exact_file_identity);
		if expected_source.is_some() && expected.is_none() {
			return Ok(NativeNoReplaceResult::from_exact(NativeExactUnlinkResult::failure(
				"identity_mismatch",
			)));
		}
		Ok(rename_with_receipt(
			&source_path,
			&destination_path,
			capture_identity == Some(true),
			expected.as_ref(),
		))
	})
}

/// Async variant of [`rename_directory_no_replace_path`] scheduled on the
/// libuv blocking pool.
#[napi]
pub fn rename_directory_no_replace_path_async(
	source_path: String,
	destination_path: String,
) -> task::Promise<NativeNoReplaceResult> {
	task::blocking("rename_directory_no_replace_path", (), move |_| {
		Ok(rename_directory_no_replace_path(source_path, destination_path))
	})
}

/// Async variant of [`link_no_replace_path`] scheduled on the libuv blocking
/// pool; see [`rename_no_replace_path_async`] for the rationale.
#[napi]
pub fn link_no_replace_path_async(
	source_path: String,
	destination_path: String,
) -> task::Promise<NativeNoReplaceResult> {
	task::blocking("link_no_replace_path", (), move |_| {
		Ok(link_no_replace_path(source_path, destination_path))
	})
}

/// Publish closed staging and return authority for the final single-link
/// generation. The caller remains responsible for syncing the parent directory.
#[napi]
pub fn publish_linked_file_no_replace_async(
	source_path: String,
	destination_path: String,
	expected: NativeExactFileIdentity,
) -> task::Promise<NativeNoReplaceResult> {
	task::blocking("publish_linked_file_no_replace", (), move |_| {
		Ok(publish_linked_file_no_replace(source_path, destination_path, expected))
	})
}

/// Synchronous variant for publication paths that must complete before
/// returning.
#[napi]
pub fn publish_linked_file_no_replace(
	source_path: String,
	destination_path: String,
	expected: NativeExactFileIdentity,
) -> NativeNoReplaceResult {
	let result = match exact_file_identity(&expected) {
		#[cfg(any(target_os = "linux", target_os = "macos"))]
		Some(identity) => platform::publish_linked_file(
			Path::new(&source_path),
			Path::new(&destination_path),
			&identity,
		),
		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		Some(_) => {
			let _ = (source_path, destination_path);
			Err("atomic_unavailable")
		},
		None => Err("identity_mismatch"),
	};
	linked_file_receipt(result)
}

fn linked_file_receipt(result: Result<RecoveryFsIdentity, &'static str>) -> NativeNoReplaceResult {
	let mut receipt = NativeNoReplaceResult::from_exact_with_primitive(
		match &result {
			Ok(_) => NativeExactUnlinkResult::success(),
			Err(code) => NativeExactUnlinkResult::failure(code),
		},
		Some("linkat_noreplace"),
	);
	receipt.identity = result.ok();
	receipt
}

/// Capture a deterministic, descriptor-relative snapshot of a regular-file and
/// directory-only tree. Symlinks, special files, non-UTF-8 names, and topology
/// changes are rejected rather than followed.
#[napi]
pub fn snapshot_directory_tree(path: String) -> NativeDirectoryTreeResult {
	if path.contains('\0') {
		return NativeDirectoryTreeResult::failure("io_error");
	}
	platform::snapshot_directory_tree(Path::new(&path))
}

/// Capture native root metadata only after proving a directory has no entries.
/// Enumeration stops at the first non-dot child; no child is opened or read.
#[napi]
pub fn snapshot_empty_directory(path: String) -> NativeDirectoryTreeResult {
	if path.contains('\0') {
		return NativeDirectoryTreeResult::failure("io_error");
	}
	platform::snapshot_empty_directory(Path::new(&path))
}

/// Remove a directory tree only when a fresh descriptor-relative snapshot
#[cfg_attr(clippy, doc = "")]
/// exactly equals the persisted snapshot. POSIX removal no-replace detaches the
/// verified root to its deterministic `.removing` sibling before scrubbing. On
/// Windows, callers that need retirement semantics must request a detach-only
/// pass, then replay exact removal at the returned sibling; ordinary Windows
/// removal never vacates the caller's path before scrubbing completes.
#[napi]
pub fn exact_remove_directory_tree(
	path: String,
	snapshot: NativeDirectoryTreeSnapshot,
	parent_identity: Option<NativeDirectoryParentIdentity>,
	detach_only: Option<bool>,
) -> NativeExactUnlinkResult {
	if path.contains('\0') {
		return NativeExactUnlinkResult::failure("io_error");
	}
	let parent_identity = match parent_identity {
		Some(identity) => {
			let (dev_negative, dev, dev_lossless) = identity.dev.get_u64();
			let (ino_negative, ino, ino_lossless) = identity.ino.get_u64();
			if dev_negative || ino_negative || !dev_lossless || !ino_lossless {
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
			Some((dev, ino))
		},
		None => None,
	};
	platform::exact_remove_directory_tree_with_mode(
		Path::new(&path),
		&snapshot,
		parent_identity,
		detach_only.unwrap_or(false),
	)
}

#[cfg(unix)]
fn path_from_bytes(bytes: &[u8]) -> PathBuf {
	use std::os::unix::ffi::OsStringExt;

	PathBuf::from(std::ffi::OsString::from_vec(bytes.to_vec()))
}

#[cfg(not(unix))]
fn path_from_bytes(bytes: &[u8]) -> Option<PathBuf> {
	String::from_utf8(bytes.to_vec()).ok().map(PathBuf::from)
}

#[cfg(unix)]
mod publication {
	use std::{
		fs::File,
		io::{Read, Write},
		os::{
			fd::{AsRawFd, FromRawFd},
			unix::fs::{FileExt, MetadataExt},
		},
		path::{Path, PathBuf},
	};

	use parking_lot::Mutex;

	#[cfg(target_vendor = "apple")]
	const fn mode_kind(kind: libc::mode_t) -> u32 {
		kind as u32
	}

	#[cfg(not(target_vendor = "apple"))]
	const fn mode_kind(kind: libc::mode_t) -> u32 {
		kind
	}

	struct Identity {
		dev: u64,
		ino: u64,
	}

	#[derive(Debug)]
	pub(super) struct RetainedPublicationOpenFailure {
		pub(super) object: &'static str,
		pub(super) reason: String,
	}

	impl Identity {
		fn of(file: &File) -> Option<Self> {
			let metadata = file.metadata().ok()?;
			Some(Self { dev: metadata.dev(), ino: metadata.ino() })
		}

		fn matches(&self, file: &File, expected_kind: u32) -> bool {
			file.metadata().is_ok_and(|metadata| {
				metadata.dev() == self.dev
					&& metadata.ino() == self.ino
					&& metadata.mode() & mode_kind(libc::S_IFMT) == expected_kind
			})
		}
	}

	fn open_result(path: &Path, directory: bool, write: bool) -> std::io::Result<File> {
		use std::os::fd::FromRawFd;
		let bytes = std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str());
		let name = std::ffi::CString::new(bytes)
			.map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path contains NUL"))?;
		let flags = (if write { libc::O_RDWR } else { libc::O_RDONLY })
			| libc::O_CLOEXEC
			| libc::O_NOFOLLOW
			| libc::O_NONBLOCK
			| if directory { libc::O_DIRECTORY } else { 0 };
		// SAFETY: `name` is a live NUL-terminated path and `flags` contains only
		// valid open(2) flags. A non-negative descriptor is uniquely transferred
		// into `File` exactly once below.
		let fd = unsafe { libc::open(name.as_ptr(), flags) };
		if fd < 0 {
			return Err(std::io::Error::last_os_error());
		}
		// SAFETY: successful open(2) returned an owned descriptor that has not
		// been wrapped or closed elsewhere.
		Ok(unsafe { File::from_raw_fd(fd) })
	}

	fn open(
		path: &Path,
		object: &'static str,
		directory: bool,
		write: bool,
	) -> Result<File, RetainedPublicationOpenFailure> {
		open_result(path, directory, write).map_err(|error| RetainedPublicationOpenFailure {
			object,
			reason: error.raw_os_error().map_or_else(
				|| format!("io-{}", error.kind()),
				|code| format!("errno-{}", errno_name(code)),
			),
		})
	}

	/// Closed errno vocabulary for the acquisition diagnostic. Only fixed
	/// labels leave the native layer, and every errno `open(2)` can answer
	/// these objects with is named: an unnamed one would surface as `UNKNOWN`
	/// and lose the actionable part of the diagnostic this failure carries.
	pub(super) const fn errno_name(errno: i32) -> &'static str {
		match errno {
			libc::EACCES => "EACCES",
			libc::EAGAIN => "EAGAIN",
			libc::EISDIR => "EISDIR",
			libc::ELOOP => "ELOOP",
			libc::EMFILE => "EMFILE",
			libc::ENAMETOOLONG => "ENAMETOOLONG",
			libc::ENFILE => "ENFILE",
			libc::ENOENT => "ENOENT",
			libc::ENOMEM => "ENOMEM",
			libc::ENOTDIR => "ENOTDIR",
			libc::ENXIO => "ENXIO",
			libc::EOVERFLOW => "EOVERFLOW",
			libc::EPERM => "EPERM",
			_ => "UNKNOWN",
		}
	}

	fn failure(object: &'static str, reason: impl Into<String>) -> RetainedPublicationOpenFailure {
		RetainedPublicationOpenFailure { object, reason: reason.into() }
	}

	/// Filename of the independent restart-intent slot. It lives directly
	/// beneath the retained `sdk` root -- never inside `sdk/broker.lock` -- so
	/// intent durably survives a stale-lock reclaim that renames the
	/// incumbent's lock directory aside (`Broker#reclaimStaleLock`), which
	/// would otherwise erase a still-pending restart the moment the old lock is
	/// quarantined.
	const RESTART_INTENT_NAME: &std::ffi::CStr = c"broker.restart.json";

	pub(super) struct RetainedPublication {
		// Declaration order is drop order: release publication authority first.
		discovery:          File,
		_owner:             File,
		_lock:              File,
		root:               File,
		root_identity:      Identity,
		lock_identity:      Identity,
		owner_identity:     Identity,
		discovery_identity: Identity,
		heartbeat_offset:   u64,
		agent_dir:          PathBuf,
		/// The owner-prepared restart-intent descriptor, retained across
		/// prepare/commit so commit rewrites the exact same inode rather than
		/// reopening (and potentially colliding with) the pathname. `None` before
		/// prepare and after cancel.
		restart_intent:     Mutex<Option<File>>,
	}

	impl RetainedPublication {
		pub(super) fn open(agent_dir: &Path) -> Result<Self, RetainedPublicationOpenFailure> {
			let root = open(&agent_dir.join("sdk"), "sdk", true, false)?;
			let lock = open(&agent_dir.join("sdk/broker.lock"), "sdk/broker.lock", true, false)?;
			let owner = open(
				&agent_dir.join("sdk/broker.lock/owner.json"),
				"sdk/broker.lock/owner.json",
				false,
				false,
			)?;
			if owner
				.metadata()
				.map_err(|error| {
					failure("sdk/broker.lock/owner.json", format!("metadata-{}", error.kind()))
				})?
				.mode() & mode_kind(libc::S_IFMT)
				!= mode_kind(libc::S_IFREG)
			{
				return Err(failure("sdk/broker.lock/owner.json", "non-regular"));
			}
			let discovery = open(&agent_dir.join("sdk/broker.json"), "sdk/broker.json", false, true)?;
			let mut readable = discovery
				.try_clone()
				.map_err(|error| failure("sdk/broker.json", format!("clone-{}", error.kind())))?;
			let mut bytes = Vec::new();
			readable
				.read_to_end(&mut bytes)
				.map_err(|error| failure("sdk/broker.json", format!("read-{}", error.kind())))?;
			let needle = b"\"heartbeatAt\":";
			let start = bytes
				.windows(needle.len())
				.position(|window| window == needle)
				.ok_or_else(|| failure("sdk/broker.json", "heartbeat-missing"))?
				+ needle.len();
			let digits = bytes
				.get(start..start + 13)
				.ok_or_else(|| failure("sdk/broker.json", "heartbeat-width"))?;
			if digits.iter().any(|byte| !byte.is_ascii_digit())
				|| bytes.get(start + 13).is_some_and(u8::is_ascii_digit)
			{
				return Err(failure("sdk/broker.json", "heartbeat-width"));
			}
			Ok(Self {
				root_identity: Identity::of(&root).ok_or_else(|| failure("sdk", "metadata"))?,
				lock_identity: Identity::of(&lock)
					.ok_or_else(|| failure("sdk/broker.lock", "metadata"))?,
				owner_identity: Identity::of(&owner)
					.ok_or_else(|| failure("sdk/broker.lock/owner.json", "metadata"))?,
				discovery_identity: Identity::of(&discovery)
					.ok_or_else(|| failure("sdk/broker.json", "metadata"))?,
				agent_dir: agent_dir.to_path_buf(),
				root,
				_lock: lock,
				_owner: owner,
				discovery,
				heartbeat_offset: start as u64,
				restart_intent: Mutex::new(None),
			})
		}

		pub(super) fn observe(&self) -> String {
			fn named(path: &Path, identity: &Identity, directory: bool) -> &'static str {
				match open_result(path, directory, false) {
					Ok(file)
						if identity.matches(
							&file,
							if directory {
								mode_kind(libc::S_IFDIR)
							} else {
								mode_kind(libc::S_IFREG)
							},
						) =>
					{
						"owned"
					},
					Ok(_) => "replaced",
					Err(error) => match error.raw_os_error() {
						Some(libc::ENOENT) => "absent",
						Some(libc::ELOOP | libc::ENOTDIR) => "replaced",
						_ => "ambiguous",
					},
				}
			}
			let checks = [
				named(&self.agent_dir.join("sdk"), &self.root_identity, true),
				named(&self.agent_dir.join("sdk/broker.lock"), &self.lock_identity, true),
				named(&self.agent_dir.join("sdk/broker.lock/owner.json"), &self.owner_identity, false),
				named(&self.agent_dir.join("sdk/broker.json"), &self.discovery_identity, false),
			];
			if checks.iter().all(|kind| *kind == "owned") {
				"owned".to_owned()
			} else if checks.contains(&"replaced") {
				"replaced".to_owned()
			} else if checks.contains(&"absent") {
				"absent".to_owned()
			} else {
				"ambiguous".to_owned()
			}
		}

		pub(super) fn heartbeat(&self, heartbeat_at: &str) -> String {
			if heartbeat_at.len() != 13 || !heartbeat_at.bytes().all(|byte| byte.is_ascii_digit()) {
				return "ambiguous".to_owned();
			}
			match self
				.discovery
				.write_at(heartbeat_at.as_bytes(), self.heartbeat_offset)
			{
				Ok(13) => "written".to_owned(),
				_ => "ambiguous".to_owned(),
			}
		}

		pub(super) fn sync(&self) -> String {
			if self.discovery.sync_all().is_ok() {
				"synced".to_owned()
			} else {
				"ambiguous".to_owned()
			}
		}

		#[expect(
			clippy::undocumented_unsafe_blocks,
			reason = "restart intent syscalls operate on the retained, identity-checked sdk root"
		)]
		pub(super) fn prepare_restart_intent(&self, payload: &str) -> String {
			if payload.len() > 4096 || self.observe() != "owned" {
				return "ambiguous".to_owned();
			}
			let mut slot = self.restart_intent.lock();
			if slot.is_some() {
				return "ambiguous".to_owned();
			}
			let fd = unsafe {
				libc::openat(
					self.root.as_raw_fd(),
					RESTART_INTENT_NAME.as_ptr(),
					libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
					0o600,
				)
			};
			if fd < 0 {
				return "ambiguous".to_owned();
			}
			let mut file = unsafe { File::from_raw_fd(fd) };
			if file.write_all(payload.as_bytes()).is_err()
				|| file.sync_all().is_err()
				|| self.root.sync_all().is_err()
				|| self.observe() != "owned"
			{
				unsafe { libc::unlinkat(self.root.as_raw_fd(), RESTART_INTENT_NAME.as_ptr(), 0) };
				return "ambiguous".to_owned();
			}
			*slot = Some(file);
			"written".to_owned()
		}

		pub(super) fn commit_restart_intent(&self, payload: &str) -> String {
			if payload.len() > 4096 {
				return "ambiguous".to_owned();
			}
			let mut slot = self.restart_intent.lock();
			let Some(file) = slot.as_mut() else {
				return "ambiguous".to_owned();
			};
			if self.observe() != "owned"
				|| file.set_len(0).is_err()
				|| file.write_at(payload.as_bytes(), 0).is_err()
				|| file.sync_all().is_err()
				|| self.root.sync_all().is_err()
				|| self.observe() != "owned"
			{
				return "ambiguous".to_owned();
			}
			"written".to_owned()
		}

		pub(super) fn cancel_restart_intent(&self) -> String {
			let mut slot = self.restart_intent.lock();
			let Some(file) = slot.take() else {
				return "ambiguous".to_owned();
			};
			let Some(held) = Identity::of(&file) else {
				return "ambiguous".to_owned();
			};
			if !unlink_matching_restart_intent(self.root.as_raw_fd(), &held) {
				return "ambiguous".to_owned();
			}
			let _ = self.root.sync_all();
			"cancelled".to_owned()
		}

		pub(super) fn clear_foreign_restart_intent(&self, dev: u64, ino: u64) -> String {
			if self.restart_intent.lock().is_some() {
				return "ambiguous".to_owned();
			}
			if !unlink_matching_restart_intent(self.root.as_raw_fd(), &Identity { dev, ino }) {
				return "ambiguous".to_owned();
			}
			let _ = self.root.sync_all();
			"cleared".to_owned()
		}
	}

	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "restart intent cleanup uses the caller-retained sdk root descriptor"
	)]
	fn unlink_matching_restart_intent(root_fd: libc::c_int, expected: &Identity) -> bool {
		let mut named: libc::stat = unsafe { std::mem::zeroed() };
		if unsafe {
			libc::fstatat(root_fd, RESTART_INTENT_NAME.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
		} != 0
		{
			return false;
		}
		if mode_kind(named.st_mode) & mode_kind(libc::S_IFMT) != mode_kind(libc::S_IFREG)
			|| named.st_dev as u64 != expected.dev
			|| named.st_ino as u64 != expected.ino
		{
			return false;
		}
		unsafe { libc::unlinkat(root_fd, RESTART_INTENT_NAME.as_ptr(), 0) == 0 }
	}
}

#[cfg(all(test, unix))]
mod tests {
	use super::{flock_exclusive_with, publication::errno_name};

	#[test]
	fn flock_exclusive_fd_retries_transient_enolck_before_reporting_success() {
		let mut calls = 0;
		let result = flock_exclusive_with(1_000, || {
			calls += 1;
			if calls == 1 {
				Err(std::io::Error::from_raw_os_error(libc::ENOLCK))
			} else {
				Ok(())
			}
		});
		assert_eq!(result, "");
		assert_eq!(calls, 2);
	}

	#[test]
	fn flock_exclusive_fd_refuses_persistent_enolck_within_budget() {
		for (timeout_ms, expected_calls) in [(0, 1), (1_000, 3)] {
			let mut calls = 0;
			let result = flock_exclusive_with(timeout_ms, || {
				calls += 1;
				Err(std::io::Error::from_raw_os_error(libc::ENOLCK))
			});
			assert_eq!(result, "ENOLCK");
			assert_eq!(calls, expected_calls);
		}
	}

	#[test]
	fn flock_exclusive_fd_keeps_contention_and_other_failures_distinct() {
		for (errno, expected) in [(libc::EWOULDBLOCK, "busy"), (libc::EIO, "io_error")] {
			assert_eq!(
				flock_exclusive_with(0, || Err(std::io::Error::from_raw_os_error(errno))),
				expected
			);
		}
	}

	#[test]
	fn errno_name_covers_every_open_refusal_the_diagnostic_can_report() {
		for (errno, name) in [
			(libc::EACCES, "EACCES"),
			(libc::EAGAIN, "EAGAIN"),
			(libc::EISDIR, "EISDIR"),
			(libc::ELOOP, "ELOOP"),
			(libc::EMFILE, "EMFILE"),
			(libc::ENAMETOOLONG, "ENAMETOOLONG"),
			(libc::ENFILE, "ENFILE"),
			(libc::ENOENT, "ENOENT"),
			(libc::ENOMEM, "ENOMEM"),
			(libc::ENOTDIR, "ENOTDIR"),
			(libc::ENXIO, "ENXIO"),
			(libc::EOVERFLOW, "EOVERFLOW"),
			(libc::EPERM, "EPERM"),
		] {
			assert_eq!(errno_name(errno), name, "errno {errno} must keep its fixed label");
		}
	}

	#[test]
	fn errno_name_keeps_an_unlisted_errno_inside_the_closed_vocabulary() {
		assert_eq!(errno_name(0), "UNKNOWN");
		assert_eq!(errno_name(-1), "UNKNOWN");
	}
}

#[cfg(not(unix))]
mod publication {
	use std::path::Path;

	#[derive(Debug)]
	pub(super) struct RetainedPublicationOpenFailure {
		pub(super) object: &'static str,
		pub(super) reason: String,
	}

	/// Windows retained HANDLE/FileIdInfo authority is intentionally unavailable
	/// until its reparse-safe implementation lands; acquisition fails closed.
	pub(super) struct RetainedPublication;
	impl RetainedPublication {
		pub(super) fn open(_: &Path) -> Result<Self, RetainedPublicationOpenFailure> {
			Err(RetainedPublicationOpenFailure {
				object: "sdk",
				reason: "unsupported-platform".to_owned(),
			})
		}

		pub(super) fn observe(&self) -> String {
			"ambiguous".to_owned()
		}

		pub(super) fn heartbeat(&self, _: &str) -> String {
			"ambiguous".to_owned()
		}

		pub(super) fn sync(&self) -> String {
			"ambiguous".to_owned()
		}

		pub(super) fn prepare_restart_intent(&self, _: &str) -> String {
			"ambiguous".to_owned()
		}

		pub(super) fn commit_restart_intent(&self, _: &str) -> String {
			"ambiguous".to_owned()
		}

		pub(super) fn cancel_restart_intent(&self) -> String {
			"ambiguous".to_owned()
		}

		pub(super) fn clear_foreign_restart_intent(&self, _: u64, _: u64) -> String {
			"ambiguous".to_owned()
		}
	}

	#[cfg(test)]
	mod tests {
		use std::path::Path;

		use super::RetainedPublication;

		#[test]
		fn retained_publication_reports_structured_unsupported_platform_failure() {
			let failure = match RetainedPublication::open(Path::new("sdk")) {
				Ok(_) => panic!("Windows retention is unavailable"),
				Err(failure) => failure,
			};
			assert_eq!(failure.object, "sdk");
			assert_eq!(failure.reason, "unsupported-platform");
		}
	}
}
#[cfg(unix)]
pub(crate) mod platform {
	#[cfg(test)]
	use std::sync::{Mutex, OnceLock, mpsc};
	use std::{
		borrow::Cow,
		ffi::CString,
		fmt::Write as _,
		fs::{self, File},
		os::{
			fd::{AsRawFd, FromRawFd},
			unix::{ffi::OsStrExt, fs::MetadataExt},
		},
		path::{Component, Path, PathBuf},
	};

	use super::{
		ExactFileIdentity, NativeCanonicalDirectoryIdentity, NativeDirectoryTreeEntry,
		NativeDirectoryTreeResult, NativeDirectoryTreeSnapshot, NativeExactUnlinkResult,
		NativeOwnerOnlySecurityResult, NativePermissionRepairResult, digest_reader,
		directory_tree_transition_name, io_code, retained_file_identity_error, security_io_code,
		sha256, validate_retained_backup_name,
	};

	/// Bound on EINTR restarts for the no-replace rename primitive. A signal
	/// arriving mid-syscall leaves no filesystem side effect (the syscall never
	/// committed), so restarting is always safe; the bound only guards against a
	/// pathological signal storm turning a retry loop into a hang.
	const EINTR_RETRY_LIMIT: u32 = 8;

	// Test-only fault injection: the next N calls into the no-replace rename
	// primitive report a synthetic EINTR before the real syscall runs, letting
	// tests exercise the restart loop without racing a real signal.
	#[cfg(test)]
	thread_local! {
		static RENAME_NO_REPLACE_EINTR_INJECT: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
	}

	#[cfg(test)]
	thread_local! {
		static RENAME_NO_REPLACE_UNAVAILABLE_INJECT: std::cell::Cell<u32> =
			const { std::cell::Cell::new(0) };
	}

	#[cfg(test)]
	thread_local! {
		static PINNED_LOCK_POST_PUBLICATION_CLEANUP_FAIL_ONCE: std::cell::Cell<u32> =
			const { std::cell::Cell::new(0) };
	}

	#[cfg(test)]
	thread_local! {
		static ROOT_PARENT_FSYNC_FAIL_ON_CALL: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
	}
	#[cfg(test)]
	thread_local! {
		static RENAME_EXCHANGE_FAIL_ON_CALL: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
	}

	#[cfg(test)]
	pub(super) fn inject_root_parent_fsync_failure(call: u32) {
		ROOT_PARENT_FSYNC_FAIL_ON_CALL.with(|target| target.set(call));
	}

	#[cfg(test)]
	fn take_injected_root_parent_fsync_failure() -> bool {
		ROOT_PARENT_FSYNC_FAIL_ON_CALL.with(|target| {
			let current = target.get();
			if current == 0 {
				return false;
			}
			target.set(current - 1);
			current == 1
		})
	}

	#[cfg(not(test))]
	const fn take_injected_root_parent_fsync_failure() -> bool {
		false
	}
	#[cfg(test)]
	pub(super) fn inject_rename_exchange_failure(call: u32) {
		RENAME_EXCHANGE_FAIL_ON_CALL.with(|target| target.set(call));
	}

	#[cfg(test)]
	fn take_injected_rename_exchange_failure() -> bool {
		RENAME_EXCHANGE_FAIL_ON_CALL.with(|target| {
			let current = target.get();
			if current == 0 {
				return false;
			}
			target.set(current - 1);
			current == 1
		})
	}

	#[cfg(not(test))]
	const fn take_injected_rename_exchange_failure() -> bool {
		false
	}

	fn fsync_root_parent(fd: libc::c_int) -> Result<(), &'static str> {
		if take_injected_root_parent_fsync_failure() {
			return Err("io_error");
		}
		// SAFETY: `fd` is a live retained parent directory descriptor.
		if unsafe { libc::fsync(fd) } != 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		Ok(())
	}

	#[cfg(test)]
	pub(super) fn inject_rename_no_replace_eintr(count: u32) {
		RENAME_NO_REPLACE_EINTR_INJECT.with(|remaining| remaining.set(count));
	}

	#[cfg(test)]
	pub(super) fn inject_rename_no_replace_unavailable(count: u32) {
		RENAME_NO_REPLACE_UNAVAILABLE_INJECT.with(|remaining| remaining.set(count));
	}

	#[cfg(test)]
	fn take_injected_rename_no_replace_unavailable() -> bool {
		RENAME_NO_REPLACE_UNAVAILABLE_INJECT.with(|remaining| {
			let current = remaining.get();
			if current == 0 {
				return false;
			}
			remaining.set(current - 1);
			true
		})
	}

	#[cfg(not(test))]
	const fn take_injected_rename_no_replace_unavailable() -> bool {
		false
	}

	#[cfg(test)]
	pub(super) fn inject_pinned_lock_post_publication_cleanup_failure(count: u32) {
		PINNED_LOCK_POST_PUBLICATION_CLEANUP_FAIL_ONCE.with(|remaining| remaining.set(count));
	}

	#[cfg(test)]
	fn take_injected_pinned_lock_post_publication_cleanup_failure() -> bool {
		PINNED_LOCK_POST_PUBLICATION_CLEANUP_FAIL_ONCE.with(|remaining| {
			let current = remaining.get();
			if current == 0 {
				return false;
			}
			remaining.set(current - 1);
			true
		})
	}

	#[cfg(not(test))]
	const fn take_injected_pinned_lock_post_publication_cleanup_failure() -> bool {
		false
	}

	#[cfg(test)]
	fn take_injected_rename_no_replace_eintr() -> bool {
		RENAME_NO_REPLACE_EINTR_INJECT.with(|remaining| {
			let current = remaining.get();
			if current == 0 {
				return false;
			}
			remaining.set(current - 1);
			true
		})
	}

	#[cfg(not(test))]
	const fn take_injected_rename_no_replace_eintr() -> bool {
		false
	}

	#[cfg(test)]
	static EXACT_REPLACE_AFTER_EXCHANGE_HOOK: OnceLock<
		Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
	> = OnceLock::new();

	#[cfg(test)]
	static EXACT_REPLACE_BEFORE_FINAL_VERIFY_HOOK: OnceLock<
		Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
	> = OnceLock::new();

	#[cfg(test)]
	static AFTER_EXCHANGE_HOOK: OnceLock<Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>> =
		OnceLock::new();

	#[cfg(test)]
	static BEFORE_EXCHANGE_HOOK: OnceLock<Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>> =
		OnceLock::new();

	#[cfg(test)]
	static AFTER_PLACEHOLDER_DETACH_HOOK: OnceLock<
		Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
	> = OnceLock::new();
	#[cfg(test)]
	static AFTER_TREE_VALIDATION_HOOK: OnceLock<
		Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
	> = OnceLock::new();
	#[cfg(test)]
	static BEFORE_TREE_ROOT_RENAME_HOOK: OnceLock<
		Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
	> = OnceLock::new();
	#[cfg(test)]
	static AFTER_TREE_SCRUB_HOOK: OnceLock<Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>> =
		OnceLock::new();

	#[cfg(test)]
	static BEFORE_TREE_CHILD_RENAME_HOOK: OnceLock<
		Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
	> = OnceLock::new();

	#[cfg(test)]
	static AFTER_TREE_FILE_LINK_CHECK_HOOK: OnceLock<
		Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
	> = OnceLock::new();

	#[cfg(test)]
	static AFTER_FILE_HASH_HOOK: OnceLock<Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>> =
		OnceLock::new();

	#[cfg(test)]
	pub(super) fn set_exact_replace_after_exchange_hook(
		hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
	) {
		*EXACT_REPLACE_AFTER_EXCHANGE_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(test)]
	pub(super) fn set_exact_replace_before_final_verify_hook(
		hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
	) {
		*EXACT_REPLACE_BEFORE_FINAL_VERIFY_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "linux"))]
	pub(super) fn set_after_exchange_hook(hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>) {
		*AFTER_EXCHANGE_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(test)]
	pub(super) fn set_before_exchange_hook(hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>) {
		*BEFORE_EXCHANGE_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "linux"))]
	pub(super) fn set_after_placeholder_detach_hook(
		hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
	) {
		*AFTER_PLACEHOLDER_DETACH_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "linux"))]
	pub(super) fn set_after_tree_validation_hook(
		hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
	) {
		*AFTER_TREE_VALIDATION_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "linux"))]
	pub(super) fn set_before_tree_root_rename_hook(
		hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
	) {
		*BEFORE_TREE_ROOT_RENAME_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "linux"))]
	pub(super) fn set_after_tree_scrub_hook(hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>) {
		*AFTER_TREE_SCRUB_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "linux"))]
	pub(super) fn set_before_tree_child_rename_hook(
		hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
	) {
		*BEFORE_TREE_CHILD_RENAME_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "linux"))]
	pub(super) fn set_after_tree_file_link_check_hook(
		hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
	) {
		*AFTER_TREE_FILE_LINK_CHECK_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "linux"))]
	pub(super) fn set_after_file_hash_hook(hook: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>) {
		*AFTER_FILE_HASH_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(test)]
	fn pause_exact_replace_after_exchange_for_test() {
		if let Some((entered, resume)) = EXACT_REPLACE_AFTER_EXCHANGE_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered
				.send(())
				.expect("exact replace exchange hook receiver");
			resume.recv().expect("exact replace exchange hook resume");
		}
	}

	#[cfg(test)]
	fn pause_exact_replace_before_final_verify_for_test() {
		if let Some((entered, resume)) = EXACT_REPLACE_BEFORE_FINAL_VERIFY_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered
				.send(())
				.expect("exact replace final verify hook receiver");
			resume
				.recv()
				.expect("exact replace final verify hook resume");
		}
	}

	#[cfg(test)]
	fn pause_after_exchange_for_test() {
		if let Some((entered, resume)) = AFTER_EXCHANGE_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("exchange hook receiver");
			resume.recv().expect("exchange hook resume");
		}
	}

	#[cfg(test)]
	fn pause_before_exchange_for_test() {
		if let Some((entered, resume)) = BEFORE_EXCHANGE_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("before exchange hook receiver");
			resume.recv().expect("before exchange hook resume");
		}
	}

	#[cfg(test)]
	fn pause_after_placeholder_detach_for_test() {
		if let Some((entered, resume)) = AFTER_PLACEHOLDER_DETACH_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("placeholder detach hook receiver");
			resume.recv().expect("placeholder detach hook resume");
		}
	}

	#[cfg(test)]
	fn pause_after_tree_validation_for_test() {
		if let Some((entered, resume)) = AFTER_TREE_VALIDATION_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("tree validation hook receiver");
			resume.recv().expect("tree validation hook resume");
		}
	}

	#[cfg(test)]
	fn pause_before_tree_root_rename_for_test() {
		if let Some((entered, resume)) = BEFORE_TREE_ROOT_RENAME_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("tree root rename hook receiver");
			resume.recv().expect("tree root rename hook resume");
		}
	}

	#[cfg(test)]
	fn pause_after_tree_scrub_for_test() {
		if let Some((entered, resume)) = AFTER_TREE_SCRUB_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("tree scrub hook receiver");
			resume.recv().expect("tree scrub hook resume");
		}
	}

	#[cfg(test)]
	fn pause_before_tree_child_rename_for_test() {
		if let Some((entered, resume)) = BEFORE_TREE_CHILD_RENAME_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("tree child rename hook receiver");
			resume.recv().expect("tree child rename hook resume");
		}
	}

	#[cfg(test)]
	fn pause_after_tree_file_link_check_for_test() {
		if let Some((entered, resume)) = AFTER_TREE_FILE_LINK_CHECK_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("tree file mutation hook receiver");
			resume.recv().expect("tree file mutation hook resume");
		}
	}

	#[cfg(test)]
	fn pause_after_file_hash_for_test() {
		if let Some((entered, resume)) = AFTER_FILE_HASH_HOOK
			.get_or_init(|| Mutex::new(None))
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take()
		{
			entered.send(()).expect("file hash hook receiver");
			resume.recv().expect("file hash hook resume");
		}
	}

	pub(super) fn canonical_existing_directory_identity(
		path: &Path,
	) -> NativeCanonicalDirectoryIdentity {
		let canonical = match fs::canonicalize(path) {
			Ok(path) => path,
			Err(error) => return NativeCanonicalDirectoryIdentity::failure(io_code(&error)),
		};
		let metadata = match fs::metadata(&canonical) {
			Ok(metadata) => metadata,
			Err(error) => return NativeCanonicalDirectoryIdentity::failure(io_code(&error)),
		};
		if !metadata.is_dir() {
			return NativeCanonicalDirectoryIdentity::failure("not_directory");
		}
		let Some(canonical_path) = canonical.as_os_str().to_str() else {
			return NativeCanonicalDirectoryIdentity::failure("not_utf8");
		};
		NativeCanonicalDirectoryIdentity::success(
			"posix",
			canonical_path.to_owned(),
			metadata.dev().to_string(),
			metadata.ino().to_string(),
			None,
			None,
		)
	}

	fn security_code(error: &std::io::Error) -> &'static str {
		if error.raw_os_error() == Some(libc::ELOOP) {
			"reparse_point"
		} else {
			security_io_code(error)
		}
	}

	#[cfg(target_os = "netbsd")]
	fn stat_mtime_ns(stat: &libc::stat) -> i128 {
		i128::from(stat.st_mtime) * 1_000_000_000 + i128::from(stat.st_mtimensec)
	}

	#[cfg(not(target_os = "netbsd"))]
	fn stat_mtime_ns(stat: &libc::stat) -> i128 {
		i128::from(stat.st_mtime) * 1_000_000_000 + i128::from(stat.st_mtime_nsec)
	}

	#[cfg(target_os = "netbsd")]
	fn stat_ctime_ns(stat: &libc::stat) -> i128 {
		i128::from(stat.st_ctime) * 1_000_000_000 + i128::from(stat.st_ctimensec)
	}

	#[cfg(not(target_os = "netbsd"))]
	fn stat_ctime_ns(stat: &libc::stat) -> i128 {
		i128::from(stat.st_ctime) * 1_000_000_000 + i128::from(stat.st_ctime_nsec)
	}

	struct AuthorityEdge {
		parent:         File,
		parent_initial: libc::stat,
		name:           CString,
	}

	struct CheckedPathAuthority {
		file:           File,
		parent:         File,
		parent_initial: libc::stat,
		name:           CString,
		initial:        libc::stat,
		edges:          Vec<AuthorityEdge>,
	}

	const fn stat_same_object(left: &libc::stat, right: &libc::stat) -> bool {
		left.st_dev == right.st_dev
			&& left.st_ino == right.st_ino
			&& left.st_uid == right.st_uid
			&& left.st_mode & libc::S_IFMT == right.st_mode & libc::S_IFMT
	}

	#[allow(clippy::result_large_err, reason = "preserves structured native security evidence")]
	fn fstat(fd: libc::c_int) -> Result<libc::stat, NativeOwnerOnlySecurityResult> {
		// SAFETY: libc::stat is a plain C data structure that may be zero-initialized
		// before fstat fills it.
		let mut stat: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: fd is caller-retained for this operation and stat points to writable
		// initialized storage.
		if unsafe { libc::fstat(fd, &mut stat) } != 0 {
			return Err(NativeOwnerOnlySecurityResult::failure(security_code(
				&std::io::Error::last_os_error(),
			)));
		}
		Ok(stat)
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[allow(clippy::result_large_err, reason = "preserves structured native security evidence")]
	fn duplicate_cloexec(fd: libc::c_int) -> Result<File, NativeOwnerOnlySecurityResult> {
		// SAFETY: fcntl duplicates the descriptor or rejects an invalid fd without
		// taking ownership of it; F_DUPFD_CLOEXEC sets close-on-exec atomically.
		let duplicate = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
		if duplicate < 0 {
			return Err(NativeOwnerOnlySecurityResult::failure(security_code(
				&std::io::Error::last_os_error(),
			)));
		}
		// SAFETY: duplicate is a newly owned descriptor returned by F_DUPFD_CLOEXEC.
		Ok(unsafe { File::from_raw_fd(duplicate) })
	}

	#[allow(clippy::result_large_err, reason = "preserves structured native security evidence")]
	fn statat(parent: &File, name: &CString) -> Result<libc::stat, NativeOwnerOnlySecurityResult> {
		// SAFETY: libc::stat is a plain C data structure that fstatat fully initializes
		// on success.
		let mut named: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: parent is a live directory descriptor, name is NUL-terminated, and
		// named is writable.
		if unsafe {
			libc::fstatat(parent.as_raw_fd(), name.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
		} != 0
		{
			return Err(NativeOwnerOnlySecurityResult::failure(security_code(
				&std::io::Error::last_os_error(),
			)));
		}
		if named.st_mode & libc::S_IFMT == libc::S_IFLNK {
			return Err(NativeOwnerOnlySecurityResult::failure("reparse_point"));
		}
		Ok(named)
	}

	#[allow(
		clippy::missing_const_for_fn,
		reason = "the macOS alias branch constructs a canonical owned path"
	)]
	fn descriptor_walk_path(path: &Path) -> Cow<'_, Path> {
		#[cfg(target_os = "macos")]
		{
			for alias in ["/var", "/tmp", "/etc"] {
				if let Ok(suffix) = path.strip_prefix(alias) {
					return Cow::Owned(Path::new("/private").join(&alias[1..]).join(suffix));
				}
			}
		}
		Cow::Borrowed(path)
	}

	#[cfg(all(test, target_os = "macos"))]
	pub(super) static WRITE_FALLBACK_ATTEMPTS: std::sync::atomic::AtomicUsize =
		std::sync::atomic::AtomicUsize::new(0);

	/// Whether an acquisition may retry a read denial with write authority.
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub(super) enum AcquisitionPolicy {
		/// Ordinary permission repair callers: a hostile ACL may deny reads while
		/// leaving owner writes available, and those callers exist to fix it.
		RepairableWrite,
		/// Read-only observation: never acquire or even attempt write authority.
		/// The read-denial retry this refuses exists only on macOS, so the
		/// variant is available exactly where an acquisition can select it.
		#[cfg(target_os = "macos")]
		ReadOnly,
	}

	/// Open each component through retained directory descriptors. Every name is
	/// lstat'd and then opened no-follow; the two identities must agree. `..`
	/// is never accepted, so a pathname cannot escape the authority selected at
	/// the start of this operation.
	#[allow(clippy::result_large_err, reason = "preserves structured native security evidence")]
	fn checked_file(
		path: &Path,
		kind: &str,
	) -> Result<CheckedPathAuthority, NativeOwnerOnlySecurityResult> {
		checked_file_with_policy(path, kind, AcquisitionPolicy::RepairableWrite)
	}

	#[allow(clippy::result_large_err, reason = "preserves structured native security evidence")]
	fn checked_file_with_policy(
		path: &Path,
		kind: &str,
		// Consulted only by the macOS read-denial retry below.
		policy: AcquisitionPolicy,
	) -> Result<CheckedPathAuthority, NativeOwnerOnlySecurityResult> {
		#[cfg(not(target_os = "macos"))]
		let _ = policy;
		if !matches!(kind, "directory" | "file") {
			return Err(NativeOwnerOnlySecurityResult::failure("io_error"));
		}
		let walk_path = descriptor_walk_path(path);
		let base = if walk_path.is_absolute() {
			b"/\0"
		} else {
			b".\0"
		};
		// SAFETY: base is a static NUL-terminated path and the flags request a
		// no-follow directory descriptor.
		let fd = unsafe {
			libc::open(
				base.as_ptr().cast(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
			)
		};
		if fd < 0 {
			return Err(NativeOwnerOnlySecurityResult::failure(security_code(
				&std::io::Error::last_os_error(),
			)));
		}
		// SAFETY: fd is a newly owned successful open result.
		let mut current = unsafe { File::from_raw_fd(fd) };
		let mut current_initial = fstat(current.as_raw_fd())?;
		let mut edges = Vec::new();
		let mut segments = Vec::new();
		for component in walk_path.components() {
			match component {
				Component::Normal(segment) => segments.push(segment.as_bytes().to_vec()),
				Component::RootDir | Component::CurDir => {},
				Component::ParentDir | Component::Prefix(_) => {
					return Err(NativeOwnerOnlySecurityResult::failure("identity_unavailable"));
				},
			}
		}
		let (final_name, parent_segments): (Vec<u8>, &[Vec<u8>]) = match segments.split_last() {
			Some((name, parents)) => (name.clone(), parents),
			None if kind == "directory" => (b".".to_vec(), &[]),
			None => return Err(NativeOwnerOnlySecurityResult::failure("not_directory")),
		};
		for segment in parent_segments {
			let name = CString::new(segment.as_slice())
				.map_err(|_| NativeOwnerOnlySecurityResult::failure("io_error"))?;
			// SAFETY: current is a live directory descriptor and name is a validated
			// NUL-terminated component. `O_DIRECTORY | O_NOFOLLOW` atomically rejects
			// symlinks and non-directories without a separate pre-open `fstatat`.
			let next_fd = unsafe {
				libc::openat(
					current.as_raw_fd(),
					name.as_ptr(),
					libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
				)
			};
			if next_fd < 0 {
				let error = std::io::Error::last_os_error();
				if error.raw_os_error() == Some(libc::ENOTDIR) {
					// On some POSIX kernels `O_DIRECTORY | O_NOFOLLOW` may surface
					// ENOTDIR for a symlink; probe with AT_SYMLINK_NOFOLLOW so
					// symlinks consistently report `reparse_point`.
					let _ = statat(&current, &name)?;
				}
				return Err(NativeOwnerOnlySecurityResult::failure(security_code(&error)));
			}
			// SAFETY: next_fd is a newly owned successful openat result.
			let child = unsafe { File::from_raw_fd(next_fd) };
			let child_initial = fstat(child.as_raw_fd())?;
			edges.push(AuthorityEdge { parent: current, parent_initial: current_initial, name });
			current = child;
			current_initial = child_initial;
		}
		let name = CString::new(final_name)
			.map_err(|_| NativeOwnerOnlySecurityResult::failure("io_error"))?;
		let is_directory = kind == "directory";
		let expected_kind = if is_directory {
			libc::S_IFDIR
		} else {
			libc::S_IFREG
		};
		let mut flags = libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_RDONLY;
		if is_directory {
			flags |= libc::O_DIRECTORY;
		} else {
			flags |= libc::O_NONBLOCK;
		}
		#[cfg_attr(
			not(target_os = "macos"),
			allow(unused_mut, reason = "mutated only inside macOS ACL retry block below")
		)]
		// SAFETY: current is retained, name is validated and NUL-terminated, and
		// O_NOFOLLOW rejects symlinks.
		let mut target_fd = unsafe { libc::openat(current.as_raw_fd(), name.as_ptr(), flags) };
		if target_fd < 0 {
			#[cfg_attr(
				not(target_os = "macos"),
				allow(unused_mut, reason = "mutated only inside macOS ACL retry block below")
			)]
			let mut open_error = std::io::Error::last_os_error();
			#[cfg_attr(
				not(target_os = "macos"),
				allow(unused_mut, reason = "mutated only inside macOS ACL retry block below")
			)]
			let mut probed = false;
			#[cfg(target_os = "macos")]
			if !is_directory
				&& open_error.raw_os_error() == Some(libc::EACCES)
				&& policy == AcquisitionPolicy::RepairableWrite
			{
				let named = statat(&current, &name)?;
				probed = true;
				if named.st_mode & libc::S_IFMT != expected_kind {
					return Err(NativeOwnerOnlySecurityResult::failure("not_directory"));
				}
				// A hostile macOS ACL may deny reads while leaving owner writes
				// available. Retry only that denial with write authority so ACLs can
				// be inspected and repaired without changing file contents. A read-only
				// acquisition must never even attempt this: an observation that failed
				// to read has no business holding write authority.
				#[cfg(test)]
				WRITE_FALLBACK_ATTEMPTS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
				// SAFETY: this retries the same retained parent and validated final component.
				target_fd =
					unsafe { libc::openat(current.as_raw_fd(), name.as_ptr(), flags | libc::O_WRONLY) };
				if target_fd < 0 {
					open_error = std::io::Error::last_os_error();
				}
			}
			if target_fd < 0 {
				if !probed
					&& matches!(
						open_error.raw_os_error(),
						Some(libc::ENOTDIR | libc::ENXIO | libc::EOPNOTSUPP | libc::EACCES)
					) {
					let named = statat(&current, &name)?;
					if named.st_mode & libc::S_IFMT != expected_kind {
						return Err(NativeOwnerOnlySecurityResult::failure("not_directory"));
					}
				}
				return Err(NativeOwnerOnlySecurityResult::failure(security_code(&open_error)));
			}
		}
		// SAFETY: target_fd is a newly owned successful openat result.
		let file = unsafe { File::from_raw_fd(target_fd) };
		let initial = fstat(file.as_raw_fd())?;
		if initial.st_mode & libc::S_IFMT != expected_kind {
			return Err(NativeOwnerOnlySecurityResult::failure("not_directory"));
		}
		Ok(CheckedPathAuthority {
			file,
			parent: current,
			parent_initial: current_initial,
			name,
			initial,
			edges,
		})
	}

	#[allow(clippy::result_large_err, reason = "preserves structured native security evidence")]
	fn revalidate_authority(
		authority: &CheckedPathAuthority,
	) -> Result<libc::stat, NativeOwnerOnlySecurityResult> {
		for (index, edge) in authority.edges.iter().enumerate() {
			let parent = fstat(edge.parent.as_raw_fd())?;
			if !stat_same_object(&edge.parent_initial, &parent) {
				return Err(NativeOwnerOnlySecurityResult::failure("identity_mismatch"));
			}
			let child_initial = authority
				.edges
				.get(index + 1)
				.map_or(&authority.parent_initial, |next| &next.parent_initial);
			let named = statat(&edge.parent, &edge.name)?;
			if !stat_same_object(child_initial, &named) {
				return Err(NativeOwnerOnlySecurityResult::failure("identity_mismatch"));
			}
		}
		let parent = fstat(authority.parent.as_raw_fd())?;
		let actual = fstat(authority.file.as_raw_fd())?;
		let named = statat(&authority.parent, &authority.name)?;
		if !stat_same_object(&authority.parent_initial, &parent)
			|| !stat_same_object(&authority.initial, &actual)
			|| !stat_same_object(&authority.initial, &named)
		{
			return Err(NativeOwnerOnlySecurityResult::failure("identity_mismatch"));
		}
		Ok(actual)
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	fn read_stat_unchanged(before: &libc::stat, after: &libc::stat) -> bool {
		stat_same_object(before, after)
			&& before.st_mode == after.st_mode
			&& before.st_gid == after.st_gid
			&& before.st_nlink == after.st_nlink
			&& before.st_size == after.st_size
			&& stat_mtime_ns(before) == stat_mtime_ns(after)
			&& stat_ctime_ns(before) == stat_ctime_ns(after)
	}

	#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
	type OwnerReadHook = Box<dyn FnMut(&str, &CheckedPathAuthority) -> Result<(), &'static str>>;
	#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
	thread_local! {
		static OWNER_READ_HOOK: std::cell::RefCell<Option<OwnerReadHook>> = const { std::cell::RefCell::new(None) };
		static OWNER_READ_DENIED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
	}
	#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
	fn owner_read_hook(stage: &str, authority: &CheckedPathAuthority) -> Result<(), &'static str> {
		OWNER_READ_HOOK.with(|hook| match hook.borrow_mut().as_mut() {
			Some(hook) => hook(stage, authority),
			None => Ok(()),
		})
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	fn read_private_snapshot(
		authority: &CheckedPathAuthority,
		max_bytes: usize,
	) -> Result<usize, &'static str> {
		let file = revalidate_authority(authority).map_err(|_| "authority_changed")?;
		let parent = fstat(authority.parent.as_raw_fd()).map_err(|_| "io_error")?;
		if !read_stat_unchanged(&authority.initial, &file)
			|| !read_stat_unchanged(&authority.parent_initial, &parent)
		{
			return Err("metadata_changed");
		}
		if file.st_nlink != 1 {
			return Err("unsafe_file");
		}
		if file.st_mode & 0o7000 != 0
			|| parent.st_mode & 0o7000 != 0
			|| !verify_file_security(&authority.file, &file, "file").ok
			|| !verify_file_security(&authority.parent, &parent, "directory").ok
		{
			return Err("unsafe_security");
		}
		let size = usize::try_from(file.st_size).map_err(|_| "invalid_size")?;
		if size == 0 || size > max_bytes {
			return Err("invalid_size");
		}
		Ok(size)
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	fn read_private_bytes(file: &File, size: usize) -> Result<Vec<u8>, &'static str> {
		use std::os::unix::fs::FileExt;
		let mut bytes = vec![0; size];
		let mut offset = 0;
		let mut interrupts = 0;
		while offset < size {
			#[cfg(test)]
			let denied = OWNER_READ_DENIED.with(|fault| fault.replace(false));
			#[cfg(not(test))]
			let denied = false;
			let result = if denied {
				Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
			} else {
				file.read_at(&mut bytes[offset..], offset as u64)
			};
			match result {
				Ok(0) => return Err("content_changed"),
				Ok(count) => offset += count,
				Err(error)
					if error.kind() == std::io::ErrorKind::Interrupted
						&& interrupts < EINTR_RETRY_LIMIT =>
				{
					interrupts += 1;
				},
				Err(_) => return Err("read_failed"),
			}
		}
		Ok(bytes)
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	pub(super) fn read_owner_only_file(
		path: &Path,
		max_bytes: usize,
	) -> Result<Vec<u8>, &'static str> {
		if max_bytes == 0 || max_bytes > 65536 {
			return Err("invalid_limit");
		}
		// The read-denial write retry exists only on macOS; elsewhere the repair
		// policy acquires exactly as read-only would.
		#[cfg(target_os = "macos")]
		let policy = AcquisitionPolicy::ReadOnly;
		#[cfg(not(target_os = "macos"))]
		let policy = AcquisitionPolicy::RepairableWrite;
		let authority = checked_file_with_policy(path, "file", policy).map_err(|_| "unsafe_path")?;
		#[cfg(test)]
		owner_read_hook("acquired", &authority)?;
		let size = read_private_snapshot(&authority, max_bytes)?;
		#[cfg(test)]
		owner_read_hook("before_read", &authority)?;
		let bytes = read_private_bytes(&authority.file, size)?;
		#[cfg(test)]
		owner_read_hook("after_read", &authority)?;
		read_private_snapshot(&authority, max_bytes)?;
		#[cfg(test)]
		owner_read_hook("before_verify", &authority)?;
		let verification = read_private_bytes(&authority.file, size)?;
		#[cfg(test)]
		owner_read_hook("after_verify", &authority)?;
		if bytes != verification {
			return Err("content_changed");
		}
		read_private_snapshot(&authority, max_bytes)?;
		// ACL queries also take time: finish with named-edge and metadata checks.
		let final_file = revalidate_authority(&authority).map_err(|_| "authority_changed")?;
		let final_parent = fstat(authority.parent.as_raw_fd()).map_err(|_| "io_error")?;
		if !read_stat_unchanged(&authority.initial, &final_file)
			|| !read_stat_unchanged(&authority.parent_initial, &final_parent)
		{
			return Err("metadata_changed");
		}
		Ok(bytes)
	}

	#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
	mod owner_only_read_tests {
		use std::{
			cell::RefCell,
			os::unix::fs::PermissionsExt,
			path::PathBuf,
			rc::Rc,
			sync::atomic::{AtomicU64, Ordering},
		};

		use super::*;

		static NEXT_ID: AtomicU64 = AtomicU64::new(0);
		struct Fixture(PathBuf);
		impl Fixture {
			fn new() -> Self {
				let root = std::env::temp_dir().join(format!(
					"gjc-private-read-{}-{}",
					std::process::id(),
					NEXT_ID.fetch_add(1, Ordering::Relaxed)
				));
				fs::create_dir(&root).expect("create fixture");
				fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).expect("private root");
				let fixture = Self(root);
				fixture.write(b"binding");
				fixture
			}

			fn path(&self) -> PathBuf {
				self.0.join("binding")
			}

			fn write(&self, bytes: &[u8]) {
				fs::write(self.path(), bytes).expect("write fixture");
				fs::set_permissions(self.path(), fs::Permissions::from_mode(0o600))
					.expect("private file");
			}
		}
		impl Drop for Fixture {
			fn drop(&mut self) {
				OWNER_READ_HOOK.with(|hook| *hook.borrow_mut() = None);
				OWNER_READ_DENIED.with(|fault| fault.set(false));
				let _ = fs::remove_dir_all(&self.0);
			}
		}

		#[test]
		fn owner_only_read_bounds_and_read_only_descriptors() {
			let fixture = Fixture::new();
			OWNER_READ_HOOK.with(|hook| {
				*hook.borrow_mut() = Some(Box::new(|_, authority| {
					// SAFETY: the hook only inspects a retained live descriptor.
					let flags = unsafe { libc::fcntl(authority.file.as_raw_fd(), libc::F_GETFL) };
					assert_eq!(flags & libc::O_ACCMODE, libc::O_RDONLY);
					Ok(())
				}));
			});
			for size in [1, 65536] {
				let bytes = vec![42; size];
				fixture.write(&bytes);
				assert_eq!(read_owner_only_file(&fixture.path(), 65536), Ok(bytes));
			}
			for size in [0, 65537] {
				fixture.write(&vec![42; size]);
				assert_eq!(read_owner_only_file(&fixture.path(), 65536), Err("invalid_size"));
			}
			fixture.write(b"1234");
			assert_eq!(read_owner_only_file(&fixture.path(), 3), Err("invalid_size"));
		}

		#[test]
		fn owner_only_read_rejects_content_metadata_and_namespace_races() {
			for stage in ["before_read", "after_read", "after_verify"] {
				let content_change = if stage == "after_read" {
					"content"
				} else {
					"observable_content"
				};
				for change in [
					content_change,
					"truncate",
					"grow",
					"mode",
					"parent_mode",
					"hardlink",
					"leaf",
					"parent",
				] {
					let fixture = Fixture::new();
					let root = fixture.0.clone();
					OWNER_READ_HOOK.with(|hook| {
						*hook.borrow_mut() = Some(Box::new(move |at, authority| {
							if at != stage {
								return Ok(());
							}
							let path = root.join("binding");
							match change {
								"content" => fs::write(path, b"changed").expect("same-size change"),
								"observable_content" => {
									let modified = authority
										.file
										.metadata()
										.expect("file metadata")
										.modified()
										.expect("file mtime");
									fs::write(path, b"changed").expect("same-size change");
									// before_read is after the metadata snapshot, but before either
									// byte read. Both reads can see coherent new bytes, so rejection
									// requires observable metadata, as does a write after_verify.
									// A fast write need not advance
									// filesystem timestamps; force a change without waiting for a tick.
									authority
										.file
										.set_modified(modified + std::time::Duration::from_secs(2))
										.expect("advance mtime");
									let changed =
										fstat(authority.file.as_raw_fd()).unwrap_or_else(|result| {
											panic!("changed metadata: {:?}", result.code)
										});
									assert_ne!(stat_mtime_ns(&authority.initial), stat_mtime_ns(&changed));
								},
								"truncate" => fs::write(path, b"").expect("truncate"),
								"grow" => fs::write(path, vec![0; 65537]).expect("grow beyond bound"),
								"mode" => fs::set_permissions(path, fs::Permissions::from_mode(0o644))
									.expect("change mode"),
								"parent_mode" => {
									fs::set_permissions(&root, fs::Permissions::from_mode(0o755))
										.expect("change parent mode");
								},
								"hardlink" => fs::hard_link(path, root.join("alias")).expect("add link"),
								"leaf" => {
									fs::rename(&path, root.join("old")).expect("detach leaf");
									fs::write(path, b"binding").expect("replace leaf");
								},
								"parent" => {
									let moved = root.with_extension("moved");
									fs::rename(&root, &moved).expect("detach parent");
									fs::create_dir(&root).expect("replace parent");
									fs::rename(&moved, root.join("old")).expect("retain cleanup ownership");
								},
								_ => unreachable!(),
							}
							Ok(())
						}));
					});
					assert!(read_owner_only_file(&fixture.path(), 65536).is_err(), "{stage}/{change}");
				}
			}
		}

		#[test]
		fn owner_only_read_rejects_between_read_content_mismatch_without_timestamp_assistance() {
			let fixture = Fixture::new();
			let path = fixture.path();
			OWNER_READ_HOOK.with(|hook| {
				*hook.borrow_mut() = Some(Box::new(move |stage, _| {
					if stage == "before_verify" {
						// After the intervening metadata check, change only the bytes.
						// The comparison must reject before any further metadata check,
						// whether or not this filesystem advances timestamps on write.
						fs::write(&path, b"changed").expect("same-size change between reads");
					}
					Ok(())
				}));
			});
			assert_eq!(read_owner_only_file(&fixture.path(), 65536), Err("content_changed"));
		}

		#[test]
		fn owner_only_read_closes_every_retained_descriptor_on_success_and_faults() {
			const CHILD_ENV: &str = "GJC_NATIVE_OWNER_READ_FD_TEST_CHILD";
			if std::env::var_os(CHILD_ENV).is_none() {
				// Released fd numbers are probed for EBADF, so no other test may
				// allocate them meanwhile: run alone in an isolated child.
				use std::process::Command;
				let output = Command::new(std::env::current_exe().expect("native test executable"))
					.arg("--exact")
					.arg("path_identity::platform::owner_only_read_tests::owner_only_read_closes_every_retained_descriptor_on_success_and_faults")
					.arg("--nocapture")
					.arg("--test-threads=1")
					.env(CHILD_ENV, "1")
					.output()
					.expect("run isolated descriptor regression");
				let stdout = String::from_utf8_lossy(&output.stdout);
				assert!(
					output.status.success(),
					"{stdout}\n{}",
					String::from_utf8_lossy(&output.stderr)
				);
				assert!(stdout.contains("1 passed"), "child did not run the regression: {stdout}");
				return;
			}
			for failure_stage in [
				"none",
				"acquired",
				"before_read",
				"after_read",
				"before_verify",
				"after_verify",
				"read_denied",
				"verify_denied",
				"unsafe_security",
				"invalid_size",
				"unsafe_file",
			] {
				let fixture = Fixture::new();
				match failure_stage {
					"unsafe_security" => {
						fs::set_permissions(fixture.path(), fs::Permissions::from_mode(0o640))
							.expect("unsafe mode");
					},
					"invalid_size" => fixture.write(b""),
					"unsafe_file" => {
						fs::hard_link(fixture.path(), fixture.0.join("alias")).expect("hardlink");
					},
					_ => {},
				}
				let descriptors = Rc::new(RefCell::new(Vec::new()));
				let captured = Rc::clone(&descriptors);
				OWNER_READ_HOOK.with(|hook| {
					*hook.borrow_mut() = Some(Box::new(move |stage, authority| {
						if stage == "acquired" {
							let mut fds = captured.borrow_mut();
							fds.extend([authority.file.as_raw_fd(), authority.parent.as_raw_fd()]);
							for edge in &authority.edges {
								fds.push(edge.parent.as_raw_fd());
							}
						}
						if (failure_stage == "read_denied" && stage == "before_read")
							|| (failure_stage == "verify_denied" && stage == "after_read")
						{
							OWNER_READ_DENIED.with(|fault| fault.set(true));
						}
						if stage == failure_stage {
							Err("read_failed")
						} else {
							Ok(())
						}
					}));
				});
				let result = read_owner_only_file(&fixture.path(), 65536);
				assert_eq!(result.is_ok(), failure_stage == "none");
				for fd in descriptors.borrow().iter() {
					// SAFETY: F_GETFD probes without taking ownership or changing descriptor state.
					assert_eq!(unsafe { libc::fcntl(*fd, libc::F_GETFD) }, -1);
					assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EBADF));
				}
			}
		}

		#[test]
		fn owner_only_read_rejects_fifo_without_opening_or_blocking() {
			let fixture = Fixture::new();
			fs::remove_file(fixture.path()).expect("remove leaf");
			let name = CString::new(fixture.path().as_os_str().as_bytes()).expect("path");
			// SAFETY: name is NUL terminated and names a test-owned absent leaf.
			assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
			assert_eq!(read_owner_only_file(&fixture.path(), 65536), Err("unsafe_path"));
		}

		#[cfg(target_os = "macos")]
		#[test]
		fn owner_only_read_macos_system_aliases_are_component_exact() {
			for alias in ["var", "tmp", "etc"] {
				let accepted = PathBuf::from(format!("/{alias}/binding"));
				assert_eq!(
					descriptor_walk_path(&accepted).as_ref(),
					Path::new(&format!("/private/{alias}/binding"))
				);
				let rejected = PathBuf::from(format!("/{alias}-alias/binding"));
				assert_eq!(descriptor_walk_path(&rejected).as_ref(), rejected.as_path());
			}
		}

		#[cfg(target_os = "macos")]
		#[test]
		fn owner_only_read_macos_acl_denial_never_retries_or_repairs() {
			let fixture = Fixture::new();
			for (target, acl) in
				[(fixture.path(), "everyone deny read"), (fixture.0.clone(), "everyone allow read")]
			{
				assert!(
					std::process::Command::new("/bin/chmod")
						.args(["+a", acl])
						.arg(&target)
						.status()
						.expect("install ACL")
						.success()
				);
				let result = read_owner_only_file(&fixture.path(), 65536);
				let security = super::verify_owner_only_path_security(
					&target,
					if target == fixture.0 {
						"directory"
					} else {
						"file"
					},
				);
				assert!(
					std::process::Command::new("/bin/chmod")
						.arg("-N")
						.arg(&target)
						.status()
						.expect("remove ACL")
						.success()
				);
				assert!(result.is_err());
				assert_eq!(security.code.as_deref(), Some("acl_verify_failed"));
			}
			assert_eq!(fs::read(fixture.path()).expect("unchanged bytes"), b"binding");
		}

		#[cfg(target_os = "linux")]
		#[test]
		fn owner_only_read_linux_rejects_parent_default_acl_without_repair() {
			let fixture = Fixture::new();
			let directory = File::open(&fixture.0).expect("open directory");
			// Linux POSIX ACL xattr v2: owner rwx, group ---, other ---.
			// Even this restrictive default ACL must not be present on the lifecycle root.
			let mut acl = 2_u32.to_le_bytes().to_vec();
			for (tag, permissions) in [(1_u16, 7_u16), (4, 0), (32, 0)] {
				acl.extend(tag.to_le_bytes());
				acl.extend(permissions.to_le_bytes());
				acl.extend(u32::MAX.to_le_bytes());
			}
			let name = c"system.posix_acl_default";
			// SAFETY: fd and byte storage are live, name is NUL terminated.
			let stored = unsafe {
				libc::fsetxattr(directory.as_raw_fd(), name.as_ptr(), acl.as_ptr().cast(), acl.len(), 0)
			};
			if stored != 0 {
				let error = std::io::Error::last_os_error();
				// A filesystem without POSIX ACL storage (for example mounted `noacl`)
				// cannot carry the ACL under test; the reader accepts that storage.
				assert_eq!(
					error.raw_os_error(),
					Some(libc::EOPNOTSUPP),
					"unexpected ACL fixture failure: {error}"
				);
				assert!(read_owner_only_file(&fixture.path(), 65536).is_ok());
				return;
			}
			assert_eq!(read_owner_only_file(&fixture.path(), 65536), Err("unsafe_security"));
			assert!(!super::verify_owner_only_path_security(&fixture.0, "directory").ok);
		}
	}

	#[cfg(target_os = "linux")]
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	enum AclAttribute {
		Access,
		Default,
	}

	#[cfg(target_os = "linux")]
	impl AclAttribute {
		const fn name(self) -> &'static [u8] {
			match self {
				Self::Access => b"system.posix_acl_access\0",
				Self::Default => b"system.posix_acl_default\0",
			}
		}
	}

	#[cfg(target_os = "linux")]
	const fn acl_attribute_name(attribute: AclAttribute) -> &'static str {
		match attribute {
			AclAttribute::Access => "access",
			AclAttribute::Default => "default",
		}
	}

	#[cfg(target_os = "linux")]
	const fn acl_operation_name(operation: AclOperation) -> &'static str {
		match operation {
			AclOperation::Clear => "clear",
			AclOperation::Query => "query",
		}
	}

	#[cfg(target_os = "linux")]
	fn acl_observation_failure(
		operation: AclOperation,
		attribute: AclAttribute,
		code: &'static str,
	) -> NativeOwnerOnlySecurityResult {
		let category = if code.ends_with("_denied") {
			"denied"
		} else if code.ends_with("_io") {
			"io_error"
		} else if code.ends_with("_errno_missing") {
			"errno_missing"
		} else if code.ends_with("_unknown") {
			"unknown"
		} else if code.ends_with("_malformed") {
			"malformed"
		} else if code.ends_with("_present") {
			"present"
		} else {
			"impossible"
		};
		NativeOwnerOnlySecurityResult::acl_failure(
			acl_operation_name(operation),
			acl_attribute_name(attribute),
			category,
		)
	}
	#[cfg(target_os = "linux")]
	#[derive(Clone, Copy)]
	enum AclOperation {
		Clear,
		Query,
	}

	#[cfg(target_os = "linux")]
	#[derive(Debug, PartialEq, Eq)]
	enum AclObservation {
		Cleared,
		Absent,
		UnsupportedRequiresQuery,
		Unsupported,
		Present,
		Failure(&'static str),
	}

	#[cfg(target_os = "linux")]
	const fn classify_acl_observation(
		operation: AclOperation,
		attribute: AclAttribute,
		result: libc::ssize_t,
		errno: Option<i32>,
	) -> AclObservation {
		match (operation, result) {
			(AclOperation::Clear, 0) => AclObservation::Cleared,
			(AclOperation::Query, result) if result > 0 => AclObservation::Present,
			(AclOperation::Clear | AclOperation::Query, -1) => match errno {
				Some(libc::ENODATA) => AclObservation::Absent,
				Some(errno) if errno == libc::EOPNOTSUPP || errno == libc::ENOTSUP => match operation {
					AclOperation::Clear => AclObservation::UnsupportedRequiresQuery,
					AclOperation::Query => AclObservation::Unsupported,
				},
				Some(libc::EACCES | libc::EPERM) => AclObservation::Failure(match operation {
					AclOperation::Clear => "acl_clear_denied",
					AclOperation::Query => "acl_query_denied",
				}),
				Some(libc::EIO) => AclObservation::Failure(match operation {
					AclOperation::Clear => "acl_clear_io",
					AclOperation::Query => "acl_query_io",
				}),
				None => AclObservation::Failure(match operation {
					AclOperation::Clear => "acl_clear_errno_missing",
					AclOperation::Query => "acl_query_errno_missing",
				}),
				Some(_) => AclObservation::Failure(match (operation, attribute) {
					(AclOperation::Clear, AclAttribute::Default) => "acl_default_clear_unknown",
					(AclOperation::Query, AclAttribute::Default) => "acl_default_query_unknown",
					(AclOperation::Clear, AclAttribute::Access) => "acl_clear_unknown",
					(AclOperation::Query, AclAttribute::Access) => "acl_query_unknown",
				}),
			},
			(AclOperation::Clear, _) => AclObservation::Failure("acl_clear_impossible"),
			(AclOperation::Query, 0) => AclObservation::Failure(match attribute {
				AclAttribute::Access => "acl_access_malformed",
				AclAttribute::Default => "acl_default_malformed",
			}),
			(AclOperation::Query, _) => AclObservation::Failure("acl_query_impossible"),
		}
	}

	#[cfg(target_os = "linux")]
	#[allow(clippy::result_large_err, reason = "preserves operation-specific ACL failure evidence")]
	fn clear_extended_acl(
		file: &File,
		attribute: AclAttribute,
	) -> Result<&'static str, NativeOwnerOnlySecurityResult> {
		// SAFETY: file is a live descriptor and attribute.name() is a static
		// NUL-terminated xattr name.
		let result =
			unsafe { libc::fremovexattr(file.as_raw_fd(), attribute.name().as_ptr().cast()) };
		let errno = if result == 0 {
			None
		} else {
			std::io::Error::last_os_error().raw_os_error()
		}; // capture immediately after this failed syscall
		match classify_acl_observation(AclOperation::Clear, attribute, result as libc::ssize_t, errno)
		{
			AclObservation::Cleared => Ok("cleared"),
			AclObservation::Absent => Ok("already_absent"),
			AclObservation::UnsupportedRequiresQuery => Ok("unsupported"),
			AclObservation::Failure(code) => {
				Err(acl_observation_failure(AclOperation::Clear, attribute, code))
			},
			AclObservation::Present | AclObservation::Unsupported => {
				Err(acl_observation_failure(AclOperation::Clear, attribute, "acl_clear_impossible"))
			},
		}
	}

	#[cfg(target_os = "linux")]
	#[allow(clippy::result_large_err, reason = "preserves operation-specific ACL failure evidence")]
	fn query_extended_acl(
		file: &File,
		attribute: AclAttribute,
	) -> Result<&'static str, NativeOwnerOnlySecurityResult> {
		// SAFETY: file is live, the xattr name is NUL-terminated, and a null
		// zero-length buffer is a size query.
		let result = unsafe {
			libc::fgetxattr(
				file.as_raw_fd(),
				attribute.name().as_ptr().cast(),
				std::ptr::null_mut(),
				0,
			)
		};
		let errno = if result >= 0 {
			None
		} else {
			std::io::Error::last_os_error().raw_os_error()
		}; // capture immediately after this failed syscall
		match classify_acl_observation(AclOperation::Query, attribute, result, errno) {
			AclObservation::Absent => Ok("absent"),
			AclObservation::Unsupported => Ok("unsupported"),
			AclObservation::Present => {
				Err(acl_observation_failure(AclOperation::Query, attribute, match attribute {
					AclAttribute::Access => "acl_access_present",
					AclAttribute::Default => "acl_default_present",
				}))
			},
			AclObservation::Failure(code) => {
				Err(acl_observation_failure(AclOperation::Query, attribute, code))
			},
			AclObservation::Cleared | AclObservation::UnsupportedRequiresQuery => {
				Err(acl_observation_failure(AclOperation::Query, attribute, "acl_query_impossible"))
			},
		}
	}

	#[cfg(all(test, target_os = "linux"))]
	mod acl_observation_tests {
		use super::{
			AclAttribute, AclObservation, AclOperation, acl_observation_failure,
			classify_acl_observation,
		};

		fn classify(
			operation: AclOperation,
			attribute: AclAttribute,
			result: libc::ssize_t,
			errno: Option<i32>,
		) -> AclObservation {
			classify_acl_observation(operation, attribute, result, errno)
		}

		#[test]
		fn clear_acl_observations_are_fail_closed_except_absence_and_exact_unsupported() {
			assert_eq!(
				classify(AclOperation::Clear, AclAttribute::Access, 0, None),
				AclObservation::Cleared
			);
			assert_eq!(
				classify(AclOperation::Clear, AclAttribute::Access, -1, Some(libc::ENODATA)),
				AclObservation::Absent
			);
			for errno in [libc::EOPNOTSUPP, libc::ENOTSUP] {
				assert_eq!(
					classify(AclOperation::Clear, AclAttribute::Access, -1, Some(errno)),
					AclObservation::UnsupportedRequiresQuery
				);
			}
			for errno in [libc::EACCES, libc::EPERM] {
				assert_eq!(
					classify(AclOperation::Clear, AclAttribute::Access, -1, Some(errno)),
					AclObservation::Failure("acl_clear_denied")
				);
			}
			assert_eq!(
				classify(AclOperation::Clear, AclAttribute::Access, -1, Some(libc::EIO)),
				AclObservation::Failure("acl_clear_io")
			);
			assert_eq!(
				classify(AclOperation::Clear, AclAttribute::Default, -1, Some(12345)),
				AclObservation::Failure("acl_default_clear_unknown")
			);
			assert_eq!(
				classify(AclOperation::Clear, AclAttribute::Access, -1, Some(12345)),
				AclObservation::Failure("acl_clear_unknown")
			);
			assert_eq!(
				classify(AclOperation::Clear, AclAttribute::Access, -1, None),
				AclObservation::Failure("acl_clear_errno_missing")
			);
			assert_eq!(
				classify(AclOperation::Clear, AclAttribute::Access, 1, None),
				AclObservation::Failure("acl_clear_impossible")
			);
		}

		#[test]
		fn query_acl_observations_are_fail_closed_except_absence_and_exact_unsupported() {
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Access, 1, None),
				AclObservation::Present
			);
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Access, 0, None),
				AclObservation::Failure("acl_access_malformed")
			);
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Default, 0, None),
				AclObservation::Failure("acl_default_malformed")
			);
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Access, -1, Some(libc::ENODATA)),
				AclObservation::Absent
			);
			for errno in [libc::EOPNOTSUPP, libc::ENOTSUP] {
				assert_eq!(
					classify(AclOperation::Query, AclAttribute::Access, -1, Some(errno)),
					AclObservation::Unsupported
				);
			}
			for errno in [libc::EACCES, libc::EPERM] {
				assert_eq!(
					classify(AclOperation::Query, AclAttribute::Access, -1, Some(errno)),
					AclObservation::Failure("acl_query_denied")
				);
			}
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Access, -1, Some(libc::EIO)),
				AclObservation::Failure("acl_query_io")
			);
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Default, -1, Some(12345)),
				AclObservation::Failure("acl_default_query_unknown")
			);
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Access, -1, Some(12345)),
				AclObservation::Failure("acl_query_unknown")
			);
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Access, -1, None),
				AclObservation::Failure("acl_query_errno_missing")
			);
			assert_eq!(
				classify(AclOperation::Query, AclAttribute::Access, -2, None),
				AclObservation::Failure("acl_query_impossible")
			);
		}

		#[test]
		fn unsupported_clear_is_not_classified_as_acl_absence() {
			let clear =
				classify(AclOperation::Clear, AclAttribute::Access, -1, Some(libc::EOPNOTSUPP));
			assert_eq!(clear, AclObservation::UnsupportedRequiresQuery);
			assert_ne!(clear, AclObservation::Absent);
		}

		#[test]
		fn acl_failures_always_name_the_exact_operation_attribute_and_category() {
			for (operation, attribute, code, expected_code) in [
				(AclOperation::Clear, AclAttribute::Default, "acl_clear_denied", "acl_denied"),
				(AclOperation::Query, AclAttribute::Access, "acl_query_io", "acl_io_error"),
				(AclOperation::Clear, AclAttribute::Access, "acl_clear_errno_missing", "acl_unknown"),
				(
					AclOperation::Query,
					AclAttribute::Default,
					"acl_default_query_unknown",
					"acl_unknown",
				),
				(AclOperation::Query, AclAttribute::Access, "acl_access_malformed", "acl_malformed"),
				(AclOperation::Query, AclAttribute::Default, "acl_default_present", "acl_present"),
				(AclOperation::Clear, AclAttribute::Access, "acl_clear_impossible", "acl_unknown"),
			] {
				let failure = acl_observation_failure(operation, attribute, code);
				assert!(!failure.ok);
				assert_eq!(failure.code.as_deref(), Some(expected_code));
				assert_eq!(
					failure.operation.as_deref(),
					Some(match operation {
						AclOperation::Clear => "clear",
						AclOperation::Query => "query",
					})
				);
				assert_eq!(
					failure.attribute.as_deref(),
					Some(match attribute {
						AclAttribute::Access => "access",
						AclAttribute::Default => "default",
					})
				);
			}
		}
	}

	#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
	mod caller_fd_authority_tests {
		use std::{
			fs,
			io::Write,
			os::{
				fd::AsRawFd,
				unix::fs::{MetadataExt, PermissionsExt, symlink},
			},
			path::{Path, PathBuf},
			process::Command,
			sync::atomic::{AtomicU64, Ordering},
		};

		use super::{
			apply_authority, apply_owner_only_fd_security, checked_caller_file, checked_file,
			duplicate_cloexec, revalidate_authority, verify_authority, verify_owner_only_fd_security,
		};

		static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

		struct TempDir(PathBuf);
		impl TempDir {
			fn new() -> Self {
				let path = std::env::temp_dir().join(format!(
					"gjc-caller-fd-authority-{}-{}",
					std::process::id(),
					NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed),
				));
				fs::create_dir(&path).expect("create temp directory");
				Self(path)
			}
		}
		impl Drop for TempDir {
			fn drop(&mut self) {
				let _ = fs::remove_dir_all(&self.0);
			}
		}

		#[test]
		fn caller_fd_security_repairs_modes_and_leaves_directory_and_writer_open() {
			let root = TempDir::new();
			fs::set_permissions(&root.0, fs::Permissions::from_mode(0o755))
				.expect("set directory mode");
			let directory = fs::File::open(&root.0).expect("open caller directory");
			let before = verify_owner_only_fd_security(&root.0, "directory", directory.as_raw_fd());
			assert!(!before.ok);
			assert_eq!(before.code.as_deref(), Some("mode_mismatch"));
			let applied = apply_owner_only_fd_security(&root.0, "directory", directory.as_raw_fd());
			assert!(applied.ok, "{:?}", applied.code);
			let verified = verify_owner_only_fd_security(&root.0, "directory", directory.as_raw_fd());
			assert!(verified.ok, "{:?}", verified.code);
			assert_eq!(directory.metadata().expect("directory still open").mode() & 0o777, 0o700);

			let path = root.0.join("writer");
			fs::write(&path, b"writer").expect("write caller file");
			fs::set_permissions(&path, fs::Permissions::from_mode(0o664)).expect("set file mode");
			let mut writer = fs::OpenOptions::new()
				.append(true)
				.open(&path)
				.expect("open caller writer");
			let initial = writer.metadata().expect("caller identity");
			let before = verify_owner_only_fd_security(&path, "file", writer.as_raw_fd());
			assert!(!before.ok);
			assert_eq!(before.code.as_deref(), Some("mode_mismatch"));
			let applied = apply_owner_only_fd_security(&path, "file", writer.as_raw_fd());
			assert!(applied.ok, "{:?}", applied.code);
			let verified = verify_owner_only_fd_security(&path, "file", writer.as_raw_fd());
			assert!(verified.ok, "{:?}", verified.code);
			let after = writer.metadata().expect("caller writer still open");
			assert_eq!((after.dev(), after.ino()), (initial.dev(), initial.ino()));
			assert_eq!(after.mode() & 0o777, 0o600);
			writer
				.write_all(b"-retained")
				.expect("write through retained caller fd");
			assert_eq!(fs::read(&path).expect("read caller file"), b"writer-retained");
		}

		#[test]
		fn different_inode_path_replacement_is_rejected_without_mutating_either_file() {
			let root = TempDir::new();
			let path = root.0.join("target");
			let retained = root.0.join("retained");
			fs::write(&path, b"original").expect("write original");
			fs::set_permissions(&path, fs::Permissions::from_mode(0o664)).expect("set original mode");
			let caller = fs::File::open(&path).expect("open original caller");
			fs::rename(&path, &retained).expect("retain original inode");
			fs::write(&path, b"replacement").expect("write replacement");
			fs::set_permissions(&path, fs::Permissions::from_mode(0o644))
				.expect("set replacement mode");
			assert_ne!(
				caller.metadata().expect("original metadata").ino(),
				fs::metadata(&path).expect("replacement metadata").ino()
			);
			for result in [
				apply_owner_only_fd_security(&path, "file", caller.as_raw_fd()),
				verify_owner_only_fd_security(&path, "file", caller.as_raw_fd()),
			] {
				assert!(!result.ok);
				assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
			}
			assert_eq!(caller.metadata().expect("caller still open").mode() & 0o777, 0o664);
			assert_eq!(fs::metadata(&path).expect("replacement unchanged").mode() & 0o777, 0o644);
			assert_eq!(fs::read(&retained).expect("read original"), b"original");
			assert_eq!(fs::read(&path).expect("read replacement"), b"replacement");
		}

		#[test]
		fn invalid_fd_and_invalid_path_authority_fail_without_mutation() {
			let root = TempDir::new();
			let path = root.0.join("target");
			fs::write(&path, b"unchanged").expect("write target");
			fs::set_permissions(&path, fs::Permissions::from_mode(0o664)).expect("set target mode");
			for result in [
				apply_owner_only_fd_security(&path, "file", -1),
				verify_owner_only_fd_security(&path, "file", -1),
			] {
				assert!(!result.ok);
				assert_eq!(result.code.as_deref(), Some("io_error"));
			}
			let caller = fs::File::open(&path).expect("open caller");
			let link = root.0.join("link");
			let parent_link = root.0.join("parent-link");
			symlink(&path, &link).expect("create target symlink");
			symlink(&root.0, &parent_link).expect("create ancestor symlink");
			for (candidate, kind, code) in [
				(root.0.join("missing"), "file", "not_found"),
				(path.clone(), "directory", "not_directory"),
				(root.0.clone(), "file", "not_directory"),
				(path.clone(), "invalid", "io_error"),
				(link, "file", "reparse_point"),
				(parent_link.join("target"), "file", "reparse_point"),
				(root.0.join("missing/../target"), "file", "identity_unavailable"),
			] {
				for result in [
					apply_owner_only_fd_security(&candidate, kind, caller.as_raw_fd()),
					verify_owner_only_fd_security(&candidate, kind, caller.as_raw_fd()),
				] {
					assert!(!result.ok);
					assert_eq!(result.code.as_deref(), Some(code), "{}", candidate.display());
				}
			}
			assert_eq!(caller.metadata().expect("caller still open").mode() & 0o777, 0o664);
			assert_eq!(fs::read(&path).expect("read unchanged target"), b"unchanged");
		}

		#[test]
		fn closed_caller_fd_cannot_authorize_dot_directory() {
			const CHILD_ENV: &str = "GJC_NATIVE_CLOSED_CALLER_FD_TEST_CHILD";
			if std::env::var_os(CHILD_ENV).is_some() {
				// The isolated child runs one test so no other test can allocate the
				// deliberately closed positive fd before the security operation sees it.
				for apply in [false, true] {
					let caller = fs::File::open(".").expect("open caller directory");
					let stale_fd = caller.as_raw_fd();
					assert!(stale_fd >= 0);
					drop(caller);
					let result = if apply {
						apply_owner_only_fd_security(Path::new("."), "directory", stale_fd)
					} else {
						verify_owner_only_fd_security(Path::new("."), "directory", stale_fd)
					};
					assert!(!result.ok);
					assert_eq!(result.code.as_deref(), Some("io_error"));
				}
				fs::write("closed-fd-checked", b"checked").expect("record isolated test completion");
				return;
			}
			let root = TempDir::new();
			fs::set_permissions(&root.0, fs::Permissions::from_mode(0o755))
				.expect("set directory mode");
			let output = Command::new(std::env::current_exe().expect("native test executable"))
				.arg("--exact")
				.arg("path_identity::platform::caller_fd_authority_tests::closed_caller_fd_cannot_authorize_dot_directory")
				.arg("--nocapture")
				.arg("--test-threads=1")
				.env(CHILD_ENV, "1")
				.current_dir(&root.0)
				.output()
				.expect("run isolated closed-fd regression");
			assert!(
				output.status.success(),
				"{}\n{}",
				String::from_utf8_lossy(&output.stdout),
				String::from_utf8_lossy(&output.stderr)
			);
			assert_eq!(
				fs::read(root.0.join("closed-fd-checked")).expect("child ran the regression"),
				b"checked"
			);
			assert_eq!(fs::metadata(&root.0).expect("directory unchanged").mode() & 0o777, 0o755);
		}

		#[test]
		fn retained_caller_authority_rejects_target_and_ancestor_replacement_before_mutation() {
			for replace_parent in [false, true] {
				let root = TempDir::new();
				let parent = root.0.join("parent");
				fs::create_dir(&parent).expect("create parent");
				let path = parent.join("target");
				fs::write(&path, b"original").expect("write original");
				fs::set_permissions(&path, fs::Permissions::from_mode(0o664))
					.expect("set original mode");
				let caller = fs::File::open(&path).expect("open caller");
				let authority = checked_caller_file(&path, "file", caller.as_raw_fd())
					.unwrap_or_else(|result| panic!("caller authority: {:?}", result.code));
				let retained = if replace_parent {
					let retained_parent = root.0.join("retained-parent");
					fs::rename(&parent, &retained_parent).expect("retain original parent");
					fs::create_dir(&parent).expect("replace parent");
					retained_parent.join("target")
				} else {
					let retained = parent.join("retained");
					fs::rename(&path, &retained).expect("retain original target");
					retained
				};
				fs::write(&path, b"replacement").expect("write replacement");
				fs::set_permissions(&path, fs::Permissions::from_mode(0o644))
					.expect("set replacement mode");
				for result in [verify_authority(&authority, "file"), apply_authority(authority, "file")]
				{
					assert!(!result.ok);
					assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
				}
				assert_eq!(caller.metadata().expect("caller still open").mode() & 0o777, 0o664);
				assert_eq!(fs::metadata(&path).expect("replacement unchanged").mode() & 0o777, 0o644);
				assert_eq!(fs::read(&retained).expect("read original"), b"original");
				assert_eq!(fs::read(&path).expect("read replacement"), b"replacement");
			}
		}

		#[test]
		fn retained_duplicate_cannot_be_redirected_by_caller_fd_reuse() {
			let root = TempDir::new();
			let path = root.0.join("original");
			let replacement = root.0.join("replacement");
			fs::write(&path, b"original").expect("write original");
			fs::write(&replacement, b"replacement").expect("write replacement");
			for candidate in [&path, &replacement] {
				fs::set_permissions(candidate, fs::Permissions::from_mode(0o664))
					.expect("set initial mode");
			}
			let caller = fs::File::open(&path).expect("open caller");
			let authority = checked_caller_file(&path, "file", caller.as_raw_fd())
				.unwrap_or_else(|result| panic!("caller authority: {:?}", result.code));
			let replacement_file = fs::File::open(&replacement).expect("open replacement");
			// SAFETY: both descriptors are owned here; the retained authority owns a
			// separate duplicate, while caller continues to own its atomically reused fd.
			assert_eq!(
				unsafe { libc::dup2(replacement_file.as_raw_fd(), caller.as_raw_fd()) },
				caller.as_raw_fd()
			);
			let result = apply_authority(authority, "file");
			assert!(result.ok, "{:?}", result.code);
			assert_eq!(fs::metadata(&path).expect("original secured").mode() & 0o777, 0o600);
			assert_eq!(caller.metadata().expect("reused caller still open").mode() & 0o777, 0o664);
			assert_eq!(
				fs::metadata(&replacement)
					.expect("replacement unchanged")
					.mode() & 0o777,
				0o664
			);
			assert_eq!(fs::read(&path).expect("read original"), b"original");
			assert_eq!(fs::read(&replacement).expect("read replacement"), b"replacement");
		}

		#[test]
		fn caller_fd_mismatch_and_reuse_are_rejected_and_duplicate_is_close_on_exec() {
			let root = TempDir::new();
			let expected = root.0.join("expected");
			let replacement = root.0.join("replacement");
			fs::write(&expected, b"expected").expect("write expected");
			fs::write(&replacement, b"replacement").expect("write replacement");
			let expected_file = fs::File::open(&expected).expect("open expected");
			let reused_fd = expected_file.as_raw_fd();
			let replacement_file = fs::File::open(&replacement).expect("open replacement");
			// SAFETY: both descriptors are owned here. Replacing the still-open target
			// atomically avoids recycling another test's descriptor during a close/open
			// gap.
			assert_eq!(unsafe { libc::dup2(replacement_file.as_raw_fd(), reused_fd) }, reused_fd);
			let result = checked_caller_file(&expected, "file", reused_fd);
			assert_eq!(
				result.err().and_then(|failure| failure.code).as_deref(),
				Some("identity_mismatch")
			);
			let duplicate = match duplicate_cloexec(reused_fd) {
				Ok(file) => file,
				Err(_) => panic!("duplicate caller fd"),
			};
			assert_ne!(duplicate.as_raw_fd(), reused_fd);
			// SAFETY: duplicate owns a live descriptor and F_GETFD only reads its flags.
			let flags = unsafe { libc::fcntl(duplicate.as_raw_fd(), libc::F_GETFD) };
			assert!(flags >= 0);
			assert_ne!(flags & libc::FD_CLOEXEC, 0);
			drop(duplicate);
			assert_eq!(
				expected_file.metadata().expect("caller still open").ino(),
				replacement_file
					.metadata()
					.expect("replacement metadata")
					.ino()
			);
		}

		#[cfg(target_os = "macos")]
		#[test]
		fn macos_caller_fd_security_detects_and_clears_extended_acl() {
			let root = TempDir::new();
			for (name, kind, mode, acl) in [
				("read-allow", "file", 0o600, "everyone allow read"),
				("read-deny", "file", 0o600, "everyone deny read"),
				("inherited", "directory", 0o700, "everyone allow read,file_inherit,directory_inherit"),
			] {
				let path = root.0.join(name);
				let caller = if kind == "directory" {
					fs::create_dir(&path).expect("create ACL directory");
					fs::File::open(&path).expect("open caller directory")
				} else {
					fs::write(&path, b"acl-protected").expect("write ACL file");
					fs::OpenOptions::new()
						.append(true)
						.open(&path)
						.expect("open caller writer")
				};
				fs::set_permissions(&path, fs::Permissions::from_mode(mode))
					.expect("set owner-only mode");
				let added = Command::new("/bin/chmod")
					.arg("+a")
					.arg(acl)
					.arg(&path)
					.output()
					.expect("install macOS extended ACL fixture");
				assert!(added.status.success(), "{}", String::from_utf8_lossy(&added.stderr));
				let before = verify_owner_only_fd_security(&path, kind, caller.as_raw_fd());
				assert!(!before.ok);
				assert_eq!(before.code.as_deref(), Some("acl_verify_failed"));
				let applied = apply_owner_only_fd_security(&path, kind, caller.as_raw_fd());
				assert!(applied.ok, "{:?}", applied.code);
				let verified = verify_owner_only_fd_security(&path, kind, caller.as_raw_fd());
				assert!(verified.ok, "{:?}", verified.code);
				assert_eq!(caller.metadata().expect("caller still open").mode() & 0o777, mode);
				assert!(super::has_extended_acl(&caller).is_ok_and(|present| !present));
				if kind == "file" {
					assert_eq!(fs::read(&path).expect("read unchanged ACL file"), b"acl-protected");
				}
			}
		}

		#[cfg(target_os = "macos")]
		#[test]
		fn macos_caller_fd_security_revalidates_names_after_acl_query() {
			for apply in [false, true] {
				for replace_parent in [false, true] {
					let root = TempDir::new();
					let parent = root.0.join("parent");
					fs::create_dir(&parent).expect("create parent");
					let path = parent.join("target");
					fs::write(&path, b"original").expect("write original");
					let caller = fs::File::open(&path).expect("open caller");
					let prepared = apply_owner_only_fd_security(&path, "file", caller.as_raw_fd());
					assert!(prepared.ok, "{:?}", prepared.code);
					let (entered_tx, entered_rx) = std::sync::mpsc::channel();
					let (resume_tx, resume_rx) = std::sync::mpsc::channel();
					let worker_path = path.clone();
					let worker = std::thread::spawn(move || {
						super::AFTER_OWNER_ONLY_ACL_QUERY_HOOK.with(|hook| {
							*hook.borrow_mut() = Some((entered_tx, resume_rx));
						});
						let result = if apply {
							apply_owner_only_fd_security(&worker_path, "file", caller.as_raw_fd())
						} else {
							verify_owner_only_fd_security(&worker_path, "file", caller.as_raw_fd())
						};
						assert!(caller.metadata().is_ok(), "caller remains open after the race");
						result
					});
					entered_rx
						.recv_timeout(std::time::Duration::from_secs(10))
						.expect("pause after successful ACL query");
					let retained = if replace_parent {
						let retained_parent = root.0.join("retained-parent");
						fs::rename(&parent, &retained_parent).expect("retain original parent");
						fs::create_dir(&parent).expect("replace parent");
						retained_parent.join("target")
					} else {
						let retained = parent.join("retained");
						fs::rename(&path, &retained).expect("retain original target");
						retained
					};
					fs::write(&path, b"replacement").expect("write replacement");
					fs::set_permissions(&path, fs::Permissions::from_mode(0o644))
						.expect("set replacement mode");
					resume_tx
						.send(())
						.expect("resume final identity validation");
					let result = worker.join().expect("join security operation");
					assert!(!result.ok);
					assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
					assert_eq!(
						fs::metadata(&path).expect("replacement unchanged").mode() & 0o777,
						0o644
					);
					assert_eq!(fs::read(&retained).expect("read original"), b"original");
					assert_eq!(fs::read(&path).expect("read replacement"), b"replacement");
				}
			}
		}

		#[test]
		fn retained_edges_detect_replacement_and_root_and_self_remain_authoritative() {
			let root = TempDir::new();
			let parent = root.0.join("parent");
			fs::create_dir(&parent).expect("create parent");
			let child = parent.join("child");
			fs::write(&child, b"child").expect("write child");
			let authority = match checked_file(&child, "file") {
				Ok(authority) => authority,
				Err(_) => panic!("open authority"),
			};
			fs::rename(&parent, root.0.join("old-parent")).expect("replace parent path");
			fs::create_dir(&parent).expect("create replacement parent");
			fs::write(parent.join("child"), b"replacement").expect("write replacement child");
			assert!(revalidate_authority(&authority).is_err());
			assert!(checked_file(std::path::Path::new("."), "directory").is_ok());
			assert!(checked_file(std::path::Path::new("/"), "directory").is_ok());
		}
	}

	#[cfg(target_os = "macos")]
	// SAFETY: these declarations match the platform C ABI.
	unsafe extern "C" {
		fn acl_get_fd(fd: libc::c_int) -> *mut libc::c_void;
		fn acl_to_text(acl: *mut libc::c_void, len_p: *mut libc::ssize_t) -> *mut libc::c_char;
		fn acl_init(count: libc::c_int) -> *mut libc::c_void;
		fn acl_set_fd(fd: libc::c_int, acl: *mut libc::c_void) -> libc::c_int;
		fn acl_get_entry(
			acl: *mut libc::c_void,
			entry_id: libc::c_int,
			entry: *mut *mut libc::c_void,
		) -> libc::c_int;
		fn acl_free(object: *mut libc::c_void) -> libc::c_int;
	}

	#[cfg(target_os = "macos")]
	const ACL_FIRST_ENTRY: libc::c_int = 0;

	#[cfg(target_os = "macos")]
	const fn macos_acl_unsupported(errno: Option<i32>) -> bool {
		matches!(errno, Some(libc::ENOTSUP))
	}

	#[cfg(all(test, target_os = "macos"))]
	mod macos_acl_classification_tests {
		use super::macos_acl_unsupported;

		#[test]
		fn only_enotsup_is_acl_storage_unsupported() {
			assert!(macos_acl_unsupported(Some(libc::ENOTSUP)));
			assert!(!macos_acl_unsupported(Some(libc::ENOENT)));
			assert!(!macos_acl_unsupported(Some(libc::EIO)));
			assert!(!macos_acl_unsupported(None));
		}
	}

	#[cfg(target_os = "macos")]
	#[allow(clippy::result_large_err, reason = "preserves operation-specific ACL failure evidence")]
	fn clear_extended_acl(file: &File) -> Result<(), NativeOwnerOnlySecurityResult> {
		// SAFETY: this creates an owned ACL allocation for the requested entry count.
		let acl = unsafe { acl_init(1) };
		if acl.is_null() {
			return Err(NativeOwnerOnlySecurityResult::failure("acl_unavailable"));
		}
		// SAFETY: the file descriptor and owned ACL allocation remain live for this
		// call.
		let result = unsafe { acl_set_fd(file.as_raw_fd(), acl) };
		let errno = if result == 0 {
			None
		} else {
			std::io::Error::last_os_error().raw_os_error()
		};
		// SAFETY: this owns the ACL allocation from the preceding ACL API and frees it
		// once.
		unsafe { acl_free(acl) };
		if result == 0 || macos_acl_unsupported(errno) {
			Ok(())
		} else {
			Err(NativeOwnerOnlySecurityResult::failure("acl_unavailable"))
		}
	}

	#[cfg(target_os = "macos")]
	#[allow(clippy::result_large_err, reason = "preserves operation-specific ACL failure evidence")]
	fn has_extended_acl(file: &File) -> Result<bool, NativeOwnerOnlySecurityResult> {
		// SAFETY: the file descriptor is live; the returned ACL is freed exactly once.
		let acl = unsafe { acl_get_fd(file.as_raw_fd()) };
		if acl.is_null() {
			let errno = std::io::Error::last_os_error().raw_os_error();
			// On macOS `acl_get_fd` returns NULL with errno ENOENT when the file has no
			// extended ACL; ENOTSUP likewise means the filesystem has no ACL storage.
			if matches!(errno, Some(libc::ENOENT)) || macos_acl_unsupported(errno) {
				return Ok(false);
			}
			return Err(NativeOwnerOnlySecurityResult::failure("acl_unavailable"));
		}
		let mut entry = std::ptr::null_mut();
		// SAFETY: the ACL allocation is live and `entry` is a writable output pointer.
		let result = unsafe { acl_get_entry(acl, ACL_FIRST_ENTRY, &mut entry) };
		let errno = if result == 0 {
			None
		} else {
			std::io::Error::last_os_error().raw_os_error()
		};
		// SAFETY: this owns the ACL allocation from the preceding ACL API and frees it
		// once.
		unsafe { acl_free(acl) };
		// Unlike Linux, macOS `acl_get_entry` returns 0 when it hands back an entry and
		// -1 once no entries remain, so a first-entry success means the file carries an
		// extended ACL.
		match result {
			0 => Ok(true),
			-1 if macos_acl_unsupported(errno) => Ok(false),
			-1 => Ok(false),
			_ => Err(NativeOwnerOnlySecurityResult::failure("acl_unavailable")),
		}
	}

	// Keep the pause local to the invoking test thread so unrelated security
	// operations cannot consume the race hook.
	#[cfg(all(test, target_os = "macos"))]
	thread_local! {
		static AFTER_OWNER_ONLY_ACL_QUERY_HOOK: std::cell::RefCell<
			Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
		> = const { std::cell::RefCell::new(None) };
	}

	#[cfg(all(test, target_os = "macos"))]
	fn pause_after_owner_only_acl_query_for_test() {
		let hook = AFTER_OWNER_ONLY_ACL_QUERY_HOOK.with(|target| target.borrow_mut().take());
		if let Some((entered, resume)) = hook {
			entered
				.send(())
				.expect("owner-only ACL query hook receiver");
			resume.recv().expect("owner-only ACL query hook resume");
		}
	}

	fn verify_authority(
		authority: &CheckedPathAuthority,
		kind: &str,
	) -> NativeOwnerOnlySecurityResult {
		let metadata = match fstat(authority.file.as_raw_fd()) {
			Ok(value) => value,
			Err(result) => return result,
		};
		let result = verify_file_security(&authority.file, &metadata, kind);
		#[cfg(all(test, target_os = "macos"))]
		if result.ok {
			pause_after_owner_only_acl_query_for_test();
		}
		let after = match revalidate_authority(authority) {
			Ok(value) => value,
			Err(result) => return result,
		};
		if !result.ok {
			return result;
		}
		let expected = if kind == "directory" { 0o700 } else { 0o600 };
		// SAFETY: geteuid has no preconditions and only reads the process effective
		// user identity.
		if after.st_uid != unsafe { libc::geteuid() } {
			return NativeOwnerOnlySecurityResult::failure("owner_mismatch");
		}
		if after.st_mode & 0o777 != expected {
			return NativeOwnerOnlySecurityResult::failure("mode_mismatch");
		}
		result
	}

	fn verify_file_security(
		file: &File,
		metadata: &libc::stat,
		kind: &str,
	) -> NativeOwnerOnlySecurityResult {
		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		let _ = file;
		let expected = if kind == "directory" { 0o700 } else { 0o600 };
		// SAFETY: geteuid has no preconditions and only reads the process effective
		// user identity.
		if metadata.st_uid != unsafe { libc::geteuid() } {
			return NativeOwnerOnlySecurityResult::failure("owner_mismatch");
		}
		if metadata.st_mode & 0o777 != expected {
			return NativeOwnerOnlySecurityResult::failure("mode_mismatch");
		}
		#[cfg(target_os = "linux")]
		{
			let access_query = match query_extended_acl(file, AclAttribute::Access) {
				Ok(evidence) => evidence,
				Err(result) => return result,
			};
			let default_query = if kind == "directory" {
				match query_extended_acl(file, AclAttribute::Default) {
					Ok(evidence) => Some(evidence),
					Err(result) => return result,
				}
			} else {
				None
			};
			NativeOwnerOnlySecurityResult::linux_verified_success(kind, access_query, default_query)
		}
		#[cfg(target_os = "macos")]
		match has_extended_acl(file) {
			Ok(false) => NativeOwnerOnlySecurityResult::success(),
			Ok(true) => NativeOwnerOnlySecurityResult::failure("acl_verify_failed"),
			Err(result) => result,
		}
		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}

	#[cfg(target_os = "linux")]
	pub fn secure_created_owner_only_file(file: &File) -> Result<(), &'static str> {
		let before = file.metadata().map_err(|_| "io_error")?;
		// SAFETY: geteuid has no preconditions and only reads the process effective
		// user identity.
		if before.uid() != unsafe { libc::geteuid() } {
			return Err("owner_mismatch");
		}
		if before.mode() & libc::S_IFMT != libc::S_IFREG {
			return Err("not_directory");
		}
		// SAFETY: file is a live retained descriptor and mode 0600 is valid for fchmod.
		if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } != 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		clear_extended_acl(file, AclAttribute::Access).map_err(|result| {
			match result.code.as_deref() {
				Some("acl_denied") => "acl_denied",
				Some("acl_io_error") => "acl_io_error",
				Some("acl_present") => "acl_present",
				Some("acl_malformed") => "acl_malformed",
				_ => "acl_unknown",
			}
		})?;
		query_extended_acl(file, AclAttribute::Access).map_err(|result| {
			match result.code.as_deref() {
				Some("acl_denied") => "acl_denied",
				Some("acl_io_error") => "acl_io_error",
				Some("acl_present") => "acl_present",
				Some("acl_malformed") => "acl_malformed",
				_ => "acl_unknown",
			}
		})?;
		let after = file.metadata().map_err(|_| "io_error")?;
		if after.dev() != before.dev() || after.ino() != before.ino() {
			return Err("identity_mismatch");
		}
		// SAFETY: geteuid has no preconditions and only reads the process effective
		// user identity.
		if after.uid() != unsafe { libc::geteuid() } {
			return Err("owner_mismatch");
		}
		if after.mode() & 0o777 != 0o600 {
			return Err("mode_mismatch");
		}
		Ok(())
	}

	#[cfg(target_os = "linux")]
	pub fn verify_created_owner_only_file(file: &File) -> Result<(), &'static str> {
		let metadata = file.metadata().map_err(|_| "io_error")?;
		if metadata.file_type().is_symlink() || !metadata.is_file() {
			return Err("not_directory");
		}
		// SAFETY: geteuid has no preconditions and only reads the process effective
		// user identity.
		if metadata.uid() != unsafe { libc::geteuid() } {
			return Err("owner_mismatch");
		}
		if metadata.mode() & 0o777 != 0o600 {
			return Err("mode_mismatch");
		}
		query_extended_acl(file, AclAttribute::Access).map_err(|result| {
			match result.code.as_deref() {
				Some("acl_denied") => "acl_denied",
				Some("acl_io_error") => "acl_io_error",
				Some("acl_present") => "acl_present",
				Some("acl_malformed") => "acl_malformed",
				_ => "acl_unknown",
			}
		})?;
		Ok(())
	}

	#[cfg(target_os = "linux")]
	pub fn verify_retained_owner_only_directory(file: &File) -> Result<(), &'static str> {
		let metadata = file.metadata().map_err(|_| "io_error")?;
		if !metadata.is_dir() {
			return Err("not_directory");
		}
		// SAFETY: geteuid has no preconditions and only reads the process effective
		// user identity.
		if metadata.uid() != unsafe { libc::geteuid() } {
			return Err("owner_mismatch");
		}
		if metadata.mode() & 0o777 != 0o700 {
			return Err("mode_mismatch");
		}
		for attribute in [AclAttribute::Access, AclAttribute::Default] {
			query_extended_acl(file, attribute).map_err(|result| match result.code.as_deref() {
				Some("acl_denied") => "acl_denied",
				Some("acl_io_error") => "acl_io_error",
				Some("acl_present") => "acl_present",
				Some("acl_malformed") => "acl_malformed",
				_ => "acl_unknown",
			})?;
		}
		Ok(())
	}

	#[cfg(target_os = "linux")]
	pub fn secure_created_owner_only_directory(file: &File) -> Result<(), &'static str> {
		let metadata = file.metadata().map_err(|_| "io_error")?;
		if !metadata.is_dir() {
			return Err("not_directory");
		}
		// SAFETY: geteuid has no preconditions and only reads process credentials.
		if metadata.uid() != unsafe { libc::geteuid() } {
			return Err("owner_mismatch");
		}
		// SAFETY: file is a live retained directory descriptor and mode 0700 is valid.
		if unsafe { libc::fchmod(file.as_raw_fd(), 0o700) } != 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		for attribute in [AclAttribute::Access, AclAttribute::Default] {
			clear_extended_acl(file, attribute).map_err(|result| match result.code.as_deref() {
				Some("acl_denied") => "acl_denied",
				Some("acl_io_error") => "acl_io_error",
				Some("acl_present") => "acl_present",
				Some("acl_malformed") => "acl_malformed",
				_ => "acl_unknown",
			})?;
		}
		verify_retained_owner_only_directory(file)
	}

	#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
	fn apply_authority(
		authority: CheckedPathAuthority,
		kind: &str,
	) -> NativeOwnerOnlySecurityResult {
		apply_authority_inner(authority, kind, true)
	}

	fn apply_authority_inner(
		authority: CheckedPathAuthority,
		kind: &str,
		revalidate_before_mutation: bool,
	) -> NativeOwnerOnlySecurityResult {
		let metadata = if revalidate_before_mutation {
			// A caller holding a previously-acquired authority across time must
			// revalidate the retained path/name chain before any mutation.
			match revalidate_authority(&authority) {
				Ok(metadata) => metadata,
				Err(result) => return result,
			}
		} else {
			// Freshly walked `checked_file` / already-revalidated `checked_caller_file`
			// authorities rely on the post-mutation `revalidate_authority` below.
			authority.initial
		};
		// SAFETY: geteuid has no preconditions and only reads the process effective
		// user identity.
		if metadata.st_uid != unsafe { libc::geteuid() } {
			return NativeOwnerOnlySecurityResult::failure("owner_mismatch");
		}
		let mode = if kind == "directory" { 0o700 } else { 0o600 };
		let mode_changed = if (metadata.st_mode & 0o7777) == mode {
			false
		} else {
			// SAFETY: authority.file is retained and live, and mode is exactly 0600 or
			// 0700.
			if unsafe { libc::fchmod(authority.file.as_raw_fd(), mode) } != 0 {
				return NativeOwnerOnlySecurityResult::failure(security_code(
					&std::io::Error::last_os_error(),
				));
			}
			true
		};
		#[cfg(target_os = "linux")]
		{
			let _ = mode_changed;
			// Each attribute is cleared and then immediately queried. In particular, do
			// not let a successful access-ACL clear authorize mutating the default ACL.
			let access_clear = match clear_extended_acl(&authority.file, AclAttribute::Access) {
				Ok(evidence) => evidence,
				Err(result) => return result,
			};
			let access_query = match query_extended_acl(&authority.file, AclAttribute::Access) {
				Ok(evidence) => evidence,
				Err(result) => return result,
			};
			let default_evidence = if kind == "directory" {
				let clear = match clear_extended_acl(&authority.file, AclAttribute::Default) {
					Ok(evidence) => evidence,
					Err(result) => return result,
				};
				let query = match query_extended_acl(&authority.file, AclAttribute::Default) {
					Ok(evidence) => evidence,
					Err(result) => return result,
				};
				Some((clear, query))
			} else {
				None
			};
			match revalidate_authority(&authority) {
				Ok(_) => NativeOwnerOnlySecurityResult::linux_success(
					kind,
					access_clear,
					access_query,
					default_evidence,
				),
				Err(result) => result,
			}
		}
		#[cfg(target_os = "macos")]
		match has_extended_acl(&authority.file) {
			Ok(true) => {
				if let Err(result) = clear_extended_acl(&authority.file) {
					return result;
				}
			},
			Ok(false) => {
				if !mode_changed {
					#[cfg(test)]
					pause_after_owner_only_acl_query_for_test();
					return match revalidate_authority(&authority) {
						Ok(after) => {
							// SAFETY: geteuid has no preconditions and only reads the process
							// effective user identity.
							if after.st_uid != unsafe { libc::geteuid() } {
								NativeOwnerOnlySecurityResult::failure("owner_mismatch")
							} else if after.st_mode & 0o777 != mode {
								NativeOwnerOnlySecurityResult::failure("mode_mismatch")
							} else {
								NativeOwnerOnlySecurityResult::success()
							}
						},
						Err(result) => result,
					};
				}
			},
			Err(result) => return result,
		}
		#[cfg(not(target_os = "linux"))]
		verify_authority(&authority, kind)
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[allow(clippy::result_large_err, reason = "preserves structured native security evidence")]
	fn checked_caller_file(
		path: &Path,
		kind: &str,
		caller_fd: libc::c_int,
	) -> Result<CheckedPathAuthority, NativeOwnerOnlySecurityResult> {
		// Retain the caller before opening the path: an internal open must never
		// recycle a stale caller fd and accidentally authorize itself.
		let caller = duplicate_cloexec(caller_fd)?;
		let caller_stat = fstat(caller.as_raw_fd())?;
		let mut authority = checked_file(path, kind)?;
		if !stat_same_object(&authority.initial, &caller_stat) {
			return Err(NativeOwnerOnlySecurityResult::failure("identity_mismatch"));
		}
		authority.file = caller;
		// Verify the retained path authority again after taking the caller descriptor.
		revalidate_authority(&authority)?;
		Ok(authority)
	}

	pub(super) fn apply_owner_only_path_security(
		path: &Path,
		kind: &str,
	) -> NativeOwnerOnlySecurityResult {
		match checked_file(path, kind) {
			Ok(authority) => apply_authority_inner(authority, kind, false),
			Err(result) => result,
		}
	}
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[allow(clippy::unnecessary_cast, reason = "libc stat field widths differ between Unix targets")]
	pub(super) fn repair_config_file_permissions(
		path: &Path,
		expected: &ExactFileIdentity,
		expected_mode: u32,
		apply: bool,
	) -> NativePermissionRepairResult {
		let (Some(parent_dev), Some(parent_ino), Some(expected_hash)) =
			(expected.parent_dev, expected.parent_ino, expected.sha256)
		else {
			return NativePermissionRepairResult::refused("identity_unavailable");
		};
		if expected.size > 1024 * 1024 {
			return NativePermissionRepairResult::refused("file_limit_exceeded");
		}
		let authority = match checked_file(path, "file") {
			Ok(value) => value,
			Err(result) => {
				return NativePermissionRepairResult::refused(
					result.code.as_deref().unwrap_or("identity_unavailable"),
				);
			},
		};
		let before = match revalidate_authority(&authority) {
			Ok(value) => value,
			Err(result) => {
				return NativePermissionRepairResult::refused(
					result.code.as_deref().unwrap_or("identity_mismatch"),
				);
			},
		};
		if before.st_mode & libc::S_IFMT != libc::S_IFREG {
			return NativePermissionRepairResult::refused("not_regular");
		}
		if before.st_nlink != 1 {
			return NativePermissionRepairResult::refused("hardlink");
		}
		// SAFETY: geteuid has no preconditions and only reads process credentials.
		if before.st_uid != unsafe { libc::geteuid() } {
			return NativePermissionRepairResult::refused("owner_mismatch");
		}
		let parent = match fstat(authority.parent.as_raw_fd()) {
			Ok(value) => value,
			Err(result) => {
				return NativePermissionRepairResult::refused(
					result.code.as_deref().unwrap_or("io_error"),
				);
			},
		};
		if before.st_dev as u64 != expected.dev
			|| before.st_ino as u64 != expected.ino
			|| before.st_nlink as u64 != expected.nlink.unwrap_or(1)
			|| before.st_size as u64 != expected.size
			|| stat_mtime_ns(&before) != i128::from(expected.mtime_ns)
		{
			return NativePermissionRepairResult::refused("identity_mismatch");
		}
		if parent.st_dev as u64 != parent_dev || parent.st_ino as u64 != parent_ino {
			return NativePermissionRepairResult::refused("identity_mismatch");
		}
		if parent.st_mode & 0o022 != 0 {
			return NativePermissionRepairResult::refused("parent_shared_writable");
		}
		#[cfg(target_os = "linux")]
		match query_extended_acl(&authority.file, AclAttribute::Access) {
			Ok("absent") => {},
			Ok(_) => return NativePermissionRepairResult::refused("acl_unavailable"),
			Err(result) => {
				return NativePermissionRepairResult::refused(
					result.code.as_deref().unwrap_or("acl_unavailable"),
				);
			},
		}
		#[cfg(target_os = "macos")]
		match has_extended_acl(&authority.file) {
			Ok(false) => {},
			Ok(true) => return NativePermissionRepairResult::refused("acl_present"),
			Err(result) => {
				return NativePermissionRepairResult::refused(
					result.code.as_deref().unwrap_or("acl_unavailable"),
				);
			},
		}
		let Ok(clone) = authority.file.try_clone() else {
			return NativePermissionRepairResult::refused("io_error");
		};
		let mut bounded = std::io::Read::take(clone, expected.size + 1);
		match digest_reader(&mut bounded) {
			Ok(hash) if hash == expected_hash => {},
			Ok(_) => return NativePermissionRepairResult::refused("identity_mismatch"),
			Err(error) => return NativePermissionRepairResult::refused(security_code(&error)),
		}
		let old_mode = before.st_mode & 0o7777;
		if before.st_mode as u32 != expected_mode {
			return NativePermissionRepairResult::refused("mode_mismatch");
		}
		let new_mode = old_mode & !0o077;
		let latest = match revalidate_authority(&authority) {
			Ok(value) => value,
			Err(result) => {
				return NativePermissionRepairResult::refused(
					result.code.as_deref().unwrap_or("identity_mismatch"),
				);
			},
		};
		if latest.st_mode != before.st_mode
			|| latest.st_uid != before.st_uid
			|| latest.st_nlink != 1
			|| latest.st_size != before.st_size
			|| stat_mtime_ns(&latest) != stat_mtime_ns(&before)
		{
			return NativePermissionRepairResult::refused("identity_mismatch");
		}
		if new_mode == old_mode {
			return NativePermissionRepairResult::verified(false);
		}
		if !apply {
			return NativePermissionRepairResult {
				status:   "ready".to_owned(),
				changed:  false,
				verified: false,
				code:     None,
			};
		}
		// SAFETY: authority.file is retained and live; this only removes bits.
		if unsafe { libc::fchmod(authority.file.as_raw_fd(), new_mode) } != 0 {
			return NativePermissionRepairResult::refused(security_code(
				&std::io::Error::last_os_error(),
			));
		}
		let after = match revalidate_authority(&authority) {
			Ok(value) => value,
			Err(result) => {
				return NativePermissionRepairResult::uncertain(
					result.code.as_deref().unwrap_or("identity_mismatch"),
				);
			},
		};
		if after.st_mode & 0o7777 != new_mode
			|| after.st_uid != before.st_uid
			|| after.st_nlink != 1
			|| after.st_size != before.st_size
			|| stat_mtime_ns(&after) != stat_mtime_ns(&before)
		{
			return NativePermissionRepairResult::uncertain("postverify_failed");
		}
		#[cfg(target_os = "linux")]
		match query_extended_acl(&authority.file, AclAttribute::Access) {
			Ok("absent") => {},
			Ok(_) => return NativePermissionRepairResult::uncertain("acl_postverify_failed"),
			Err(result) => {
				return NativePermissionRepairResult::uncertain(
					result.code.as_deref().unwrap_or("acl_unavailable"),
				);
			},
		}
		#[cfg(target_os = "macos")]
		if !matches!(has_extended_acl(&authority.file), Ok(false)) {
			return NativePermissionRepairResult::uncertain("acl_postverify_failed");
		}
		NativePermissionRepairResult::verified(true)
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	pub(super) fn repair_config_file_permissions(
		_: &Path,
		_: &ExactFileIdentity,
		_: u32,
		_: bool,
	) -> NativePermissionRepairResult {
		NativePermissionRepairResult::refused("unsupported_platform")
	}

	#[allow(
		clippy::result_large_err,
		reason = "the native security result preserves operation-specific evidence"
	)]
	pub(super) fn verify_descriptor_acl_absent(
		file: &File,
		directory: bool,
	) -> Result<(), NativeOwnerOnlySecurityResult> {
		#[cfg(target_os = "linux")]
		{
			match query_extended_acl(file, AclAttribute::Access)? {
				"absent" => {},
				_ => return Err(NativeOwnerOnlySecurityResult::failure("acl_present")),
			}
			if directory {
				match query_extended_acl(file, AclAttribute::Default)? {
					"absent" => {},
					_ => return Err(NativeOwnerOnlySecurityResult::failure("acl_present")),
				}
			}
			Ok(())
		}
		#[cfg(target_os = "macos")]
		{
			let _ = directory;
			if has_extended_acl(file)? {
				Err(NativeOwnerOnlySecurityResult::failure("acl_present"))
			} else {
				Ok(())
			}
		}
		#[cfg(not(any(target_os = "linux", target_os = "macos")))]
		{
			let _ = (file, directory);
			Err(NativeOwnerOnlySecurityResult::failure("acl_unavailable"))
		}
	}

	pub(super) fn verify_owner_only_path_security(
		path: &Path,
		kind: &str,
	) -> NativeOwnerOnlySecurityResult {
		match checked_file(path, kind) {
			Ok(authority) => verify_authority(&authority, kind),
			Err(result) => result,
		}
	}
	pub(super) fn verify_owner_only_path_security_expected(
		_: &Path,
		_: &str,
		_: u64,
		_: u64,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}

	pub(super) fn repair_owner_only_path_security_expected(
		_: &Path,
		_: &str,
		_: u64,
		_: u64,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	pub(super) fn apply_owner_only_fd_security(
		path: &Path,
		kind: &str,
		caller_fd: libc::c_int,
	) -> NativeOwnerOnlySecurityResult {
		match checked_caller_file(path, kind, caller_fd) {
			Ok(authority) => apply_authority_inner(authority, kind, false),
			Err(result) => result,
		}
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	pub(super) fn apply_owner_only_fd_security(
		_: &Path,
		_: &str,
		_: libc::c_int,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	pub(super) fn verify_owner_only_fd_security(
		path: &Path,
		kind: &str,
		caller_fd: libc::c_int,
	) -> NativeOwnerOnlySecurityResult {
		match checked_caller_file(path, kind, caller_fd) {
			Ok(authority) => verify_authority(&authority, kind),
			Err(result) => result,
		}
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	pub(super) fn verify_owner_only_fd_security(
		_: &Path,
		_: &str,
		_: libc::c_int,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}

	fn rename_no_replace(
		source_parent_fd: libc::c_int,
		destination_parent_fd: libc::c_int,
		source: &CString,
		destination: &CString,
	) -> Result<(), &'static str> {
		rename_checked_no_replace(source_parent_fd, destination_parent_fd, source, destination, None)
	}

	#[cfg(target_os = "linux")]
	fn rename_checked_no_replace(
		source_parent_fd: libc::c_int,
		destination_parent_fd: libc::c_int,
		source: &CString,
		destination: &CString,
		verified: Option<&libc::stat>,
	) -> Result<(), &'static str> {
		// A signal delivered while the syscall is blocked yields EINTR without any
		// filesystem side effect (the rename simply did not happen yet). POSIX
		// wrappers conventionally restart in that case; retry a bounded number of
		// times so a stray signal during a large migration cannot surface as a
		// spurious, unretried failure. Any other errno is returned immediately.
		for _ in 0..EINTR_RETRY_LIMIT {
			if take_injected_rename_no_replace_unavailable() {
				return Err("invalid_request");
			}
			if take_injected_rename_no_replace_eintr() {
				continue;
			}
			// An interrupted syscall may have waited arbitrarily long. Recheck the
			// hashed generation immediately before every attempt, including retries.
			if let Some(stat) = verified
				&& !published_source_stat(source_parent_fd, source, stat)
					.is_some_and(|named| read_stat_unchanged(stat, &named))
			{
				return Err("identity_mismatch");
			}
			// SAFETY: the descriptor and both NUL-terminated CString pointers remain valid.
			let result = unsafe {
				libc::syscall(
					libc::SYS_renameat2,
					source_parent_fd,
					source.as_ptr(),
					destination_parent_fd,
					destination.as_ptr(),
					libc::RENAME_NOREPLACE,
				)
			};
			if result == 0 {
				return Ok(());
			}
			match std::io::Error::last_os_error().raw_os_error() {
				Some(libc::EEXIST) => return Err("quarantine_collision"),
				Some(libc::ENOSYS) => return Err("atomic_unavailable"),
				// Fixed no-replace syscall arguments make EINVAL an invocation/filesystem
				// divergence, not proof that the primitive is unavailable.
				Some(libc::EINVAL) => return Err("invalid_request"),
				Some(libc::EXDEV) => return Err("cross_device"),
				Some(libc::EACCES | libc::EPERM) => return Err("permission_denied"),
				Some(libc::EINTR) => {},
				_ => return Err("io_error"),
			}
		}
		Err("interrupted")
	}

	#[cfg(target_os = "linux")]
	fn rename_directory_no_replace_at(
		source_parent_fd: libc::c_int,
		destination_parent_fd: libc::c_int,
		source: &CString,
		destination: &CString,
	) -> Result<(), &'static str> {
		// `renameat2(RENAME_NOREPLACE)` is unavailable on some shared mounts. Claim
		// the destination with mkdirat, then replace only that still-empty directory.
		// The caller has already validated the source descriptor and parent identity.
		// SAFETY: the parent descriptor is live and destination is NUL-terminated.
		if unsafe { libc::mkdirat(destination_parent_fd, destination.as_ptr(), 0o700) } != 0 {
			return Err(match std::io::Error::last_os_error().raw_os_error() {
				Some(libc::EEXIST | libc::ENOTEMPTY) => "quarantine_collision",
				Some(libc::ENOENT) => "not_found",
				Some(libc::EACCES | libc::EPERM) => "permission_denied",
				_ => "io_error",
			});
		}
		// SAFETY: both parent descriptors and names remain valid for the syscall.
		let renamed = unsafe {
			libc::renameat(
				source_parent_fd,
				source.as_ptr(),
				destination_parent_fd,
				destination.as_ptr(),
			)
		};
		if renamed == 0 {
			Ok(())
		} else {
			let error = std::io::Error::last_os_error();
			// SAFETY: remove only the empty directory claimed by this call.
			unsafe { libc::unlinkat(destination_parent_fd, destination.as_ptr(), libc::AT_REMOVEDIR) };
			Err(match error.raw_os_error() {
				Some(libc::EEXIST | libc::ENOTEMPTY) => "quarantine_collision",
				Some(libc::ENOENT) => "not_found",
				Some(libc::EACCES | libc::EPERM) => "permission_denied",
				_ => "io_error",
			})
		}
	}

	#[cfg(not(target_os = "linux"))]
	const fn rename_directory_no_replace_at(
		_: libc::c_int,
		_: libc::c_int,
		_: &CString,
		_: &CString,
	) -> Result<(), &'static str> {
		Err("atomic_unavailable")
	}

	#[cfg(target_os = "linux")]
	fn rename_exchange(
		source_parent_fd: libc::c_int,
		destination_parent_fd: libc::c_int,
		source: &CString,
		destination: &CString,
	) -> Result<(), &'static str> {
		if take_injected_rename_exchange_failure() {
			return Err("io_error");
		}
		// SAFETY: the descriptor and both NUL-terminated CString pointers remain valid.
		let result = unsafe {
			libc::syscall(
				libc::SYS_renameat2,
				source_parent_fd,
				source.as_ptr(),
				destination_parent_fd,
				destination.as_ptr(),
				libc::RENAME_EXCHANGE,
			)
		};
		if result == 0 {
			Ok(())
		} else {
			match std::io::Error::last_os_error().raw_os_error() {
				Some(libc::ENOSYS | libc::EINVAL) => Err("atomic_unavailable"),
				_ => Err("io_error"),
			}
		}
	}

	#[cfg(target_os = "macos")]
	// SAFETY: these declarations match the platform C ABI.
	unsafe extern "C" {
		fn renameatx_np(
			fromfd: libc::c_int,
			from: *const libc::c_char,
			tofd: libc::c_int,
			to: *const libc::c_char,
			flags: u32,
		) -> libc::c_int;
	}

	#[cfg(target_os = "macos")]
	fn rename_checked_no_replace(
		source_parent_fd: libc::c_int,
		destination_parent_fd: libc::c_int,
		source: &CString,
		destination: &CString,
		verified: Option<&libc::stat>,
	) -> Result<(), &'static str> {
		const RENAME_EXCL: u32 = 0x0000_0004;
		// A signal delivered while the syscall is blocked yields EINTR without any
		// filesystem side effect (the rename simply did not happen yet). POSIX
		// wrappers conventionally restart in that case; retry a bounded number of
		// times so a stray signal during a large migration cannot surface as a
		// spurious, unretried failure. Any other errno is returned immediately.
		for _ in 0..EINTR_RETRY_LIMIT {
			if take_injected_rename_no_replace_unavailable() {
				return Err("invalid_request");
			}
			if take_injected_rename_no_replace_eintr() {
				continue;
			}
			// An interrupted syscall may have waited arbitrarily long. Recheck the
			// hashed generation immediately before every attempt, including retries.
			if let Some(stat) = verified
				&& !published_source_stat(source_parent_fd, source, stat)
					.is_some_and(|named| read_stat_unchanged(stat, &named))
			{
				return Err("identity_mismatch");
			}
			// SAFETY: both descriptors and NUL-terminated CString pointers remain valid.
			let result = unsafe {
				renameatx_np(
					source_parent_fd,
					source.as_ptr(),
					destination_parent_fd,
					destination.as_ptr(),
					RENAME_EXCL,
				)
			};
			if result == 0 {
				return Ok(());
			}
			match std::io::Error::last_os_error().raw_os_error() {
				Some(libc::EEXIST) => return Err("quarantine_collision"),
				Some(libc::ENOSYS) => return Err("atomic_unavailable"),
				Some(libc::EINVAL) => return Err("invalid_request"),
				Some(libc::EXDEV) => return Err("cross_device"),
				Some(libc::EACCES | libc::EPERM) => return Err("permission_denied"),
				Some(libc::EINTR) => {},
				_ => return Err("io_error"),
			}
		}
		Err("interrupted")
	}

	#[cfg(target_os = "macos")]
	fn rename_exchange(
		source_parent_fd: libc::c_int,
		destination_parent_fd: libc::c_int,
		source: &CString,
		destination: &CString,
	) -> Result<(), &'static str> {
		if take_injected_rename_exchange_failure() {
			return Err("io_error");
		}
		const RENAME_SWAP: u32 = 0x0000_0002;
		// SAFETY: both descriptors and NUL-terminated CString pointers remain valid.
		if unsafe {
			renameatx_np(
				source_parent_fd,
				source.as_ptr(),
				destination_parent_fd,
				destination.as_ptr(),
				RENAME_SWAP,
			)
		} == 0
		{
			Ok(())
		} else {
			match std::io::Error::last_os_error().raw_os_error() {
				Some(libc::ENOSYS | libc::EINVAL) => Err("atomic_unavailable"),
				_ => Err("io_error"),
			}
		}
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	fn rename_checked_no_replace(
		_: libc::c_int,
		_: libc::c_int,
		_: &CString,
		_: &CString,
		_: Option<&libc::stat>,
	) -> Result<(), &'static str> {
		Err("atomic_unavailable")
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	fn rename_exchange(
		_: libc::c_int,
		_: libc::c_int,
		_: &CString,
		_: &CString,
	) -> Result<(), &'static str> {
		Err("atomic_unavailable")
	}

	#[derive(Clone, Copy)]

	struct ExchangePlaceholderIdentity {
		dev:       u64,
		ino:       u64,
		directory: bool,
	}

	fn create_exchange_placeholder(
		parent_fd: libc::c_int,
		name: &CString,
		directory: bool,
	) -> Result<ExchangePlaceholderIdentity, &'static str> {
		// Darwin RENAME_SWAP requires same-kind entries. The placeholder also keeps the
		// mutable name occupied until the exchanged object is identity-checked.
		let created = if directory {
			// SAFETY: `parent_fd` is live and `name` is a NUL-terminated component.
			unsafe { libc::mkdirat(parent_fd, name.as_ptr(), 0o700) }
		} else {
			// SAFETY: `parent_fd` is live and `name` is a NUL-terminated component.
			let fd = unsafe {
				libc::openat(
					parent_fd,
					name.as_ptr(),
					libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_CLOEXEC,
					0o600,
				)
			};
			if fd >= 0 {
				// SAFETY: this branch owns the placeholder descriptor exactly once.
				unsafe { libc::close(fd) };
				0
			} else {
				-1
			}
		};
		if created != 0 {
			return match std::io::Error::last_os_error().raw_os_error() {
				Some(libc::EEXIST) => Err("quarantine_collision"),
				_ => Err("io_error"),
			};
		}

		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut placeholder: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor and CString are live; the initialized output struct is
		// writable.
		if unsafe {
			libc::fstatat(parent_fd, name.as_ptr(), &mut placeholder, libc::AT_SYMLINK_NOFOLLOW)
		} != 0 || (placeholder.st_mode & libc::S_IFMT == libc::S_IFDIR) != directory
		{
			return Err("io_error");
		}
		Ok(ExchangePlaceholderIdentity {
			dev: placeholder.st_dev as u64,
			ino: placeholder.st_ino as u64,
			directory,
		})
	}

	#[allow(dead_code, reason = "retained cleanup outcomes are platform-conditional")]
	enum ExchangePlaceholderRemoval {
		Removed,
		RetainedMismatch(CString),
		Failed,
		RetainedFailure(CString, &'static str),
	}

	fn exchange_placeholder_quarantine_name(expected: ExchangePlaceholderIdentity) -> CString {
		CString::new(format!(".gjc-exact-unlink-placeholder-{:x}-{:x}", expected.dev, expected.ino))
			.expect("placeholder quarantine name contains no NUL")
	}
	fn remove_exchange_placeholder(
		parent_fd: libc::c_int,
		name: &CString,
		expected: ExchangePlaceholderIdentity,
	) -> ExchangePlaceholderRemoval {
		let detached_name = exchange_placeholder_quarantine_name(expected);
		// Atomically detach the mutable canonical entry before inspecting it. The
		// no-replace destination prevents a concurrent publisher from being
		// overwritten, and all subsequent deletion targets this detached pathname.
		if rename_no_replace(parent_fd, parent_fd, name, &detached_name).is_err() {
			return ExchangePlaceholderRemoval::Failed;
		}
		#[cfg(test)]
		pause_after_placeholder_detach_for_test();
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut detached: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor and CString are live; the initialized output struct is
		// writable.
		let matches = unsafe {
			libc::fstatat(parent_fd, detached_name.as_ptr(), &mut detached, libc::AT_SYMLINK_NOFOLLOW)
		} == 0 && (detached.st_mode & libc::S_IFMT == libc::S_IFDIR)
			== expected.directory
			&& detached.st_dev as u64 == expected.dev
			&& detached.st_ino as u64 == expected.ino;

		if !matches {
			return ExchangePlaceholderRemoval::RetainedMismatch(detached_name);
		}
		// The detached object is proven to be this call's own placeholder: an empty
		// directory or empty regular file it created moments earlier, never caller
		// payload. Removing it here is what keeps the parent directory free of
		// unrecorded custody debris; a failure is still reported as retained.
		let removed = if expected.directory {
			// SAFETY: descriptor and name are live for the duration of the call.
			unsafe { libc::unlinkat(parent_fd, detached_name.as_ptr(), libc::AT_REMOVEDIR) == 0 }
		} else {
			detached.st_size == 0
				// SAFETY: descriptor and name are live for the duration of the call.
				&& unsafe { libc::unlinkat(parent_fd, detached_name.as_ptr(), 0) == 0 }
		};
		if removed {
			ExchangePlaceholderRemoval::Removed
		} else {
			ExchangePlaceholderRemoval::RetainedFailure(detached_name, "cleanup_pending")
		}
	}

	#[allow(clippy::unnecessary_cast, reason = "libc stat field widths differ between Unix targets")]
	const fn exchange_placeholder_stat_matches(
		stat: &libc::stat,
		expected: ExchangePlaceholderIdentity,
	) -> bool {
		let expected_kind = if expected.directory {
			libc::S_IFDIR
		} else {
			libc::S_IFREG
		};
		stat.st_mode & libc::S_IFMT == expected_kind
			&& stat.st_dev as u64 == expected.dev
			&& stat.st_ino as u64 == expected.ino
			&& (expected.directory || stat.st_size == 0)
	}

	enum ScrubPlaceholderReconciliation {
		Cleared,
		RetainedPlaceholder(CString),
		RetainedUnknown(CString),
	}

	/// Observe this call's exchange placeholder after a post-exchange scrub
	/// refusal without mutating any pathname. POSIX cannot bind an unlink to a
	/// verified descriptor, so claiming or unlinking either the mutable
	/// canonical name or a private cleanup name after a prior `fstatat` can move
	/// or delete a concurrent same-parent replacement published in the
	/// check-to-mutation window. The placeholder is therefore left at the
	/// canonical name and reported as retained; a concurrent successor at that
	/// name is left exactly where it is. The detached original record stays at
	/// its quarantine path for the caller's receipt.
	fn reconcile_scrub_refusal_placeholder(
		parent_fd: libc::c_int,
		name: &CString,
		placeholder: ExchangePlaceholderIdentity,
	) -> ScrubPlaceholderReconciliation {
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut current: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor and CString are live; the output struct is writable.
		if unsafe { libc::fstatat(parent_fd, name.as_ptr(), &mut current, libc::AT_SYMLINK_NOFOLLOW) }
			!= 0
		{
			return if std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) {
				ScrubPlaceholderReconciliation::Cleared
			} else {
				ScrubPlaceholderReconciliation::RetainedUnknown(name.clone())
			};
		}
		if exchange_placeholder_stat_matches(&current, placeholder) {
			ScrubPlaceholderReconciliation::RetainedPlaceholder(name.clone())
		} else {
			// A successor owns the canonical name; the placeholder is gone.
			ScrubPlaceholderReconciliation::Cleared
		}
	}

	fn digest_exact_file(file: &File, size: u64) -> Result<[u8; 32], &'static str> {
		let metadata = file.metadata().map_err(|_| "io_error")?;
		if !metadata.is_file() || metadata.len() != size {
			return Err("identity_mismatch");
		}
		let mut bounded = std::io::Read::take(file, size.checked_add(1).ok_or("identity_mismatch")?);
		let digest = digest_reader(&mut bounded).map_err(|_| "io_error")?;
		if bounded.limit() != 1 {
			return Err("identity_mismatch");
		}
		Ok(digest)
	}

	fn digest_openat(
		parent_fd: libc::c_int,
		name: &CString,
		size: u64,
	) -> Result<[u8; 32], &'static str> {
		// SAFETY: the live descriptor, where used, and NUL-terminated path remain
		// valid.
		let fd = unsafe {
			// A FIFO may have replaced the regular file since the named stat.
			libc::openat(
				parent_fd,
				name.as_ptr(),
				libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
			)
		};
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		// SAFETY: this uniquely transfers the live descriptor to `File` ownership.
		let file = unsafe { File::from_raw_fd(fd) };
		digest_exact_file(&file, size)
	}

	enum ScrubDisposition {
		Retain,
		RemovePredecessor,
		ReclaimLock,
	}

	#[cfg(target_os = "linux")]
	const NFS_SUPER_MAGIC: libc::c_long = 0x6969;

	#[cfg(target_os = "linux")]
	fn file_is_on_nfs(fd: libc::c_int) -> Result<bool, &'static str> {
		// SAFETY: libc::statfs is a plain C structure fstatfs fully initializes.
		let mut info: libc::statfs = unsafe { std::mem::zeroed() };
		// SAFETY: `fd` is a live descriptor owned by the caller and `info` is writable.
		if unsafe { libc::fstatfs(fd, &mut info) } != 0 {
			return Err("io_error");
		}
		Ok(info.f_type as libc::c_long == NFS_SUPER_MAGIC)
	}

	#[cfg(target_os = "macos")]
	fn file_is_on_nfs(fd: libc::c_int) -> Result<bool, &'static str> {
		// SAFETY: libc::statfs is a plain C structure fstatfs fully initializes.
		let mut info: libc::statfs = unsafe { std::mem::zeroed() };
		// SAFETY: `fd` is a live descriptor owned by the caller and `info` is writable.
		if unsafe { libc::fstatfs(fd, &mut info) } != 0 {
			return Err("io_error");
		}
		// SAFETY: fstatfs writes a NUL-terminated filesystem type name into
		// `f_fstypename`.
		let name = unsafe { std::ffi::CStr::from_ptr(info.f_fstypename.as_ptr()) }.to_bytes();
		Ok(name.starts_with(b"nfs"))
	}

	/// In-place truncation requires excluding concurrent writers from the final
	/// payload proof through `ftruncate`. NFS offers no client-enforceable
	/// exclusion: advisory locks are ignored by other clients, and a
	/// server-synchronized `statx` for `STATX_NLINK` can itself widen the window
	/// while a writer modifies the payload of a single-link inode. Refuse every
	/// NFS file instead of authorizing truncation from a link-count query alone.
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	fn verify_in_place_truncation_non_nfs(fd: libc::c_int) -> Result<(), &'static str> {
		#[cfg(test)]
		let is_nfs = EMULATE_NFS_ATTRIBUTE_CACHE.get() || file_is_on_nfs(fd)?;
		#[cfg(not(test))]
		let is_nfs = file_is_on_nfs(fd)?;
		if is_nfs {
			return Err("identity_unavailable");
		}
		Ok(())
	}

	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	fn verify_in_place_truncation_non_nfs(_fd: libc::c_int) -> Result<(), &'static str> {
		Err("identity_unavailable")
	}

	fn scrub_regular_file_openat(
		parent_fd: libc::c_int,
		name: &CString,
		identity: &ExactFileIdentity,
		disposition: ScrubDisposition,
	) -> Result<(), &'static str> {
		// SAFETY: `parent_fd` and `name` are live; flags request an exact no-follow
		// regular-file descriptor.
		let fd = unsafe {
			libc::openat(parent_fd, name.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC | libc::O_NOFOLLOW)
		};
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		let result = (|| {
			let validate = || -> Result<(), &'static str> {
				// SAFETY: zero is a valid initialized representation for `fstat` output.
				let mut stat: libc::stat = unsafe { std::mem::zeroed() };
				// SAFETY: `fd` is live and `stat` is writable for the duration of the call.
				if unsafe { libc::fstat(fd, &mut stat) } != 0 {
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				if stat.st_mode & libc::S_IFMT != libc::S_IFREG
					|| stat.st_dev as u64 != identity.dev
					|| stat.st_ino as u64 != identity.ino
					|| stat.st_size as u64 != identity.size
					|| stat_mtime_ns(&stat) != i128::from(identity.mtime_ns)
				{
					return Err("identity_mismatch");
				}
				if stat.st_nlink != 1 {
					return Err("hard_link_unsupported");
				}
				// SAFETY: `fd` is live and seeking only resets its shared read offset before
				// digesting.
				if unsafe { libc::lseek(fd, 0, libc::SEEK_SET) } < 0 {
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				// SAFETY: `fd` is live; the returned descriptor is checked before ownership
				// transfer.
				let duplicated = unsafe { libc::dup(fd) };
				if duplicated < 0 {
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				// SAFETY: `duplicated` is a unique checked descriptor transferred to `File`
				// exactly once.
				let file = unsafe { File::from_raw_fd(duplicated) };
				if digest_exact_file(&file, identity.size).ok().as_ref() != identity.sha256.as_ref() {
					return Err("identity_mismatch");
				}
				Ok(())
			};
			validate()?;
			validate()?;
			#[cfg(test)]
			pause_after_file_hash_for_test();
			// Recheck the link count and identity after the last digest pass and
			// immediately before truncation. A hard link created while hashing must
			// keep its shared bytes. POSIX has no atomic link-count-and-truncate
			// operation: a link created after this fstat and before ftruncate still
			// shares the truncated inode. Closing that residual window requires not
			// truncating the retained file in place, which the retained-deletion
			// empty-file proof depends on, so it remains a documented separate gap.
			// SAFETY: zero is a valid initialized representation for `fstat` output.
			let mut final_stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: `fd` is live and `final_stat` is writable for the duration of the
			// call.
			if unsafe { libc::fstat(fd, &mut final_stat) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			if final_stat.st_mode & libc::S_IFMT != libc::S_IFREG
				|| final_stat.st_dev as u64 != identity.dev
				|| final_stat.st_ino as u64 != identity.ino
				|| final_stat.st_size as u64 != identity.size
				|| stat_mtime_ns(&final_stat) != i128::from(identity.mtime_ns)
			{
				return Err("identity_mismatch");
			}
			if final_stat.st_nlink != 1 {
				return Err("hard_link_unsupported");
			}
			verify_in_place_truncation_non_nfs(fd)?;
			// SAFETY: `fd` is the live, revalidated, single-link transcript
			// descriptor.
			if unsafe { libc::ftruncate(fd, 0) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			// SAFETY: both descriptors remain live and are synchronized before return.
			let file_synced = unsafe { libc::fsync(fd) } == 0;
			// SAFETY: `parent_fd` remains live and binds the quarantine namespace.
			let parent_synced = unsafe { libc::fsync(parent_fd) } == 0;
			if !file_synced || !parent_synced {
				return Err("durability_failed");
			}
			if !matches!(disposition, ScrubDisposition::Retain) {
				// Neither case needs a recovery receipt. Keep the scrubbed
				// inode pinned while rechecking its private name, never the live target.
				// SAFETY: zero initializes the stat output; parent_fd and name are live.
				let mut named: libc::stat = unsafe { std::mem::zeroed() };
				// SAFETY: named is writable and the lookup does not follow symlinks.
				if unsafe {
					libc::fstatat(parent_fd, name.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
				} != 0 || named.st_dev as u64 != identity.dev
					|| named.st_ino as u64 != identity.ino
					|| named.st_nlink != 1
					|| named.st_size != 0
				{
					// Optional debris removal must never strand the live exchange placeholder.
					if matches!(disposition, ScrubDisposition::ReclaimLock) {
						return Ok(());
					}
					return Err("identity_mismatch");
				}
				// SAFETY: the private entry was just revalidated under the pinned parent.
				if unsafe { libc::unlinkat(parent_fd, name.as_ptr(), 0) } != 0
					&& matches!(disposition, ScrubDisposition::RemovePredecessor)
				{
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				// The replacement's final parent fsync covers both cleanup unlinks.
			}
			Ok(())
		})();
		// SAFETY: this function owns `fd` and closes it exactly once after the
		// operation.
		unsafe { libc::close(fd) };
		result
	}

	pub(super) fn exact_unlink(
		path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		unlink_with_scrub(path, identity, ScrubDisposition::Retain)
	}

	pub(super) fn unlink_append_lock(
		path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		if identity.directory
			|| identity.detach_only
			|| identity.allow_hard_link
			|| identity.nlink != Some(1)
		{
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		unlink_with_scrub(path, identity, ScrubDisposition::ReclaimLock)
	}

	fn unlink_with_scrub(
		path: &Path,
		identity: &ExactFileIdentity,
		disposition: ScrubDisposition,
	) -> NativeExactUnlinkResult {
		let walk_path = descriptor_walk_path(path);
		let base = if walk_path.is_absolute() {
			b"/\0"
		} else {
			b".\0"
		};
		// SAFETY: the live descriptor, where used, and NUL-terminated path remain
		// valid.
		let mut parent_fd = unsafe {
			libc::open(base.as_ptr().cast(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC)
		};
		if parent_fd < 0 {
			return NativeExactUnlinkResult::failure(security_code(&std::io::Error::last_os_error()));
		}
		let mut segments = Vec::new();
		for component in walk_path.components() {
			match component {
				Component::Normal(segment) => segments.push(segment.as_bytes().to_vec()),
				Component::RootDir | Component::CurDir => {},
				Component::ParentDir | Component::Prefix(_) => {
					// SAFETY: this branch owns the live descriptor and closes it exactly once.
					unsafe { libc::close(parent_fd) };
					return NativeExactUnlinkResult::failure("io_error");
				},
			}
		}
		let Some((name_bytes, ancestors)) = segments.split_last() else {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure("io_error");
		};
		for segment_bytes in ancestors {
			let Ok(segment) = CString::new(segment_bytes.as_slice()) else {
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent_fd) };
				return NativeExactUnlinkResult::failure("io_error");
			};
			// SAFETY: zero is a valid initialized representation for this output struct.
			let mut named: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: the descriptor and CString are live; the initialized output struct is
			// writable.
			if unsafe {
				libc::fstatat(parent_fd, segment.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
			} != 0
			{
				let error = std::io::Error::last_os_error();
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent_fd) };
				return NativeExactUnlinkResult::failure(security_code(&error));
			}
			if named.st_mode & libc::S_IFMT == libc::S_IFLNK {
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent_fd) };
				return NativeExactUnlinkResult::failure("reparse_point");
			}
			// SAFETY: the live descriptor, where used, and NUL-terminated path remain
			// valid.
			let next_fd = unsafe {
				libc::openat(
					parent_fd,
					segment.as_ptr(),
					libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
				)
			};
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			if next_fd < 0 {
				return NativeExactUnlinkResult::failure(security_code(
					&std::io::Error::last_os_error(),
				));
			}
			parent_fd = next_fd;
		}
		if let Some((expected_dev, expected_ino)) = identity.parent_dev.zip(identity.parent_ino) {
			// SAFETY: zero is valid initialized storage for `fstat` output.
			let mut parent_stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: `parent_fd` is the retained walked parent descriptor.
			if unsafe { libc::fstat(parent_fd, &mut parent_stat) } != 0
				|| parent_stat.st_dev as u64 != expected_dev
				|| parent_stat.st_ino as u64 != expected_ino
			{
				// SAFETY: this branch owns `parent_fd` exactly once.
				unsafe { libc::close(parent_fd) };
				return NativeExactUnlinkResult::failure("parent_mismatch");
			}
		}
		let Ok(name) = CString::new(name_bytes.as_slice()) else {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure("io_error");
		};
		let result = exact_unlink_at_with_scrub(parent_fd, name, path, identity, disposition, None);
		// SAFETY: this function owns the walked parent descriptor exactly once.
		unsafe { libc::close(parent_fd) };
		result
	}

	/// Remove one regular file without invoking the exchange protocol. The
	/// caller supplies a private, single-component quarantine name; the
	/// no-replace rename is the mutation boundary that detaches whichever entry
	/// currently occupies the public pathname. The detached entry is then
	/// revalidated against the captured identity before its private name is
	/// unlinked. A mismatch is restored with another no-replace rename whenever
	/// the public pathname is still vacant.
	pub(super) fn exact_unlink_direct(
		path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		exact_unlink_direct_with_fallback(path, identity, false)
	}

	pub(super) fn exact_unlink_direct_with_fallback(
		path: &Path,
		identity: &ExactFileIdentity,
		direct_unlink_fallback: bool,
	) -> NativeExactUnlinkResult {
		if identity.directory || identity.detach_only {
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		let Some(quarantine_name) = identity.quarantine_name.as_deref() else {
			return NativeExactUnlinkResult::failure("quarantine_destination_required");
		};
		if quarantine_name.is_empty()
			|| quarantine_name == "."
			|| quarantine_name == ".."
			|| quarantine_name.as_bytes().contains(&b'/')
		{
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		let (parent_fd, name) = match open_parent_no_follow(path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		let close_parent = |result: NativeExactUnlinkResult| {
			// SAFETY: this operation owns the walked parent descriptor exactly once.
			unsafe { libc::close(parent_fd) };
			result
		};
		if let Some((expected_dev, expected_ino)) = identity.parent_dev.zip(identity.parent_ino) {
			// SAFETY: zero is valid initialized storage for fstat output.
			let mut parent_stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: parent_fd is the retained walked parent descriptor.
			if unsafe { libc::fstat(parent_fd, &mut parent_stat) } != 0
				|| parent_stat.st_dev as u64 != expected_dev
				|| parent_stat.st_ino as u64 != expected_ino
			{
				return close_parent(NativeExactUnlinkResult::failure("parent_mismatch"));
			}
		}
		let Ok(quarantine) = CString::new(quarantine_name) else {
			return close_parent(NativeExactUnlinkResult::failure("invalid_request"));
		};
		let verified = match exact_regular_match_stat(parent_fd, &name, identity) {
			Ok(Some(stat)) => stat,
			Ok(None) => {
				return close_parent(NativeExactUnlinkResult::failure("identity_mismatch"));
			},
			Err(code) => return close_parent(NativeExactUnlinkResult::failure(code)),
		};
		if let Err(code) =
			rename_checked_no_replace(parent_fd, parent_fd, &name, &quarantine, Some(&verified))
		{
			let hard_link_surplus = identity.allow_hard_link && identity.require_hard_link;
			// On mounts without no-replace rename flags, the fallback re-verifies
			// identity and then unlinks by pathname: this retains an inherent
			// same-UID verify-then-unlink TOCTOU window. The single-link arm is
			// restricted to verified inert remnants (nlink == 1, no hard-link
			// flags, direct_unlink_fallback set only by the managed reaper); live
			// publications, retained deletions, and non-reaper hard-link aliases
			// stay on the rename path. The hard_link_surplus arm is limited to
			// require_hard_link surplus-link cleanup and shares the re-verified
			// pathname window.
			let verified_single_link = direct_unlink_fallback
				&& !identity.allow_hard_link
				&& !identity.require_hard_link
				&& identity.nlink == Some(1);
			if matches!(code, "atomic_unavailable" | "invalid_request")
				&& (hard_link_surplus || verified_single_link)
			{
				match exact_regular_matches(parent_fd, &name, identity) {
					Ok(true) => {
						// SAFETY: parent_fd is live and name is a verified regular
						// hard-link alias component; removing one live alias restores
						// the preserved published link.
						if unsafe { libc::unlinkat(parent_fd, name.as_ptr(), 0) } == 0 {
							return close_parent(NativeExactUnlinkResult::success());
						}
						let error = std::io::Error::last_os_error();
						return close_parent(NativeExactUnlinkResult::failure(security_code(&error)));
					},
					Ok(false) => {
						return close_parent(NativeExactUnlinkResult::failure("identity_mismatch"));
					},
					Err(failure) => {
						return close_parent(NativeExactUnlinkResult::failure(failure));
					},
				}
			}
			return close_parent(NativeExactUnlinkResult::failure(code));
		}
		let detached_path = path
			.parent()
			.unwrap_or_else(|| Path::new("."))
			.join(quarantine_name)
			.to_string_lossy()
			.into_owned();
		let detached_matches =
			matches!(exact_regular_matches(parent_fd, &quarantine, identity), Ok(true));
		if !detached_matches {
			return if rename_no_replace(parent_fd, parent_fd, &quarantine, &name).is_ok() {
				close_parent(NativeExactUnlinkResult::failure("identity_mismatch"))
			} else {
				close_parent(NativeExactUnlinkResult::detached_failure(
					"identity_mismatch",
					detached_path,
				))
			};
		}
		// SAFETY: parent_fd and the private quarantine name remain live; the
		// detached entry was revalidated against the caller's exact identity.
		if unsafe { libc::unlinkat(parent_fd, quarantine.as_ptr(), 0) } == 0 {
			return close_parent(NativeExactUnlinkResult::success());
		}
		let code = security_code(&std::io::Error::last_os_error());
		if rename_no_replace(parent_fd, parent_fd, &quarantine, &name).is_ok() {
			close_parent(NativeExactUnlinkResult::failure(code))
		} else {
			close_parent(NativeExactUnlinkResult::detached_failure("cleanup_pending", detached_path))
		}
	}

	pub(super) fn exact_unlink_open_file(
		path: &Path,
		caller_fd: i32,
		quarantine_name: &str,
	) -> NativeExactUnlinkResult {
		if caller_fd < 0 || validate_retained_backup_name(quarantine_name).is_none() {
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		// SAFETY: zero is valid initialized storage for fstat output; caller_fd is
		// retained by the host FileHandle for the duration of this synchronous call.
		let mut file_stat: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: caller_fd remains live through this synchronous call and file_stat is
		// writable.
		if unsafe { libc::fstat(caller_fd, &mut file_stat) } != 0 {
			return NativeExactUnlinkResult::failure(security_code(&std::io::Error::last_os_error()));
		}
		if file_stat.st_mode & libc::S_IFMT != libc::S_IFREG
			|| file_stat.st_size != 0
			|| file_stat.st_nlink != 1
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		let (parent_fd, _) = match open_parent_no_follow(path) {
			Ok(parent) => parent,
			Err(result) => return *result,
		};
		// SAFETY: zero is valid initialized storage for fstat output.
		let mut parent_stat: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: parent_fd is live and parent_stat is writable initialized output.
		let parent_stat_result = unsafe { libc::fstat(parent_fd, &mut parent_stat) };
		// SAFETY: open_parent_no_follow returned ownership of this descriptor.
		unsafe { libc::close(parent_fd) };
		if parent_stat_result != 0 {
			return NativeExactUnlinkResult::failure(security_code(&std::io::Error::last_os_error()));
		}
		let Ok(mtime_ns) = i64::try_from(stat_mtime_ns(&file_stat)) else {
			return NativeExactUnlinkResult::failure("identity_unavailable");
		};
		let identity = ExactFileIdentity {
			dev: file_stat.st_dev as u64,
			ino: file_stat.st_ino as u64,
			nlink: Some(file_stat.st_nlink as u64),
			parent_dev: Some(parent_stat.st_dev as u64),
			parent_ino: Some(parent_stat.st_ino as u64),
			size: 0,
			mtime_ns,
			ctime_ns: None,
			directory: false,
			detach_only: false,
			quarantine_name: Some(quarantine_name.to_owned()),
			sha256: Some(sha256(&[])),
			allow_hard_link: false,
			require_hard_link: false,
		};
		exact_unlink_direct(path, &identity)
	}

	fn retained_detached_regular_match_stat(
		parent_fd: libc::c_int,
		name: &CString,
		identity: &ExactFileIdentity,
	) -> Result<Option<libc::stat>, &'static str> {
		// SAFETY: `parent_fd` and `name` are live; flags request an exact no-follow
		// regular-file descriptor.
		let fd = unsafe {
			libc::openat(
				parent_fd,
				name.as_ptr(),
				libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
			)
		};
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		// SAFETY: this function exclusively owns the freshly opened descriptor.
		let file = unsafe { File::from_raw_fd(fd) };
		(|| -> Result<Option<libc::stat>, &'static str> {
			// SAFETY: zero is a valid initialized representation for fstat output.
			let mut opened: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: fd is live and opened is writable.
			if unsafe { libc::fstat(fd, &mut opened) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			if opened.st_mode & libc::S_IFMT != libc::S_IFREG
				|| opened.st_dev as u64 != identity.dev
				|| opened.st_ino as u64 != identity.ino
				|| opened.st_nlink != 1
				|| opened.st_size as u64 != identity.size
				|| stat_mtime_ns(&opened) != i128::from(identity.mtime_ns)
			{
				return Ok(None);
			}
			let digest = digest_exact_file(&file, identity.size)?;
			if identity.sha256.as_ref() != Some(&digest) {
				return Ok(None);
			}
			// Re-fstat after hashing so metadata changes during the digest cannot pass.
			// SAFETY: zero is a valid initialized representation for fstat output.
			let mut after: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: fd is live and after is writable.
			if unsafe { libc::fstat(fd, &mut after) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			// Linearize the pathname observation after hashing: the detached name must
			// still resolve no-follow to this exact single-link inode generation.
			// SAFETY: zero is a valid initialized representation for fstatat output.
			let mut named: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: parent_fd and name are live; named is writable initialized output.
			if unsafe {
				libc::fstatat(parent_fd, name.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
			} != 0
			{
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			if !read_stat_unchanged(&opened, &after) || !read_stat_unchanged(&after, &named) {
				return Ok(None);
			}
			Ok(Some(after))
		})()
	}

	fn sync_scrubbed_retained_fd(
		fd: libc::c_int,
		parent_fd: libc::c_int,
		name: &CString,
		identity: &ExactFileIdentity,
	) -> Result<(), &'static str> {
		let verify = || -> Result<(), &'static str> {
			// SAFETY: zero is valid initialized storage for fstat output.
			let mut stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: fd is live and stat is writable initialized output.
			if unsafe { libc::fstat(fd, &mut stat) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			if stat.st_mode & libc::S_IFMT != libc::S_IFREG
				|| stat.st_dev as u64 != identity.dev
				|| stat.st_ino as u64 != identity.ino
				|| stat.st_nlink != 1
				|| stat.st_size != 0
			{
				return Err("identity_mismatch");
			}
			// SAFETY: zero is valid initialized storage for fstatat output.
			let mut named: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: parent_fd and name are live; named is writable initialized output.
			if unsafe {
				libc::fstatat(parent_fd, name.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
			} != 0
			{
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			if named.st_mode & libc::S_IFMT != libc::S_IFREG
				|| named.st_dev as u64 != identity.dev
				|| named.st_ino as u64 != identity.ino
				|| named.st_nlink != 1
				|| named.st_size != 0
			{
				return Err("identity_mismatch");
			}
			Ok(())
		};
		verify()?;
		// SAFETY: fd and parent_fd are live retained descriptors.
		if unsafe { libc::fsync(fd) } != 0 || unsafe { libc::fsync(parent_fd) } != 0 {
			return Err("durability_failed");
		}
		verify()
	}

	fn scrub_retained_regular_file_openat(
		parent_fd: libc::c_int,
		name: &CString,
		identity: &ExactFileIdentity,
		resumed: bool,
		verified_detached: Option<&libc::stat>,
	) -> Result<(), &'static str> {
		// SAFETY: parent_fd and name are live; flags request an exact no-follow
		// regular-file descriptor.
		let fd = unsafe {
			libc::openat(
				parent_fd,
				name.as_ptr(),
				libc::O_RDWR | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
			)
		};
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		let result = (|| -> Result<(), &'static str> {
			// SAFETY: zero is a valid initialized representation for fstat output.
			let mut initial: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: fd is live and initial is writable initialized output.
			if unsafe { libc::fstat(fd, &mut initial) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			if initial.st_mode & libc::S_IFMT != libc::S_IFREG
				|| initial.st_dev as u64 != identity.dev
				|| initial.st_ino as u64 != identity.ino
				|| initial.st_nlink != 1
				|| initial.st_size as u64 != identity.size
				|| stat_mtime_ns(&initial) != i128::from(identity.mtime_ns)
				|| (resumed
					&& identity
						.ctime_ns
						.is_none_or(|ns| stat_ctime_ns(&initial) != i128::from(ns)))
				|| verified_detached.is_some_and(|verified| !read_stat_unchanged(verified, &initial))
			{
				return Err("identity_mismatch");
			}
			if identity.size == 0 && identity.sha256.as_ref() != Some(&sha256(&[])) {
				return Err("identity_mismatch");
			}
			let validate = || -> Result<libc::stat, &'static str> {
				// SAFETY: zero is a valid initialized representation for fstat output.
				let mut stat: libc::stat = unsafe { std::mem::zeroed() };
				// SAFETY: fd is live and stat is writable initialized output.
				if unsafe { libc::fstat(fd, &mut stat) } != 0 {
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				if stat.st_mode & libc::S_IFMT != libc::S_IFREG
					|| stat.st_dev as u64 != identity.dev
					|| stat.st_ino as u64 != identity.ino
					|| stat.st_nlink != 1
					|| stat.st_size as u64 != identity.size
					|| stat_mtime_ns(&stat) != i128::from(identity.mtime_ns)
					|| (resumed
						&& identity
							.ctime_ns
							.is_none_or(|ns| stat_ctime_ns(&stat) != i128::from(ns)))
					|| verified_detached.is_some_and(|verified| !read_stat_unchanged(verified, &stat))
				{
					return Err("identity_mismatch");
				}
				// SAFETY: fd is live and seeking only resets its shared read offset.
				if unsafe { libc::lseek(fd, 0, libc::SEEK_SET) } < 0 {
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				// SAFETY: fd is live; the duplicated descriptor is checked below.
				let duplicated = unsafe { libc::dup(fd) };
				if duplicated < 0 {
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				// SAFETY: duplicated is a unique checked descriptor transferred to File
				// exactly once.
				let file = unsafe { File::from_raw_fd(duplicated) };
				if digest_exact_file(&file, identity.size).ok().as_ref() != identity.sha256.as_ref() {
					return Err("identity_mismatch");
				}
				// Re-fstat after hashing so metadata changes during the digest cannot pass.
				// SAFETY: zero is a valid initialized representation for fstat output.
				let mut after: libc::stat = unsafe { std::mem::zeroed() };
				// SAFETY: fd is live and after is writable initialized output.
				if unsafe { libc::fstat(fd, &mut after) } != 0 {
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				if !read_stat_unchanged(&stat, &after) {
					return Err("identity_mismatch");
				}
				// SAFETY: zero is a valid initialized representation for fstatat output.
				let mut named: libc::stat = unsafe { std::mem::zeroed() };
				// SAFETY: parent_fd and name are live; named is writable initialized output.
				if unsafe {
					libc::fstatat(parent_fd, name.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
				} != 0
				{
					return Err(security_code(&std::io::Error::last_os_error()));
				}
				if !read_stat_unchanged(&after, &named) {
					return Err("identity_mismatch");
				}
				Ok(after)
			};
			validate()?;
			// Persist the quarantine rename before truncating so a crash cannot leave
			// a zero-byte original without a durable detached name needed to resume.
			// SAFETY: parent_fd is the live retained parent descriptor.
			if unsafe { libc::fsync(parent_fd) } != 0 {
				return Err("durability_failed");
			}
			validate()?;
			verify_in_place_truncation_non_nfs(fd)?;
			// SAFETY: fd is the live, twice-revalidated, single-link payload
			// descriptor.
			if unsafe { libc::ftruncate(fd, 0) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			sync_scrubbed_retained_fd(fd, parent_fd, name, identity)
		})();
		// SAFETY: this function owns fd and closes it exactly once.
		unsafe { libc::close(fd) };
		result
	}

	pub(super) fn exact_unlink_retained(
		path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		if let Some(code) = retained_file_identity_error(identity) {
			return NativeExactUnlinkResult::failure(code);
		}
		let Some(quarantine_name) = identity.quarantine_name.as_deref() else {
			return NativeExactUnlinkResult::failure("quarantine_destination_required");
		};
		let (parent_fd, name) = match open_parent_no_follow(path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		let close_parent = |result: NativeExactUnlinkResult| {
			// SAFETY: this operation owns the walked parent descriptor exactly once.
			unsafe { libc::close(parent_fd) };
			result
		};
		let Some((expected_dev, expected_ino)) = identity.parent_dev.zip(identity.parent_ino) else {
			return close_parent(NativeExactUnlinkResult::failure("parent_mismatch"));
		};
		// SAFETY: zero is valid initialized storage for fstat output.
		let mut parent_stat: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: parent_fd is the retained walked parent descriptor.
		if unsafe { libc::fstat(parent_fd, &mut parent_stat) } != 0
			|| parent_stat.st_dev as u64 != expected_dev
			|| parent_stat.st_ino as u64 != expected_ino
		{
			return close_parent(NativeExactUnlinkResult::failure("parent_mismatch"));
		}
		let Ok(quarantine) = CString::new(quarantine_name) else {
			return close_parent(NativeExactUnlinkResult::failure("invalid_request"));
		};
		let detached_path = path
			.parent()
			.unwrap_or_else(|| Path::new("."))
			.join(quarantine_name)
			.to_string_lossy()
			.into_owned();
		if name.as_bytes() == quarantine_name.as_bytes() {
			return match scrub_retained_regular_file_openat(parent_fd, &name, identity, true, None) {
				Ok(()) => {
					close_parent(NativeExactUnlinkResult::retained_durable_success(detached_path))
				},
				Err("identity_mismatch") => {
					close_parent(NativeExactUnlinkResult::retained_unknown_failure(
						"identity_mismatch",
						detached_path,
					))
				},
				Err(code) => {
					close_parent(NativeExactUnlinkResult::detached_failure(code, detached_path))
				},
			};
		}
		let verified = match exact_regular_match_stat(parent_fd, &name, identity) {
			Ok(Some(stat)) => stat,
			Ok(None) => {
				return close_parent(NativeExactUnlinkResult::failure("identity_mismatch"));
			},
			Err(code) => return close_parent(NativeExactUnlinkResult::failure(code)),
		};
		if let Err(code) =
			rename_checked_no_replace(parent_fd, parent_fd, &name, &quarantine, Some(&verified))
		{
			return close_parent(NativeExactUnlinkResult::failure(code));
		}
		let detached_stat =
			match retained_detached_regular_match_stat(parent_fd, &quarantine, identity) {
				Ok(Some(stat)) => stat,
				Ok(None) => {
					return close_parent(NativeExactUnlinkResult::retained_unknown_failure(
						"identity_mismatch",
						detached_path,
					));
				},
				Err(code) => {
					return close_parent(NativeExactUnlinkResult::retained_unknown_failure(
						code,
						detached_path,
					));
				},
			};
		match scrub_retained_regular_file_openat(
			parent_fd,
			&quarantine,
			identity,
			false,
			Some(&detached_stat),
		) {
			Ok(()) => close_parent(NativeExactUnlinkResult::retained_durable_success(detached_path)),
			Err(code) => {
				// An interrupted parent sync leaves the unchanged payload resumable.
				// Never advertise the name as detached without rechecking its generation.
				if matches!(retained_detached_regular_match_stat(parent_fd, &quarantine, identity),
					Ok(Some(current)) if read_stat_unchanged(&detached_stat, &current))
				{
					return close_parent(NativeExactUnlinkResult::detached_failure(code, detached_path));
				}
				close_parent(NativeExactUnlinkResult::retained_unknown_failure(code, detached_path))
			},
		}
	}

	fn exact_unlink_at(
		parent_fd: libc::c_int,
		name: CString,
		path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		exact_unlink_at_with_scrub(parent_fd, name, path, identity, ScrubDisposition::Retain, None)
	}

	fn exact_unlink_at_with_scrub(
		parent_fd: libc::c_int,
		name: CString,
		path: &Path,
		identity: &ExactFileIdentity,
		disposition: ScrubDisposition,
		replacement: Option<(&File, &mut Option<i64>)>,
	) -> NativeExactUnlinkResult {
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut named: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor and CString are live; the initialized output struct is
		// writable.
		if unsafe { libc::fstatat(parent_fd, name.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW) }
			!= 0
		{
			let error = std::io::Error::last_os_error();
			return NativeExactUnlinkResult::failure(security_code(&error));
		}
		if named.st_mode & libc::S_IFMT == libc::S_IFLNK {
			return NativeExactUnlinkResult::failure("reparse_point");
		}
		let expected_kind = if identity.directory {
			libc::S_IFDIR
		} else {
			libc::S_IFREG
		};
		if named.st_mode & libc::S_IFMT != expected_kind {
			return NativeExactUnlinkResult::failure(if identity.directory {
				"not_directory"
			} else {
				"not_regular_file"
			});
		}
		if named.st_dev as u64 != identity.dev
			|| named.st_ino as u64 != identity.ino
			|| named.st_size as u64 != identity.size
			|| stat_mtime_ns(&named) != i128::from(identity.mtime_ns)
			// The exchange itself can advance ctime, so compare the named generation here.
			|| identity.ctime_ns.is_some_and(|ns| stat_ctime_ns(&named) != i128::from(ns))
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if !identity.directory
			&& !identity.allow_hard_link
			&& (named.st_nlink != 1 || identity.nlink.is_some_and(|nlink| nlink != 1))
		{
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		if !identity.directory
			&& identity.require_hard_link
			&& (named.st_nlink < 2 || identity.nlink.is_some_and(|nlink| nlink < 2))
		{
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		if !identity.directory
			&& digest_openat(parent_fd, &name, identity.size).ok().as_ref() != identity.sha256.as_ref()
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}

		let Some(quarantine_name) = identity.quarantine_name.as_deref() else {
			return NativeExactUnlinkResult::failure("quarantine_destination_required");
		};
		let Ok(quarantine) = CString::new(quarantine_name) else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let placeholder =
			match create_exchange_placeholder(parent_fd, &quarantine, identity.directory) {
				Ok(placeholder) => placeholder,
				Err(code) => {
					return NativeExactUnlinkResult::failure(code);
				},
			};
		// Exchange keeps the canonical pathname occupied by an empty directory while
		// the detached object is verified. A regular-file rename cannot replace that
		// directory, so a rename-published successor cannot be deleted by cleanup.
		#[cfg(test)]
		pause_before_exchange_for_test();
		// Hashing and tree inspection can be lengthy. Recheck the authorized
		// generation immediately before exchange; the exchange itself advances ctime,
		// so compare the still-named source before the rename, not after it.
		let changed = identity.ctime_ns.is_some_and(|ns| {
			published_source_stat(parent_fd, &name, &named).is_none_or(|stat| {
				stat.st_nlink != named.st_nlink || stat_ctime_ns(&stat) != i128::from(ns)
			})
		});
		let exchange = if changed {
			Err("identity_mismatch")
		} else {
			rename_exchange(parent_fd, parent_fd, &name, &quarantine)
		};
		if let Err(code) = exchange {
			let cleanup = remove_exchange_placeholder(parent_fd, &quarantine, placeholder);
			return match cleanup {
				ExchangePlaceholderRemoval::Removed => NativeExactUnlinkResult::failure(code),
				ExchangePlaceholderRemoval::RetainedMismatch(retained_name) => {
					NativeExactUnlinkResult::retained_unknown_failure(
						"cleanup_failed",
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(retained_name.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
				ExchangePlaceholderRemoval::RetainedFailure(retained_name, _) => {
					NativeExactUnlinkResult::retained_placeholder_failure(
						"cleanup_failed",
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(retained_name.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
				ExchangePlaceholderRemoval::Failed => {
					NativeExactUnlinkResult::retained_unknown_failure(
						"cleanup_failed",
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(quarantine.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
			};
		}
		#[cfg(test)]
		pause_after_exchange_for_test();
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut detached: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor and CString are live; the initialized output struct is
		// writable.
		let matches = unsafe {
			libc::fstatat(parent_fd, quarantine.as_ptr(), &mut detached, libc::AT_SYMLINK_NOFOLLOW)
		} == 0 && detached.st_mode & libc::S_IFMT == expected_kind
			&& detached.st_dev as u64 == identity.dev
			&& detached.st_ino as u64 == identity.ino
			&& detached.st_size as u64 == identity.size
			&& stat_mtime_ns(&detached) == i128::from(identity.mtime_ns);
		let digest_matches = identity.directory
			|| digest_openat(parent_fd, &quarantine, identity.size)
				.ok()
				.as_ref()
				== identity.sha256.as_ref();
		let detached_path = path
			.parent()
			.unwrap_or_else(|| Path::new("."))
			.join(quarantine.to_string_lossy().as_ref())
			.to_string_lossy()
			.into_owned();
		if !matches || !digest_matches {
			// Do not exchange an untrusted detached object over the canonical name.
			// Detach the canonical entry first; this preserves a successor at its
			// canonical path or reports its retained recovery path while the stale
			// object remains available at its quarantine path.
			let result = match remove_exchange_placeholder(parent_fd, &name, placeholder) {
				ExchangePlaceholderRemoval::Removed => {
					NativeExactUnlinkResult::detached_failure("identity_mismatch", detached_path)
				},
				ExchangePlaceholderRemoval::Failed => {
					NativeExactUnlinkResult::detached_failure_with_unknown(
						"identity_mismatch",
						detached_path,
						path.to_string_lossy().into_owned(),
					)
				},
				ExchangePlaceholderRemoval::RetainedMismatch(retained_name) => {
					NativeExactUnlinkResult::detached_failure_with_unknown(
						"identity_mismatch",
						detached_path,
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(retained_name.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
				ExchangePlaceholderRemoval::RetainedFailure(retained_name, code) => {
					NativeExactUnlinkResult::detached_failure_with_placeholder(
						code,
						detached_path,
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(retained_name.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
			};
			return result;
		}
		if identity.directory || identity.detach_only {
			let result = match remove_exchange_placeholder(parent_fd, &name, placeholder) {
				ExchangePlaceholderRemoval::Removed => NativeExactUnlinkResult::detached(detached_path),
				ExchangePlaceholderRemoval::Failed => {
					NativeExactUnlinkResult::detached_failure_with_unknown(
						"identity_mismatch",
						detached_path,
						path.to_string_lossy().into_owned(),
					)
				},
				ExchangePlaceholderRemoval::RetainedMismatch(retained_name) => {
					NativeExactUnlinkResult::detached_failure_with_unknown(
						"identity_mismatch",
						detached_path,
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(retained_name.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
				ExchangePlaceholderRemoval::RetainedFailure(retained_name, code) => {
					NativeExactUnlinkResult::detached_failure_with_placeholder(
						code,
						detached_path,
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(retained_name.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
			};
			return result;
		}
		if identity.allow_hard_link {
			if !matches!(exact_regular_matches(parent_fd, &quarantine, identity), Ok(true)) {
				return NativeExactUnlinkResult::detached_failure("identity_mismatch", detached_path);
			}
			// SAFETY: parent_fd and the private quarantine name remain live and
			// identity-verified.
			let unlinked = unsafe { libc::unlinkat(parent_fd, quarantine.as_ptr(), 0) } == 0;
			// Removing the source alias is the last authorized generation change.
			// Pin it before parent sync or any placeholder/predecessor cleanup.
			if unlinked && let Some((source, ctime)) = replacement {
				*ctime = fstat(source.as_raw_fd())
					.ok()
					.filter(|stat| stat.st_nlink == 1)
					.and_then(|stat| i64::try_from(stat_ctime_ns(&stat)).ok());
			}
			// SAFETY: parent_fd remains live and binds the mutated quarantine namespace.
			let synced = unsafe { libc::fsync(parent_fd) } == 0;
			if !unlinked || !synced {
				return NativeExactUnlinkResult::detached_failure_with_durable_payload_and_placeholder(
					"cleanup_pending",
					detached_path,
					path.to_string_lossy().into_owned(),
				);
			}
			return match remove_exchange_placeholder(parent_fd, &name, placeholder) {
				ExchangePlaceholderRemoval::Removed => NativeExactUnlinkResult::success(),
				ExchangePlaceholderRemoval::RetainedFailure(retained_name, code) => {
					NativeExactUnlinkResult::detached_failure_with_durable_payload_and_placeholder(
						code,
						detached_path,
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(retained_name.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
				ExchangePlaceholderRemoval::RetainedMismatch(retained_name) => {
					NativeExactUnlinkResult::detached_failure_with_durable_payload_and_unknown(
						"cleanup_pending",
						detached_path,
						path
							.parent()
							.unwrap_or_else(|| Path::new("."))
							.join(retained_name.to_string_lossy().as_ref())
							.to_string_lossy()
							.into_owned(),
					)
				},
				ExchangePlaceholderRemoval::Failed => {
					NativeExactUnlinkResult::failure("cleanup_pending")
				},
			};
		}
		// POSIX cannot descriptor-unlink, but it can descriptor-scrub the exact
		// detached regular file. Durable zero-length retained entries are then
		// reconciled as internal placeholders without preserving transcript bytes.
		if let Err(code) = scrub_regular_file_openat(parent_fd, &quarantine, identity, disposition) {
			// Fail closed without mutating the mutable quarantine pathname by name: a
			// concurrent same-parent mutator can replace that leaf between any check and
			// exchange/unlink. Report the retained detached artifact instead, while
			// reconciling only this call's verified empty exchange placeholder so a
			// later lock acquisition is not stranded behind an unattributable empty file.
			let retained_path = |retained: &CString| {
				path
					.parent()
					.unwrap_or_else(|| Path::new("."))
					.join(retained.to_string_lossy().as_ref())
					.to_string_lossy()
					.into_owned()
			};
			return match reconcile_scrub_refusal_placeholder(parent_fd, &name, placeholder) {
				ScrubPlaceholderReconciliation::Cleared => {
					NativeExactUnlinkResult::detached_failure(code, detached_path)
				},
				ScrubPlaceholderReconciliation::RetainedPlaceholder(retained_name) => {
					NativeExactUnlinkResult::detached_failure_with_placeholder(
						code,
						detached_path,
						retained_path(&retained_name),
					)
				},
				ScrubPlaceholderReconciliation::RetainedUnknown(retained_name) => {
					NativeExactUnlinkResult::detached_failure_with_unknown(
						code,
						detached_path,
						retained_path(&retained_name),
					)
				},
			};
		}
		match remove_exchange_placeholder(parent_fd, &name, placeholder) {
			ExchangePlaceholderRemoval::Removed => NativeExactUnlinkResult::success(),
			ExchangePlaceholderRemoval::RetainedFailure(retained_name, code) => {
				NativeExactUnlinkResult::detached_failure_with_durable_payload_and_placeholder(
					code,
					detached_path,
					path
						.parent()
						.unwrap_or_else(|| Path::new("."))
						.join(retained_name.to_string_lossy().as_ref())
						.to_string_lossy()
						.into_owned(),
				)
			},
			ExchangePlaceholderRemoval::RetainedMismatch(retained_name) => {
				NativeExactUnlinkResult::detached_failure_with_durable_payload_and_unknown(
					"cleanup_pending",
					detached_path,
					path
						.parent()
						.unwrap_or_else(|| Path::new("."))
						.join(retained_name.to_string_lossy().as_ref())
						.to_string_lossy()
						.into_owned(),
				)
			},
			ExchangePlaceholderRemoval::Failed => {
				NativeExactUnlinkResult::detached_failure_with_durable_payload_and_unknown(
					"cleanup_pending",
					detached_path,
					path.to_string_lossy().into_owned(),
				)
			},
		}
	}

	/// Flags for opening an intermediate ancestor directory during path
	/// traversal. Traversal only needs search (execute) permission; read
	/// permission is needed only when enumerating entries. A search-only
	/// descriptor lets a writable project under a searchable but unreadable
	/// ancestor (for example a macOS privacy-restricted directory or a mode
	/// 0100 parent) still acquire and release file locks. The returned final
	/// parent stays read-open because callers fsync it.
	#[cfg(any(target_os = "macos", target_os = "ios"))]
	const fn directory_search_open_flags() -> libc::c_int {
		libc::O_SEARCH | libc::O_CLOEXEC
	}

	#[cfg(any(target_os = "linux", target_os = "android"))]
	const fn directory_search_open_flags() -> libc::c_int {
		libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC
	}

	#[cfg(not(any(
		target_os = "macos",
		target_os = "ios",
		target_os = "linux",
		target_os = "android"
	)))]
	const fn directory_search_open_flags() -> libc::c_int {
		libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC
	}

	fn open_parent_no_follow(
		path: &Path,
	) -> Result<(libc::c_int, CString), Box<NativeExactUnlinkResult>> {
		let walk_path = descriptor_walk_path(path);
		let mut segments = Vec::new();
		for component in walk_path.components() {
			match component {
				Component::Normal(segment) => segments.push(segment.as_bytes().to_vec()),
				Component::RootDir | Component::CurDir => {},
				Component::ParentDir | Component::Prefix(_) => {
					return Err(Box::new(NativeExactUnlinkResult::failure("io_error")));
				},
			}
		}
		let Some((name_bytes, ancestors)) = segments.split_last() else {
			return Err(Box::new(NativeExactUnlinkResult::failure("io_error")));
		};
		let base = if walk_path.is_absolute() {
			b"/\0"
		} else {
			b".\0"
		};
		let base_flags = if ancestors.is_empty() {
			libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC
		} else {
			directory_search_open_flags()
		};
		// SAFETY: the live descriptor, where used, and NUL-terminated path remain
		// valid.
		let mut parent_fd = unsafe { libc::open(base.as_ptr().cast(), base_flags) };
		if parent_fd < 0 {
			return Err(Box::new(NativeExactUnlinkResult::failure(security_code(
				&std::io::Error::last_os_error(),
			))));
		}
		for (index, segment_bytes) in ancestors.iter().enumerate() {
			let Ok(segment) = CString::new(segment_bytes.as_slice()) else {
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent_fd) };
				return Err(Box::new(NativeExactUnlinkResult::failure("io_error")));
			};
			// Each ancestor is opened no-follow; the kernel enforces the directory and
			// symlink predicates without a redundant successful-path metadata probe. Only
			// the final parent needs a read-open descriptor because callers fsync it;
			// intermediate ancestors are only used for traversal.
			let open_flags = if index + 1 == ancestors.len() {
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW
			} else {
				directory_search_open_flags() | libc::O_NOFOLLOW
			};
			// SAFETY: the parent descriptor and NUL-terminated component remain live.
			let next_fd = unsafe { libc::openat(parent_fd, segment.as_ptr(), open_flags) };
			if next_fd < 0 {
				// Capture the failed open before a diagnostic syscall or close changes errno.
				let error = std::io::Error::last_os_error();
				let mut code = security_code(&error);
				if error.raw_os_error() == Some(libc::ENOTDIR) {
					// Darwin can report ENOTDIR for O_DIRECTORY | O_NOFOLLOW on a symlink.
					// This probe classifies failure only: it never retries or grants authority.
					// SAFETY: zero is valid initialized storage for this output struct.
					let mut named: libc::stat = unsafe { std::mem::zeroed() };
					// SAFETY: the parent descriptor, component, and writable output remain live.
					if unsafe {
						libc::fstatat(parent_fd, segment.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
					} == 0 && named.st_mode & libc::S_IFMT == libc::S_IFLNK
					{
						code = "reparse_point";
					}
				}
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent_fd) };
				return Err(Box::new(NativeExactUnlinkResult::failure(code)));
			}
			// SAFETY: the successful open owns next_fd; release its predecessor exactly
			// once.
			unsafe { libc::close(parent_fd) };
			parent_fd = next_fd;
		}
		let Ok(name) = CString::new(name_bytes.as_slice()) else {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return Err(Box::new(NativeExactUnlinkResult::failure("io_error")));
		};
		Ok((parent_fd, name))
	}

	pub(super) fn create_pinned_lock_file(
		path: &Path,
		parent_dev: u64,
		parent_ino: u64,
		data: &[u8],
	) -> Result<String, String> {
		create_pinned_lock_file_with(path, parent_dev, parent_ino, data, write_pinned_lock_record)
	}

	#[cfg(test)]
	pub(super) fn create_pinned_lock_file_with_record_writer(
		path: &Path,
		parent_dev: u64,
		parent_ino: u64,
		data: &[u8],
		write_record: impl FnOnce(&mut File, &[u8]) -> std::io::Result<()>,
	) -> Result<String, String> {
		create_pinned_lock_file_with(path, parent_dev, parent_ino, data, write_record)
	}

	#[allow(clippy::unnecessary_cast, reason = "libc stat field widths differ between Unix targets")]
	fn create_pinned_lock_file_with(
		path: &Path,
		parent_dev: u64,
		parent_ino: u64,
		data: &[u8],
		write_record: impl FnOnce(&mut File, &[u8]) -> std::io::Result<()>,
	) -> Result<String, String> {
		let _ = super::pinned_lock_leaf_name(path)?;
		super::validate_pinned_lock_data(data)?;
		let (parent_fd, name) = match open_parent_no_follow(path) {
			Ok(value) => value,
			Err(result) => return Err(result.code.unwrap_or_else(|| "io_error".to_owned())),
		};
		let result = (|| -> Result<String, String> {
			// SAFETY: zeroed libc::stat is valid writable output storage for fstat.
			let mut parent: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: parent_fd is the live no-follow parent descriptor and parent is
			// writable stat output storage.
			if unsafe { libc::fstat(parent_fd, &mut parent) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()).to_owned());
			}
			if parent.st_dev as u64 != parent_dev || parent.st_ino as u64 != parent_ino {
				return Err("identity_mismatch".to_owned());
			}
			if parent.st_mode & libc::S_IFMT != libc::S_IFDIR {
				return Err("not_directory".to_owned());
			}
			// Preserve the existing-entry fast path without touching the directory;
			// publication still rechecks atomically in case a contender wins later.
			// SAFETY: zeroed libc::stat is valid writable output storage for fstatat.
			let mut existing: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: parent_fd is live, name is NUL-terminated, and existing is
			// writable stat output storage; AT_SYMLINK_NOFOLLOW never follows an entry.
			if unsafe {
				libc::fstatat(parent_fd, name.as_ptr(), &mut existing, libc::AT_SYMLINK_NOFOLLOW)
			} == 0
			{
				return Ok("exists".to_owned());
			}
			let existing_error = std::io::Error::last_os_error();
			if existing_error.raw_os_error() != Some(libc::ENOENT) {
				return Err(security_code(&existing_error).to_owned());
			}
			let (staging, mut file, created) = create_pinned_lock_staging(parent_fd)?;
			let identity = (created.st_dev as u64, created.st_ino as u64);
			let cleanup_staging =
				|| unlink_pinned_lock_staging(parent_fd, &staging, identity.0, identity.1);
			if created.st_mode & libc::S_IFMT != libc::S_IFREG {
				drop(file);
				cleanup_staging();
				return Err("not_regular_file".to_owned());
			}
			// The private staging entry is the only object this call may write. It
			// receives the owner-only mode and the complete synced record before any
			// publication can expose the `.lock` name.
			// SAFETY: file holds the live creation descriptor and 0600 is a valid mode.
			if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } != 0 {
				let code = security_code(&std::io::Error::last_os_error()).to_owned();
				drop(file);
				cleanup_staging();
				return Err(code);
			}
			if let Err(error) = write_record(&mut file, data) {
				let code = security_code(&error).to_owned();
				drop(file);
				cleanup_staging();
				return Err(code);
			}
			if !pinned_lock_entry_matches(parent_fd, &staging, identity.0, identity.1) {
				drop(file);
				cleanup_staging();
				return Err("identity_mismatch".to_owned());
			}
			let published = publish_pinned_lock_staging(parent_fd, &staging, &name);
			// Release the staging descriptor before any unlink so NFS cannot
			// silly-rename the still-open staging name into an extra alias.
			drop(file);
			match published {
				Ok(true) => {
					if !pinned_lock_entry_matches(parent_fd, &name, identity.0, identity.1) {
						cleanup_staging();
						return Err("identity_mismatch".to_owned());
					}
					let cleaned = if take_injected_pinned_lock_post_publication_cleanup_failure() {
						false
					} else {
						cleanup_staging()
					};
					if !cleaned {
						if unlink_pinned_lock_staging(parent_fd, &name, identity.0, identity.1) {
							cleanup_staging();
						}
						return Err("io_error".to_owned());
					}
					Ok(format!("{}:{}", identity.0, identity.1))
				},
				Ok(false) => {
					cleanup_staging();
					Ok("exists".to_owned())
				},
				Err(code) => {
					cleanup_staging();
					Err(code)
				},
			}
		})();
		// SAFETY: parent_fd is the live no-follow parent descriptor owned by this call
		// and is closed exactly once here.
		unsafe { libc::close(parent_fd) };
		result
	}

	fn write_pinned_lock_record(file: &mut File, data: &[u8]) -> std::io::Result<()> {
		use std::io::Write as _;

		file.write_all(data).and_then(|()| file.sync_all())
	}

	fn pinned_lock_staging_name() -> CString {
		static NEXT_PINNED_LOCK_STAGING: std::sync::atomic::AtomicU64 =
			std::sync::atomic::AtomicU64::new(0);
		let sequence = NEXT_PINNED_LOCK_STAGING.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
		let nanos = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map_or(0, |duration| duration.as_nanos());
		CString::new(format!(
			".gjc-pinned-lock-stage-{:x}-{:x}-{:x}",
			std::process::id(),
			sequence,
			nanos,
		))
		.expect("pinned lock staging name contains no NUL")
	}

	fn create_pinned_lock_staging(
		parent_fd: libc::c_int,
	) -> Result<(CString, File, libc::stat), String> {
		const STAGING_ATTEMPTS: u32 = 16;

		let mut last_collision = None;
		for _ in 0..STAGING_ATTEMPTS {
			let staging = pinned_lock_staging_name();
			// SAFETY: parent_fd is live, staging is NUL-terminated, and the exclusive
			// owner-only flags are valid for a fresh private entry.
			let fd = unsafe {
				libc::openat(
					parent_fd,
					staging.as_ptr(),
					libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
					0o600,
				)
			};
			if fd < 0 {
				let error = std::io::Error::last_os_error();
				if error.raw_os_error() == Some(libc::EEXIST) {
					last_collision = Some(error);
					continue;
				}
				return Err(security_code(&error).to_owned());
			}
			// SAFETY: fd is a freshly created descriptor owned by this call; File closes
			// it exactly once on every return.
			let file = unsafe { File::from_raw_fd(fd) };
			// SAFETY: zeroed libc::stat is valid writable output storage for fstat.
			let mut created: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: file holds the live creation descriptor and created is writable stat
			// output storage.
			if unsafe { libc::fstat(file.as_raw_fd(), &mut created) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()).to_owned());
			}
			return Ok((staging, file, created));
		}
		Err(
			last_collision
				.as_ref()
				.map_or("io_error", security_code)
				.to_owned(),
		)
	}

	/// True only while `name` still resolves to the exact regular inode created
	/// by this call. Never authorize deletion or publication of a replacement.
	#[allow(clippy::unnecessary_cast, reason = "libc stat field widths differ between Unix targets")]
	fn pinned_lock_entry_matches(
		parent_fd: libc::c_int,
		name: &CString,
		dev: u64,
		ino: u64,
	) -> bool {
		// SAFETY: zeroed libc::stat is valid writable output storage for fstatat.
		let mut named: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: parent_fd is live, name is NUL-terminated, and named is writable
		// output storage; AT_SYMLINK_NOFOLLOW refuses a substituted link.
		(unsafe { libc::fstatat(parent_fd, name.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW) })
			== 0 && named.st_dev as u64 == dev
			&& named.st_ino as u64 == ino
			&& named.st_mode & libc::S_IFMT == libc::S_IFREG
	}

	#[allow(clippy::unnecessary_cast, reason = "libc stat field widths differ between Unix targets")]
	fn unlink_pinned_lock_staging(
		parent_fd: libc::c_int,
		staging: &CString,
		dev: u64,
		ino: u64,
	) -> bool {
		// SAFETY: zeroed libc::stat is valid writable output storage for fstatat.
		let mut named: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: parent_fd is live, staging is NUL-terminated, and named is writable
		// output storage; AT_SYMLINK_NOFOLLOW refuses a substituted link.
		if unsafe {
			libc::fstatat(parent_fd, staging.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
		} != 0
		{
			return std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT);
		}
		if named.st_dev as u64 != dev
			|| named.st_ino as u64 != ino
			|| named.st_mode & libc::S_IFMT != libc::S_IFREG
		{
			// Publication may have renamed our entry away or a successor may now
			// occupy the private name. Never unlink an object this call did not create.
			return true;
		}
		// SAFETY: parent_fd is live and staging is a verified private component.
		(unsafe { libc::unlinkat(parent_fd, staging.as_ptr(), 0) }) == 0
	}

	/// Publish the complete owner-only staging inode at `name` without replacing
	/// any existing entry. Rename-flags are used where available; filesystems
	/// that reject them use the `linkat` no-replace stand-in.
	fn publish_pinned_lock_staging(
		parent_fd: libc::c_int,
		staging: &CString,
		name: &CString,
	) -> Result<bool, String> {
		match rename_checked_no_replace(parent_fd, parent_fd, staging, name, None) {
			Ok(()) => Ok(true),
			Err("quarantine_collision") => Ok(false),
			Err("atomic_unavailable" | "invalid_request") => {
				match link_no_replace(parent_fd, staging, parent_fd, name) {
					Ok(()) => Ok(true),
					Err("already_exists") => Ok(false),
					Err("not_found") => Err("not_found".to_owned()),
					Err(_) => Err("io_error".to_owned()),
				}
			},
			Err("not_found") => Err("not_found".to_owned()),
			Err(_) => Err("io_error".to_owned()),
		}
	}

	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "owned descriptors remain live through validation and close exactly once on every \
		          branch"
	)]
	fn open_publication_source(
		parent_fd: libc::c_int,
		name: &CString,
	) -> Result<(libc::c_int, libc::stat), &'static str> {
		let fd = unsafe {
			libc::openat(
				parent_fd,
				name.as_ptr(),
				libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
			)
		};
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		let mut stat: libc::stat = unsafe { std::mem::zeroed() };
		if unsafe { libc::fstat(fd, &mut stat) } != 0 || stat.st_mode & libc::S_IFMT != libc::S_IFREG
		{
			unsafe { libc::close(fd) };
			return Err("identity_mismatch");
		}
		Ok((fd, stat))
	}

	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "the retained parent descriptor and writable stat buffer remain live for the full \
		          probe"
	)]
	fn published_source_stat(
		parent_fd: libc::c_int,
		name: &CString,
		source: &libc::stat,
	) -> Option<libc::stat> {
		let mut current: libc::stat = unsafe { std::mem::zeroed() };
		if unsafe { libc::fstatat(parent_fd, name.as_ptr(), &mut current, libc::AT_SYMLINK_NOFOLLOW) }
			!= 0 || current.st_mode & libc::S_IFMT != source.st_mode & libc::S_IFMT
			|| current.st_dev != source.st_dev
			|| current.st_ino != source.st_ino
			|| current.st_size != source.st_size
			|| stat_mtime_ns(&current) != stat_mtime_ns(source)
		{
			return None;
		}
		Some(current)
	}

	fn publication_identity(stat: &libc::stat) -> super::RecoveryFsIdentity {
		super::RecoveryFsIdentity {
			dev:      stat.st_dev.to_string(),
			ino:      stat.st_ino.to_string(),
			nlink:    stat.st_nlink.to_string(),
			size:     stat.st_size.to_string(),
			mtime_ns: stat_mtime_ns(stat).to_string(),
			ctime_ns: stat_ctime_ns(stat).to_string(),
			sha256:   None,
		}
	}

	/// Hash the retained descriptor, then prove its generation is still named.
	/// The descriptor must be freshly opened and positioned at byte zero.
	fn verified_publication(
		parent: libc::c_int,
		name: &CString,
		file: &File,
		expected: &ExactFileIdentity,
	) -> Option<libc::stat> {
		let stat = fstat(file.as_raw_fd()).ok()?;
		if i128::from(stat.st_dev) != i128::from(expected.dev)
			|| stat.st_ino != expected.ino
			|| stat.st_nlink != 1
			|| stat.st_size as u64 != expected.size
			|| stat_mtime_ns(&stat) != i128::from(expected.mtime_ns)
			|| expected
				.ctime_ns
				.is_some_and(|ns| stat_ctime_ns(&stat) != i128::from(ns))
			|| Some(digest_exact_file(file, expected.size).ok()?) != expected.sha256
		{
			return None;
		}
		let named = published_source_stat(parent, name, &stat)?;
		(named.st_nlink == 1 && stat_ctime_ns(&named) == stat_ctime_ns(&stat)).then_some(stat)
	}

	fn published_matches_open_source(
		parent_fd: libc::c_int,
		name: &CString,
		source: &libc::stat,
	) -> bool {
		published_source_stat(parent_fd, name, source).is_some()
	}

	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "the retained parent descriptor and exact identity remain live through quarantine \
		          cleanup"
	)]
	fn cleanup_substituted_publication(
		parent_fd: libc::c_int,
		name: &CString,
		path: &Path,
	) -> NativeExactUnlinkResult {
		let mut current: libc::stat = unsafe { std::mem::zeroed() };
		if unsafe { libc::fstatat(parent_fd, name.as_ptr(), &mut current, libc::AT_SYMLINK_NOFOLLOW) }
			!= 0 || current.st_mode & libc::S_IFMT != libc::S_IFREG
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		let Ok(digest) = digest_openat(parent_fd, name, current.st_size as u64) else {
			return NativeExactUnlinkResult::failure("identity_mismatch");
		};
		let mut parent: libc::stat = unsafe { std::mem::zeroed() };
		if unsafe { libc::fstat(parent_fd, &mut parent) } != 0 {
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let identity = ExactFileIdentity {
			dev:               current.st_dev as u64,
			ino:               current.st_ino as u64,
			nlink:             Some(current.st_nlink as u64),
			parent_dev:        Some(parent.st_dev as u64),
			parent_ino:        Some(parent.st_ino as u64),
			size:              current.st_size as u64,
			mtime_ns:          stat_mtime_ns(&current) as i64,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(format!(
				".gjc-substitution-cleanup-{:x}-{:x}-{:x}",
				current.st_dev,
				current.st_ino,
				std::process::id(),
			)),
			sha256:            Some(digest),
			allow_hard_link:   true,
			require_hard_link: false,
		};
		exact_unlink_at(parent_fd, name.clone(), path, &identity)
	}

	fn directory_publish_error(error: &std::io::Error) -> &'static str {
		match error.raw_os_error() {
			Some(libc::EEXIST | libc::ENOTEMPTY) => "quarantine_collision",
			Some(libc::ENOENT) => "not_found",
			Some(libc::EACCES | libc::EPERM) => "permission_denied",
			Some(libc::EXDEV) => "cross_device",
			Some(libc::EINTR) => "interrupted",
			Some(libc::EINVAL) => "invalid_request",
			_ => "io_error",
		}
	}

	/// Descriptor-relative directory publication used when the filesystem
	/// rejects `renameat2(RENAME_NOREPLACE)`. `mkdirat` claims the destination
	/// name exclusively; the plain `renameat` can then replace only that empty
	/// directory. A non-empty destination (including an attacker-published
	/// `info` file) is never overwritten, and every parent/final component is
	/// opened with no-follow semantics.
	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "publication descriptors are owned here and closed exactly once on every branch"
	)]
	pub(super) fn rename_directory_path_no_replace(
		source_path: &Path,
		destination_path: &Path,
	) -> NativeExactUnlinkResult {
		let (source_parent, source_name) = match open_parent_no_follow(source_path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		let source_fd = unsafe {
			libc::openat(
				source_parent,
				source_name.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
			)
		};
		if source_fd < 0 {
			let result =
				NativeExactUnlinkResult::failure(security_code(&std::io::Error::last_os_error()));
			unsafe { libc::close(source_parent) };
			return result;
		}
		let mut source_stat: libc::stat = unsafe { std::mem::zeroed() };
		if unsafe { libc::fstat(source_fd, &mut source_stat) } != 0 {
			let result =
				NativeExactUnlinkResult::failure(security_code(&std::io::Error::last_os_error()));
			unsafe {
				libc::close(source_fd);
				libc::close(source_parent);
			}
			return result;
		}
		let (destination_parent, destination_name) = match open_parent_no_follow(destination_path) {
			Ok(value) => value,
			Err(result) => {
				unsafe {
					libc::close(source_fd);
					libc::close(source_parent);
				}
				return *result;
			},
		};
		let mut source_named: libc::stat = unsafe { std::mem::zeroed() };
		let source_still_matches = unsafe {
			libc::fstatat(
				source_parent,
				source_name.as_ptr(),
				&mut source_named,
				libc::AT_SYMLINK_NOFOLLOW,
			)
		} == 0 && source_named.st_mode & libc::S_IFMT == libc::S_IFDIR
			&& source_named.st_dev == source_stat.st_dev
			&& source_named.st_ino == source_stat.st_ino;
		if !source_still_matches {
			unsafe {
				libc::close(source_fd);
				libc::close(source_parent);
				libc::close(destination_parent);
			}
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if unsafe { libc::mkdirat(destination_parent, destination_name.as_ptr(), 0o700) } != 0 {
			let result = NativeExactUnlinkResult::failure(directory_publish_error(
				&std::io::Error::last_os_error(),
			));
			unsafe {
				libc::close(source_fd);
				libc::close(source_parent);
				libc::close(destination_parent);
			}
			return result;
		}
		let rename_result = unsafe {
			libc::renameat(
				source_parent,
				source_name.as_ptr(),
				destination_parent,
				destination_name.as_ptr(),
			)
		};
		let result = if rename_result == 0 {
			let mut published: libc::stat = unsafe { std::mem::zeroed() };
			let verified = unsafe {
				libc::fstatat(
					destination_parent,
					destination_name.as_ptr(),
					&mut published,
					libc::AT_SYMLINK_NOFOLLOW,
				)
			} == 0 && published.st_mode & libc::S_IFMT == libc::S_IFDIR
				&& published.st_dev == source_stat.st_dev
				&& published.st_ino == source_stat.st_ino;
			if verified {
				NativeExactUnlinkResult::success()
			} else {
				NativeExactUnlinkResult::failure("destination_identity_changed")
			}
		} else {
			let error = std::io::Error::last_os_error();
			// Best-effort cleanup removes only the empty directory this call claimed.
			// ENOTEMPTY deliberately leaves a contender's metadata untouched.
			unsafe {
				libc::unlinkat(destination_parent, destination_name.as_ptr(), libc::AT_REMOVEDIR);
			}
			NativeExactUnlinkResult::failure(directory_publish_error(&error))
		};
		unsafe {
			libc::close(source_fd);
			libc::close(source_parent);
			libc::close(destination_parent);
		}
		result
	}

	pub(super) fn flush_directory_entry_path(path: &Path) -> NativeExactUnlinkResult {
		let file = match File::open(path) {
			Ok(file) => file,
			Err(error) => return NativeExactUnlinkResult::failure(super::io_code(&error)),
		};
		match file.sync_all() {
			Ok(()) => NativeExactUnlinkResult::success(),
			Err(error) => NativeExactUnlinkResult::failure(super::io_code(&error)),
		}
	}

	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "publication descriptors are owned here and closed exactly once on every branch"
	)]
	pub(super) fn rename_path_no_replace(
		source_path: &Path,
		destination_path: &Path,
		identity: Option<&mut Option<super::RecoveryFsIdentity>>,
		expected_source: Option<&ExactFileIdentity>,
	) -> NativeExactUnlinkResult {
		let (source_parent, source_name) = match open_parent_no_follow(source_path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		let mut source_named: libc::stat = unsafe { std::mem::zeroed() };
		if unsafe {
			libc::fstatat(
				source_parent,
				source_name.as_ptr(),
				&mut source_named,
				libc::AT_SYMLINK_NOFOLLOW,
			)
		} != 0
		{
			unsafe { libc::close(source_parent) };
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if let Some(expected) = expected_source
			&& (source_named.st_mode & libc::S_IFMT != libc::S_IFREG
				|| expected
					.parent_dev
					.zip(expected.parent_ino)
					.is_some_and(|(dev, ino)| {
						!fstat(source_parent).is_ok_and(|stat| {
							i128::from(stat.st_dev) == i128::from(dev) && stat.st_ino == ino
						})
					})) {
			unsafe { libc::close(source_parent) };
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if source_named.st_mode & libc::S_IFMT == libc::S_IFDIR {
			let (destination_parent, destination_name) = match open_parent_no_follow(destination_path)
			{
				Ok(value) => value,
				Err(result) => {
					unsafe { libc::close(source_parent) };
					return *result;
				},
			};
			let result =
				rename_no_replace(source_parent, destination_parent, &source_name, &destination_name);
			unsafe {
				libc::close(source_parent);
				libc::close(destination_parent);
			}
			return match result {
				Ok(()) => NativeExactUnlinkResult::success(),
				Err(code) => NativeExactUnlinkResult::failure(code),
			};
		}
		let (source_fd, source_stat) = match open_publication_source(source_parent, &source_name) {
			Ok(value) => value,
			Err(code) => {
				unsafe { libc::close(source_parent) };
				return NativeExactUnlinkResult::failure(code);
			},
		};
		let (destination_parent, destination_name) = match open_parent_no_follow(destination_path) {
			Ok(value) => value,
			Err(result) => {
				// SAFETY: open_parent_no_follow returned this owned, live descriptor; this
				// error branch transfers it nowhere and closes it exactly once before
				// returning.
				unsafe {
					libc::close(source_fd);
					libc::close(source_parent);
				}
				return *result;
			},
		};
		// SAFETY: transfer sole ownership through the rename and terminal observation.
		let source = unsafe { File::from_raw_fd(source_fd) };
		let result = if expected_source.is_some_and(|expected| {
			verified_publication(source_parent, &source_name, &source, expected).is_none()
		}) {
			Err("identity_mismatch")
		} else {
			rename_checked_no_replace(
				source_parent,
				destination_parent,
				&source_name,
				&destination_name,
				expected_source.map(|_| &source_stat),
			)
		};
		let outcome = match result {
			Ok(()) => match published_source_stat(destination_parent, &destination_name, &source_stat)
			{
				Some(stat) => {
					if let Some(output) = identity
						&& stat.st_nlink == 1
					{
						*output = Some(publication_identity(&stat));
					}
					NativeExactUnlinkResult::success()
				},
				None => NativeExactUnlinkResult::failure("destination_identity_changed"),
			},
			Err(code) => NativeExactUnlinkResult::failure(code),
		};
		unsafe {
			libc::close(source_parent);
			libc::close(destination_parent);
		}
		outcome
	}

	/// No-overwrite publish of a regular file for filesystems that implement no
	/// `renameat2`/`renameatx_np` rename flag at all. NFS rejects every flag
	/// with `EINVAL` and kernels older than 3.15 answer `ENOSYS`;
	/// `rename_path_no_replace` reports those as `invalid_request` and
	/// `atomic_unavailable`, and this is the stand-in the caller may then use.
	/// `linkat(2)` fails with `EEXIST` when the destination name already
	/// exists, so the no-overwrite guarantee is identical on every POSIX
	/// filesystem: the fallback preserves — never weakens — no-replace
	/// authority.
	///
	/// Unlike a rename this leaves the source name in place, and that asymmetry
	/// is deliberate. The caller keeps whatever descriptor authority it holds
	/// over the staged object across publication and removes the staging link
	/// itself once that authority has been released. Unlinking a still-open
	/// name on NFS silly-renames it to `.nfsXXXX` rather than removing it,
	/// which would leave a second link on the published inode, so only the
	/// caller can order the two steps correctly.
	///
	/// Directories are rejected before the syscall: `linkat` cannot hard-link a
	/// directory, and reporting that as an identity violation keeps a directory
	/// publish from silently degrading into a partial one.
	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "publication descriptors are owned here and closed exactly once on every branch"
	)]
	pub(super) fn link_path_no_replace(
		source_path: &Path,
		destination_path: &Path,
	) -> NativeExactUnlinkResult {
		let (source_parent, source_name) = match open_parent_no_follow(source_path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		let (source_fd, source_stat) = match open_publication_source(source_parent, &source_name) {
			Ok(value) => value,
			Err(code) => {
				unsafe { libc::close(source_parent) };
				return NativeExactUnlinkResult::failure(code);
			},
		};
		let (destination_parent, destination_name) = match open_parent_no_follow(destination_path) {
			Ok(value) => value,
			Err(result) => {
				// SAFETY: open_parent_no_follow returned this owned, live descriptor; this
				// error branch transfers it nowhere and closes it exactly once before
				// returning.
				unsafe {
					libc::close(source_fd);
					libc::close(source_parent);
				}
				return *result;
			},
		};
		let result = link_no_replace(
			source_parent,
			source_name.as_c_str(),
			destination_parent,
			&destination_name,
		);
		let outcome = match result {
			Ok(())
				if published_matches_open_source(
					destination_parent,
					&destination_name,
					&source_stat,
				) =>
			{
				NativeExactUnlinkResult::success()
			},
			Ok(()) => NativeExactUnlinkResult::failure("destination_identity_changed"),
			Err(code) => NativeExactUnlinkResult::failure(code),
		};
		unsafe {
			libc::close(source_fd);
			libc::close(source_parent);
			libc::close(destination_parent);
		}
		outcome
	}

	/// Hash only the authorized length and recheck the name after reading. Never
	/// return a payload descriptor: an open descriptor at unlink can cause NFS
	/// to retain the staging link under a .nfs name.
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	fn linked_generation(
		parent: libc::c_int,
		name: &CString,
		expected: &ExactFileIdentity,
		links: libc::nlink_t,
		ctime: Option<i64>,
		created: Option<std::time::SystemTime>,
	) -> Result<libc::stat, &'static str> {
		let (fd, opened) = open_publication_source(parent, name)?;
		// SAFETY: the successful open transfers its sole owned descriptor here.
		let file = unsafe { File::from_raw_fd(fd) };
		if i128::from(opened.st_dev) != i128::from(expected.dev)
			|| opened.st_ino != expected.ino
			|| opened.st_nlink != links
			|| opened.st_size as u64 != expected.size
			|| stat_mtime_ns(&opened) != i128::from(expected.mtime_ns)
			|| ctime.is_some_and(|ns| stat_ctime_ns(&opened) != i128::from(ns))
			|| created.is_some_and(|t| file.metadata().and_then(|m| m.created()).ok() != Some(t))
			|| !verify_file_security(&file, &opened, "file").ok
			|| Some(digest_exact_file(&file, expected.size)?) != expected.sha256
		{
			return Err("identity_mismatch");
		}
		published_source_stat(parent, name, &opened)
			.filter(|stat| read_stat_unchanged(&opened, stat))
			.ok_or("identity_mismatch")
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	pub(super) fn publish_linked_file(
		source: &Path,
		destination: &Path,
		expected: &ExactFileIdentity,
	) -> Result<super::RecoveryFsIdentity, &'static str> {
		publish_linked_file_with_sync(source, destination, expected, std::fs::File::sync_all)
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	pub(super) fn publish_linked_file_with_sync(
		source: &Path,
		destination: &Path,
		expected: &ExactFileIdentity,
		sync_parent: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
	) -> Result<super::RecoveryFsIdentity, &'static str> {
		retire_or_publish(source, Some(destination), expected, None, sync_parent)?
			.ok_or("destination_identity_changed")
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	pub(super) fn retire_publication(
		source: &Path,
		expected: &ExactFileIdentity,
	) -> Result<(), &'static str> {
		retire_or_publish(source, None, expected, None, std::fs::File::sync_all).map(|_| ())
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	pub(super) fn retire_transcript(
		source: &Path,
		expected: &ExactFileIdentity,
		journal: &Path,
	) -> Result<(), &'static str> {
		retire_or_publish(source, None, expected, Some(journal), File::sync_all).map(|_| ())
	}

	#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
	thread_local! {
		pub(super) static BEFORE_TRANSCRIPT_INTENT_LOCK: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
		pub(super) static BEFORE_PUBLICATION_LOCK: std::cell::Cell<
			Option<Box<dyn FnOnce(&mut libc::stat)>>,
		> = const { std::cell::Cell::new(None) };
		pub(super) static AFTER_TRANSCRIPT_DETACH: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
		pub(super) static AFTER_TRANSCRIPT_PAYLOAD_UNLINK: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
		pub(super) static AFTER_TRANSCRIPT_SLOT_RMDIR: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
		pub(super) static BEFORE_PUBLICATION_DETACH: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
		pub(super) static EXIT_AFTER_PUBLICATION_DETACH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
		pub(super) static EXIT_AFTER_RETIREMENT_SCRUB: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	pub(super) fn recover_transcript_retirements(
		parent: &Path,
		journal: &Path,
	) -> Result<(), &'static str> {
		transcript::recover(parent, journal)
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	mod transcript {
		use std::{
			ffi::CString,
			fs::File,
			io::{Read, Write},
			os::{
				fd::{AsRawFd, FromRawFd},
				unix::fs::FileExt,
			},
			path::Path,
		};

		use super::{
			CheckedPathAuthority, ExactFileIdentity, checked_file, directory_names, fstat,
			linked_generation, read_stat_unchanged, stat_same_object, statat, verify_authority,
			verify_file_security,
		};
		use crate::path_identity::sha256;

		const INVALID: &str = "retirement_unproven";
		const LIMIT: u64 = 1024;
		pub(super) const PAYLOAD: &str = "payload";

		// Never persist or interpret a public source path. Only a validated slot
		// component and the fixed private leaf can be addressed by replay.
		#[derive(serde::Serialize, serde::Deserialize)]
		#[serde(deny_unknown_fields)]
		struct Record {
			// Rename changes ctime; birth time also distinguishes a recycled inode.
			created:  Option<std::time::SystemTime>,
			intent:   (libc::dev_t, libc::ino_t),
			parent:   (libc::dev_t, libc::ino_t),
			slot:     (libc::dev_t, libc::ino_t),
			name:     String,
			dev:      u64,
			ino:      u64,
			mode:     libc::mode_t,
			gid:      libc::gid_t,
			size:     u64,
			mtime_ns: i64,
			ctime_ns: i64,
			sha256:   [u8; 32],
		}

		const fn key(stat: &libc::stat) -> (libc::dev_t, libc::ino_t) {
			(stat.st_dev, stat.st_ino)
		}

		fn prefix(parent: &CheckedPathAuthority) -> String {
			format!("retire-v1-{}-{}-", parent.initial.st_dev, parent.initial.st_ino)
		}

		pub(super) fn valid_slot(name: &str) -> bool {
			let Some((pid, uuid)) = name
				.strip_prefix(".gjc-remove-")
				.and_then(|s| s.split_once('-'))
			else {
				return false;
			};
			pid.len() <= 10
				&& pid.bytes().all(|b| b.is_ascii_digit())
				&& pid.parse::<u32>().is_ok_and(|n| n != 0)
				&& uuid.len() == 36
				&& uuid.bytes().enumerate().all(|(i, b)| match i {
					8 | 13 | 18 | 23 => b == b'-',
					_ => b.is_ascii_hexdigit(),
				})
		}

		pub(super) fn journal(
			path: &Path,
			parent: &CheckedPathAuthority,
		) -> Result<CheckedPathAuthority, &'static str> {
			if !path.is_absolute() {
				return Err("invalid_request");
			}
			let dir = checked_file(path, "directory").map_err(|_| INVALID)?;
			if key(&dir.initial) == key(&parent.initial) || !verify_authority(&dir, "directory").ok {
				return Err(INVALID);
			}
			Ok(dir)
		}

		fn sync(file: &File) -> Result<(), &'static str> {
			file.sync_all().map_err(|_| "durability_not_provable")
		}

		pub(super) struct Intent<'a> {
			dir:  &'a CheckedPathAuthority,
			name: CString,
			file: File,
			stat: libc::stat,
		}

		impl<'a> Intent<'a> {
			fn lock(
				dir: &'a CheckedPathAuthority,
				name: CString,
				create: bool,
			) -> Result<Option<Self>, &'static str> {
				if !create {
					match statat(&dir.file, &name) {
						Err(e) if e.code.as_deref() == Some("not_found") => return Ok(None),
						// O_EXCL exposes the empty record before its creator obtains flock.
						// The first byte is written only after the writer owns the lock.
						Ok(s) if s.st_mode & libc::S_IFMT == libc::S_IFREG && s.st_nlink == 1 => {
							if s.st_size == 0 {
								return Ok(None);
							}
						},
						_ => return Err(INVALID),
					}
				}
				let mut flags = libc::O_RDWR | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
				if create {
					flags |= libc::O_CREAT | libc::O_EXCL;
				}
				// SAFETY: live retained directory, validated component and promoted mode.
				let fd = unsafe {
					libc::openat(dir.file.as_raw_fd(), name.as_ptr(), flags, 0o600 as libc::c_int)
				};
				if fd < 0 {
					if !create && std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) {
						return Ok(None);
					}
					return Err(INVALID);
				}
				// SAFETY: openat transferred ownership of this descriptor.
				let file = unsafe { File::from_raw_fd(fd) };
				#[cfg(test)]
				if create && let Some(hook) = super::BEFORE_TRANSCRIPT_INTENT_LOCK.take() {
					hook();
				}
				// SAFETY: file owns fd throughout the operation, including consumption.
				if unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } != 0 {
					if !create
						&& std::io::Error::last_os_error().raw_os_error() == Some(libc::EWOULDBLOCK)
					{
						return Ok(None);
					}
					return Err(INVALID);
				}
				let stat = fstat(fd).map_err(|_| INVALID)?;
				if !create && stat.st_nlink == 0 {
					return Ok(None);
				}
				let intent = Self { dir, name, file, stat };
				intent.check()?;
				Ok(Some(intent))
			}

			pub(super) fn check(&self) -> Result<(), &'static str> {
				if self.stat.st_nlink != 1
					|| self.stat.st_mode & libc::S_IFMT != libc::S_IFREG
					|| !verify_authority(self.dir, "directory").ok
					|| !verify_file_security(&self.file, &self.stat, "file").ok
					|| !statat(&self.dir.file, &self.name)
						.is_ok_and(|s| read_stat_unchanged(&self.stat, &s))
				{
					return Err(INVALID);
				}
				Ok(())
			}

			pub(super) fn consume(self) -> Result<(), &'static str> {
				self.check()?;
				// SAFETY: the retained journal still names this exact locked file.
				if unsafe { libc::unlinkat(self.dir.file.as_raw_fd(), self.name.as_ptr(), 0) } != 0 {
					return Err(INVALID);
				}
				sync(&self.dir.file)
			}
		}

		pub(super) fn prepare<'a>(
			dir: &'a CheckedPathAuthority,
			parent: &CheckedPathAuthority,
			slot: &CheckedPathAuthority,
			expected: &ExactFileIdentity,
			original: &libc::stat,
			locked: &File,
		) -> Result<Intent<'a>, &'static str> {
			let name = expected.quarantine_name.clone().ok_or(INVALID)?;
			let leaf = CString::new(prefix(parent) + &name).map_err(|_| INVALID)?;
			let mut intent = Intent::lock(dir, leaf, true)?.ok_or(INVALID)?;
			let record = Record {
				created: locked.metadata().map_err(|_| INVALID)?.created().ok(),
				intent: key(&intent.stat),
				parent: key(&parent.initial),
				slot: key(&slot.initial),
				name,
				dev: expected.dev,
				ino: expected.ino,
				mode: original.st_mode,
				gid: original.st_gid,
				size: expected.size,
				mtime_ns: expected.mtime_ns,
				ctime_ns: expected.ctime_ns.ok_or(INVALID)?,
				sha256: expected.sha256.ok_or(INVALID)?,
			};
			let mut bytes = serde_json::to_vec(&record).map_err(|_| INVALID)?;
			bytes.extend_from_slice(&sha256(&bytes));
			if bytes.len() as u64 > LIMIT {
				return Err(INVALID);
			}
			intent.file.write_all(&bytes).map_err(|_| "io_error")?;
			sync(&intent.file)?;
			intent.stat = fstat(intent.file.as_raw_fd()).map_err(|_| INVALID)?;
			let mut written = vec![0; bytes.len()];
			intent
				.file
				.read_exact_at(&mut written, 0)
				.map_err(|_| INVALID)?;
			if written != bytes || intent.stat.st_size != bytes.len() as libc::off_t {
				return Err(INVALID);
			}
			sync(&dir.file)?;
			sync(&slot.file)?;
			sync(&parent.file)?;
			Ok(intent)
		}

		fn replay(
			path: &Path,
			parent: &CheckedPathAuthority,
			intent: Intent<'_>,
			name: &str,
		) -> Result<(), &'static str> {
			let mut bytes = Vec::new();
			(&intent.file)
				.take(LIMIT + 1)
				.read_to_end(&mut bytes)
				.map_err(|_| INVALID)?;
			if bytes.len() as u64 > LIMIT || bytes.len() <= 32 {
				return Err(INVALID);
			}
			let (body, digest) = bytes.split_at(bytes.len() - 32);
			if sha256(body) != digest {
				return Err(INVALID);
			}
			let record: Record = serde_json::from_slice(body).map_err(|_| INVALID)?;
			if record.intent != key(&intent.stat)
				|| record.parent != key(&parent.initial)
				|| record.name != name
				|| !verify_authority(parent, "directory").ok
			{
				return Err(INVALID);
			}
			intent.check()?;
			let component = CString::new(name).map_err(|_| INVALID)?;
			match statat(&parent.file, &component) {
				Err(e) if e.code.as_deref() == Some("not_found") => {
					// A previous attempt may have completed rmdir but not consumed the record.
					sync(&parent.file)?;
					return intent.consume();
				},
				Ok(s) if key(&s) == record.slot => {},
				_ => return Err(INVALID),
			}
			let slot = checked_file(&path.join(name), "directory").map_err(|_| INVALID)?;
			let valid = || {
				key(&slot.initial) == record.slot
					&& stat_same_object(&parent.initial, &slot.parent_initial)
					&& verify_authority(parent, "directory").ok
					&& verify_authority(&slot, "directory").ok
			};
			if !valid() {
				return Err(INVALID);
			}
			let fd = slot.file.as_raw_fd();
			let entries = directory_names(fd)?;
			if !entries.is_empty() {
				if entries.len() != 1 || entries[0] != PAYLOAD.as_bytes() {
					return Err(INVALID);
				}
				let leaf = CString::new(PAYLOAD).expect("literal");
				let named = statat(&slot.file, &leaf).map_err(|_| INVALID)?;
				if named.st_mode & libc::S_IFMT != libc::S_IFREG
					|| named.st_ino != record.ino
					|| i128::from(named.st_dev) != i128::from(record.dev)
					|| named.st_nlink != 1
				{
					return Err(INVALID);
				}
				let expected = ExactFileIdentity {
					dev:               record.dev,
					ino:               record.ino,
					nlink:             Some(1),
					parent_dev:        None,
					parent_ino:        None,
					size:              record.size,
					mtime_ns:          record.mtime_ns,
					ctime_ns:          Some(record.ctime_ns),
					directory:         false,
					detach_only:       false,
					quarantine_name:   None,
					sha256:            Some(record.sha256),
					allow_hard_link:   false,
					require_hard_link: false,
				};
				// Rename changes ctime. Require every stable field, then pin the
				// observed post-rename generation across the last name check.
				// Without a stable creation time the original process can still
				// retire its locked generation, but a restart must keep the evidence.
				let created = record.created.ok_or(INVALID)?;
				let hashed = linked_generation(fd, &leaf, &expected, 1, None, Some(created))?;
				intent.check()?;
				if hashed.st_mode != record.mode
					|| hashed.st_gid != record.gid
					|| !valid()
					|| !statat(&slot.file, &leaf).is_ok_and(|s| read_stat_unchanged(&hashed, &s))
				{
					return Err(INVALID);
				}
				// SAFETY: the private directory and checked component are live.
				if unsafe { libc::unlinkat(fd, leaf.as_ptr(), 0) } != 0 {
					return Err(INVALID);
				}
			}
			sync(&slot.file)?;
			intent.check()?;
			if !valid() {
				return Err(INVALID);
			}
			#[cfg(test)]
			if let Some(hook) = super::AFTER_TRANSCRIPT_PAYLOAD_UNLINK.take() {
				hook();
			}
			// SAFETY: the verified slot is still named by this retained parent.
			if unsafe {
				libc::unlinkat(parent.file.as_raw_fd(), component.as_ptr(), libc::AT_REMOVEDIR)
			} != 0
			{
				return Err(INVALID);
			}
			sync(&parent.file)?;
			#[cfg(test)]
			if let Some(hook) = super::AFTER_TRANSCRIPT_SLOT_RMDIR.take() {
				hook();
			}
			intent.consume()
		}

		pub(super) fn recover(path: &Path, journal_path: &Path) -> Result<(), &'static str> {
			let parent = checked_file(path, "directory").map_err(|_| INVALID)?;
			let dir = journal(journal_path, &parent)?;
			let prefix = prefix(&parent);
			let mut outcome = Ok(());
			for leaf in directory_names(dir.file.as_raw_fd())? {
				let Some(name) = leaf
					.strip_prefix(prefix.as_bytes())
					.and_then(|s| std::str::from_utf8(s).ok())
					.filter(|s| valid_slot(s))
				else {
					continue;
				};
				let component = CString::new(leaf.as_slice()).map_err(|_| INVALID)?;
				let result = match Intent::lock(&dir, component, false) {
					Ok(Some(intent)) => replay(path, &parent, intent, name),
					Ok(None) => continue,
					Err(code) => Err(code),
				};
				outcome = outcome.and(result);
			}
			outcome
		}
	}

	/// With no destination this is compensation, not publication. In either
	/// case, detach the verified name before removing it: an unlink at the
	/// public name could delete a racing writer's replacement.
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	fn retire_or_publish(
		source: &Path,
		destination: Option<&Path>,
		expected: &ExactFileIdentity,
		journal: Option<&Path>,
		sync_parent: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
	) -> Result<Option<super::RecoveryFsIdentity>, &'static str> {
		let parent_path = source.parent().ok_or("invalid_request")?;
		if destination.is_some_and(|path| path.parent() != Some(parent_path) || source == path)
			|| expected.directory
			|| expected.detach_only
			|| expected.allow_hard_link
			|| expected.require_hard_link
			|| expected.nlink != Some(1)
			|| expected.ctime_ns.is_none()
		{
			return Err("invalid_request");
		}
		let component = |path: &Path| {
			let name = path.file_name().ok_or("invalid_request")?.as_bytes();
			if !path.as_os_str().as_bytes().ends_with(name) {
				return Err("invalid_request");
			}
			CString::new(name).map_err(|_| "invalid_request")
		};
		let staging = component(source)?;
		let published = destination.map(component).transpose()?;
		let private = expected
			.quarantine_name
			.as_deref()
			.ok_or("invalid_request")?;
		let quarantine = component(Path::new(private))?;
		if quarantine == staging
			|| published.as_ref() == Some(&quarantine)
			|| quarantine.as_bytes() != private.as_bytes()
		{
			return Err("invalid_request");
		}
		let parent = checked_file(parent_path, "directory").map_err(|_| "identity_mismatch")?;
		if Some(i128::from(parent.initial.st_dev)) != expected.parent_dev.map(i128::from)
			|| Some(parent.initial.st_ino) != expected.parent_ino
			|| !verify_authority(&parent, "directory").ok
		{
			return Err("identity_mismatch");
		}
		let journal = journal
			.map(|path| {
				if destination.is_some() || !transcript::valid_slot(private) {
					return Err("invalid_request");
				}
				transcript::journal(path, &parent)
			})
			.transpose()?;
		let private_name = CString::new(transcript::PAYLOAD).expect("literal");
		let moved = if journal.is_some() {
			&private_name
		} else {
			&staging
		};
		let fd = parent.file.as_raw_fd();
		let original = linked_generation(fd, &staging, expected, 1, expected.ctime_ns, None)?;
		#[cfg(test)]
		let original = {
			let mut original = original;
			if let Some(hook) = BEFORE_PUBLICATION_LOCK.take() {
				hook(&mut original);
			}
			original
		};
		// Serialize with exact replacement and managed append until the public
		// name is detached. Check the locked inode, not only the path opened
		// before flock waited. Release it before unlink (NFS silly rename).
		let lock_fd = open_replace_destination_lock(fd, &staging, published.is_none())?;
		// SAFETY: the successful lock open transfers its owned fd here.
		let lock = unsafe { File::from_raw_fd(lock_fd) };
		if !fstat(lock.as_raw_fd()).is_ok_and(|stat| read_stat_unchanged(&stat, &original)) {
			return Err("identity_mismatch");
		}
		// A private slot collision is not a destination conflict. Reserve and
		// validate it before linkat, while there is still only one name.
		let claimed = create_exchange_placeholder(fd, &quarantine, true)
			.map_err(|_| "retirement_unavailable")?;
		let detached = checked_file(&parent_path.join(private), "directory")
			.map_err(|_| "retirement_unavailable")?;
		if !stat_same_object(&parent.initial, &detached.parent_initial)
			|| i128::from(detached.initial.st_dev) != i128::from(claimed.dev)
			|| detached.initial.st_ino != claimed.ino
		{
			return Err("identity_mismatch");
		}
		let slot_ready = || {
			verify_authority(&detached, "directory").ok
				&& verify_authority(&parent, "directory").ok
				&& matches!(statat(&detached.file, moved), Err(e) if e.code.as_deref() == Some("not_found"))
		};
		let remove_empty = || {
			if !slot_ready() {
				return false;
			}
			// SAFETY: fd is retained and quarantine is a verified component.
			unsafe { libc::unlinkat(fd, quarantine.as_ptr(), libc::AT_REMOVEDIR) == 0 }
		};
		if !slot_ready()
			|| !statat(&parent.file, &staging).is_ok_and(|stat| read_stat_unchanged(&stat, &original))
		{
			remove_empty();
			return Err("identity_mismatch");
		}
		let intent = journal
			.as_ref()
			.map(|dir| transcript::prepare(dir, &parent, &detached, expected, &original, &lock))
			.transpose()
			.inspect_err(|_| {
				remove_empty();
			})?;
		// A failed sync does not undo the link. Retire only the verified alias
		// and withhold the receipt even if the final generation checks pass.
		let publication_sync = if let Some(target) = &published {
			if let Err(code) = link_no_replace(fd, &staging, fd, target) {
				remove_empty();
				return Err(code);
			}
			sync_parent(&parent.file).map_err(|_| "durability_not_provable")
		} else {
			Ok(())
		};
		// A process can die immediately after rename. No durable receipt permits
		// a later reaper to scrub an arbitrary file in a private slot. Empty the
		// locked single-link generation first, never a live publication alias.
		// Accepted interruption residue: before detach a kill can leave an empty
		// file at the public name or an empty private slot directory such as
		// `.gjc-remove-*`; after detach it can leave an empty file inside that
		// slot. No payload remains, and there is no restart sweep because a
		// private name alone does not grant cleanup authority.
		let scrubbed;
		let (original, expected) = if published.is_none() && journal.is_none() {
			let scrub = || -> Result<libc::stat, &'static str> {
				if Some(digest_exact_file(&lock, expected.size)?) != expected.sha256
					|| !slot_ready()
					|| !statat(&parent.file, &staging)
						.is_ok_and(|stat| read_stat_unchanged(&stat, &original))
					|| !fstat(lock.as_raw_fd()).is_ok_and(|stat| read_stat_unchanged(&stat, &original))
				{
					return Err("identity_mismatch");
				}
				lock.set_len(0).map_err(|_| "retirement_unproven")?;
				lock.sync_all().map_err(|_| "durability_not_provable")?;
				let empty = fstat(lock.as_raw_fd()).map_err(|_| "retirement_unproven")?;
				if !stat_same_object(&original, &empty)
					|| empty.st_size != 0
					|| empty.st_nlink != 1
					|| !verify_file_security(&lock, &empty, "file").ok
				{
					return Err("retirement_unproven");
				}
				Ok(empty)
			};
			let empty = scrub().inspect_err(|_| {
				remove_empty();
			})?;
			scrubbed = ExactFileIdentity {
				size: 0,
				mtime_ns: i64::try_from(stat_mtime_ns(&empty)).map_err(|_| "retirement_unproven")?,
				ctime_ns: None,
				sha256: Some(super::sha256(&[])),
				..expected.clone()
			};
			(empty, &scrubbed)
		} else {
			(original, expected)
		};
		#[cfg(test)]
		if published.is_none() && EXIT_AFTER_RETIREMENT_SCRUB.get() {
			std::process::exit(75);
		}
		let links = if published.is_some() { 2 } else { 1 };
		// Link and rename each advance ctime. Check against the original
		// before detach, or against the other live name when there are two.
		let finish = || -> Option<()> {
			let matches = |other_fd, other: &CString| {
				let stat = published_source_stat(other_fd, other, &original)?;
				if stat.st_nlink != links {
					return None;
				}
				if let Some(target) = &published {
					let live = published_source_stat(fd, target, &original)?;
					if !read_stat_unchanged(&live, &stat) {
						return None;
					}
				} else if other_fd == fd && !read_stat_unchanged(&original, &stat) {
					return None;
				}
				Some(stat)
			};
			let dir = detached.file.as_raw_fd();
			if let Some(intent) = &intent {
				intent.check().ok()?;
			}
			if !slot_ready() {
				return None;
			}
			matches(fd, &staging)?;
			#[cfg(test)]
			if let Some(hook) = BEFORE_PUBLICATION_DETACH.take() {
				hook();
			}
			// SAFETY: both directories are retained and the component is live.
			if unsafe { libc::renameat(fd, staging.as_ptr(), dir, moved.as_ptr()) } != 0 {
				return None;
			}
			#[cfg(test)]
			if intent.is_some()
				&& let Some(hook) = AFTER_TRANSCRIPT_DETACH.take()
			{
				hook();
			}
			#[cfg(test)]
			if EXIT_AFTER_PUBLICATION_DETACH.get() {
				std::process::exit(75);
			}
			drop(lock);
			let hashed = linked_generation(dir, moved, expected, links, None, None).ok()?;
			if let Some(intent) = &intent {
				intent.check().ok()?;
				if hashed.st_mode != original.st_mode
					|| hashed.st_gid != original.st_gid
					|| !verify_authority(&detached, "directory").ok
					|| !verify_authority(&parent, "directory").ok
				{
					return None;
				}
			}
			if !read_stat_unchanged(&hashed, &matches(dir, moved)?) {
				return None;
			}
			// SAFETY: dir retains the private directory and moved is NUL-terminated.
			if unsafe { libc::unlinkat(dir, moved.as_ptr(), 0) } != 0 {
				return None;
			}
			detached.file.sync_all().ok()?;
			remove_empty().then_some(())
		};
		finish().ok_or_else(|| {
			if published.is_some() {
				"destination_identity_changed"
			} else {
				"retirement_unproven"
			}
		})?;
		let Some(published) = published else {
			parent
				.file
				.sync_all()
				.map_err(|_| "durability_not_provable")?;
			if !verify_authority(&parent, "directory").ok {
				return Err("identity_mismatch");
			}
			if let Some(intent) = intent {
				intent.consume()?;
			}
			return Ok(None);
		};
		let receipt = || {
			let stat = linked_generation(fd, &published, expected, 1, None, None).ok()?;
			if !verify_authority(&parent, "directory").ok
				|| !read_stat_unchanged(&stat, &published_source_stat(fd, &published, &original)?)
			{
				return None;
			}
			Some(super::RecoveryFsIdentity {
				dev:      stat.st_dev.to_string(),
				ino:      stat.st_ino.to_string(),
				nlink:    stat.st_nlink.to_string(),
				size:     stat.st_size.to_string(),
				mtime_ns: stat_mtime_ns(&stat).to_string(),
				ctime_ns: stat_ctime_ns(&stat).to_string(),
				sha256:   Some(hex_digest(expected.sha256?)),
			})
		};
		let identity = receipt().ok_or("destination_identity_changed")?;
		publication_sync?;
		Ok(Some(identity))
	}

	fn link_no_replace(
		source_parent_fd: libc::c_int,
		source: &std::ffi::CStr,
		destination_parent_fd: libc::c_int,
		destination: &CString,
	) -> Result<(), &'static str> {
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut staged: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor and CStr are live; the initialized output struct is
		// writable.
		if unsafe {
			libc::fstatat(source_parent_fd, source.as_ptr(), &mut staged, libc::AT_SYMLINK_NOFOLLOW)
		} != 0
		{
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		if staged.st_mode & libc::S_IFMT != libc::S_IFREG {
			return Err("identity_mismatch");
		}
		// SAFETY: both parents own valid fds and both names are live NUL-terminated
		// strings for this syscall; flags are 0, so the source is linked as-is and
		// never resolved through a symlink.
		if unsafe {
			libc::linkat(
				source_parent_fd,
				source.as_ptr(),
				destination_parent_fd,
				destination.as_ptr(),
				0,
			)
		} == 0
		{
			return Ok(());
		}
		Err(match std::io::Error::last_os_error().raw_os_error() {
			Some(libc::EEXIST) => "already_exists",
			Some(libc::EXDEV) => "cross_device",
			Some(libc::EACCES | libc::EPERM) => "permission_denied",
			Some(libc::ENOENT) => "not_found",
			Some(libc::EINTR) => "interrupted",
			_ => "io_error",
		})
	}

	#[derive(Debug, Eq, PartialEq)]
	struct UnixMetadataSnapshot {
		dev:      u64,
		ino:      u64,
		nlink:    u64,
		mode:     u32,
		uid:      u32,
		gid:      u32,
		size:     u64,
		mtime_ns: i128,
		xattrs:   Vec<(Vec<u8>, Vec<u8>)>,
		#[cfg(target_os = "macos")]
		acl:      Option<Vec<u8>>,
	}

	type XattrSnapshot = Result<Vec<(Vec<u8>, Vec<u8>)>, &'static str>;

	#[cfg(any(target_os = "linux", target_os = "android"))]
	const fn is_absent_xattr_errno(errno: i32) -> bool {
		errno == libc::ENODATA || errno == libc::ENOTSUP || errno == libc::EOPNOTSUPP
	}

	#[cfg(target_os = "macos")]
	const fn is_absent_xattr_errno(errno: i32) -> bool {
		errno == libc::ENOATTR
			|| errno == libc::ENODATA
			|| errno == libc::ENOTSUP
			|| errno == libc::EOPNOTSUPP
	}

	#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
	const fn is_unsupported_xattr_errno(errno: i32) -> bool {
		errno == libc::ENOTSUP || errno == libc::EOPNOTSUPP || errno == libc::ENOSYS
	}

	#[cfg(any(target_os = "linux", target_os = "android"))]
	fn read_fd_xattr_value(fd: libc::c_int, name: &[u8]) -> Result<Option<Vec<u8>>, &'static str> {
		let mut c_name = name.to_vec();
		c_name.push(0);
		// SAFETY: fd is live, c_name is NUL-terminated, and a null zero-length
		// buffer is a size query.
		let size = unsafe { libc::fgetxattr(fd, c_name.as_ptr().cast(), std::ptr::null_mut(), 0) };
		if size < 0 {
			let errno = std::io::Error::last_os_error().raw_os_error();
			if errno.is_some_and(is_absent_xattr_errno) {
				return Ok(None);
			}
			return Err("io_error");
		}
		let mut value = vec![0u8; size as usize];
		if size > 0 {
			// SAFETY: fd is live, c_name is NUL-terminated, and value is writable
			// for its full length.
			let actual = unsafe {
				libc::fgetxattr(fd, c_name.as_ptr().cast(), value.as_mut_ptr().cast(), value.len())
			};
			if actual < 0 {
				return Err("io_error");
			}
			value.truncate(actual as usize);
		}
		Ok(Some(value))
	}

	#[cfg(any(target_os = "linux", target_os = "android"))]
	fn snapshot_fd_xattrs(fd: libc::c_int) -> XattrSnapshot {
		use std::collections::BTreeMap;

		let mut attributes = BTreeMap::new();
		// SAFETY: fd is live and a null zero-length buffer is a size query.
		let size = unsafe { libc::flistxattr(fd, std::ptr::null_mut(), 0) };
		if size < 0 {
			let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
			if !is_unsupported_xattr_errno(errno) {
				return Err("io_error");
			}
		} else if size > 0 {
			let mut buffer = vec![0u8; size as usize];
			// SAFETY: fd is live and buffer is writable for its full length.
			let actual = unsafe { libc::flistxattr(fd, buffer.as_mut_ptr().cast(), buffer.len()) };
			if actual < 0 {
				let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
				if !is_unsupported_xattr_errno(errno) {
					return Err("io_error");
				}
			} else {
				buffer.truncate(actual as usize);
				for name in buffer
					.split(|byte| *byte == 0)
					.filter(|name| !name.is_empty())
				{
					if let Some(value) = read_fd_xattr_value(fd, name)? {
						attributes.insert(name.to_vec(), value);
					}
				}
			}
		}
		// Listxattr may omit POSIX ACL names, so observe them explicitly.
		for name in [b"system.posix_acl_access".as_slice(), b"system.posix_acl_default".as_slice()] {
			if attributes.contains_key(name) {
				continue;
			}
			if let Some(value) = read_fd_xattr_value(fd, name)? {
				attributes.insert(name.to_vec(), value);
			}
		}
		Ok(attributes.into_iter().collect())
	}

	#[cfg(target_os = "macos")]
	fn snapshot_fd_xattrs(fd: libc::c_int) -> XattrSnapshot {
		let mut attributes = Vec::new();
		// SAFETY: fd is live and a null zero-length buffer is a size query.
		let size = unsafe { libc::flistxattr(fd, std::ptr::null_mut(), 0, 0) };
		if size < 0 {
			let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
			if !is_unsupported_xattr_errno(errno) {
				return Err("io_error");
			}
		} else if size > 0 {
			let mut buffer = vec![0u8; size as usize];
			// SAFETY: fd is live and buffer is writable for its full length.
			let actual = unsafe { libc::flistxattr(fd, buffer.as_mut_ptr().cast(), buffer.len(), 0) };
			if actual < 0 {
				let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
				if !is_unsupported_xattr_errno(errno) {
					return Err("io_error");
				}
			} else {
				buffer.truncate(actual as usize);
				for name in buffer
					.split(|byte| *byte == 0)
					.filter(|name| !name.is_empty())
				{
					let mut c_name = name.to_vec();
					c_name.push(0);
					// SAFETY: fd is live, c_name is NUL-terminated, and a null
					// zero-length buffer is a size query.
					let value_size = unsafe {
						libc::fgetxattr(fd, c_name.as_ptr().cast(), std::ptr::null_mut(), 0, 0, 0)
					};
					if value_size < 0 {
						let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
						if is_absent_xattr_errno(errno) {
							continue;
						}
						return Err("io_error");
					}
					let mut value = vec![0u8; value_size as usize];
					if value_size > 0 {
						// SAFETY: fd is live, c_name is NUL-terminated, and
						// value is writable for its full length.
						let actual = unsafe {
							libc::fgetxattr(
								fd,
								c_name.as_ptr().cast(),
								value.as_mut_ptr().cast(),
								value.len(),
								0,
								0,
							)
						};
						if actual < 0 {
							return Err("io_error");
						}
						value.truncate(actual as usize);
					}
					attributes.push((name.to_vec(), value));
				}
			}
		}
		attributes.sort_by(|left, right| left.0.cmp(&right.0));
		Ok(attributes)
	}

	#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
	fn snapshot_fd_xattrs(_fd: libc::c_int) -> XattrSnapshot {
		Ok(Vec::new())
	}

	#[cfg(target_os = "macos")]
	fn snapshot_darwin_acl_fd(fd: libc::c_int) -> Result<Option<Vec<u8>>, &'static str> {
		// SAFETY: fd is live; the returned ACL allocation is freed exactly once.
		let acl = unsafe { acl_get_fd(fd) };
		if acl.is_null() {
			let errno = std::io::Error::last_os_error().raw_os_error();
			if matches!(errno, Some(libc::ENOENT | libc::ENOTSUP)) {
				return Ok(None);
			}
			return Err("io_error");
		}
		let mut len: libc::ssize_t = 0;
		// SAFETY: acl is a live ACL allocation and len is writable.
		let text = unsafe { acl_to_text(acl, &mut len) };
		if text.is_null() {
			// SAFETY: acl is owned here and not used after this free.
			unsafe { acl_free(acl) };
			return Err("io_error");
		}
		let bytes = if len > 0 {
			// SAFETY: text points to len initialized bytes returned by acl_to_text.
			unsafe { std::slice::from_raw_parts(text.cast::<u8>(), len as usize) }.to_vec()
		} else {
			Vec::new()
		};
		// SAFETY: both text and acl are owned allocations freed exactly once.
		unsafe {
			acl_free(text.cast());
			acl_free(acl);
		}
		Ok(Some(bytes))
	}

	fn snapshot_unix_metadata(fd: libc::c_int) -> Result<UnixMetadataSnapshot, &'static str> {
		// SAFETY: zero is a valid initialized representation for fstat output.
		let mut stat: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: fd is live and stat is writable.
		if unsafe { libc::fstat(fd, &mut stat) } != 0 {
			return Err("io_error");
		}
		if stat.st_mode & libc::S_IFMT != libc::S_IFREG {
			return Err("identity_mismatch");
		}
		let xattrs = snapshot_fd_xattrs(fd)?;
		#[cfg(target_os = "macos")]
		let acl = snapshot_darwin_acl_fd(fd)?;
		Ok(UnixMetadataSnapshot {
			dev: stat.st_dev as u64,
			ino: stat.st_ino as u64,
			nlink: stat.st_nlink as u64,
			mode: stat.st_mode as u32,
			uid: stat.st_uid as u32,
			gid: stat.st_gid as u32,
			size: stat.st_size as u64,
			mtime_ns: stat_mtime_ns(&stat),
			xattrs,
			#[cfg(target_os = "macos")]
			acl,
		})
	}

	fn open_predecessor_metadata_matches(
		parent_fd: libc::c_int,
		name: &CString,
		expected: &UnixMetadataSnapshot,
	) -> bool {
		let Ok((fd, _stat)) = open_publication_source(parent_fd, name) else {
			return false;
		};
		let matches = snapshot_unix_metadata(fd).ok().as_ref() == Some(expected);
		// SAFETY: fd is owned here and not used after this close.
		unsafe { libc::close(fd) };
		matches
	}

	fn exact_regular_match_stat(
		parent_fd: libc::c_int,
		name: &CString,
		identity: &ExactFileIdentity,
	) -> Result<Option<libc::stat>, &'static str> {
		// SAFETY: the retained parent descriptor and NUL-terminated name are live;
		// O_NOFOLLOW rejects a substituted symlink and O_NONBLOCK avoids blocking on
		// a substituted special file before fstat rejects it.
		let fd = unsafe {
			libc::openat(
				parent_fd,
				name.as_ptr(),
				libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
			)
		};
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		// SAFETY: this function exclusively owns the freshly opened descriptor.
		// Hash it directly; duplicating it shares the same file offset and adds no
		// authority.
		let file = unsafe { File::from_raw_fd(fd) };
		(|| -> Result<Option<libc::stat>, &'static str> {
			// SAFETY: zero is a valid initialized representation for fstat output.
			let mut opened: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: fd is live and opened is writable.
			if unsafe { libc::fstat(fd, &mut opened) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			if opened.st_mode & libc::S_IFMT != libc::S_IFREG {
				return Ok(None);
			}
			let digest = digest_exact_file(&file, identity.size)?;
			// Re-fstat after hashing so metadata changes during the digest cannot pass
			// using the pre-hash snapshot.
			// SAFETY: zero is a valid initialized representation for fstat output.
			let mut after: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: fd is live and after is writable.
			if unsafe { libc::fstat(fd, &mut after) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			// Linearize the pathname observation after descriptor hashing: the live name
			// must still resolve no-follow to the descriptor whose metadata and bytes were
			// checked above.
			// SAFETY: zero is a valid initialized representation for fstatat output.
			let mut named: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: parent_fd is live, name is NUL-terminated, and named is writable.
			if unsafe {
				libc::fstatat(parent_fd, name.as_ptr(), &mut named, libc::AT_SYMLINK_NOFOLLOW)
			} != 0
			{
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			let matches = after.st_mode & libc::S_IFMT == libc::S_IFREG
				&& after.st_dev as u64 == identity.dev
				&& after.st_ino as u64 == identity.ino
				&& after.st_size as u64 == identity.size
				&& stat_mtime_ns(&after) == i128::from(identity.mtime_ns)
				&& identity
					.ctime_ns
					.is_none_or(|ctime_ns| stat_ctime_ns(&after) == i128::from(ctime_ns))
				&& if identity.require_hard_link {
					after.st_nlink >= 2 && identity.nlink.is_none_or(|nlink| nlink >= 2)
				} else if identity.allow_hard_link {
					true
				} else {
					after.st_nlink == 1 && identity.nlink.is_none_or(|nlink| nlink == 1)
				} && identity.sha256.as_ref() == Some(&digest);
			if !read_stat_unchanged(&opened, &after)
				|| !matches
				|| !read_stat_unchanged(&after, &named)
			{
				return Ok(None);
			}
			Ok(Some(after))
		})()
	}

	fn exact_regular_matches(
		parent_fd: libc::c_int,
		name: &CString,
		identity: &ExactFileIdentity,
	) -> Result<bool, &'static str> {
		exact_regular_match_stat(parent_fd, name, identity).map(|stat| stat.is_some())
	}

	/// How long an exact replacement waits for another holder of the
	/// destination's `flock`, such as a managed transcript append. It runs on
	/// the JS thread inside a synchronous call, so it is bounded like the
	/// managed transcript lock (`recovery_fs::MANAGED_TRANSCRIPT_LOCK_BUDGET`).
	pub(super) const EXACT_REPLACE_LOCK_BUDGET: std::time::Duration =
		std::time::Duration::from_secs(2);

	enum ReplaceLockFailure {
		Busy,
		Failed,
		WriteDescriptorRequired,
	}

	/// Exclusive `flock` on the destination of an exact replacement, waiting at
	/// most [`EXACT_REPLACE_LOCK_BUDGET`]. A holder that never lets go (a peer
	/// stopped inside its own locked write) fails the replacement with the
	/// retryable `destination_busy` before anything is renamed; a descriptor
	/// that must be reopened for writing (Linux NFS remote `flock` emulation)
	/// reports [`ReplaceLockFailure::WriteDescriptorRequired`], and any other
	/// `flock` error is `lock_failed`.
	fn lock_replace_destination(fd: libc::c_int) -> Result<(), ReplaceLockFailure> {
		let deadline = std::time::Instant::now() + EXACT_REPLACE_LOCK_BUDGET;
		loop {
			#[cfg(test)]
			let interrupted = REPLACE_LOCK_ALWAYS_INTERRUPTED.get();
			#[cfg(not(test))]
			let interrupted = false;
			#[cfg(test)]
			let nfs_read_only = EMULATE_NFS_REMOTE_FLOCK.get() && !descriptor_is_writable(fd);
			#[cfg(not(test))]
			let nfs_read_only = false;
			let locked = if interrupted || nfs_read_only {
				false
			} else {
				// SAFETY: `fd` is the caller's live destination descriptor; the lock
				// goes with its close.
				(unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) }) == 0
			};
			if locked {
				return Ok(());
			}
			let errno = if interrupted {
				Some(libc::EINTR)
			} else if nfs_read_only {
				Some(libc::EBADF)
			} else {
				std::io::Error::last_os_error().raw_os_error()
			};
			if errno == Some(libc::EBADF) {
				return Err(ReplaceLockFailure::WriteDescriptorRequired);
			}
			if errno != Some(libc::EINTR) && errno != Some(libc::EWOULDBLOCK) {
				return Err(ReplaceLockFailure::Failed);
			}
			// Both an interrupted call (a FUSE filesystem can keep answering
			// EINTR) and a held lock count against the one deadline.
			if std::time::Instant::now() >= deadline {
				return Err(ReplaceLockFailure::Busy);
			}
			if errno == Some(libc::EWOULDBLOCK) {
				std::thread::sleep(std::time::Duration::from_millis(5));
			}
		}
	}

	#[cfg(test)]
	fn descriptor_is_writable(fd: libc::c_int) -> bool {
		// SAFETY: `fd` is a live descriptor owned by the caller; F_GETFL only reads
		// flags.
		let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
		flags >= 0 && (flags & libc::O_ACCMODE) != libc::O_RDONLY
	}

	#[cfg(test)]
	thread_local! {
		/// Every destination `flock` in this thread reads as interrupted.
		pub(super) static REPLACE_LOCK_ALWAYS_INTERRUPTED: std::cell::Cell<bool> =
			const { std::cell::Cell::new(false) };
		/// Emulates Linux NFS remote `flock` emulation, where the converted
		/// POSIX write lock rejects a read-only destination descriptor with EBADF.
		pub(super) static EMULATE_NFS_REMOTE_FLOCK: std::cell::Cell<bool> =
			const { std::cell::Cell::new(false) };
		/// Emulates NFS attribute caching where the local `fstat` result can report
		/// a stale link count or payload metadata.
		pub(super) static EMULATE_NFS_ATTRIBUTE_CACHE: std::cell::Cell<bool> =
			const { std::cell::Cell::new(false) };
	}

	/// Open and exclusively lock the destination inode of an exact replacement.
	/// Linux NFS emulates `flock` with an `fcntl` write lock, which requires a
	/// writable descriptor; retry the same no-follow open with `O_RDWR` only for
	/// that refusal. Exact identity checks after the lock still decide what may
	/// be replaced, and a destination that cannot be locked fails closed.
	fn open_replace_destination_lock(
		destination_parent: libc::c_int,
		destination_name: &CString,
		writable: bool,
	) -> Result<libc::c_int, &'static str> {
		let open = |flags: libc::c_int| {
			// SAFETY: the retained parent descriptor and NUL-terminated name are live;
			// O_NOFOLLOW rejects a substituted symlink and O_NONBLOCK avoids blocking on
			// a substituted special file before exact identity verification.
			unsafe {
				libc::openat(
					destination_parent,
					destination_name.as_ptr(),
					flags | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
				)
			}
		};
		let open_error = |errno: Option<i32>| {
			if errno == Some(libc::ELOOP) {
				"identity_mismatch"
			} else {
				"lock_failed"
			}
		};
		let descriptor = open(if writable {
			libc::O_RDWR
		} else {
			libc::O_RDONLY
		});
		if descriptor < 0 {
			return Err(open_error(std::io::Error::last_os_error().raw_os_error()));
		}
		match lock_replace_destination(descriptor) {
			Ok(()) => return Ok(descriptor),
			Err(ReplaceLockFailure::Busy) => {
				// SAFETY: `descriptor` is owned here and not used after the close.
				unsafe { libc::close(descriptor) };
				return Err("destination_busy");
			},
			Err(ReplaceLockFailure::Failed) => {
				// SAFETY: `descriptor` is owned here and not used after the close.
				unsafe { libc::close(descriptor) };
				return Err("lock_failed");
			},
			Err(ReplaceLockFailure::WriteDescriptorRequired) => {
				// SAFETY: `descriptor` is owned here and not used after the close.
				unsafe { libc::close(descriptor) };
			},
		}
		let descriptor = open(libc::O_RDWR);
		if descriptor < 0 {
			return Err(open_error(std::io::Error::last_os_error().raw_os_error()));
		}
		match lock_replace_destination(descriptor) {
			Ok(()) => Ok(descriptor),
			Err(ReplaceLockFailure::Busy) => {
				// SAFETY: `descriptor` is owned here and not used after the close.
				unsafe { libc::close(descriptor) };
				Err("destination_busy")
			},
			Err(ReplaceLockFailure::Failed | ReplaceLockFailure::WriteDescriptorRequired) => {
				// SAFETY: `descriptor` is owned here and not used after the close.
				unsafe { libc::close(descriptor) };
				Err("lock_failed")
			},
		}
	}

	pub(super) fn exact_replace_path(
		source_path: &Path,
		destination_path: &Path,
		expected_source: &ExactFileIdentity,
		expected_destination: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		exact_replace_path_with_security(
			source_path,
			destination_path,
			expected_source,
			expected_destination,
			false,
		)
	}

	pub(super) fn exact_replace_path_with_retry_limit(
		source_path: &Path,
		destination_path: &Path,
		expected_source: &ExactFileIdentity,
		expected_destination: &ExactFileIdentity,
		_transient_retry_limit: Option<u32>,
	) -> NativeExactUnlinkResult {
		exact_replace_path(source_path, destination_path, expected_source, expected_destination)
	}

	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "the exact transaction retains all parent and file descriptors until terminal \
		          verification"
	)]
	pub(super) fn exact_replace_path_with_security(
		source_path: &Path,
		destination_path: &Path,
		expected_source: &ExactFileIdentity,
		expected_destination: &ExactFileIdentity,
		owner_only: bool,
	) -> NativeExactUnlinkResult {
		if source_path == destination_path {
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		if expected_source.directory
			|| expected_source.detach_only
			|| expected_destination.directory
			|| expected_destination.detach_only
			|| expected_source.parent_dev != expected_destination.parent_dev
			|| expected_source.parent_ino != expected_destination.parent_ino
		{
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		let (source_parent, source_name) = match open_parent_no_follow(source_path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		let (destination_parent, destination_name) = match open_parent_no_follow(destination_path) {
			Ok(value) => value,
			Err(result) => {
				unsafe { libc::close(source_parent) };
				return *result;
			},
		};
		if source_name == destination_name {
			unsafe {
				libc::close(source_parent);
				libc::close(destination_parent);
			}
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		let destination_lock =
			match open_replace_destination_lock(destination_parent, &destination_name, false) {
				Ok(descriptor) => descriptor,
				Err(code) => {
					unsafe {
						libc::close(source_parent);
						libc::close(destination_parent);
					}
					return NativeExactUnlinkResult::failure(code);
				},
			};
		let result = (|| {
			for (parent, identity) in
				[(source_parent, expected_source), (destination_parent, expected_destination)]
			{
				let Some((dev, ino)) = identity.parent_dev.zip(identity.parent_ino) else {
					return NativeExactUnlinkResult::failure("parent_mismatch");
				};
				let mut stat: libc::stat = unsafe { std::mem::zeroed() };
				if unsafe { libc::fstat(parent, &mut stat) } != 0
					|| stat.st_dev as u64 != dev
					|| stat.st_ino as u64 != ino
				{
					return NativeExactUnlinkResult::failure("parent_mismatch");
				}
			}
			let locked_predecessor_matches = || {
				fstat(destination_lock).is_ok_and(|stat| {
					i128::from(stat.st_dev) == i128::from(expected_destination.dev)
						&& i128::from(stat.st_ino) == i128::from(expected_destination.ino)
						&& stat.st_size as u64 == expected_destination.size
						&& stat.st_nlink == 1
						&& Some(stat_ctime_ns(&stat)) == expected_destination.ctime_ns.map(i128::from)
				})
			};
			if owner_only && !locked_predecessor_matches() {
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
			let destination_metadata_before =
				match open_publication_source(destination_parent, &destination_name) {
					Ok((fd, _stat)) => {
						let snapshot = snapshot_unix_metadata(fd);
						// SAFETY: fd is owned here and not used after this close.
						unsafe { libc::close(fd) };
						match snapshot {
							Ok(snapshot) => snapshot,
							Err(code) => return NativeExactUnlinkResult::failure(code),
						}
					},
					Err(code) => return NativeExactUnlinkResult::failure(code),
				};
			if !matches!(exact_regular_matches(source_parent, &source_name, expected_source), Ok(true))
				|| !matches!(
					exact_regular_matches(destination_parent, &destination_name, expected_destination),
					Ok(true)
				) {
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
			let (source_fd, source_stat) = match open_publication_source(source_parent, &source_name) {
				Ok(value) => value,
				Err(code) => return NativeExactUnlinkResult::failure(code),
			};
			let private_name = CString::new(format!(
				".gjc-exact-replace-source-{:x}-{:x}-{:x}",
				expected_source.dev,
				expected_source.ino,
				std::process::id(),
			))
			.expect("private exact replacement name contains no NUL");
			let private_path = source_path.with_file_name(private_name.to_string_lossy().as_ref());
			let mut pinned_source_identity = expected_source.clone();
			pinned_source_identity.nlink = None;
			pinned_source_identity.allow_hard_link = true;
			pinned_source_identity.ctime_ns = None;
			let mut expected_destination_post_exchange = expected_destination.clone();
			expected_destination_post_exchange.ctime_ns = None;
			let link_result =
				link_no_replace(source_parent, &source_name, source_parent, &private_name);
			let pinned = matches!(link_result, Ok(()))
				&& published_matches_open_source(source_parent, &private_name, &source_stat)
				&& matches!(
					exact_regular_matches(source_parent, &private_name, &pinned_source_identity),
					Ok(true)
				);
			// SAFETY: keep the original descriptor alive through exchange and cleanup.
			let source = unsafe { File::from_raw_fd(source_fd) };
			if !pinned {
				if link_result.is_ok() {
					let _ = cleanup_substituted_publication(source_parent, &private_name, &private_path);
				}
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
			#[cfg(test)]
			pause_before_exchange_for_test();
			if owner_only
				&& (!destination_path.parent().is_some_and(|parent| {
					verify_owner_only_fd_security(parent, "directory", destination_parent).ok
				}) || !verify_owner_only_fd_security(destination_path, "file", destination_lock).ok
					|| !locked_predecessor_matches())
			{
				// The private name may have changed since pinning. Only the pinned
				// generation authorizes a bounded digest and removal of this link.
				pinned_source_identity.quarantine_name = Some(format!(
					".gjc-exact-replace-source-cleanup-{:x}-{:x}",
					expected_source.ino,
					std::process::id(),
				));
				let cleanup =
					exact_unlink_at(source_parent, private_name, &private_path, &pinned_source_identity);
				let mut denied = NativeExactUnlinkResult::failure("identity_mismatch");
				if !cleanup.ok {
					denied.detached_path = cleanup.detached_path;
					denied.retained_placeholder_path = cleanup.retained_placeholder_path;
					denied.retained_unknown_path = cleanup.retained_unknown_path;
					if denied.detached_path.is_none() && denied.retained_unknown_path.is_none() {
						denied.retained_unknown_path = Some(private_path.to_string_lossy().into_owned());
					}
				}
				return denied;
			}
			if let Err(code) =
				rename_exchange(source_parent, destination_parent, &private_name, &destination_name)
			{
				let _ = cleanup_substituted_publication(source_parent, &private_name, &private_path);
				return NativeExactUnlinkResult::failure(code);
			}
			#[cfg(test)]
			pause_exact_replace_after_exchange_for_test();
			if !matches!(
				exact_regular_matches(destination_parent, &destination_name, &pinned_source_identity),
				Ok(true)
			) || !matches!(
				exact_regular_matches(
					source_parent,
					&private_name,
					&expected_destination_post_exchange
				),
				Ok(true)
			) || !open_predecessor_metadata_matches(
				source_parent,
				&private_name,
				&destination_metadata_before,
			) {
				return NativeExactUnlinkResult::detached_failure_with_unknown(
					"identity_mismatch",
					private_path.to_string_lossy().into_owned(),
					destination_path.to_string_lossy().into_owned(),
				);
			}
			let mut source_cleanup_identity = expected_source.clone();
			source_cleanup_identity.nlink = None;
			source_cleanup_identity.allow_hard_link = true;
			source_cleanup_identity.ctime_ns = None;
			source_cleanup_identity.quarantine_name = Some(format!(
				".gjc-exact-replace-source-cleanup-{:x}-{:x}",
				expected_source.ino,
				std::process::id(),
			));
			let source_cleanup = exact_unlink_at_with_scrub(
				source_parent,
				source_name.clone(),
				source_path,
				&source_cleanup_identity,
				ScrubDisposition::Retain,
				Some((&source, &mut pinned_source_identity.ctime_ns)),
			);
			let mut destination_cleanup_identity = expected_destination.clone();
			destination_cleanup_identity.ctime_ns = None;
			destination_cleanup_identity.quarantine_name = Some(format!(
				".gjc-exact-replace-destination-{:x}-{:x}",
				expected_destination.ino,
				std::process::id(),
			));
			let destination_cleanup = exact_unlink_at_with_scrub(
				source_parent,
				private_name,
				&private_path,
				&destination_cleanup_identity,
				ScrubDisposition::RemovePredecessor,
				None,
			);
			let cleanup_accepted = |cleanup: &NativeExactUnlinkResult| {
				cleanup.ok
					|| (cleanup.code.as_deref() == Some("cleanup_pending")
						&& cleanup.payload_durable == Some(true)
						&& cleanup.retained_successor_path.is_none()
						&& cleanup.retained_unknown_path.is_none())
			};
			if !cleanup_accepted(&destination_cleanup) {
				return destination_cleanup.with_retained_successor_and_expected_detached(
					destination_path.to_string_lossy().into_owned(),
					private_path.to_string_lossy().into_owned(),
				);
			}
			if !cleanup_accepted(&source_cleanup) || pinned_source_identity.ctime_ns.is_none() {
				return NativeExactUnlinkResult::retained_successor_failure(
					"identity_mismatch",
					destination_path.to_string_lossy().into_owned(),
				);
			}
			#[cfg(test)]
			pause_exact_replace_before_final_verify_for_test();
			if fsync_root_parent(source_parent).is_err() {
				return NativeExactUnlinkResult::retained_successor_failure(
					"durability_failed",
					destination_path.to_string_lossy().into_owned(),
				);
			}
			let Some(stat) = verified_publication(
				destination_parent,
				&destination_name,
				&source,
				&pinned_source_identity,
			) else {
				return NativeExactUnlinkResult::detached_failure_with_unknown(
					"identity_mismatch",
					source_path.to_string_lossy().into_owned(),
					destination_path.to_string_lossy().into_owned(),
				);
			};
			let mut result = NativeExactUnlinkResult::success();
			result.identity = Some(publication_identity(&stat));
			result
		})();
		unsafe {
			libc::close(destination_lock);
			libc::close(source_parent);
			libc::close(destination_parent);
		}
		result
	}

	/// Owner/no-shared-write/ACL-absence check for an executable-file candidate.
	/// Unlike [`revalidate_authority`]'s config-file counterpart, this never
	/// requires owner-only `0600`/`0700`: an executable regularly ships `0755`
	/// (world read+execute), so only group/other **write** bits and any
	/// extended ACL grant are refused.
	fn verify_executable_ownership_no_shared_write(
		parent_fd: libc::c_int,
		name: &CString,
	) -> Result<(), &'static str> {
		// SAFETY: parent_fd is live and name is a validated NUL-terminated
		// component; O_NOFOLLOW rejects a substituted symlink and O_NONBLOCK avoids
		// blocking on a substituted special file before fstat rejects it.
		let fd = unsafe {
			libc::openat(
				parent_fd,
				name.as_ptr(),
				libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
			)
		};
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		let result = (|| {
			// SAFETY: zero is a valid initialized representation for fstat output.
			let mut stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: fd is live and stat is writable for the duration of the call.
			if unsafe { libc::fstat(fd, &mut stat) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			// SAFETY: geteuid has no preconditions and only reads process credentials.
			if stat.st_uid != unsafe { libc::geteuid() } {
				return Err("owner_mismatch");
			}
			// Group/other WRITE bits only; 0755 (world read+execute) is a valid
			// executable mode and must not be rejected here.
			if stat.st_mode & 0o022 != 0 {
				return Err("shared_writable");
			}
			// SAFETY: fd is live; the returned descriptor is checked before ownership
			// transfer.
			let duplicated = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
			if duplicated < 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			// SAFETY: duplicated is a newly owned descriptor returned by
			// F_DUPFD_CLOEXEC.
			let file = unsafe { File::from_raw_fd(duplicated) };
			// Reuse the shared crate-level ACL-absence helper (owned by Main) rather
			// than re-deriving ACL evidence here.
			super::verify_descriptor_acl_absent(&file, false).map_err(|code| match code.as_str() {
				"acl_present" => "acl_present",
				"acl_denied" => "acl_denied",
				"acl_io_error" => "acl_io_error",
				"acl_malformed" => "acl_malformed",
				_ => "acl_unavailable",
			})
		})();
		// SAFETY: this function owns fd exactly once.
		unsafe { libc::close(fd) };
		result
	}

	/// D4-safe in-place replacement. Reuses [`exact_replace_path`]'s validated
	/// preflight identity checks, but the exchange itself uses the
	/// caller-preauthorized `backup_name` directly as the source-pin slot, so
	/// the retired predecessor lands intact at exactly the caller-recorded
	/// `backup_name` in the same rename that publishes the successor -- never
	/// truncated, never unlinked, and never staged under an unrecorded
	/// process-ID-derived private name a crash between pin and exchange could
	/// leave uncustodied. An occupied `backup_name` is refused (precheck below)
	/// before anything is pinned, so a process still mapped from (or about to
	/// re-exec) the old bytes is never harmed and a foreign occupant is never
	/// overwritten.
	#[expect(
		clippy::undocumented_unsafe_blocks,
		reason = "retained replacement uses validated parent and file descriptors through final \
		          verification"
	)]
	pub(super) fn exact_replace_retained(
		source_path: &Path,
		destination_path: &Path,
		backup_name: &str,
		expected_source: &ExactFileIdentity,
		expected_destination: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		if source_path == destination_path {
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		// Hard-linked source/destination objects are always rejected: a payload
		// swap assumes exclusive ownership of the bytes being retired or
		// published, which a second live hardlink to either object would violate.
		if expected_source.directory
			|| expected_source.detach_only
			|| expected_source.allow_hard_link
			|| expected_destination.directory
			|| expected_destination.detach_only
			|| expected_destination.allow_hard_link
		{
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		if expected_source.parent_dev != expected_destination.parent_dev
			|| expected_source.parent_ino != expected_destination.parent_ino
		{
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let Ok(backup_name) = CString::new(backup_name) else {
			return NativeExactUnlinkResult::failure("invalid_request");
		};
		let (source_parent, source_name) = match open_parent_no_follow(source_path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		let (destination_parent, destination_name) = match open_parent_no_follow(destination_path) {
			Ok(value) => value,
			Err(result) => {
				unsafe { libc::close(source_parent) };
				return *result;
			},
		};
		if source_name == destination_name {
			unsafe {
				libc::close(source_parent);
				libc::close(destination_parent);
			}
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		let destination_lock =
			match open_replace_destination_lock(destination_parent, &destination_name, false) {
				Ok(descriptor) => descriptor,
				Err(code) => {
					unsafe {
						libc::close(source_parent);
						libc::close(destination_parent);
					}
					return NativeExactUnlinkResult::failure(code);
				},
			};
		let result = (|| {
			for (parent, identity) in
				[(source_parent, expected_source), (destination_parent, expected_destination)]
			{
				let Some((dev, ino)) = identity.parent_dev.zip(identity.parent_ino) else {
					return NativeExactUnlinkResult::failure("parent_mismatch");
				};
				let mut stat: libc::stat = unsafe { std::mem::zeroed() };
				if unsafe { libc::fstat(parent, &mut stat) } != 0
					|| stat.st_dev as u64 != dev
					|| stat.st_ino as u64 != ino
				{
					return NativeExactUnlinkResult::failure("parent_mismatch");
				}
			}
			if !matches!(exact_regular_matches(source_parent, &source_name, expected_source), Ok(true))
				|| !matches!(
					exact_regular_matches(destination_parent, &destination_name, expected_destination),
					Ok(true)
				) {
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
			for (parent, name) in
				[(source_parent, &source_name), (destination_parent, &destination_name)]
			{
				if let Err(code) = verify_executable_ownership_no_shared_write(parent, name) {
					return NativeExactUnlinkResult::failure(code);
				}
			}
			let mut backup_stat: libc::stat = unsafe { std::mem::zeroed() };
			if unsafe {
				libc::fstatat(
					destination_parent,
					backup_name.as_ptr(),
					&mut backup_stat,
					libc::AT_SYMLINK_NOFOLLOW,
				)
			} == 0
			{
				return NativeExactUnlinkResult::failure("quarantine_collision");
			}
			if std::io::Error::last_os_error().raw_os_error() != Some(libc::ENOENT) {
				return NativeExactUnlinkResult::failure("io_error");
			}
			let (source_fd, source_stat) = match open_publication_source(source_parent, &source_name) {
				Ok(value) => value,
				Err(code) => return NativeExactUnlinkResult::failure(code),
			};
			// Pin the source directly into the caller-preauthorized `backup_name` slot
			// instead of a process-ID-derived private name: an interrupted process
			// between this link and the exchange below leaves `backup_name` holding an
			// *extra hardlink of the still-unpublished successor* (not yet the retired
			// predecessor), with the original destination untouched -- a state fully
			// described by the caller's own recorded name, never an unrecorded custody
			// path. The existing `quarantine_collision` precheck above already refuses
			// to resume into an occupied `backup_name`, so a replay after this crash
			// window fails closed rather than silently reinterpreting the debris.
			let backup_path = destination_path.with_file_name(backup_name.to_string_lossy().as_ref());
			let mut pinned_source_identity = expected_source.clone();
			pinned_source_identity.nlink = None;
			pinned_source_identity.allow_hard_link = true;
			let link_result =
				link_no_replace(source_parent, &source_name, destination_parent, &backup_name);
			let pinned = matches!(link_result, Ok(()))
				&& published_matches_open_source(destination_parent, &backup_name, &source_stat)
				&& matches!(
					exact_regular_matches(destination_parent, &backup_name, &pinned_source_identity),
					Ok(true)
				);
			unsafe { libc::close(source_fd) };
			if !pinned {
				if link_result.is_ok() {
					let _ =
						cleanup_substituted_publication(destination_parent, &backup_name, &backup_path);
				}
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
			#[cfg(test)]
			pause_before_exchange_for_test();
			// Exchange backup_name<->destination_name directly: retired predecessor
			// bytes land at the caller-recorded `backup_name` in the very same
			// namespace mutation that publishes the successor. There is no further
			// "move to backup" step after this point, so no unrecorded custody window
			// exists once the exchange has committed.
			if let Err(code) =
				rename_exchange(destination_parent, destination_parent, &backup_name, &destination_name)
			{
				let _ = cleanup_substituted_publication(destination_parent, &backup_name, &backup_path);
				return NativeExactUnlinkResult::failure(code);
			}
			#[cfg(test)]
			pause_exact_replace_after_exchange_for_test();
			if !matches!(
				exact_regular_matches(destination_parent, &destination_name, &pinned_source_identity),
				Ok(true)
			) || !matches!(
				exact_regular_matches(destination_parent, &backup_name, expected_destination),
				Ok(true)
			) {
				return NativeExactUnlinkResult::detached_failure_with_unknown(
					"identity_mismatch",
					backup_path.to_string_lossy().into_owned(),
					destination_path.to_string_lossy().into_owned(),
				);
			}
			// The staging name is now an extra hardlink of the *live* successor (its
			// inode is the same one now published at `destination_name`), not the
			// retired predecessor, so removing it never touches payload bytes still
			// reachable through the destination name. The retired predecessor already
			// landed directly at `backup_name` in the exchange above -- there is no
			// separate retirement rename left to perform or to fail.
			let mut source_cleanup_identity = expected_source.clone();
			source_cleanup_identity.nlink = None;
			source_cleanup_identity.allow_hard_link = true;
			source_cleanup_identity.ctime_ns = None;
			source_cleanup_identity.quarantine_name = Some(format!(
				".gjc-exact-replace-retained-source-cleanup-{:x}-{:x}",
				expected_source.ino,
				std::process::id(),
			));
			let source_cleanup = exact_unlink_at(
				source_parent,
				source_name.clone(),
				source_path,
				&source_cleanup_identity,
			);
			let cleanup_accepted = |cleanup: &NativeExactUnlinkResult| {
				cleanup.ok
					|| (cleanup.code.as_deref() == Some("cleanup_pending")
						&& cleanup.payload_durable == Some(true)
						&& cleanup.retained_successor_path.is_none()
						&& cleanup.retained_unknown_path.is_none())
			};
			if !cleanup_accepted(&source_cleanup) {
				return NativeExactUnlinkResult::retained_successor_failure(
					"identity_mismatch",
					destination_path.to_string_lossy().into_owned(),
				);
			}
			#[cfg(test)]
			pause_exact_replace_before_final_verify_for_test();
			// source_parent and destination_parent were both verified above to
			// resolve to the identical directory identity, so a single fsync durably
			// covers both the destination-name publish and the backup-name retire.
			if fsync_root_parent(source_parent).is_err() {
				return NativeExactUnlinkResult::failure("durability_failed")
					.with_retained_successor_and_expected_detached(
						destination_path.to_string_lossy().into_owned(),
						backup_path.to_string_lossy().into_owned(),
					);
			}
			if !matches!(
				exact_regular_matches(destination_parent, &destination_name, expected_source),
				Ok(true)
			) || !matches!(
				exact_regular_matches(destination_parent, &backup_name, expected_destination),
				Ok(true)
			) {
				return NativeExactUnlinkResult::detached_failure_with_unknown(
					"identity_mismatch",
					backup_path.to_string_lossy().into_owned(),
					destination_path.to_string_lossy().into_owned(),
				);
			}
			NativeExactUnlinkResult::detached(backup_path.to_string_lossy().into_owned())
		})();
		unsafe {
			libc::close(destination_lock);
			libc::close(source_parent);
			libc::close(destination_parent);
		}
		result
	}

	pub(super) fn exact_restore(
		detached_path: &Path,
		original_path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		if detached_path.parent() != original_path.parent() {
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let (parent_fd, detached_name) = match open_parent_no_follow(detached_path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		if let Some((expected_parent_dev, expected_parent_ino)) =
			identity.parent_dev.zip(identity.parent_ino)
		{
			// SAFETY: zero is valid initialized storage for fstat output.
			let mut parent_stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: parent_fd is the live retained parent descriptor.
			if unsafe { libc::fstat(parent_fd, &mut parent_stat) } != 0
				|| parent_stat.st_dev as u64 != expected_parent_dev
				|| parent_stat.st_ino as u64 != expected_parent_ino
			{
				// SAFETY: this branch owns parent_fd exactly once.
				unsafe { libc::close(parent_fd) };
				return NativeExactUnlinkResult::failure("parent_mismatch");
			}
		}
		let Some(original_name_bytes) = original_path.file_name().map(|name| name.as_bytes()) else {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure("io_error");
		};
		let Ok(original_name) = CString::new(original_name_bytes) else {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure("io_error");
		};
		let expected_kind = if identity.directory {
			libc::S_IFDIR
		} else {
			libc::S_IFREG
		};
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut detached: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor and CString are live; the initialized output struct is
		// writable.
		let matches = unsafe {
			libc::fstatat(parent_fd, detached_name.as_ptr(), &mut detached, libc::AT_SYMLINK_NOFOLLOW)
		} == 0 && detached.st_mode & libc::S_IFMT == expected_kind
			&& detached.st_dev as u64 == identity.dev
			&& detached.st_ino as u64 == identity.ino
			&& detached.st_size as u64 == identity.size
			&& stat_mtime_ns(&detached) == i128::from(identity.mtime_ns)
			&& (identity.directory
				|| digest_openat(parent_fd, &detached_name, identity.size)
					.ok()
					.as_ref() == identity.sha256.as_ref());
		if !matches {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if !identity.directory && detached.st_nlink != 1 {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		// Revalidate the name immediately before commit; rename_no_replace remains the
		// only namespace mutation and any observed substitution fails closed.
		// SAFETY: zero is valid initialized storage for fstatat output.
		let mut current: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: parent_fd and detached_name remain live for this no-follow probe.
		let current_matches = unsafe {
			libc::fstatat(parent_fd, detached_name.as_ptr(), &mut current, libc::AT_SYMLINK_NOFOLLOW)
		} == 0 && current.st_mode & libc::S_IFMT == expected_kind
			&& current.st_dev as u64 == identity.dev
			&& current.st_ino as u64 == identity.ino
			&& current.st_size as u64 == identity.size
			&& stat_mtime_ns(&current) == i128::from(identity.mtime_ns)
			&& (identity.directory
				|| digest_openat(parent_fd, &detached_name, identity.size)
					.ok()
					.as_ref() == identity.sha256.as_ref());
		if !current_matches {
			// SAFETY: this branch owns the live parent descriptor exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		let placeholder =
			match create_exchange_placeholder(parent_fd, &original_name, identity.directory) {
				Ok(placeholder) => placeholder,
				Err(code) => {
					// SAFETY: this branch owns the live descriptor and closes it exactly once.
					unsafe { libc::close(parent_fd) };
					return NativeExactUnlinkResult::failure(if code == "quarantine_collision" {
						"collision"
					} else {
						code
					});
				},
			};
		if let Err(code) = rename_exchange(parent_fd, parent_fd, &detached_name, &original_name) {
			let _ = remove_exchange_placeholder(parent_fd, &original_name, placeholder);
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure(code);
		}
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut restored: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor and CString are live; the initialized output struct is
		// writable.
		let restored_matches = unsafe {
			libc::fstatat(parent_fd, original_name.as_ptr(), &mut restored, libc::AT_SYMLINK_NOFOLLOW)
		} == 0 && restored.st_mode & libc::S_IFMT == expected_kind
			&& restored.st_dev as u64 == identity.dev
			&& restored.st_ino as u64 == identity.ino
			&& restored.st_size as u64 == identity.size
			&& stat_mtime_ns(&restored) == i128::from(identity.mtime_ns)
			&& (identity.directory
				|| digest_openat(parent_fd, &original_name, identity.size)
					.ok()
					.as_ref() == identity.sha256.as_ref());
		if !restored_matches {
			let restored =
				rename_no_replace(parent_fd, parent_fd, &original_name, &detached_name).is_ok();
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent_fd) };
			return NativeExactUnlinkResult::failure(if restored {
				"identity_mismatch"
			} else {
				"restore_failed"
			});
		}
		match remove_exchange_placeholder(parent_fd, &detached_name, placeholder) {
			ExchangePlaceholderRemoval::Removed => {},
			ExchangePlaceholderRemoval::RetainedMismatch(retained_name) => {
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent_fd) };
				return NativeExactUnlinkResult::retained_unknown_failure(
					"cleanup_pending",
					retained_name.to_string_lossy().into_owned(),
				);
			},
			ExchangePlaceholderRemoval::RetainedFailure(retained_name, _) => {
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent_fd) };
				return NativeExactUnlinkResult::retained_placeholder_failure(
					"cleanup_pending",
					retained_name.to_string_lossy().into_owned(),
				);
			},
			ExchangePlaceholderRemoval::Failed => {
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent_fd) };
				return NativeExactUnlinkResult::retained_unknown_failure(
					"cleanup_pending",
					detached_path.to_string_lossy().into_owned(),
				);
			},
		}
		// SAFETY: this branch owns the live descriptor and closes it exactly once.
		unsafe { libc::close(parent_fd) };
		NativeExactUnlinkResult::success()
	}
	fn hex_digest(bytes: [u8; 32]) -> String {
		bytes.iter().fold(String::new(), |mut digest, byte| {
			write!(&mut digest, "{byte:02x}").expect("writing to String cannot fail");
			digest
		})
	}

	fn entry_from_stat(
		relative_path: String,
		stat: &libc::stat,
		kind: &str,
		digest: Option<String>,
	) -> NativeDirectoryTreeEntry {
		NativeDirectoryTreeEntry {
			relative_path,
			kind: kind.to_owned(),
			dev: stat.st_dev.to_string(),
			quarantine_dev: None,
			ino: stat.st_ino.to_string(),
			nlink: stat.st_nlink.to_string(),
			size: (stat.st_size as u64).to_string(),
			mtime_ns: stat_mtime_ns(stat).to_string(),
			ctime_ns: stat_ctime_ns(stat).to_string(),
			sha256: digest,
		}
	}

	fn clear_errno() {
		#[cfg(any(target_os = "linux", target_os = "android"))]
		// SAFETY: the platform accessor returns this thread's valid errno pointer.
		unsafe {
			*libc::__errno_location() = 0;
		}
		#[cfg(any(target_os = "macos", target_os = "ios"))]
		// SAFETY: the platform accessor returns this thread's valid errno pointer.
		unsafe {
			*libc::__error() = 0;
		}
	}

	fn current_errno() -> i32 {
		#[cfg(any(target_os = "linux", target_os = "android"))]
		// SAFETY: the platform accessor returns this thread's valid errno pointer.
		unsafe {
			return *libc::__errno_location();
		}
		#[cfg(any(target_os = "macos", target_os = "ios"))]
		// SAFETY: the platform accessor returns this thread's valid errno pointer.
		unsafe {
			return *libc::__error();
		}
		#[allow(unreachable_code, reason = "every supported platform returns from its errno branch")]
		0
	}

	fn directory_names(fd: libc::c_int) -> Result<Vec<Vec<u8>>, &'static str> {
		let current = c".";
		// SAFETY: `fd` is live and `.` resolves the same directory with an independent
		// stream offset for each validation or scrub pass.
		let duplicate = unsafe {
			libc::openat(
				fd,
				current.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
			)
		};
		if duplicate < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		// SAFETY: ownership of the live duplicate transfers to DIR on success.
		let directory = unsafe { libc::fdopendir(duplicate) };
		if directory.is_null() {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(duplicate) };
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		let mut names = Vec::new();
		loop {
			clear_errno();
			// SAFETY: the DIR pointer is live until its matching closedir call.
			let entry = unsafe { libc::readdir(directory) };
			if entry.is_null() {
				let errno = current_errno();
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::closedir(directory) };
				if errno == 0 {
					return Ok(names);
				}
				return Err(security_code(&std::io::Error::from_raw_os_error(errno)));
			}
			// SAFETY: readdir returned a live dirent with a NUL-terminated name.
			let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes();
			if name != b"." && name != b".." {
				names.push(name.to_vec());
			}
		}
	}

	#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "ios"))]
	fn directory_is_empty(fd: libc::c_int) -> Result<bool, &'static str> {
		let current = c".";
		// SAFETY: `fd` is live and `.` resolves the same directory with an independent
		// stream offset for this bounded observation.
		let duplicate = unsafe {
			libc::openat(
				fd,
				current.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
			)
		};
		if duplicate < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		// SAFETY: ownership of the live duplicate transfers to DIR on success.
		let directory = unsafe { libc::fdopendir(duplicate) };
		if directory.is_null() {
			let error = std::io::Error::last_os_error();
			// SAFETY: fdopendir failed, so this branch still owns the descriptor.
			unsafe { libc::close(duplicate) };
			return Err(security_code(&error));
		}
		loop {
			clear_errno();
			// SAFETY: the DIR pointer is live until its matching closedir call.
			let entry = unsafe { libc::readdir(directory) };
			if entry.is_null() {
				let errno = current_errno();
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::closedir(directory) };
				return if errno == 0 {
					Ok(true)
				} else {
					Err(security_code(&std::io::Error::from_raw_os_error(errno)))
				};
			}
			// SAFETY: readdir returned a live dirent with a NUL-terminated name.
			let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes();
			if name != b"." && name != b".." {
				// Stop immediately: do not retain, stat, open, or descend into this child.
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::closedir(directory) };
				return Ok(false);
			}
		}
	}

	#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "ios"))]
	fn directory_entry_from_fd(fd: libc::c_int) -> Result<NativeDirectoryTreeEntry, &'static str> {
		// SAFETY: zero initializes this output-only C stat structure before fstat fills
		// it.
		let mut stat: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor is live and the initialized output struct is writable.
		if unsafe { libc::fstat(fd, &mut stat) } != 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		if stat.st_mode & libc::S_IFMT != libc::S_IFDIR {
			return Err("not_directory");
		}
		Ok(entry_from_stat(String::new(), &stat, "directory", None))
	}

	#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "ios"))]
	fn directory_entry_at(
		parent_fd: libc::c_int,
		name: &CString,
	) -> Result<NativeDirectoryTreeEntry, &'static str> {
		// SAFETY: zero initializes this output-only C stat structure before fstatat
		// fills it.
		let mut stat: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the parent descriptor and name are live, and the output struct is
		// writable.
		if unsafe { libc::fstatat(parent_fd, name.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) }
			!= 0
		{
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		match stat.st_mode & libc::S_IFMT {
			libc::S_IFLNK => return Err("reparse_point"),
			libc::S_IFDIR => {},
			_ => return Err("not_directory"),
		}
		Ok(entry_from_stat(String::new(), &stat, "directory", None))
	}

	#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "ios"))]
	pub(super) fn snapshot_empty_directory(path: &Path) -> NativeDirectoryTreeResult {
		let (parent_fd, name) = match open_parent_no_follow(path) {
			Ok(value) => value,
			Err(result) => {
				return NativeDirectoryTreeResult::failure(
					result.code.as_deref().unwrap_or("io_error"),
				);
			},
		};
		// SAFETY: ownership of the live descriptor transfers to File exactly once.
		let parent = unsafe { File::from_raw_fd(parent_fd) };
		let parent_entry = match directory_entry_from_fd(parent.as_raw_fd()) {
			Ok(entry) => entry,
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		};
		// SAFETY: the live descriptor, where used, and NUL-terminated path remain
		// valid.
		let root_fd = unsafe {
			libc::openat(
				parent.as_raw_fd(),
				name.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
			)
		};
		if root_fd < 0 {
			return NativeDirectoryTreeResult::failure(
				security_code(&std::io::Error::last_os_error()),
			);
		}
		// SAFETY: ownership of the live descriptor transfers to File exactly once.
		let root = unsafe { File::from_raw_fd(root_fd) };
		let root_entry = match directory_entry_from_fd(root.as_raw_fd()) {
			Ok(entry) => entry,
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		};
		match directory_is_empty(root.as_raw_fd()) {
			Ok(true) => {},
			Ok(false) => return NativeDirectoryTreeResult::failure("directory_not_empty"),
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		}

		let (final_parent_fd, final_name) = match open_parent_no_follow(path) {
			Ok(value) => value,
			Err(result) => {
				return NativeDirectoryTreeResult::failure(
					result.code.as_deref().unwrap_or("io_error"),
				);
			},
		};
		// SAFETY: ownership of the live descriptor transfers to File exactly once.
		let final_parent = unsafe { File::from_raw_fd(final_parent_fd) };
		let final_parent_entry = match directory_entry_from_fd(final_parent.as_raw_fd()) {
			Ok(entry) => entry,
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		};
		if final_name != name
			|| final_parent_entry.dev != parent_entry.dev
			|| final_parent_entry.ino != parent_entry.ino
		{
			return NativeDirectoryTreeResult::failure("identity_mismatch");
		}
		match directory_is_empty(root.as_raw_fd()) {
			Ok(true) => {},
			Ok(false) => return NativeDirectoryTreeResult::failure("directory_not_empty"),
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		}
		let current_root = match directory_entry_from_fd(root.as_raw_fd()) {
			Ok(entry) => entry,
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		};
		let named_root = match directory_entry_at(final_parent.as_raw_fd(), &final_name) {
			Ok(entry) => entry,
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		};
		if current_root != root_entry || named_root != root_entry {
			return NativeDirectoryTreeResult::failure("identity_mismatch");
		}
		NativeDirectoryTreeResult::success(NativeDirectoryTreeSnapshot {
			root_dev: root_entry.dev.clone(),
			root_ino: root_entry.ino.clone(),
			entries:  vec![root_entry],
		})
	}

	#[cfg(not(any(
		target_os = "linux",
		target_os = "android",
		target_os = "macos",
		target_os = "ios"
	)))]
	pub(super) fn snapshot_empty_directory(_: &Path) -> NativeDirectoryTreeResult {
		NativeDirectoryTreeResult::failure("tree_authority_unavailable")
	}

	fn snapshot_fd(
		fd: libc::c_int,
		relative: &str,
		entries: &mut Vec<NativeDirectoryTreeEntry>,
	) -> Result<(), &'static str> {
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut root: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor is live and the initialized output struct is writable.
		if unsafe { libc::fstat(fd, &mut root) } != 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		entries.push(entry_from_stat(relative.to_owned(), &root, "directory", None));
		let mut names = directory_names(fd)?;
		names.sort();
		for name_bytes in names {
			let name = CString::new(name_bytes.clone()).map_err(|_| "io_error")?;
			let name_text = std::str::from_utf8(&name_bytes).map_err(|_| "not_utf8")?;
			let child_relative = if relative.is_empty() {
				name_text.to_owned()
			} else {
				format!("{relative}/{name_text}")
			};
			// SAFETY: zero is a valid initialized representation for this output struct.
			let mut stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: the descriptor and CString are live; the initialized output struct is
			// writable.
			if unsafe { libc::fstatat(fd, name.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
				return Err(security_code(&std::io::Error::last_os_error()));
			}
			match stat.st_mode & libc::S_IFMT {
				libc::S_IFREG => {
					if stat.st_nlink != 1 {
						return Err("hard_link_unsupported");
					}
					entries.push(entry_from_stat(
						child_relative,
						&stat,
						"file",
						Some(hex_digest(
							digest_openat(fd, &name, stat.st_size as u64).map_err(|_| "io_error")?,
						)),
					));
				},
				libc::S_IFDIR => {
					// SAFETY: the live descriptor, where used, and NUL-terminated path remain
					// valid.
					let child = unsafe {
						libc::openat(
							fd,
							name.as_ptr(),
							libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
						)
					};
					if child < 0 {
						return Err(security_code(&std::io::Error::last_os_error()));
					}
					let result = snapshot_fd(child, &child_relative, entries);
					// SAFETY: this branch owns the live descriptor and closes it exactly once.
					unsafe { libc::close(child) };
					result?;
				},
				libc::S_IFLNK => return Err("reparse_point"),
				_ => return Err("unsupported_entry"),
			}
		}
		Ok(())
	}

	pub(super) fn snapshot_directory_tree(path: &Path) -> NativeDirectoryTreeResult {
		let (parent, name) = match open_parent_no_follow(path) {
			Ok(value) => value,
			Err(result) => {
				return NativeDirectoryTreeResult::failure(
					result.code.as_deref().unwrap_or("io_error"),
				);
			},
		};
		// SAFETY: the live descriptor, where used, and NUL-terminated path remain
		// valid.
		let fd = unsafe {
			libc::openat(
				parent,
				name.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
			)
		};
		// SAFETY: this branch owns the live descriptor and closes it exactly once.
		unsafe { libc::close(parent) };
		if fd < 0 {
			return NativeDirectoryTreeResult::failure(
				security_code(&std::io::Error::last_os_error()),
			);
		}
		let mut entries = Vec::new();
		let result = snapshot_fd(fd, "", &mut entries);
		// SAFETY: this branch owns the live descriptor and closes it exactly once.
		unsafe { libc::close(fd) };
		match result {
			Ok(()) => {
				let root = &entries[0];
				NativeDirectoryTreeResult::success(NativeDirectoryTreeSnapshot {
					root_dev: root.dev.clone(),
					root_ino: root.ino.clone(),
					entries,
				})
			},
			Err(code) => NativeDirectoryTreeResult::failure(code),
		}
	}

	type ParentQuarantineMap<'a> =
		std::collections::HashMap<(&'a str, Vec<u8>), Option<&'a NativeDirectoryTreeEntry>>;

	struct TreeExpectedIndex<'a> {
		entries:              &'a [NativeDirectoryTreeEntry],
		by_relative:          std::collections::HashMap<&'a str, &'a NativeDirectoryTreeEntry>,
		by_parent_quarantine: std::cell::OnceCell<ParentQuarantineMap<'a>>,
	}

	impl<'a> TreeExpectedIndex<'a> {
		fn new(entries: &'a [NativeDirectoryTreeEntry]) -> Self {
			let mut by_relative = std::collections::HashMap::with_capacity(entries.len());
			for entry in entries {
				by_relative
					.entry(entry.relative_path.as_str())
					.or_insert(entry);
			}
			Self { entries, by_relative, by_parent_quarantine: std::cell::OnceCell::new() }
		}

		fn get_direct(&self, relative: &str) -> Option<&'a NativeDirectoryTreeEntry> {
			self.by_relative.get(relative).copied()
		}

		fn get_quarantined(
			&self,
			relative: &str,
			name: &[u8],
		) -> Option<&'a NativeDirectoryTreeEntry> {
			if !name.starts_with(b".pi-tree-detached-") {
				return None;
			}
			let index = self.by_parent_quarantine.get_or_init(|| {
				let mut map: std::collections::HashMap<
					(&'a str, Vec<u8>),
					Option<&'a NativeDirectoryTreeEntry>,
				> = std::collections::HashMap::with_capacity(self.entries.len());
				for entry in self.entries {
					if entry.relative_path.is_empty() {
						continue;
					}
					let parent = entry
						.relative_path
						.rsplit_once('/')
						.map_or("", |(parent, _)| parent);
					let key = (parent, tree_quarantine_name(entry).into_bytes());
					map.entry(key)
						.and_modify(|slot| *slot = None)
						.or_insert(Some(entry));
				}
				map
			});
			index.get(&(relative, name.to_vec())).copied().flatten()
		}
	}

	fn digest_fd(fd: libc::c_int) -> Result<[u8; 32], &'static str> {
		// SAFETY: `fd` is live; this function owns the returned duplicate.
		let duplicate = unsafe { libc::dup(fd) };
		if duplicate < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		// SAFETY: ownership of the live duplicate transfers to `File` exactly once.
		let mut file = unsafe { File::from_raw_fd(duplicate) };
		digest_reader(&mut file).map_err(|_| "io_error")
	}

	fn open_tree_entry(
		parent_fd: libc::c_int,
		name: &CString,
		expected: &NativeDirectoryTreeEntry,
		allow_scrubbed: bool,
	) -> Result<(libc::c_int, libc::stat, bool), &'static str> {
		let directory = expected.kind == "directory";
		let flags = libc::O_RDONLY
			| libc::O_CLOEXEC
			| libc::O_NOFOLLOW
			| if directory { libc::O_DIRECTORY } else { 0 };
		// SAFETY: the parent descriptor and NUL-terminated component are live.
		let fd = unsafe { libc::openat(parent_fd, name.as_ptr(), flags) };
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut stat: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: `fd` is live and `stat` is writable.
		if unsafe { libc::fstat(fd, &mut stat) } != 0 {
			// SAFETY: this branch owns `fd` exactly once.
			unsafe { libc::close(fd) };
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		if !directory && stat.st_nlink != 1 {
			// SAFETY: this branch owns `fd` exactly once.
			unsafe { libc::close(fd) };
			return Err("hard_link_unsupported");
		}
		let expected_kind = if directory {
			libc::S_IFDIR
		} else {
			libc::S_IFREG
		};
		let identity_matches = stat.st_mode & libc::S_IFMT == expected_kind
			&& stat.st_dev as u64 == expected.dev.parse().ok().unwrap_or(u64::MAX)
			&& stat.st_ino as u64 == expected.ino.parse().ok().unwrap_or(u64::MAX);
		let (content_matches, already_scrubbed) = if directory {
			(expected.sha256.is_none(), false)
		} else {
			let digest = match digest_fd(fd) {
				Ok(digest) => digest,
				Err(code) => {
					// SAFETY: this branch owns `fd` exactly once.
					unsafe { libc::close(fd) };
					return Err(code);
				},
			};
			let original = stat.st_size as u64 == expected.size.parse().ok().unwrap_or(u64::MAX)
				&& stat_mtime_ns(&stat).to_string() == expected.mtime_ns
				&& expected.sha256.as_deref() == Some(hex_digest(digest).as_str());
			let is_empty_digest = stat.st_size == 0 && digest == sha256(b"");
			let scrubbed = allow_scrubbed && is_empty_digest;
			(original || scrubbed, is_empty_digest)
		};
		if !identity_matches || !content_matches {
			// SAFETY: this branch owns `fd` exactly once.
			unsafe { libc::close(fd) };
			return Err("identity_mismatch");
		}
		Ok((fd, stat, already_scrubbed))
	}

	fn open_tree_entry_unverified(
		parent_fd: libc::c_int,
		name: &CString,
		directory: bool,
	) -> Result<libc::c_int, &'static str> {
		let flags = libc::O_RDONLY
			| libc::O_CLOEXEC
			| libc::O_NOFOLLOW
			| if directory { libc::O_DIRECTORY } else { 0 };
		// SAFETY: the parent descriptor and NUL-terminated component are live.
		let fd = unsafe { libc::openat(parent_fd, name.as_ptr(), flags) };
		if fd < 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		Ok(fd)
	}

	/// Each child quarantine name is a bounded deterministic digest of the
	/// expected durable identity. This keeps quarantine components portable at
	/// `NAME_MAX` while allowing replay to map only an expected direct child
	/// back from its retained name.
	fn tree_quarantine_name(expected: &NativeDirectoryTreeEntry) -> CString {
		let mut material = expected.relative_path.as_bytes().to_vec();
		material.push(0);
		material.extend_from_slice(
			expected
				.quarantine_dev
				.as_deref()
				.unwrap_or(&expected.dev)
				.as_bytes(),
		);
		material.push(0);
		material.extend_from_slice(expected.ino.as_bytes());
		CString::new(format!(".pi-tree-detached-{}", hex_digest(sha256(&material))))
			.expect("literal prefix and hexadecimal digest contain no NUL")
	}

	fn scrub_tree_fd(
		fd: libc::c_int,
		relative: &str,
		expected: &TreeExpectedIndex<'_>,
	) -> Result<(), &'static str> {
		let mut names = directory_names(fd)?;
		names.sort();
		let mut seen = std::collections::HashSet::with_capacity(names.len());
		let mut resolved = Vec::with_capacity(names.len());
		for name_bytes in names {
			let physical = CString::new(name_bytes.clone()).map_err(|_| "io_error")?;
			let direct_name = std::str::from_utf8(&name_bytes).ok();
			let direct_relative = direct_name.map(|name| {
				if relative.is_empty() {
					name.to_owned()
				} else {
					format!("{relative}/{name}")
				}
			});
			let expected_direct = direct_relative
				.as_deref()
				.and_then(|candidate| expected.get_direct(candidate));
			let expected_quarantined = expected.get_quarantined(relative, &name_bytes);
			let (expected_child, already_quarantined) = match (expected_direct, expected_quarantined) {
				(Some(entry), None) => (entry, false),
				(None, Some(entry)) => (entry, true),
				_ => return Err("identity_mismatch"),
			};
			if !seen.insert(expected_child.relative_path.as_str()) {
				return Err("identity_mismatch");
			}
			resolved.push((physical, expected_child, already_quarantined));
		}
		for (physical, expected_child, already_quarantined) in resolved {
			let (child, child_stat, already_scrubbed) =
				open_tree_entry(fd, &physical, expected_child, true)?;
			let retained_name = if already_quarantined {
				tree_quarantine_name(expected_child)
			} else {
				physical
			};
			#[cfg(test)]
			if !already_quarantined {
				pause_before_tree_child_rename_for_test();
			}
			// Reopen the current retained name and compare it to the authorized
			// descriptor before recursive or writable access. Children stay under
			// their direct names inside the already-detached root; no mutable child
			// pathname is renamed or unlinked by this scrubber.
			let retained = match open_tree_entry_unverified(
				fd,
				&retained_name,
				expected_child.kind == "directory",
			) {
				Ok(retained) => retained,
				Err(code) => {
					// SAFETY: this branch owns `child` exactly once.
					unsafe { libc::close(child) };
					return Err(code);
				},
			};
			// SAFETY: zero is a valid initialized representation for this output struct.
			let mut retained_stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: `retained` is live and `retained_stat` is writable.
			let same_object = unsafe { libc::fstat(retained, &mut retained_stat) } == 0
				&& child_stat.st_dev == retained_stat.st_dev
				&& child_stat.st_ino == retained_stat.st_ino;
			// SAFETY: this branch owns `retained` exactly once.
			unsafe { libc::close(retained) };
			if !same_object {
				// SAFETY: this branch owns `child` exactly once.
				unsafe { libc::close(child) };
				return Err("identity_mismatch");
			}
			let result = if expected_child.kind == "directory" {
				scrub_tree_fd(child, &expected_child.relative_path, expected)
			} else if already_scrubbed {
				// SAFETY: `child` is a live descriptor authorized by the tree snapshot.
				if unsafe { libc::fsync(child) } != 0 {
					Err(security_code(&std::io::Error::last_os_error()))
				} else {
					Ok(())
				}
			} else {
				// Reopen writable, then revalidate identity, link count, and content
				// digest immediately before payload truncation. A hard link created
				// after snapshot/open must preserve every alias unchanged.
				// SAFETY: `fd` is a live directory descriptor and `retained_name` is a
				// NUL-terminated child name retained beneath it.
				let writable = unsafe {
					libc::openat(
						fd,
						retained_name.as_ptr(),
						libc::O_RDWR | libc::O_CLOEXEC | libc::O_NOFOLLOW,
					)
				};
				if writable < 0 {
					Err(security_code(&std::io::Error::last_os_error()))
				} else {
					let pre_pause_outcome: Result<(), &'static str> = {
						#[cfg(test)]
						{
							// SAFETY: zero is a valid initialized representation for this output struct.
							let mut writable_stat: libc::stat = unsafe { std::mem::zeroed() };
							// SAFETY: `writable` is live and `writable_stat` is writable.
							let writable_matches = unsafe { libc::fstat(writable, &mut writable_stat) }
								== 0 && writable_stat.st_dev == child_stat.st_dev
								&& writable_stat.st_ino == child_stat.st_ino;
							if !writable_matches {
								Err("identity_mismatch")
							} else if writable_stat.st_nlink != 1 {
								Err("hard_link_unsupported")
							} else {
								pause_after_tree_file_link_check_for_test();
								Ok(())
							}
						}
						#[cfg(not(test))]
						{
							Ok(())
						}
					};
					let outcome = pre_pause_outcome.and_then(|()| {
						// SAFETY: zero is a valid initialized representation for this output struct.
						let mut commit_stat: libc::stat = unsafe { std::mem::zeroed() };
						// SAFETY: `writable` is live and `commit_stat` is writable.
						let commit_matches = unsafe { libc::fstat(writable, &mut commit_stat) } == 0
							&& commit_stat.st_dev == child_stat.st_dev
							&& commit_stat.st_ino == child_stat.st_ino
							&& commit_stat.st_size as u64
								== expected_child.size.parse().ok().unwrap_or(u64::MAX)
							&& stat_mtime_ns(&commit_stat)
								== expected_child.mtime_ns.parse().ok().unwrap_or(i128::MIN);
						let digest_matches = commit_matches
							&& digest_fd(writable).is_ok_and(|digest| {
								expected_child
									.sha256
									.as_deref()
									.is_some_and(|expected| hex_digest(digest) == expected)
							});
						if digest_matches {
							#[cfg(test)]
							pause_after_file_hash_for_test();
							// Recheck identity and link count after the last digest pass and
							// immediately before truncation. A hard link created while hashing must
							// keep its shared bytes. POSIX has no atomic link-count-and-truncate
							// operation: a link created after this fstat and before ftruncate still
							// shares the truncated inode. Closing that residual window requires not
							// truncating the retained file in place, which the retained-deletion
							// empty-file proof depends on, so it remains documented.
							// SAFETY: zero is a valid initialized representation for this output
							// struct.
							let mut final_stat: libc::stat = unsafe { std::mem::zeroed() };
							// SAFETY: `writable` is live and `final_stat` is writable.
							let final_matches = unsafe { libc::fstat(writable, &mut final_stat) } == 0
								&& final_stat.st_dev == child_stat.st_dev
								&& final_stat.st_ino == child_stat.st_ino
								&& final_stat.st_size as u64
									== expected_child.size.parse().ok().unwrap_or(u64::MAX)
								&& stat_mtime_ns(&final_stat)
									== expected_child.mtime_ns.parse().ok().unwrap_or(i128::MIN);
							if !final_matches {
								Err("identity_mismatch")
							} else if final_stat.st_nlink != 1 {
								Err("hard_link_unsupported")
							} else if let Err(code) = verify_in_place_truncation_non_nfs(writable) {
								Err(code)
							} else {
								// SAFETY: `writable` is the live, revalidated, single-link file descriptor.
								let truncate_result = unsafe { libc::ftruncate(writable, 0) };
								if truncate_result != 0 {
									Err(security_code(&std::io::Error::last_os_error()))
								} else {
									// SAFETY: `writable` remains live after successful truncation.
									if unsafe { libc::fsync(writable) } != 0 {
										Err(security_code(&std::io::Error::last_os_error()))
									} else {
										Ok(())
									}
								}
							}
						} else {
							Err("identity_mismatch")
						}
					});
					// SAFETY: this branch owns `writable` exactly once.
					unsafe { libc::close(writable) };
					outcome
				}
			};
			// SAFETY: this branch owns `child` exactly once.
			unsafe { libc::close(child) };
			result?;
		}
		// SAFETY: `fd` is a live directory descriptor.
		if unsafe { libc::fsync(fd) } != 0 {
			return Err(security_code(&std::io::Error::last_os_error()));
		}
		Ok(())
	}

	/// Validate the retained tree before atomically detaching its root. Every
	/// entry still present must map uniquely to its durable logical identity,
	/// including deterministic names retained by older attempts.
	fn validate_tree_fd(
		fd: libc::c_int,
		relative: &str,
		expected: &TreeExpectedIndex<'_>,
	) -> Result<(), &'static str> {
		let mut names = directory_names(fd)?;
		names.sort();
		let mut seen = std::collections::BTreeSet::new();
		for name_bytes in names {
			let physical = CString::new(name_bytes.clone()).map_err(|_| "io_error")?;
			let direct_name = std::str::from_utf8(&name_bytes).ok();
			let direct_relative = direct_name.map(|name| {
				if relative.is_empty() {
					name.to_owned()
				} else {
					format!("{relative}/{name}")
				}
			});
			let expected_direct = direct_relative
				.as_deref()
				.and_then(|candidate| expected.get_direct(candidate));
			let expected_quarantined = expected.get_quarantined(relative, &name_bytes);
			let (logical_bytes, expected_child, _quarantined) =
				match (expected_direct, expected_quarantined) {
					(Some(entry), None) => (name_bytes.clone(), entry, false),
					(None, Some(entry)) => (
						entry.relative_path.rsplit_once('/').map_or_else(
							|| entry.relative_path.as_bytes().to_vec(),
							|(_, name)| name.as_bytes().to_vec(),
						),
						entry,
						true,
					),
					_ => return Err("identity_mismatch"),
				};
			let logical_name = std::str::from_utf8(&logical_bytes).map_err(|_| "not_utf8")?;
			let child_relative = if relative.is_empty() {
				logical_name.to_owned()
			} else {
				format!("{relative}/{logical_name}")
			};
			if !seen.insert(child_relative.clone())
				|| expected.get_direct(&child_relative) != Some(expected_child)
			{
				return Err("identity_mismatch");
			}
			let (child, ..) = open_tree_entry(fd, &physical, expected_child, true)?;
			let result = if expected_child.kind == "directory" {
				validate_tree_fd(child, &child_relative, expected)
			} else {
				Ok(())
			};
			// SAFETY: this branch owns `child` exactly once.
			unsafe { libc::close(child) };
			result?;
		}
		Ok(())
	}

	pub(super) fn exact_remove_directory_tree_with_mode(
		path: &Path,
		expected: &NativeDirectoryTreeSnapshot,
		expected_parent: Option<(u64, u64)>,
		detach_only: bool,
	) -> NativeExactUnlinkResult {
		let planned_path = path.to_string_lossy().into_owned();
		let (parent, name) = match open_parent_no_follow(path) {
			Ok(value) => value,
			Err(result) => return *result,
		};
		if let Some((expected_dev, expected_ino)) = expected_parent {
			// SAFETY: zero is valid initialized storage for `fstat` output.
			let mut parent_stat: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: `parent` is the retained no-follow parent descriptor.
			if unsafe { libc::fstat(parent, &mut parent_stat) } != 0
				|| parent_stat.st_dev as u64 != expected_dev
				|| parent_stat.st_ino as u64 != expected_ino
			{
				// SAFETY: this branch owns `parent` exactly once.
				unsafe { libc::close(parent) };
				return NativeExactUnlinkResult::failure("parent_mismatch");
			}
		}
		let input_is_final = name.as_bytes().ends_with(b".removing");
		let Some(final_component) =
			directory_tree_transition_name(std::ffi::OsStr::from_bytes(name.as_bytes()))
		else {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent) };
			return NativeExactUnlinkResult::failure("io_error");
		};
		let mut final_candidate = PathBuf::from(path);
		final_candidate.set_file_name(&final_component);
		let final_path = final_candidate.to_string_lossy().into_owned();
		let Ok(final_name) = CString::new(final_component.as_os_str().as_bytes()) else {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe { libc::close(parent) };
			return NativeExactUnlinkResult::failure("io_error");
		};
		// A crash after the final no-replace rename is replayed from the single,
		// caller-derivable sibling. This is not a search fallback: it is the only
		// alternate retained authority for this exact planned root.
		let (fd, root_name, retained_path, already_final) = {
			// SAFETY: the live descriptor, where used, and NUL-terminated path remain
			// valid.
			let fd = unsafe {
				libc::openat(
					parent,
					name.as_ptr(),
					libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
				)
			};
			if fd >= 0 {
				(fd, &name, planned_path.clone(), input_is_final)
			} else if !input_is_final
				&& std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound
			{
				// SAFETY: the live descriptor, where used, and NUL-terminated path remain
				// valid.
				let fd = unsafe {
					libc::openat(
						parent,
						final_name.as_ptr(),
						libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
					)
				};
				if fd < 0 {
					// SAFETY: this branch owns the live descriptor and closes it exactly once.
					unsafe { libc::close(parent) };
					return NativeExactUnlinkResult::failure(security_code(
						&std::io::Error::last_os_error(),
					));
				}
				(fd, &final_name, final_path.clone(), true)
			} else {
				// SAFETY: this branch owns the live descriptor and closes it exactly once.
				unsafe { libc::close(parent) };
				return NativeExactUnlinkResult::failure(security_code(
					&std::io::Error::last_os_error(),
				));
			}
		};
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut root: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: the descriptor is live and the initialized output struct is writable.
		let root_matches = unsafe { libc::fstat(fd, &mut root) } == 0
			&& root.st_dev as u64 == expected.root_dev.parse().ok().unwrap_or(u64::MAX)
			&& root.st_ino as u64 == expected.root_ino.parse().ok().unwrap_or(u64::MAX);
		if !root_matches {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe {
				libc::close(fd);
				libc::close(parent);
			}
			return NativeExactUnlinkResult::detached_failure("identity_mismatch", retained_path);
		}
		let expected_index = TreeExpectedIndex::new(&expected.entries);
		if let Err(code) = validate_tree_fd(fd, "", &expected_index) {
			// SAFETY: this branch owns the live descriptor and closes it exactly once.
			unsafe {
				libc::close(fd);
				libc::close(parent);
			}
			return NativeExactUnlinkResult::detached_failure(code, retained_path);
		}
		if expected_index.get_direct("").is_none() {
			// SAFETY: this branch owns the live descriptors and closes each exactly once.
			unsafe {
				libc::close(fd);
				libc::close(parent);
			}
			return NativeExactUnlinkResult::detached_failure("identity_mismatch", retained_path);
		}
		#[cfg(test)]
		pause_after_tree_validation_for_test();
		if !already_final {
			// Reopen the current source name after the race seam. A successor cannot
			// become the detached cleanup target merely because it occupies the same path.
			// SAFETY: `parent` is live and `root_name` is a NUL-terminated direct child.
			let current_fd = unsafe {
				libc::openat(
					parent,
					root_name.as_ptr(),
					libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
				)
			};
			if current_fd < 0 {
				// SAFETY: this branch owns the live descriptors and closes each exactly once.
				unsafe {
					libc::close(fd);
					libc::close(parent);
				}
				return NativeExactUnlinkResult::detached_failure("identity_mismatch", planned_path);
			}
			// SAFETY: zero is a valid initialized representation for this output struct.
			let mut current_root: libc::stat = unsafe { std::mem::zeroed() };
			// SAFETY: `current_fd` is live and `current_root` is writable.
			let current_valid = unsafe { libc::fstat(current_fd, &mut current_root) } == 0
				&& current_root.st_dev == root.st_dev
				&& current_root.st_ino == root.st_ino;
			// SAFETY: this branch owns `current_fd` exactly once.
			unsafe { libc::close(current_fd) };
			if !current_valid {
				// SAFETY: this branch owns the live descriptors and closes each exactly once.
				unsafe {
					libc::close(fd);
					libc::close(parent);
				}
				return NativeExactUnlinkResult::detached_failure("identity_mismatch", planned_path);
			}
		}
		let detached_retained_path = if already_final {
			retained_path
		} else {
			#[cfg(test)]
			pause_before_tree_root_rename_for_test();
			match rename_no_replace(parent, parent, root_name, &final_name).or_else(|code| {
				if matches!(code, "invalid_request" | "atomic_unavailable") {
					rename_directory_no_replace_at(parent, parent, root_name, &final_name)
				} else {
					Err(code)
				}
			}) {
				Ok(()) => final_path,
				Err(code) => {
					// SAFETY: this branch owns the live descriptors and closes each exactly once.
					unsafe {
						libc::close(fd);
						libc::close(parent);
					}
					return NativeExactUnlinkResult::detached_failure(code, planned_path);
				},
			}
		};
		if detach_only {
			// SAFETY: this branch owns both retained descriptors exactly once.
			unsafe {
				libc::close(fd);
				libc::close(parent);
			}
			return NativeExactUnlinkResult::detached(detached_retained_path);
		}
		if let Err(code) = fsync_root_parent(parent) {
			// SAFETY: this branch owns the live descriptors and closes each exactly once.
			unsafe {
				libc::close(fd);
				libc::close(parent);
			}
			return NativeExactUnlinkResult::detached_failure(code, detached_retained_path);
		}
		let detached_name = if already_final {
			root_name
		} else {
			&final_name
		};
		// Reopen and revalidate the detached retained name after the race seam.
		// A substituted root fails before any recursive or writable mutation.
		// SAFETY: `parent` is live and `detached_name` is the NUL-terminated retained
		// tree name validated above.
		let detached_fd = unsafe {
			libc::openat(
				parent,
				detached_name.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
			)
		};
		if detached_fd < 0 {
			// SAFETY: this branch owns the original root descriptor exactly once.
			unsafe { libc::close(fd) };
			if !already_final {
				let (code, successor_path) =
					match rename_no_replace(parent, parent, detached_name, root_name) {
						Ok(()) => (
							if fsync_root_parent(parent).is_ok() {
								"identity_mismatch"
							} else {
								"io_error"
							},
							planned_path,
						),
						Err(_) => ("identity_mismatch", detached_retained_path),
					};
				// SAFETY: this branch owns the live parent descriptor exactly once.
				unsafe { libc::close(parent) };
				return NativeExactUnlinkResult::retained_successor_failure(code, successor_path);
			}
			// SAFETY: this branch owns the live parent descriptor exactly once.
			unsafe { libc::close(parent) };
			return NativeExactUnlinkResult::detached_failure(
				"cleanup_pending",
				detached_retained_path,
			);
		}
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut detached_root: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: `detached_fd` is live and `detached_root` is writable.
		let detached_valid = unsafe { libc::fstat(detached_fd, &mut detached_root) } == 0
			&& detached_root.st_dev as u64 == expected.root_dev.parse().ok().unwrap_or(u64::MAX)
			&& detached_root.st_ino as u64 == expected.root_ino.parse().ok().unwrap_or(u64::MAX);
		if !detached_valid {
			// SAFETY: this branch owns the retained root descriptors exactly once.
			unsafe {
				libc::close(detached_fd);
				libc::close(fd);
			}
			if !already_final {
				let (code, successor_path) =
					match rename_no_replace(parent, parent, detached_name, root_name) {
						Ok(()) => (
							if fsync_root_parent(parent).is_ok() {
								"identity_mismatch"
							} else {
								"io_error"
							},
							planned_path,
						),
						Err(_) => ("identity_mismatch", detached_retained_path),
					};
				// SAFETY: this branch owns the live parent descriptor exactly once.
				unsafe { libc::close(parent) };
				return NativeExactUnlinkResult::retained_successor_failure(code, successor_path);
			}
			// SAFETY: this branch owns the live parent descriptor exactly once.
			unsafe { libc::close(parent) };
			return NativeExactUnlinkResult::detached_failure(
				"identity_mismatch",
				detached_retained_path,
			);
		}
		if let Err(code) = validate_tree_fd(detached_fd, "", &expected_index)
			.and_then(|()| scrub_tree_fd(detached_fd, "", &expected_index))
			.and_then(|()| validate_tree_fd(detached_fd, "", &expected_index))
		{
			// SAFETY: this branch owns the live descriptors and closes each exactly once.
			unsafe {
				libc::close(detached_fd);
				libc::close(fd);
				libc::close(parent);
			}
			return NativeExactUnlinkResult::detached_failure(code, detached_retained_path);
		}
		#[cfg(test)]
		pause_after_tree_scrub_for_test();
		// Rebind the durable receipt to the retained namespace after payload scrub.
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut retained_namespace: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: `parent` is live, `detached_name` is NUL-terminated, and the output
		// is writable.
		let retained_status = unsafe {
			libc::fstatat(
				parent,
				detached_name.as_ptr(),
				&mut retained_namespace,
				libc::AT_SYMLINK_NOFOLLOW,
			)
		};
		let retained_matches = retained_status == 0
			&& retained_namespace.st_mode & libc::S_IFMT == libc::S_IFDIR
			&& retained_namespace.st_dev as u64 == expected.root_dev.parse().ok().unwrap_or(u64::MAX)
			&& retained_namespace.st_ino as u64 == expected.root_ino.parse().ok().unwrap_or(u64::MAX);
		if !retained_matches {
			// SAFETY: this branch owns the live descriptors and closes each exactly once.
			unsafe {
				libc::close(detached_fd);
				libc::close(fd);
				libc::close(parent);
			}
			return if retained_status == 0 {
				NativeExactUnlinkResult::retained_successor_failure(
					"identity_mismatch",
					detached_retained_path,
				)
			} else {
				NativeExactUnlinkResult::detached_failure("identity_mismatch", detached_retained_path)
			};
		}
		if let Err(code) = fsync_root_parent(parent) {
			// SAFETY: this branch owns the live descriptors and closes each exactly once.
			unsafe {
				libc::close(detached_fd);
				libc::close(fd);
				libc::close(parent);
			}
			return NativeExactUnlinkResult::detached_failure(code, detached_retained_path);
		}
		// POSIX cannot bind namespace unlink to a verified descriptor. The fallback
		// therefore keeps the caller-authorized retained namespace and destroys every
		// authorized file payload only after direct-name descriptor revalidation.
		// Replays accept the same identities in original or scrubbed form; publisher
		// successors are never renamed, unlinked, or truncated.
		// SAFETY: this branch owns the live descriptors and closes each exactly once.
		unsafe {
			libc::close(detached_fd);
			libc::close(fd);
			libc::close(parent);
		}
		NativeExactUnlinkResult::detached_failure_with_durable_payload(
			"cleanup_pending",
			detached_retained_path,
		)
	}

	// ================= read-only broker diagnostic snapshot (DESIGN §B3)
	// =================
	//
	// A narrow read-only view over the retained `checked_file` descriptor chain:
	// no write method, no exposed descriptor, no publication authority token. The
	// first supported runtime is Darwin on a local ownership-enforcing APFS mount;
	// every other platform, filesystem or permission model is `unsupported` before
	// any byte is read.

	/// Copy budget for one publication read, plus a sentinel byte used to detect
	/// an oversized or growing file without reading to EOF.
	#[cfg(target_os = "macos")]
	pub(super) const DIAGNOSTIC_SNAPSHOT_MAX_BYTES: usize = 65536;
	#[cfg(target_os = "macos")]
	const DIAGNOSTIC_SNAPSHOT_ACL_TEXT_MAX: usize = 4096;
	#[cfg(target_os = "macos")]
	const DIAGNOSTIC_SNAPSHOT_MAX_PATH_BYTES: usize = 4096;
	#[cfg(target_os = "macos")]
	const DIAGNOSTIC_SNAPSHOT_MAX_COMPONENTS: usize = 128;
	#[cfg(target_os = "macos")]
	const DIAGNOSTIC_SNAPSHOT_MAX_BUDGET_MS: u32 = 10_000;

	// Every producer and consumer of this classification is the Darwin diagnostic
	// path; other targets answer with the fixed unsupported string instead.
	#[cfg(target_os = "macos")]
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub(super) enum DiagnosticFailure {
		Absent,
		Unsupported,
		UnsafeDiscovery,
		Timeout,
	}

	#[cfg(target_os = "macos")]
	impl DiagnosticFailure {
		pub(super) const fn reason(self) -> &'static str {
			match self {
				Self::Absent => "absent",
				Self::Unsupported => "unsupported",
				Self::UnsafeDiscovery => "unsafe_discovery",
				Self::Timeout => "timeout",
			}
		}
	}

	/// The one publication this adapter may resolve. The peer never supplies a
	/// leaf name, operation or path segment.
	#[cfg(target_os = "macos")]
	fn diagnostic_publication_path(
		agent_dir: &str,
	) -> Result<std::path::PathBuf, DiagnosticFailure> {
		if agent_dir.is_empty()
			|| agent_dir.contains('\0')
			|| !agent_dir.starts_with('/')
			|| agent_dir.len() > DIAGNOSTIC_SNAPSHOT_MAX_PATH_BYTES
		{
			return Err(DiagnosticFailure::Unsupported);
		}
		let mut components = 0usize;
		for component in Path::new(agent_dir).components() {
			match component {
				Component::RootDir => {},
				Component::Normal(_) => components += 1,
				Component::CurDir | Component::ParentDir | Component::Prefix(_) => {
					return Err(DiagnosticFailure::Unsupported);
				},
			}
		}
		if components == 0 || components + 2 > DIAGNOSTIC_SNAPSHOT_MAX_COMPONENTS {
			return Err(DiagnosticFailure::Unsupported);
		}
		Ok(Path::new(agent_dir).join("sdk").join("broker.json"))
	}

	#[cfg(target_os = "macos")]
	fn diagnostic_open_failure(code: Option<&str>) -> DiagnosticFailure {
		match code {
			Some("not_found") => DiagnosticFailure::Absent,
			Some("reparse_point" | "identity_mismatch" | "not_directory") => {
				DiagnosticFailure::UnsafeDiscovery
			},
			_ => DiagnosticFailure::Unsupported,
		}
	}

	#[cfg(target_os = "macos")]
	// SAFETY: these declarations match the platform C ABI.
	unsafe extern "C" {
		fn acl_valid(acl: *mut libc::c_void) -> libc::c_int;
		fn acl_get_permset_mask_np(entry: *mut libc::c_void, mask: *mut u64) -> libc::c_int;
		fn acl_size(acl: *mut libc::c_void) -> libc::ssize_t;
		fn acl_copy_ext_native(
			buf: *mut libc::c_void,
			acl: *mut libc::c_void,
			size: libc::ssize_t,
		) -> libc::ssize_t;
	}

	/// Selector for the last entry.
	#[cfg(target_os = "macos")]
	const ACL_LAST_ENTRY: libc::c_int = -2;

	/// `errno` the platform reports when entry iteration has reached the end.
	#[cfg(target_os = "macos")]
	const ACL_ERRNO_END_OF_ITERATION: i32 = libc::EINVAL;

	/// Bounded external ACL representation (`kauth_filesec`, magic
	/// `0x012cc16d`).
	///
	/// Layout from the platform SDK (`sys/kauth.h`): `u32 magic`, `guid_t
	/// owner`, `guid_t group`, then `struct kauth_acl { u32 entrycount; u32
	/// flags; kauth_ace ace[] }` with `struct kauth_ace { guid_t applicable;
	/// u32 flags; u32 rights }`. A one-entry ACL is exactly 68 bytes, confirmed
	/// against a real ACL on this runtime before this parser was relied on.
	#[cfg(target_os = "macos")]
	const KAUTH_FILESEC_MAGIC: u32 = 0x012c_c16d;

	#[cfg(target_os = "macos")]
	const KAUTH_FILESEC_HEADER_BYTES: usize = 44;

	#[cfg(target_os = "macos")]
	const KAUTH_ACE_BYTES: usize = 24;

	#[cfg(target_os = "macos")]
	const KAUTH_ACL_MAX_ENTRIES: u32 = 128;

	/// The only entry-flag value the approved exception may carry: the deny tag
	/// alone.
	#[cfg(target_os = "macos")]
	const KAUTH_ACE_DENY_ONLY: u32 = 2;

	/// The only rights value the approved exception may carry: DELETE alone.
	#[cfg(target_os = "macos")]
	const KAUTH_VNODE_DELETE_ONLY: u32 = 1 << 4;

	/// One parsed entry of the bounded external representation.
	#[cfg(target_os = "macos")]
	pub(super) struct ParsedAclEntry {
		guid:   [u8; 16],
		flags:  u32,
		rights: u32,
	}

	/// A structurally validated external ACL representation.
	#[cfg(target_os = "macos")]
	pub(super) struct ParsedAclRepresentation {
		count:        u32,
		header_flags: u32,
		entries:      Vec<ParsedAclEntry>,
	}

	/// Parse and structurally validate the bounded external representation.
	/// Total length, magic and the entry count are all checked against each
	/// other; nothing is reinterpreted beyond the documented layout.
	#[cfg(target_os = "macos")]
	pub(super) fn parse_acl_representation(bytes: &[u8]) -> Option<ParsedAclRepresentation> {
		if bytes.len() < KAUTH_FILESEC_HEADER_BYTES {
			return None;
		}
		let payload = bytes.len() - KAUTH_FILESEC_HEADER_BYTES;
		if !payload.is_multiple_of(KAUTH_ACE_BYTES) {
			return None;
		}
		let read_u32 = |offset: usize| -> u32 {
			u32::from_le_bytes([
				bytes[offset],
				bytes[offset + 1],
				bytes[offset + 2],
				bytes[offset + 3],
			])
		};
		if read_u32(0) != KAUTH_FILESEC_MAGIC {
			return None;
		}
		let count = read_u32(36);
		if u64::from(count) != (payload / KAUTH_ACE_BYTES) as u64 || count > KAUTH_ACL_MAX_ENTRIES {
			return None;
		}
		let mut entries = Vec::with_capacity(count as usize);
		for index in 0..count as usize {
			let base = KAUTH_FILESEC_HEADER_BYTES + index * KAUTH_ACE_BYTES;
			let mut guid = [0u8; 16];
			guid.copy_from_slice(&bytes[base..base + 16]);
			entries.push(ParsedAclEntry {
				guid,
				flags: read_u32(base + 16),
				rights: read_u32(base + 20),
			});
		}
		Some(ParsedAclRepresentation { count, header_flags: read_u32(40), entries })
	}

	/// Decide a parsed representation by full-field equality: exactly one entry,
	/// ACL header flags entirely zero, entry flags exactly the deny tag, rights
	/// exactly DELETE and the everyone GUID. A missing or malformed
	/// representation proves nothing.
	#[cfg(target_os = "macos")]
	pub(super) fn classify_acl_representation(
		parsed: Option<&ParsedAclRepresentation>,
	) -> AncestorAclDecision {
		let Some(representation) = parsed else {
			return AncestorAclDecision::InspectionFailed;
		};
		if representation.count as usize != representation.entries.len() {
			return AncestorAclDecision::InspectionFailed;
		}
		if representation.count != 1 || representation.header_flags != 0 {
			return AncestorAclDecision::NotAllowlisted;
		}
		let entry = &representation.entries[0];
		if entry.flags != KAUTH_ACE_DENY_ONLY || entry.rights != KAUTH_VNODE_DELETE_ONLY {
			return AncestorAclDecision::NotAllowlisted;
		}
		if entry.guid != EVERYONE_GUID {
			return AncestorAclDecision::NotAllowlisted;
		}
		AncestorAclDecision::SingleEveryoneDenyDelete
	}

	/// Clear `errno` immediately before a failable call.
	#[cfg(target_os = "macos")]
	fn reset_errno() {
		#[cfg(test)]
		note_acl_trace_for_test("reset");
		// SAFETY: __error returns this thread's errno location.
		unsafe { *libc::__error() = 0 };
	}

	/// Capture `errno` immediately after a failable call, before any other FFI
	/// call.
	#[cfg(target_os = "macos")]
	fn capture_errno() -> i32 {
		#[cfg(test)]
		note_acl_trace_for_test("capture");
		// SAFETY: __error returns this thread's errno location.
		unsafe { *libc::__error() }
	}

	/// Selector for the entry after the first one.
	#[cfg(target_os = "macos")]
	const ACL_NEXT_ENTRY: libc::c_int = -1;

	/// Raw well-known everyone GUID (`ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C`).
	#[cfg(target_os = "macos")]
	const EVERYONE_GUID: [u8; 16] = [
		0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef, 0x00, 0x00, 0x00,
		0x0c,
	];

	#[cfg(target_os = "macos")]
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub(super) enum StrictAclInspection {
		Absent,
		Present,
		InspectionFailed,
	}

	#[cfg(target_os = "macos")]
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub(super) enum AclFirstEntry {
		Present,
		EmptyCandidate,
		InspectionFailed,
	}

	/// Classify `acl_get_fd` returning NULL. Only a stable descriptor whose file
	/// genuinely has no ACL storage reports ENOENT.
	#[cfg(target_os = "macos")]
	pub(super) fn classify_acl_handle(errno: Option<i32>) -> StrictAclInspection {
		if errno == Some(libc::ENOENT) {
			StrictAclInspection::Absent
		} else {
			StrictAclInspection::InspectionFailed
		}
	}

	/// Classify `acl_get_entry(acl, ACL_FIRST_ENTRY, …)`.
	///
	/// Apple documents 0 as "an entry was returned" and -1 as either end-of-ACL
	/// (EINVAL) or a genuine error, so -1 alone proves nothing: every non-EINVAL
	/// errno is an inspection failure, not emptiness.
	#[cfg(target_os = "macos")]
	pub(super) fn classify_acl_first_entry(result: i32, errno: Option<i32>) -> AclFirstEntry {
		if result == 0 {
			return AclFirstEntry::Present;
		}
		if result == -1 && errno == Some(libc::EINVAL) {
			return AclFirstEntry::EmptyCandidate;
		}
		AclFirstEntry::InspectionFailed
	}

	/// Classify an empty-ACL candidate against this runtime's `acl_init(0)`
	/// reference text.
	#[cfg(target_os = "macos")]
	pub(super) fn classify_empty_acl_candidate(
		valid: bool,
		observed: Option<&[u8]>,
		reference: Option<&[u8]>,
	) -> StrictAclInspection {
		if !valid {
			return StrictAclInspection::InspectionFailed;
		}
		match (observed, reference) {
			(Some(observed), Some(reference)) if observed == reference => StrictAclInspection::Absent,
			(Some(_), Some(_)) => StrictAclInspection::Present,
			_ => StrictAclInspection::InspectionFailed,
		}
	}

	/// Strict ACL classification for diagnostics.
	///
	/// Unlike `has_extended_acl`, a bare `acl_get_entry == -1` is NOT accepted
	/// as proof of emptiness: only a genuinely empty ACL, proven by `acl_valid`
	/// plus a bounded byte-equal `acl_to_text` comparison against `acl_init(0)`
	/// on this same runtime, classifies as absent. Every other errno (ENOTSUP,
	/// EBADF, EACCES, ENOMEM, EIO, unknown) is an inspection failure, never
	/// emptiness.
	#[cfg(target_os = "macos")]
	pub(super) fn strict_acl_inspection(fd: libc::c_int) -> StrictAclInspection {
		// SAFETY: fd is a live caller-retained descriptor; the returned ACL is freed
		// exactly once on every branch below.
		let acl = unsafe { acl_get_fd(fd) };
		if acl.is_null() {
			return classify_acl_handle(std::io::Error::last_os_error().raw_os_error());
		}
		let mut entry: *mut libc::c_void = std::ptr::null_mut();
		// SAFETY: the ACL allocation is live and `entry` is a writable output pointer.
		let entry_result = unsafe { acl_get_entry(acl, ACL_FIRST_ENTRY, &mut entry) };
		let entry_errno = if entry_result == 0 {
			None
		} else {
			std::io::Error::last_os_error().raw_os_error()
		};
		match classify_acl_first_entry(entry_result, entry_errno) {
			AclFirstEntry::Present => {
				// SAFETY: owns the allocation from acl_get_fd and frees it once.
				unsafe { acl_free(acl) };
				return StrictAclInspection::Present;
			},
			AclFirstEntry::InspectionFailed => {
				// SAFETY: owns the allocation from acl_get_fd and frees it once.
				unsafe { acl_free(acl) };
				return StrictAclInspection::InspectionFailed;
			},
			AclFirstEntry::EmptyCandidate => {},
		}
		// SAFETY: the ACL allocation is live for this validity check.
		let valid = unsafe { acl_valid(acl) } == 0;
		let observed = if valid { acl_text_bytes(acl) } else { None };
		// SAFETY: owns the allocation from acl_get_fd and frees it once.
		unsafe { acl_free(acl) };
		// SAFETY: builds the reference empty ACL for this runtime; freed once below.
		let reference_acl = unsafe { acl_init(0) };
		if reference_acl.is_null() {
			return StrictAclInspection::InspectionFailed;
		}
		let reference = acl_text_bytes(reference_acl);
		// SAFETY: owns the allocation from acl_init and frees it once.
		unsafe { acl_free(reference_acl) };
		classify_empty_acl_candidate(valid, observed.as_deref(), reference.as_deref())
	}

	#[cfg(target_os = "macos")]
	fn acl_text_bytes(acl: *mut libc::c_void) -> Option<Vec<u8>> {
		let mut len: libc::ssize_t = 0;
		// SAFETY: acl is a live ACL allocation and len is writable storage.
		let text = unsafe { acl_to_text(acl, &mut len) };
		if text.is_null() {
			return None;
		}
		let mut bytes = Vec::new();
		let mut index = 0usize;
		let collected = loop {
			if index > DIAGNOSTIC_SNAPSHOT_ACL_TEXT_MAX {
				break None;
			}
			// SAFETY: text is a NUL-terminated C string shorter than the bound above.
			let byte = unsafe { *text.add(index) };
			if byte == 0 {
				break Some(bytes);
			}
			bytes.push(byte as u8);
			index += 1;
		};
		// SAFETY: owns the string allocation returned by acl_to_text and frees it once.
		unsafe { acl_free(text.cast()) };
		collected
	}

	/// What a trusted ancestor's ACL is allowed to be.
	#[cfg(target_os = "macos")]
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub(super) enum AncestorAclDecision {
		/// No extended ACL at all.
		Absent,
		/// Exactly one non-inheriting everyone DENY DELETE entry, fully
		/// validated.
		SingleEveryoneDenyDelete,
		/// Understood, but outside the approved allowlist.
		NotAllowlisted,
		/// The platform could not answer; never treated as either of the above.
		InspectionFailed,
	}

	/// Classify a trusted ancestor's ACL: absent, the single approved
	/// deny-delete ACE, or fail closed.
	#[cfg(target_os = "macos")]
	pub(super) fn ancestor_acl_decision(fd: libc::c_int) -> AncestorAclDecision {
		match strict_acl_inspection(fd) {
			StrictAclInspection::Absent => return AncestorAclDecision::Absent,
			StrictAclInspection::InspectionFailed => return AncestorAclDecision::InspectionFailed,
			StrictAclInspection::Present => {},
		}
		reset_errno();
		// SAFETY: fd is a live retained descriptor; the ACL is freed once below.
		let acl = unsafe { acl_get_fd(fd) };
		let acl_errno = capture_errno();
		#[cfg(test)]
		let acl = if acl_fault_for_test().handle_null {
			if !acl.is_null() {
				// SAFETY: releases the real allocation before the injected NULL is used.
				unsafe { acl_free(acl) };
				note_acl_free_for_test();
			}
			std::ptr::null_mut()
		} else {
			acl
		};
		if acl.is_null() {
			let _ = acl_errno;
			return AncestorAclDecision::InspectionFailed;
		}
		let decision = ancestor_acl_decision_for_acl(acl);
		// SAFETY: frees the allocation from acl_get_fd exactly once, after every
		// capture.
		unsafe { acl_free(acl) };
		#[cfg(test)]
		{
			note_acl_free_for_test();
			// The cleanup step is allowed to clobber errno; every decision above was
			// already captured, so this must not be able to change the outcome.
			if let Some(errno) = acl_fault_for_test().errno_after_free {
				// SAFETY: __error returns this thread's errno location.
				unsafe { *libc::__error() = errno };
			}
		}
		decision
	}

	/// Decide a live ACL. Completeness comes from the bounded external
	/// representation, and the cardinality is cross-checked on the live object
	/// with strict errno discipline: reset immediately before each failable
	/// call, capture immediately after and before any other FFI call or free.
	/// `-1` alone never proves a single entry.
	#[cfg(target_os = "macos")]
	fn ancestor_acl_decision_for_acl(acl: *mut libc::c_void) -> AncestorAclDecision {
		// SAFETY: acl is a live allocation owned by the caller.
		let valid = unsafe { acl_valid(acl) };
		#[cfg(test)]
		let valid = if acl_fault_for_test().invalid_acl {
			1
		} else {
			valid
		};
		if valid != 0 {
			return AncestorAclDecision::InspectionFailed;
		}

		reset_errno();
		// SAFETY: acl is live.
		let size = unsafe { acl_size(acl) };
		let size_errno = capture_errno();
		#[cfg(test)]
		let size = acl_fault_for_test().size.unwrap_or(size);
		if size <= 0 || size > (1 << 20) {
			let _ = size_errno;
			return AncestorAclDecision::InspectionFailed;
		}
		let mut buffer = vec![0u8; size as usize];
		reset_errno();
		// SAFETY: buffer is writable with exactly `size` bytes and acl is live.
		let copied = unsafe { acl_copy_ext_native(buffer.as_mut_ptr().cast(), acl, size) };
		let copy_errno = capture_errno();
		#[cfg(test)]
		let copied = acl_fault_for_test().copied.unwrap_or(copied);
		if copied != size {
			let _ = copy_errno;
			return AncestorAclDecision::InspectionFailed;
		}
		let representation_decision =
			classify_acl_representation(parse_acl_representation(&buffer).as_ref());
		if representation_decision != AncestorAclDecision::SingleEveryoneDenyDelete {
			return representation_decision;
		}

		let mut first_entry: *mut libc::c_void = std::ptr::null_mut();
		reset_errno();
		// SAFETY: acl is live and the output pointer is writable.
		let first = unsafe { acl_get_entry(acl, ACL_FIRST_ENTRY, &mut first_entry) };
		#[cfg(test)]
		note_acl_trace_for_test("call:first");
		let first_errno = capture_errno();
		#[cfg(test)]
		let (first, first_errno) = acl_fault_for_test().first.unwrap_or((first, first_errno));
		#[cfg(test)]
		let first_entry = if acl_fault_for_test().first_entry_null {
			std::ptr::null_mut()
		} else {
			first_entry
		};
		if first != 0 || first_entry.is_null() {
			let _ = first_errno;
			return AncestorAclDecision::InspectionFailed;
		}

		let mut last_entry: *mut libc::c_void = std::ptr::null_mut();
		reset_errno();
		// SAFETY: acl is live and the output pointer is writable.
		let last = unsafe { acl_get_entry(acl, ACL_LAST_ENTRY, &mut last_entry) };
		#[cfg(test)]
		note_acl_trace_for_test("call:last");
		let last_errno = capture_errno();
		#[cfg(test)]
		let (last, last_errno) = acl_fault_for_test().last.unwrap_or((last, last_errno));
		#[cfg(test)]
		let last_entry = {
			let fault = acl_fault_for_test();
			if fault.last_entry_null {
				std::ptr::null_mut()
			} else if fault.last_entry_mismatch {
				// A different, non-null address: LAST must name the very same entry.
				(first_entry as usize + 24) as *mut libc::c_void
			} else {
				last_entry
			}
		};
		if last != 0 || last_entry.is_null() || last_entry != first_entry {
			let _ = last_errno;
			return AncestorAclDecision::InspectionFailed;
		}

		let mut next_entry: *mut libc::c_void = std::ptr::null_mut();
		reset_errno();
		// SAFETY: acl is live and the output pointer is writable.
		let next = unsafe { acl_get_entry(acl, ACL_NEXT_ENTRY, &mut next_entry) };
		#[cfg(test)]
		note_acl_trace_for_test("call:next");
		// Test-only mis-order control: record a cleanup and clobber errno BEFORE the
		// capture, which is exactly the ordering the contract forbids.
		#[cfg(test)]
		if acl_fault_for_test().clobber_errno_before_capture {
			note_acl_trace_for_test("free");
			// SAFETY: __error returns this thread's errno location.
			unsafe { *libc::__error() = libc::EIO };
		}
		let next_errno = capture_errno();
		#[cfg(test)]
		let (next, next_errno) = acl_fault_for_test().next.unwrap_or((next, next_errno));
		if next == 0 {
			// A second entry exists: outside the approved single-ACE exception.
			return AncestorAclDecision::NotAllowlisted;
		}
		if next != -1 || next_errno != ACL_ERRNO_END_OF_ITERATION {
			// An iteration failure is never proof that there is no second entry.
			return AncestorAclDecision::InspectionFailed;
		}

		let mut mask: u64 = 0;
		reset_errno();
		// SAFETY: first_entry belongs to the live ACL and mask is writable.
		let mask_result = unsafe { acl_get_permset_mask_np(first_entry, &mut mask) };
		let mask_errno = capture_errno();
		#[cfg(test)]
		let mask_result = acl_fault_for_test().mask_result.unwrap_or(mask_result);
		#[cfg(test)]
		let mask = acl_fault_for_test().mask.unwrap_or(mask);
		if mask_result != 0 {
			let _ = mask_errno;
			return AncestorAclDecision::InspectionFailed;
		}
		if mask != u64::from(KAUTH_VNODE_DELETE_ONLY) {
			return AncestorAclDecision::NotAllowlisted;
		}

		AncestorAclDecision::SingleEveryoneDenyDelete
	}

	/// Test-only fault record for the call boundaries of the ACL decision above,
	/// so the errno discipline and every failure branch can be observed on the
	/// production path. Release builds contain none of this.
	#[cfg(all(test, target_os = "macos"))]
	#[derive(Clone, Copy, Default)]
	pub(super) struct AclFaultForTest {
		/// Force `acl_get_fd` to look like it returned NULL.
		pub handle_null: bool,
		/// Force `acl_valid` to report a non-zero (invalid) result.
		pub invalid_acl: bool,
		/// Replace the `acl_size` return value.
		pub size: Option<libc::ssize_t>,
		/// Replace the `acl_copy_ext_native` return value.
		pub copied: Option<libc::ssize_t>,
		/// Replace the FIRST iteration result and its captured errno.
		pub first: Option<(libc::c_int, i32)>,
		/// Make the FIRST entry pointer look NULL even though the call succeeded.
		pub first_entry_null: bool,
		/// Replace the LAST iteration result and its captured errno.
		pub last: Option<(libc::c_int, i32)>,
		/// Make the LAST entry pointer look NULL even though the call succeeded.
		pub last_entry_null: bool,
		/// Make LAST report a different entry than FIRST.
		pub last_entry_mismatch: bool,
		/// Replace the NEXT iteration result and its captured errno.
		pub next: Option<(libc::c_int, i32)>,
		/// Replace the permission mask getter result.
		pub mask_result: Option<libc::c_int>,
		/// Replace the reported permission mask.
		pub mask: Option<u64>,
		/// Have the free step change errno, to prove capture happens before
		/// cleanup.
		pub errno_after_free: Option<i32>,
		/// Simulate cleanup-before-capture at the iterator boundary (negative
		/// control).
		pub clobber_errno_before_capture: bool,
	}

	#[cfg(all(test, target_os = "macos"))]
	static ACL_FAULT_FOR_TEST: std::sync::Mutex<Option<AclFaultForTest>> =
		std::sync::Mutex::new(None);

	#[cfg(all(test, target_os = "macos"))]
	static ACL_FREE_CALLS_FOR_TEST: std::sync::atomic::AtomicUsize =
		std::sync::atomic::AtomicUsize::new(0);

	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn inject_acl_fault_for_test(value: Option<AclFaultForTest>) {
		*ACL_FAULT_FOR_TEST
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = value;
		ACL_FREE_CALLS_FOR_TEST.store(0, std::sync::atomic::Ordering::SeqCst);
	}

	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn observed_errno_for_test() -> i32 {
		capture_errno()
	}

	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn acl_free_calls_for_test() -> usize {
		ACL_FREE_CALLS_FOR_TEST.load(std::sync::atomic::Ordering::SeqCst)
	}

	#[cfg(all(test, target_os = "macos"))]
	fn acl_fault_for_test() -> AclFaultForTest {
		ACL_FAULT_FOR_TEST
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.unwrap_or_default()
	}

	#[cfg(all(test, target_os = "macos"))]
	fn note_acl_free_for_test() {
		ACL_FREE_CALLS_FOR_TEST.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
		note_acl_trace_for_test("free");
	}

	/// Ordered record of the ACL call-boundary events, so the reset -> call ->
	/// capture order can be asserted instead of argued. Test builds only.
	#[cfg(all(test, target_os = "macos"))]
	static ACL_TRACE_FOR_TEST: std::sync::Mutex<Vec<&'static str>> =
		std::sync::Mutex::new(Vec::new());

	#[cfg(all(test, target_os = "macos"))]
	fn note_acl_trace_for_test(event: &'static str) {
		if !ACL_TRACE_ENABLED_FOR_TEST.load(std::sync::atomic::Ordering::SeqCst) {
			return;
		}
		ACL_TRACE_FOR_TEST
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.push(event);
	}

	#[cfg(all(test, target_os = "macos"))]
	static ACL_TRACE_ENABLED_FOR_TEST: std::sync::atomic::AtomicBool =
		std::sync::atomic::AtomicBool::new(false);

	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn start_acl_trace_for_test() {
		ACL_TRACE_FOR_TEST
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.clear();
		ACL_TRACE_ENABLED_FOR_TEST.store(true, std::sync::atomic::Ordering::SeqCst);
	}

	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn take_acl_trace_for_test() -> Vec<&'static str> {
		ACL_TRACE_ENABLED_FOR_TEST.store(false, std::sync::atomic::Ordering::SeqCst);
		std::mem::take(
			&mut *ACL_TRACE_FOR_TEST
				.lock()
				.unwrap_or_else(|poisoned| poisoned.into_inner()),
		)
	}

	#[cfg(target_os = "macos")]
	fn strict_acl_absent(fd: libc::c_int) -> Result<(), DiagnosticFailure> {
		match strict_acl_inspection(fd) {
			StrictAclInspection::Absent => Ok(()),
			StrictAclInspection::Present => Err(DiagnosticFailure::UnsafeDiscovery),
			StrictAclInspection::InspectionFailed => Err(DiagnosticFailure::Unsupported),
		}
	}

	/// Every descriptor must sit on a local, ownership-enforcing APFS mount. The
	/// numeric filesystem type alone is never accepted as proof.
	#[cfg(target_os = "macos")]
	pub(super) fn local_ownership_filesystem(fd: libc::c_int) -> Result<(), DiagnosticFailure> {
		// SAFETY: libc::statfs is a plain C structure fstatfs fully initializes.
		let mut info: libc::statfs = unsafe { std::mem::zeroed() };
		// SAFETY: fd is live and info is writable storage.
		if unsafe { libc::fstatfs(fd, &mut info) } != 0 {
			return Err(DiagnosticFailure::Unsupported);
		}
		let mut name = Vec::new();
		for byte in info.f_fstypename {
			if byte == 0 {
				break;
			}
			name.push(byte as u8);
		}
		if name != b"apfs" {
			return Err(DiagnosticFailure::Unsupported);
		}
		let flags = u64::from(info.f_flags);
		if flags & (libc::MNT_LOCAL as u64) == 0 || flags & (libc::MNT_IGNORE_OWNERSHIP as u64) != 0 {
			return Err(DiagnosticFailure::Unsupported);
		}
		Ok(())
	}

	/// Ancestor admission: owned by root or the current user, never group/other
	/// writable, never sticky (the first release has no sticky exception), on a
	/// supported mount and with no extended ACL.
	/// Strict-policy convenience used by the retained-ancestor regression rows.
	#[cfg(all(test, target_os = "macos"))]
	pub(in crate::path_identity::platform) fn diagnostic_ancestor_admitted(
		directory: &File,
		initial: &libc::stat,
	) -> Result<(), DiagnosticFailure> {
		diagnostic_ancestor_admitted_with_policy(directory, initial, AncestorAclPolicy::Strict)
	}

	/// Which ACL states a retained directory may have.
	#[cfg(target_os = "macos")]
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub(super) enum AncestorAclPolicy {
		/// agentDir, sdk and the publication leaf: no extended ACL at all.
		Strict,
		/// Trusted ancestors STRICTLY ABOVE agentDir: absent, or exactly one
		/// validated non-inheriting everyone DENY DELETE entry (user-approved
		/// exception).
		TrustedAboveAgentDir,
	}

	#[cfg(target_os = "macos")]
	pub(super) fn diagnostic_ancestor_admitted_with_policy(
		directory: &File,
		initial: &libc::stat,
		policy: AncestorAclPolicy,
	) -> Result<(), DiagnosticFailure> {
		local_ownership_filesystem(directory.as_raw_fd())?;
		// SAFETY: geteuid only reads the process effective user identity.
		let euid = unsafe { libc::geteuid() };
		if initial.st_uid != 0 && initial.st_uid != euid {
			return Err(DiagnosticFailure::UnsafeDiscovery);
		}
		let mode = u32::from(initial.st_mode);
		if mode & 0o022 != 0 || mode & u32::from(libc::S_ISVTX) != 0 {
			return Err(DiagnosticFailure::UnsafeDiscovery);
		}
		match policy {
			AncestorAclPolicy::Strict => strict_acl_absent(directory.as_raw_fd()),
			AncestorAclPolicy::TrustedAboveAgentDir => {
				match ancestor_acl_decision(directory.as_raw_fd()) {
					AncestorAclDecision::Absent | AncestorAclDecision::SingleEveryoneDenyDelete => {
						Ok(())
					},
					AncestorAclDecision::NotAllowlisted => Err(DiagnosticFailure::UnsafeDiscovery),
					AncestorAclDecision::InspectionFailed => Err(DiagnosticFailure::Unsupported),
				}
			},
		}
	}

	#[cfg(target_os = "macos")]
	pub(super) fn diagnostic_leaf_admitted(initial: &libc::stat) -> Result<(), DiagnosticFailure> {
		// SAFETY: geteuid only reads the process effective user identity.
		let euid = unsafe { libc::geteuid() };
		let mode = u32::from(initial.st_mode);
		if mode & u32::from(libc::S_IFMT) != u32::from(libc::S_IFREG)
			|| initial.st_uid != euid
			|| mode & 0o777 != 0o600
			|| initial.st_nlink != 1
			|| initial.st_size < 0
			|| initial.st_size as u64 > DIAGNOSTIC_SNAPSHOT_MAX_BYTES as u64
		{
			return Err(DiagnosticFailure::UnsafeDiscovery);
		}
		Ok(())
	}

	/// Bounded positioned read. Never reads to EOF: a file that grows past the
	/// budget between reads is rejected instead of truncated into a plausible
	/// document.
	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn diagnostic_bounded_read(fd: libc::c_int) -> Result<Vec<u8>, DiagnosticFailure> {
		let mut buffer = vec![0u8; DIAGNOSTIC_SNAPSHOT_MAX_BYTES + 1];
		let mut filled = 0usize;
		loop {
			let remaining = buffer.len() - filled;
			if remaining == 0 {
				return Err(DiagnosticFailure::UnsafeDiscovery);
			}
			// SAFETY: fd is live, the destination slice is writable, `remaining` bounds
			// the write, and pread does not move the shared file offset.
			let read = unsafe {
				libc::pread(fd, buffer[filled..].as_mut_ptr().cast(), remaining, filled as libc::off_t)
			};
			if read < 0 {
				let error = std::io::Error::last_os_error();
				if error.raw_os_error() == Some(libc::EINTR) {
					continue;
				}
				return Err(DiagnosticFailure::Unsupported);
			}
			if read == 0 {
				break;
			}
			filled += read as usize;
			if filled > DIAGNOSTIC_SNAPSHOT_MAX_BYTES {
				return Err(DiagnosticFailure::UnsafeDiscovery);
			}
		}
		buffer.truncate(filled);
		Ok(buffer)
	}

	/// Exclusive read-only ownership of one validated publication descriptor
	/// chain.
	#[cfg(target_os = "macos")]
	pub(super) struct DiagnosticSnapshotLease {
		authority: CheckedPathAuthority,
		deadline:  std::time::Instant,
	}

	/// The unsupported counterpart. It is inhabited so `&self` methods are sound
	/// and lint-clean, and its private field keeps every caller outside this
	/// module from constructing one: the only way to obtain a lease stays
	/// `open_diagnostic_snapshot`, which refuses without touching the
	/// filesystem.
	#[cfg(not(target_os = "macos"))]
	pub(super) struct DiagnosticSnapshotLease(());

	/// Whether this build admits the diagnostic snapshot capability at all. The
	/// observation contract was established for Darwin on arm64 only; a Darwin
	/// x64 build reports unsupported before any path is opened.
	#[cfg(target_os = "macos")]
	pub(super) const fn diagnostic_runtime_supported() -> bool {
		cfg!(all(target_os = "macos", target_arch = "aarch64"))
	}

	/// The retained directory chain of an authority: the walk root followed by
	/// every opened component, ending at the directory holding the publication.
	#[cfg(target_os = "macos")]
	pub(in crate::path_identity::platform) fn retained_directories(
		authority: &CheckedPathAuthority,
	) -> Vec<&File> {
		let mut directories: Vec<&File> = Vec::new();
		if !authority.edges.is_empty() {
			for edge in &authority.edges {
				directories.push(&edge.parent);
			}
			directories.push(&authority.parent);
		}
		directories
	}

	/// Prove the retained directory chain against its CURRENT metadata:
	/// ownership, permission bits, sticky bit, mount semantics and absence of
	/// an extended ACL for every ancestor, plus exact current-uid 0700 for
	/// agentDir and sdk.
	///
	/// This runs on every use of a lease, not only at open: a directory that
	/// becomes group-writable or gains an ACL after the descriptors were
	/// retained keeps its dev/ino identity, so the identity-only revalidation
	/// cannot see it.
	#[cfg(target_os = "macos")]
	pub(in crate::path_identity::platform) fn diagnostic_chain_admitted(
		authority: &CheckedPathAuthority,
	) -> Result<(), DiagnosticFailure> {
		let directories = retained_directories(authority);
		// root + agentDir + sdk is the shortest admissible chain.
		if directories.len() < 3 {
			return Err(DiagnosticFailure::Unsupported);
		}
		let mut current_stats = Vec::with_capacity(directories.len());
		// The last two retained directories are agentDir and sdk; they stay strict.
		// Only the trusted ancestors strictly above agentDir may carry the approved
		// single everyone DENY DELETE entry.
		let strict_from = directories.len() - 2;
		for (index, directory) in directories.iter().enumerate() {
			let current =
				fstat(directory.as_raw_fd()).map_err(|_| DiagnosticFailure::UnsafeDiscovery)?;
			let policy = if index >= strict_from {
				AncestorAclPolicy::Strict
			} else {
				AncestorAclPolicy::TrustedAboveAgentDir
			};
			diagnostic_ancestor_admitted_with_policy(directory, &current, policy)?;
			current_stats.push(current);
		}
		// SAFETY: geteuid only reads the process effective user identity.
		let euid = unsafe { libc::geteuid() };
		for current in current_stats.iter().rev().take(2) {
			if current.st_uid != euid || u32::from(current.st_mode) & 0o777 != 0o700 {
				return Err(DiagnosticFailure::UnsafeDiscovery);
			}
		}
		Ok(())
	}

	/// Re-prove every retained ancestor plus the leaf on each use of a lease.
	#[cfg(target_os = "macos")]
	pub(in crate::path_identity::platform) fn diagnostic_reverify_authority(
		authority: &CheckedPathAuthority,
	) -> Result<(), DiagnosticFailure> {
		let current =
			revalidate_authority(authority).map_err(|_| DiagnosticFailure::UnsafeDiscovery)?;
		diagnostic_chain_admitted(authority)?;
		diagnostic_leaf_admitted(&current)?;
		local_ownership_filesystem(authority.file.as_raw_fd())?;
		strict_acl_absent(authority.file.as_raw_fd())
	}

	#[cfg(all(test, target_os = "macos"))]
	type DiagnosticReadHook = (std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>);

	#[cfg(all(test, target_os = "macos"))]
	static AFTER_DIAGNOSTIC_READ_HOOK: std::sync::Mutex<Option<DiagnosticReadHook>> =
		std::sync::Mutex::new(None);

	/// Install a barrier that pauses a diagnostic read after its bytes are
	/// copied and before the post-read metadata comparison, so a test can
	/// mutate the same inode.
	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn set_after_diagnostic_read_hook_for_test(hook: Option<DiagnosticReadHook>) {
		*AFTER_DIAGNOSTIC_READ_HOOK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner()) = hook;
	}

	#[cfg(all(test, target_os = "macos"))]
	fn pause_after_diagnostic_read_for_test() {
		let hook = AFTER_DIAGNOSTIC_READ_HOOK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner())
			.take();
		if let Some((entered, resume)) = hook {
			entered.send(()).expect("diagnostic read hook receiver");
			resume.recv().expect("diagnostic read hook resume");
		}
	}

	#[cfg(all(test, target_os = "macos"))]
	static INJECTED_READ_INTERRUPTS: std::sync::atomic::AtomicU32 =
		std::sync::atomic::AtomicU32::new(0);

	#[cfg(all(test, target_os = "macos"))]
	static INJECTED_SHORT_READ: std::sync::atomic::AtomicBool =
		std::sync::atomic::AtomicBool::new(false);

	/// Queue `count` interrupted `pread` results for the next diagnostic reads.
	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn inject_diagnostic_read_interrupts_for_test(count: u32) {
		INJECTED_READ_INTERRUPTS.store(count, std::sync::atomic::Ordering::SeqCst);
	}

	/// How many injected interrupts are still queued.
	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn pending_diagnostic_read_interrupts_for_test() -> u32 {
		INJECTED_READ_INTERRUPTS.load(std::sync::atomic::Ordering::SeqCst)
	}

	/// Force the next diagnostic read to copy fewer bytes than the file holds.
	#[cfg(all(test, target_os = "macos"))]
	pub(super) fn inject_diagnostic_short_read_for_test(enabled: bool) {
		INJECTED_SHORT_READ.store(enabled, std::sync::atomic::Ordering::SeqCst);
	}

	/// How many interrupted reads one snapshot may absorb. The byte budget alone
	/// is not a work budget: without this an EINTR storm would spin forever.
	#[cfg(target_os = "macos")]
	const DIAGNOSTIC_READ_RETRY_BUDGET: u32 = 16;

	#[cfg(target_os = "macos")]
	pub(super) const fn diagnostic_retry_budget_exhausted(attempts: u32) -> bool {
		attempts > DIAGNOSTIC_READ_RETRY_BUDGET
	}

	/// Whether two observations of the same descriptor describe the same
	/// unchanged file, and whether the copied length is exactly that file's
	/// size.
	#[cfg(target_os = "macos")]
	pub(super) fn diagnostic_snapshot_is_stable(
		before: &libc::stat,
		after: &libc::stat,
		filled: usize,
	) -> bool {
		if !stat_same_object(before, after) {
			return false;
		}
		if before.st_size != after.st_size
			|| before.st_nlink != after.st_nlink
			|| stat_mtime_ns(before) != stat_mtime_ns(after)
			|| stat_ctime_ns(before) != stat_ctime_ns(after)
		{
			return false;
		}
		before.st_size >= 0 && u64::try_from(filled).is_ok_and(|read| read == before.st_size as u64)
	}

	/// One bounded, stability-checked read of the retained publication
	/// descriptor.
	///
	/// A publication that is truncated, grown or rewritten in place while it is
	/// being copied is NOT a snapshot: the same inode can hold a mixture of two
	/// documents well below the byte cap, and a later semantic generation
	/// comparison cannot repair token/endpoint bytes that were spliced together
	/// here.
	#[cfg(target_os = "macos")]
	pub(super) fn diagnostic_read_stable(
		fd: libc::c_int,
		deadline: std::time::Instant,
	) -> Result<Vec<u8>, DiagnosticFailure> {
		if std::time::Instant::now() >= deadline {
			return Err(DiagnosticFailure::Timeout);
		}
		let before = fstat(fd).map_err(|_| DiagnosticFailure::UnsafeDiscovery)?;
		if u32::from(before.st_mode) & u32::from(libc::S_IFMT) != u32::from(libc::S_IFREG) {
			return Err(DiagnosticFailure::UnsafeDiscovery);
		}
		if before.st_size < 0 || before.st_size as u64 > DIAGNOSTIC_SNAPSHOT_MAX_BYTES as u64 {
			return Err(DiagnosticFailure::UnsafeDiscovery);
		}
		let mut buffer = vec![0u8; DIAGNOSTIC_SNAPSHOT_MAX_BYTES + 1];
		let mut filled = 0usize;
		let mut interrupted = 0u32;
		loop {
			if std::time::Instant::now() >= deadline {
				return Err(DiagnosticFailure::Timeout);
			}
			#[allow(unused_mut, reason = "only the cfg(test) fault seam shortens the request")]
			let mut remaining = buffer.len() - filled;
			if remaining == 0 {
				return Err(DiagnosticFailure::UnsafeDiscovery);
			}
			#[cfg(all(test, target_os = "macos"))]
			{
				// Fault injection for the retry-budget and short-read paths. Release
				// builds contain none of this; the loop below is the production one.
				if INJECTED_READ_INTERRUPTS
					.fetch_update(
						std::sync::atomic::Ordering::SeqCst,
						std::sync::atomic::Ordering::SeqCst,
						|pending| pending.checked_sub(1),
					)
					.is_ok()
				{
					interrupted += 1;
					if diagnostic_retry_budget_exhausted(interrupted) {
						return Err(DiagnosticFailure::Timeout);
					}
					continue;
				}
				if INJECTED_SHORT_READ.swap(false, std::sync::atomic::Ordering::SeqCst) {
					// Simulate a premature end of data: one byte arrives and the copy
					// stops, so the snapshot holds fewer bytes than the file does.
					// SAFETY: fd is live and the single-byte destination is writable.
					let short = unsafe {
						libc::pread(fd, buffer[filled..].as_mut_ptr().cast(), 1, filled as libc::off_t)
					};
					if short > 0 {
						filled += short as usize;
					}
					break;
				}
			}
			// SAFETY: fd is live, the destination slice is writable, `remaining` bounds
			// the write, and pread does not move the shared file offset.
			let read = unsafe {
				libc::pread(fd, buffer[filled..].as_mut_ptr().cast(), remaining, filled as libc::off_t)
			};
			if read < 0 {
				let error = std::io::Error::last_os_error();
				if error.raw_os_error() == Some(libc::EINTR) {
					interrupted += 1;
					if diagnostic_retry_budget_exhausted(interrupted) {
						return Err(DiagnosticFailure::Timeout);
					}
					continue;
				}
				return Err(DiagnosticFailure::Unsupported);
			}
			if read == 0 {
				break;
			}
			filled += read as usize;
			if filled > DIAGNOSTIC_SNAPSHOT_MAX_BYTES {
				return Err(DiagnosticFailure::UnsafeDiscovery);
			}
		}
		#[cfg(test)]
		pause_after_diagnostic_read_for_test();
		let after = fstat(fd).map_err(|_| DiagnosticFailure::UnsafeDiscovery)?;
		if !diagnostic_snapshot_is_stable(&before, &after, filled) {
			return Err(DiagnosticFailure::UnsafeDiscovery);
		}
		if std::time::Instant::now() >= deadline {
			return Err(DiagnosticFailure::Timeout);
		}
		buffer.truncate(filled);
		Ok(buffer)
	}

	#[cfg(target_os = "macos")]
	impl DiagnosticSnapshotLease {
		fn deadline_remaining(&self) -> Result<(), DiagnosticFailure> {
			if std::time::Instant::now() >= self.deadline {
				return Err(DiagnosticFailure::Timeout);
			}
			Ok(())
		}

		fn admitted(&self) -> Result<(), DiagnosticFailure> {
			diagnostic_reverify_authority(&self.authority)
		}

		fn read_snapshot(&self) -> Result<Vec<u8>, DiagnosticFailure> {
			self.deadline_remaining()?;
			self.admitted()?;
			let bytes = diagnostic_read_stable(self.authority.file.as_raw_fd(), self.deadline)?;
			self.admitted()?;
			Ok(bytes)
		}

		pub(super) fn read_bytes(&self) -> Result<Vec<u8>, &'static str> {
			self.read_snapshot().map_err(DiagnosticFailure::reason)
		}

		pub(super) fn revalidate_edges(&self) -> Result<(), &'static str> {
			self
				.deadline_remaining()
				.and_then(|()| self.admitted())
				.map_err(DiagnosticFailure::reason)
		}
	}

	#[cfg(not(target_os = "macos"))]
	impl DiagnosticSnapshotLease {
		// The receiver is the contract, not an unused parameter: callers hold a
		// retained lease and invoke `lease.read_bytes()`, which the macOS
		// implementation answers from that lease's own descriptors. An associated
		// function would change the API of a type whose whole purpose is to be held.
		#[allow(clippy::unused_self, reason = "keeps the lease method API identical on every target")]
		pub(super) const fn read_bytes(&self) -> Result<Vec<u8>, &'static str> {
			Err("unsupported")
		}

		#[allow(clippy::unused_self, reason = "keeps the lease method API identical on every target")]
		pub(super) const fn revalidate_edges(&self) -> Result<(), &'static str> {
			Err("unsupported")
		}
	}

	#[cfg(target_os = "macos")]
	fn open_diagnostic_lease(
		agent_dir: &str,
		budget_ms: u32,
	) -> Result<DiagnosticSnapshotLease, DiagnosticFailure> {
		if !diagnostic_runtime_supported() {
			return Err(DiagnosticFailure::Unsupported);
		}
		if budget_ms == 0 || budget_ms > DIAGNOSTIC_SNAPSHOT_MAX_BUDGET_MS {
			return Err(DiagnosticFailure::Unsupported);
		}
		let publication = diagnostic_publication_path(agent_dir)?;
		let deadline =
			std::time::Instant::now() + std::time::Duration::from_millis(u64::from(budget_ms));
		let authority = checked_file_with_policy(&publication, "file", AcquisitionPolicy::ReadOnly)
			.map_err(|result| diagnostic_open_failure(result.code.as_deref()))?;
		diagnostic_chain_admitted(&authority)?;
		diagnostic_leaf_admitted(&authority.initial)?;
		local_ownership_filesystem(authority.file.as_raw_fd())?;
		strict_acl_absent(authority.file.as_raw_fd())?;
		let lease = DiagnosticSnapshotLease { authority, deadline };
		lease.deadline_remaining()?;
		lease.admitted()?;
		Ok(lease)
	}

	#[cfg(target_os = "macos")]
	pub(super) fn open_diagnostic_snapshot(
		agent_dir: &str,
		budget_ms: u32,
	) -> Result<DiagnosticSnapshotLease, &'static str> {
		open_diagnostic_lease(agent_dir, budget_ms).map_err(DiagnosticFailure::reason)
	}

	#[cfg(not(target_os = "macos"))]
	// The fixed unsupported answer: no selector is parsed and no path is opened.
	pub(super) const fn open_diagnostic_snapshot(
		_agent_dir: &str,
		_budget_ms: u32,
	) -> Result<DiagnosticSnapshotLease, &'static str> {
		Err("unsupported")
	}

	#[cfg(all(test, target_os = "macos"))]
	mod diagnostic_snapshot_tests {
		use std::{
			fs,
			os::{
				fd::AsRawFd,
				unix::fs::{MetadataExt, PermissionsExt},
			},
			path::PathBuf,
			process::Command,
			sync::{
				atomic::{AtomicU64, Ordering},
				mpsc,
			},
		};

		use super::{
			AclFirstEntry, AcquisitionPolicy, DIAGNOSTIC_SNAPSHOT_MAX_BYTES, DiagnosticFailure,
			StrictAclInspection, WRITE_FALLBACK_ATTEMPTS, checked_file_with_policy,
			classify_acl_first_entry, classify_acl_handle, classify_empty_acl_candidate,
			diagnostic_bounded_read, diagnostic_publication_path, diagnostic_read_stable,
			diagnostic_reverify_authority, diagnostic_runtime_supported, local_ownership_filesystem,
			open_diagnostic_lease, strict_acl_inspection,
		};

		static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

		struct TempDir(PathBuf);
		impl TempDir {
			fn new() -> Self {
				let path = std::env::temp_dir().join(format!(
					"gjc-diagnostic-snapshot-{}-{}",
					std::process::id(),
					NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed),
				));
				fs::create_dir(&path).expect("create temp directory");
				fs::set_permissions(&path, fs::Permissions::from_mode(0o700))
					.expect("restrict temp directory");
				Self(path)
			}

			fn agent_dir(&self) -> PathBuf {
				let agent = self.0.join("agent");
				let sdk = agent.join("sdk");
				fs::create_dir_all(&sdk).expect("create publication directories");
				for directory in [&agent, &sdk] {
					fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
						.expect("restrict publication directory");
				}
				agent
			}

			fn publish(&self, bytes: &[u8]) -> PathBuf {
				let agent = self.agent_dir();
				let publication = agent.join("sdk").join("broker.json");
				fs::write(&publication, bytes).expect("write publication");
				fs::set_permissions(&publication, fs::Permissions::from_mode(0o600))
					.expect("restrict publication");
				agent
			}
		}
		impl Drop for TempDir {
			fn drop(&mut self) {
				let _ = fs::remove_dir_all(&self.0);
			}
		}

		fn agent_dir_string(path: &std::path::Path) -> String {
			path.to_str().expect("utf8 fixture path").to_owned()
		}

		/// Whether this build admits the capability at all.
		///
		/// The whole test module compiles for every macOS architecture, but the
		/// product refuses before opening anything unless the build is arm64.
		/// Shape and positive expectations below are therefore arm64-only, and
		/// every other architecture is asserted to fail closed with
		/// `Unsupported` before a path is touched.
		const ARCH_ADMITTED: bool = cfg!(target_arch = "aarch64");

		/// The failure an unsupported architecture must produce for any selector.
		fn unsupported_before_open(selector: &str) {
			assert_eq!(
				open_diagnostic_lease(selector, 2000).err(),
				Some(DiagnosticFailure::Unsupported),
				"an unsupported architecture must refuse before opening anything",
			);
		}

		#[test]
		fn diagnostic_snapshot_rejects_unsafe_selectors_before_touching_the_filesystem() {
			for selector in ["", "relative/agent", "/agent\0dir", "/agent/../escape", "/"] {
				assert_eq!(
					diagnostic_publication_path(selector),
					Err(DiagnosticFailure::Unsupported),
					"selector {selector:?}",
				);
			}
			assert_eq!(
				diagnostic_publication_path("/task/agent"),
				Ok(PathBuf::from("/task/agent/sdk/broker.json")),
			);
		}

		#[test]
		fn diagnostic_snapshot_rejects_budgets_outside_the_supported_window() {
			let root = TempDir::new();
			let agent = agent_dir_string(&root.publish(b"{}"));
			// Both an out-of-range budget and an unsupported architecture are Unsupported,
			// so this row holds on every macOS build.
			for budget in [0, 10_001] {
				assert_eq!(
					open_diagnostic_lease(&agent, budget).err(),
					Some(DiagnosticFailure::Unsupported),
					"budget {budget}",
				);
			}
		}

		#[test]
		fn diagnostic_snapshot_reports_absent_publication_without_guessing() {
			let root = TempDir::new();
			let agent = agent_dir_string(&root.agent_dir());
			if !ARCH_ADMITTED {
				unsupported_before_open(&agent);
				return;
			}
			assert_eq!(open_diagnostic_lease(&agent, 2000).err(), Some(DiagnosticFailure::Absent),);
		}

		#[test]
		fn diagnostic_snapshot_strictly_classifies_acl_inspection_outcomes() {
			let root = TempDir::new();
			let plain = root.0.join("plain");
			fs::write(&plain, b"plain").expect("write plain file");
			fs::set_permissions(&plain, fs::Permissions::from_mode(0o600)).expect("restrict plain");
			let plain_file = fs::File::open(&plain).expect("open plain file");
			assert_eq!(strict_acl_inspection(plain_file.as_raw_fd()), StrictAclInspection::Absent,);

			let guarded = root.0.join("guarded");
			fs::write(&guarded, b"guarded").expect("write guarded file");
			fs::set_permissions(&guarded, fs::Permissions::from_mode(0o600))
				.expect("restrict guarded");
			let applied = Command::new("/bin/chmod")
				.args(["+a", "everyone allow read", guarded.to_str().expect("utf8 path")])
				.status()
				.expect("fixture chmod runs");
			assert!(applied.success(), "fixture ACL must be installed");
			let guarded_file = fs::File::open(&guarded).expect("open guarded file");
			assert_eq!(strict_acl_inspection(guarded_file.as_raw_fd()), StrictAclInspection::Present,);

			// A closed descriptor cannot prove emptiness: EBADF is an inspection
			// failure, never "no ACL".
			let closed = guarded_file.as_raw_fd();
			drop(guarded_file);
			assert_eq!(strict_acl_inspection(closed), StrictAclInspection::InspectionFailed);
		}

		#[test]
		fn diagnostic_snapshot_acl_handle_errnos_never_mean_absent_except_enoent() {
			assert_eq!(classify_acl_handle(Some(libc::ENOENT)), StrictAclInspection::Absent);
			for errno in [
				libc::ENOTSUP,
				libc::EOPNOTSUPP,
				libc::EBADF,
				libc::EACCES,
				libc::ENOMEM,
				libc::EIO,
				libc::EINVAL,
			] {
				assert_eq!(
					classify_acl_handle(Some(errno)),
					StrictAclInspection::InspectionFailed,
					"errno {errno}",
				);
			}
			assert_eq!(classify_acl_handle(None), StrictAclInspection::InspectionFailed);
		}

		#[test]
		fn diagnostic_snapshot_first_entry_minus_one_is_empty_only_for_einval() {
			assert_eq!(classify_acl_first_entry(0, None), AclFirstEntry::Present);
			assert_eq!(
				classify_acl_first_entry(-1, Some(libc::EINVAL)),
				AclFirstEntry::EmptyCandidate,
			);
			// A malformed ACL, an unsupported filesystem, a stale descriptor or a
			// stale errno must never be read as "this file has no ACL".
			for errno in [
				Some(libc::ENOTSUP),
				Some(libc::EBADF),
				Some(libc::EACCES),
				Some(libc::ENOMEM),
				Some(libc::EIO),
				Some(libc::ENOENT),
				None,
			] {
				assert_eq!(
					classify_acl_first_entry(-1, errno),
					AclFirstEntry::InspectionFailed,
					"errno {errno:?}",
				);
			}
			// An out-of-contract return value is never emptiness either.
			assert_eq!(
				classify_acl_first_entry(-2, Some(libc::EINVAL)),
				AclFirstEntry::InspectionFailed,
			);
		}

		#[test]
		fn diagnostic_snapshot_empty_candidate_requires_byte_equal_reference_text() {
			assert_eq!(
				classify_empty_acl_candidate(true, Some(b"!#acl 1\n"), Some(b"!#acl 1\n")),
				StrictAclInspection::Absent,
			);
			assert_eq!(
				classify_empty_acl_candidate(
					true,
					Some(b"!#acl 1\ngroup:everyone:allow:read\n"),
					Some(b"!#acl 1\n"),
				),
				StrictAclInspection::Present,
			);
			assert_eq!(
				classify_empty_acl_candidate(false, Some(b"!#acl 1\n"), Some(b"!#acl 1\n")),
				StrictAclInspection::InspectionFailed,
			);
			assert_eq!(
				classify_empty_acl_candidate(true, None, Some(b"!#acl 1\n")),
				StrictAclInspection::InspectionFailed,
			);
			assert_eq!(
				classify_empty_acl_candidate(true, Some(b"!#acl 1\n"), None),
				StrictAclInspection::InspectionFailed,
			);
		}

		fn install_acl(path: &std::path::Path) {
			let applied = Command::new("/bin/chmod")
				.args(["+a", "everyone allow read", path.to_str().expect("utf8 path")])
				.status()
				.expect("fixture chmod runs");
			assert!(applied.success(), "fixture ACL must be installed");
		}

		fn remove_acl(path: &std::path::Path) {
			let applied = Command::new("/bin/chmod")
				.args(["-N", path.to_str().expect("utf8 path")])
				.status()
				.expect("fixture chmod runs");
			assert!(applied.success(), "fixture ACL must be removed");
		}

		/// R2: a read-only acquisition must never retry a read denial with write
		/// authority. The ordinary repair caller keeps that fallback.
		#[test]
		fn diagnostic_snapshot_readonly_acquisition_never_attempts_write_authority() {
			let root = TempDir::new();
			let agent = root.agent_dir();
			let publication = agent.join("sdk").join("broker.json");
			fs::write(&publication, b"{}").expect("write publication");
			// Owner write, no owner read: the first O_RDONLY openat returns EACCES.
			fs::set_permissions(&publication, fs::Permissions::from_mode(0o200))
				.expect("write-only publication");

			// Control: the ordinary repair policy still uses its fallback.
			WRITE_FALLBACK_ATTEMPTS.store(0, Ordering::Relaxed);
			let repairable =
				checked_file_with_policy(&publication, "file", AcquisitionPolicy::RepairableWrite);
			assert!(repairable.is_ok(), "ordinary repair acquisition still opens the leaf");
			assert!(
				WRITE_FALLBACK_ATTEMPTS.load(Ordering::Relaxed) >= 1,
				"the ordinary repair caller must keep its write fallback",
			);

			// Read-only acquisition: zero write-authority attempts.
			WRITE_FALLBACK_ATTEMPTS.store(0, Ordering::Relaxed);
			let readonly = checked_file_with_policy(&publication, "file", AcquisitionPolicy::ReadOnly);
			assert!(readonly.is_err(), "read-only acquisition must fail closed on EACCES");
			assert_eq!(
				WRITE_FALLBACK_ATTEMPTS.load(Ordering::Relaxed),
				0,
				"read-only acquisition attempted write authority",
			);

			// The diagnostics entry point uses the read-only policy. On an unsupported
			// architecture it refuses before opening anything, which trivially attempts no
			// write authority either.
			WRITE_FALLBACK_ATTEMPTS.store(0, Ordering::Relaxed);
			let _ = open_diagnostic_lease(&agent_dir_string(&agent), 2000);
			assert_eq!(
				WRITE_FALLBACK_ATTEMPTS.load(Ordering::Relaxed),
				0,
				"diagnostics acquisition attempted write authority",
			);
		}

		fn install_acl_spec(path: &std::path::Path, spec: &str) {
			let applied = Command::new("/bin/chmod")
				.args(["+a", spec, path.to_str().expect("utf8 path")])
				.status()
				.expect("fixture chmod runs");
			assert!(applied.success(), "fixture ACL {spec} must be installed");
		}

		/// A disposable ancestor chain entirely inside the task fixture:
		/// `<temp>/above/agent/sdk/broker.json`. Only `above` receives ACL
		/// fixtures, so the approved exception can be exercised without
		/// touching any existing path.
		struct AncestorFixture {
			root:  TempDir,
			above: PathBuf,
			agent: PathBuf,
		}

		impl AncestorFixture {
			fn new(bytes: &[u8]) -> Self {
				let root = TempDir::new();
				let above = root.0.join("above");
				let agent = above.join("agent");
				let sdk = agent.join("sdk");
				fs::create_dir_all(&sdk).expect("create fixture chain");
				fs::set_permissions(&above, fs::Permissions::from_mode(0o755)).expect("ancestor mode");
				for directory in [&agent, &sdk] {
					fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
						.expect("restrict publication directory");
				}
				let publication = sdk.join("broker.json");
				fs::write(&publication, bytes).expect("write publication");
				fs::set_permissions(&publication, fs::Permissions::from_mode(0o600))
					.expect("restrict publication");
				Self { root, above, agent }
			}

			fn selector(&self) -> String {
				agent_dir_string(&self.agent)
			}

			fn publication(&self) -> PathBuf {
				self.agent.join("sdk").join("broker.json")
			}

			fn sdk(&self) -> PathBuf {
				self.agent.join("sdk")
			}
		}

		impl Drop for AncestorFixture {
			fn drop(&mut self) {
				// Disposable metadata is always released, whatever the assertions did.
				let _ = Command::new("/bin/chmod")
					.args(["-N", self.above.to_str().unwrap_or(".")])
					.status();
				let _ = Command::new("/bin/chmod")
					.args(["-N", self.agent.to_str().unwrap_or(".")])
					.status();
				let _ = fs::set_permissions(&self.above, fs::Permissions::from_mode(0o755));
				let _ = fs::set_permissions(&self.agent, fs::Permissions::from_mode(0o700));
				let _ = &self.root;
			}
		}

		/// The exact ACE the approved contract allows on a trusted ancestor above
		/// agentDir.
		const APPROVED_ANCESTOR_ACE: &str = "everyone deny delete";

		/// Fixture helper source: writes an extended ACL with chosen header
		/// flags, entry flags and rights through the platform's own ACL API.
		/// Test-side only; production never sets an ACL.
		const CRAFT_SOURCE: &str = r#"#include <errno.h>
#include <sys/acl.h>
#include <sys/kauth.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
	if (argc < 5) { return 2; }
	size_t size = KAUTH_FILESEC_SIZE(1);
	struct kauth_filesec *fs = calloc(1, size);
	fs->fsec_magic = KAUTH_FILESEC_MAGIC;
	fs->fsec_acl.acl_entrycount = 1;
	fs->fsec_acl.acl_flags = (u_int32_t)strtoul(argv[2], NULL, 0);
	struct kauth_ace *ace = &fs->fsec_acl.acl_ace[0];
	static const unsigned char everyone[16] = {0xab,0xcd,0xef,0xab,0xcd,0xef,0xab,0xcd,0xef,0xab,0xcd,0xef,0x00,0x00,0x00,0x0c};
	memcpy(&ace->ace_applicable, everyone, 16);
	ace->ace_flags = (u_int32_t)strtoul(argv[3], NULL, 0);
	ace->ace_rights = (u_int32_t)strtoul(argv[4], NULL, 0);
	acl_t acl = acl_copy_int_native(fs);
	free(fs);
	if (!acl) { return 1; }
	int rc = acl_set_file(argv[1], ACL_TYPE_EXTENDED, acl);
	acl_free(acl);
	return rc == 0 ? 0 : 1;
}
"#;

		fn build_craft_tool(root: &std::path::Path) -> PathBuf {
			let source = root.join("craft.c");
			let binary = root.join("craft");
			fs::write(&source, CRAFT_SOURCE).expect("write craft source");
			let built = Command::new("/usr/bin/cc")
				.args(["-o", binary.to_str().expect("utf8"), source.to_str().expect("utf8")])
				.status()
				.expect("cc runs");
			assert!(built.success(), "craft helper must build");
			binary
		}

		fn craft_acl(
			tool: &std::path::Path,
			target: &std::path::Path,
			header: u32,
			flags: u32,
			rights: u32,
		) {
			let applied = Command::new(tool)
				.args([
					target.to_str().expect("utf8"),
					&format!("0x{header:x}"),
					&format!("0x{flags:x}"),
					&format!("0x{rights:x}"),
				])
				.status()
				.expect("craft runs");
			assert!(applied.success(), "crafted ACL must be installed");
		}

		fn acl_decision_for(directory: &std::path::Path) -> super::AncestorAclDecision {
			let handle = fs::File::open(directory).expect("open fixture directory");
			super::ancestor_acl_decision(handle.as_raw_fd())
		}

		/// ACL-FULL-MASK: completeness is proven over the whole fields, not a
		/// walk over the bits this code happens to enumerate.
		#[test]
		fn diagnostic_snapshot_acl_completeness_is_full_field() {
			if !ARCH_ADMITTED {
				return;
			}
			let root = TempDir::new();
			let tool = build_craft_tool(&root.0);
			let deny: u32 = 2;
			let delete: u32 = 1 << 4;
			let cases: [(&str, u32, u32, u32, super::AncestorAclDecision); 4] = [
				("approved", 0, deny, delete, super::AncestorAclDecision::SingleEveryoneDenyDelete),
				// The ACL header flag field was never inspected at all.
				(
					"header-no-inherit",
					1 << 17,
					deny,
					delete,
					super::AncestorAclDecision::NotAllowlisted,
				),
				// An entry flag outside the enumerated set.
				(
					"unknown-entry-flag",
					0,
					deny | (1 << 28),
					delete,
					super::AncestorAclDecision::NotAllowlisted,
				),
				// A right outside the enumerated set.
				(
					"unknown-right",
					0,
					deny,
					delete | (1 << 30),
					super::AncestorAclDecision::NotAllowlisted,
				),
			];
			for (label, header, flags, rights, expected) in cases {
				let directory = root.0.join(format!("case-{label}"));
				fs::create_dir(&directory).expect("create case directory");
				fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).expect("case mode");
				craft_acl(&tool, &directory, header, flags, rights);
				assert_eq!(acl_decision_for(&directory), expected, "case {label}");
				let _ = Command::new("/bin/chmod")
					.args(["-N", directory.to_str().unwrap_or(".")])
					.status();
			}
		}

		/// ACL-COUNT-ERROR / ACL-FULL-MASK pure layer: the representation
		/// decides, and every malformed or out-of-contract shape fails closed.
		#[test]
		fn diagnostic_snapshot_acl_representation_rows() {
			fn build(
				count: u32,
				entries: usize,
				header: u32,
				flags: u32,
				rights: u32,
				magic: u32,
				guid_byte: u8,
				trailing: usize,
			) -> Vec<u8> {
				let mut bytes = vec![0u8; 44 + 24 * entries + trailing];
				bytes[0..4].copy_from_slice(&magic.to_le_bytes());
				bytes[36..40].copy_from_slice(&count.to_le_bytes());
				bytes[40..44].copy_from_slice(&header.to_le_bytes());
				for index in 0..entries {
					let base = 44 + index * 24;
					let guid: [u8; 16] = if guid_byte == 0 {
						super::EVERYONE_GUID
					} else {
						[guid_byte; 16]
					};
					bytes[base..base + 16].copy_from_slice(&guid);
					bytes[base + 16..base + 20].copy_from_slice(&flags.to_le_bytes());
					bytes[base + 20..base + 24].copy_from_slice(&rights.to_le_bytes());
				}
				bytes
			}
			let magic = 0x012c_c16d_u32;
			let approved = build(1, 1, 0, 2, 16, magic, 0, 0);
			assert_eq!(
				super::classify_acl_representation(super::parse_acl_representation(&approved).as_ref()),
				super::AncestorAclDecision::SingleEveryoneDenyDelete,
			);
			for (label, bytes) in [
				("zero-entries", build(0, 0, 0, 2, 16, magic, 0, 0)),
				("two-entries", build(2, 2, 0, 2, 16, magic, 0, 0)),
				("many-entries", build(5, 5, 0, 2, 16, magic, 0, 0)),
				("header-flag", build(1, 1, 1 << 17, 2, 16, magic, 0, 0)),
				("unknown-entry-flag", build(1, 1, 0, 2 | (1 << 28), 16, magic, 0, 0)),
				("permit-tag", build(1, 1, 0, 1, 16, magic, 0, 0)),
				("unknown-right", build(1, 1, 0, 2, 16 | (1 << 30), magic, 0, 0)),
				("no-right", build(1, 1, 0, 2, 0, magic, 0, 0)),
				("wrong-principal", build(1, 1, 0, 2, 16, magic, 7, 0)),
			] {
				assert_eq!(
					super::classify_acl_representation(super::parse_acl_representation(&bytes).as_ref()),
					super::AncestorAclDecision::NotAllowlisted,
					"case {label}",
				);
			}
			for (label, bytes) in [
				("wrong-magic", build(1, 1, 0, 2, 16, 0xdead_beef, 0, 0)),
				("trailing-bytes", build(1, 1, 0, 2, 16, magic, 0, 3)),
				("count-mismatch", build(7, 1, 0, 2, 16, magic, 0, 0)),
				("too-short", vec![0u8; 10]),
				("empty", Vec::new()),
			] {
				assert_eq!(
					super::classify_acl_representation(super::parse_acl_representation(&bytes).as_ref()),
					super::AncestorAclDecision::InspectionFailed,
					"case {label}",
				);
			}
		}

		/// The terminator errno the production iterator expects.
		const ACL_ERRNO_END_OF_ITERATION_FOR_TEST: i32 = libc::EINVAL;

		/// A crafted, disposable directory carrying exactly the approved ACE.
		fn approved_fixture(root: &TempDir, name: &str, tool: &std::path::Path) -> PathBuf {
			let directory = root.0.join(name);
			fs::create_dir(&directory).expect("create fixture directory");
			fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).expect("fixture mode");
			craft_acl(tool, &directory, 0, 2, 1 << 4);
			directory
		}

		/// Clears the injected fault even if the body panics.
		struct FaultGuard;

		impl Drop for FaultGuard {
			fn drop(&mut self) {
				super::inject_acl_fault_for_test(None);
			}
		}

		fn with_fault<T>(fault: super::AclFaultForTest, body: impl FnOnce() -> T) -> T {
			super::inject_acl_fault_for_test(Some(fault));
			let _guard = FaultGuard;
			body()
		}

		/// Removes a fixture ACL even if the assertions panic.
		struct FixtureAclGuard(PathBuf);

		impl Drop for FixtureAclGuard {
			fn drop(&mut self) {
				let _ = Command::new("/bin/chmod")
					.args(["-N", self.0.to_str().unwrap_or(".")])
					.status();
			}
		}

		/// ACL-REGRESSION-MATRIX bundle 1: the COUNT call boundary on the
		/// production path.
		///
		/// Every row runs the real decision function with one injected fault at
		/// the exact call site, with an unchanged control before and after.
		/// These are call-boundary injections, not kernel faults and not an
		/// exploit.
		#[test]
		fn diagnostic_snapshot_acl_count_call_boundary_matrix() {
			if !ARCH_ADMITTED {
				return;
			}
			let root = TempDir::new();
			let tool = build_craft_tool(&root.0);
			let directory = approved_fixture(&root, "count-matrix", &tool);
			let approved = super::AncestorAclDecision::SingleEveryoneDenyDelete;
			let unproven = super::AncestorAclDecision::InspectionFailed;
			let refused = super::AncestorAclDecision::NotAllowlisted;
			assert_eq!(acl_decision_for(&directory), approved, "control before the matrix");

			let einval = ACL_ERRNO_END_OF_ITERATION_FOR_TEST;
			let mut rows: Vec<(String, super::AclFaultForTest, super::AncestorAclDecision)> =
				Vec::new();
			for (label, errno) in
				[("einval", einval), ("eio", libc::EIO), ("ebadf", libc::EBADF), ("unknown", 1234)]
			{
				// FIRST and LAST failures can never be read as a successful enumeration,
				// whatever errno accompanies them -- including the iteration terminator.
				rows.push((
					format!("first-minus-one-{label}"),
					super::AclFaultForTest { first: Some((-1, errno)), ..Default::default() },
					unproven,
				));
				rows.push((
					format!("last-minus-one-{label}"),
					super::AclFaultForTest { last: Some((-1, errno)), ..Default::default() },
					unproven,
				));
			}
			rows.push((
				"first-unexpected-return".to_owned(),
				super::AclFaultForTest { first: Some((7, 0)), ..Default::default() },
				unproven,
			));
			rows.push((
				"last-unexpected-return".to_owned(),
				super::AclFaultForTest { last: Some((7, 0)), ..Default::default() },
				unproven,
			));
			rows.push((
				"first-success-null-entry".to_owned(),
				super::AclFaultForTest { first_entry_null: true, ..Default::default() },
				unproven,
			));
			rows.push((
				"last-success-null-entry".to_owned(),
				super::AclFaultForTest { last_entry_null: true, ..Default::default() },
				unproven,
			));
			rows.push((
				"first-last-pointer-mismatch".to_owned(),
				super::AclFaultForTest { last_entry_mismatch: true, ..Default::default() },
				unproven,
			));
			// NEXT rows: a failure, a zero errno, an unexpected return and a real second
			// entry are all distinguished from the valid terminator.
			for (label, errno) in
				[("eio", libc::EIO), ("ebadf", libc::EBADF), ("unknown", 1234), ("zero", 0)]
			{
				rows.push((
					format!("next-minus-one-{label}"),
					super::AclFaultForTest { next: Some((-1, errno)), ..Default::default() },
					unproven,
				));
			}
			rows.push((
				"next-unexpected-return".to_owned(),
				super::AclFaultForTest { next: Some((7, 0)), ..Default::default() },
				unproven,
			));
			rows.push((
				"next-second-entry".to_owned(),
				super::AclFaultForTest { next: Some((0, 0)), ..Default::default() },
				refused,
			));
			rows.push((
				"next-valid-terminator".to_owned(),
				super::AclFaultForTest { next: Some((-1, einval)), ..Default::default() },
				approved,
			));
			// Cleanup must not be able to rewrite a captured errno: the free step changes
			// errno here and the valid terminator still stands.

			assert_eq!(rows.len(), 20, "pinned row count");
			for (label, fault, expected) in rows {
				let observed = with_fault(fault, || acl_decision_for(&directory));
				assert_eq!(observed, expected, "count row {label}");
				assert_eq!(acl_decision_for(&directory), approved, "control after {label}");
			}

			// Order regression: the cleanup step clobbers errno after the decision was
			// captured. The outcome must be unchanged AND the clobber must be observable,
			// so moving any capture after the free would flip this row.
			super::inject_acl_fault_for_test(Some(super::AclFaultForTest {
				errno_after_free: Some(libc::EIO),
				..Default::default()
			}));
			let ordered = acl_decision_for(&directory);
			let errno_after = super::observed_errno_for_test();
			super::inject_acl_fault_for_test(None);
			assert_eq!(
				ordered, approved,
				"a clobbered errno after cleanup must not change the decision"
			);
			assert_eq!(errno_after, libc::EIO, "the cleanup clobber must really have happened");
			let _ = Command::new("/bin/chmod")
				.args(["-N", directory.to_str().unwrap_or(".")])
				.status();
		}

		/// ACL-REGRESSION-MATRIX bundle 3: every FFI failure on the production
		/// path closes as unproven, releases no decision and frees the handle
		/// exactly once.
		#[test]
		fn diagnostic_snapshot_acl_ffi_failure_matrix() {
			if !ARCH_ADMITTED {
				return;
			}
			let root = TempDir::new();
			let tool = build_craft_tool(&root.0);
			let directory = approved_fixture(&root, "ffi-matrix", &tool);
			let approved = super::AncestorAclDecision::SingleEveryoneDenyDelete;
			let unproven = super::AncestorAclDecision::InspectionFailed;
			let refused = super::AncestorAclDecision::NotAllowlisted;
			assert_eq!(acl_decision_for(&directory), approved, "control before the matrix");

			let rows: [(&str, super::AclFaultForTest, super::AncestorAclDecision, usize); 10] = [
				(
					"handle-null",
					super::AclFaultForTest { handle_null: true, ..Default::default() },
					unproven,
					1,
				),
				(
					"acl-invalid",
					super::AclFaultForTest { invalid_acl: true, ..Default::default() },
					unproven,
					1,
				),
				(
					"size-negative",
					super::AclFaultForTest { size: Some(-1), ..Default::default() },
					unproven,
					1,
				),
				(
					"size-zero",
					super::AclFaultForTest { size: Some(0), ..Default::default() },
					unproven,
					1,
				),
				(
					"size-oversize",
					super::AclFaultForTest { size: Some((1 << 20) + 1), ..Default::default() },
					unproven,
					1,
				),
				(
					"copy-negative",
					super::AclFaultForTest { copied: Some(-1), ..Default::default() },
					unproven,
					1,
				),
				(
					"copy-short",
					super::AclFaultForTest { copied: Some(24), ..Default::default() },
					unproven,
					1,
				),
				(
					"copy-oversize",
					super::AclFaultForTest { copied: Some(1 << 21), ..Default::default() },
					unproven,
					1,
				),
				(
					"mask-getter-error",
					super::AclFaultForTest { mask_result: Some(-1), ..Default::default() },
					unproven,
					1,
				),
				(
					// The u64 getter must match DELETE exactly, high bits included.
					"mask-high-bit",
					super::AclFaultForTest { mask: Some((1u64 << 32) | 16), ..Default::default() },
					refused,
					1,
				),
			];

			for (label, fault, expected, expected_frees) in rows {
				super::inject_acl_fault_for_test(Some(fault));
				let observed = acl_decision_for(&directory);
				let frees = super::acl_free_calls_for_test();
				super::inject_acl_fault_for_test(None);
				assert_eq!(observed, expected, "ffi row {label}");
				assert_eq!(frees, expected_frees, "ffi row {label} must free the handle exactly once");
				assert_eq!(acl_decision_for(&directory), approved, "control after {label}");
			}
			let _ = Command::new("/bin/chmod")
				.args(["-N", directory.to_str().unwrap_or(".")])
				.status();
		}

		/// Raw-trace predicate: the nine ancestor boundary events must appear in
		/// order with NO cleanup interleaved, and a cleanup must follow the
		/// window's final capture. Nothing is filtered out of the trace before
		/// checking.
		fn raw_order_verdict(trace: &[&str]) -> Result<(), &'static str> {
			const EXPECTED: [&str; 9] = [
				"reset",
				"call:first",
				"capture",
				"reset",
				"call:last",
				"capture",
				"reset",
				"call:next",
				"capture",
			];
			let ancestor_first = trace
				.iter()
				.rposition(|event| *event == "call:first")
				.ok_or("no ancestor FIRST call")?;
			if ancestor_first < 1 {
				return Err("no reset before the ancestor FIRST call");
			}
			let start = ancestor_first - 1;
			let window = trace
				.get(start..start + EXPECTED.len())
				.ok_or("window truncated")?;
			if window.iter().any(|event| *event == "free") {
				return Err("cleanup inside the ancestor window");
			}
			if window != EXPECTED {
				return Err("window order differs");
			}
			let final_capture = start + EXPECTED.len() - 1;
			if trace[start..final_capture]
				.iter()
				.any(|event| *event == "free")
			{
				return Err("cleanup inside the ancestor window");
			}
			if !trace[final_capture + 1..]
				.iter()
				.any(|event| *event == "free")
			{
				return Err("no cleanup after the final capture");
			}
			Ok(())
		}

		/// ACL-REGRESSION-MATRIX order: the recorded boundary events show reset
		/// -> call -> capture at each iterator step, with every cleanup after
		/// those captures. The negative control injects the forbidden order and
		/// must fail closed.
		#[test]
		fn diagnostic_snapshot_acl_boundary_order_trace() {
			if !ARCH_ADMITTED {
				return;
			}
			let root = TempDir::new();
			let tool = build_craft_tool(&root.0);
			let directory = approved_fixture(&root, "order-trace", &tool);
			let _acl_guard = FixtureAclGuard(directory.clone());

			super::start_acl_trace_for_test();
			let decision = acl_decision_for(&directory);
			let trace = super::take_acl_trace_for_test();
			assert_eq!(decision, super::AncestorAclDecision::SingleEveryoneDenyDelete);

			// The raw trace is checked, so an interleaved cleanup cannot hide. The strict
			// classification pass's own cleanup sits before the ancestor window.
			assert_eq!(raw_order_verdict(&trace), Ok(()), "raw ancestor boundary order: {trace:?}");

			// Negative sensitivity control: cleanup recorded and errno clobbered BEFORE the
			// iterator capture. The trace shows the forbidden order and the decision
			// closes. This is a sensitivity check on the instrumentation, not a restored
			// history.
			super::inject_acl_fault_for_test(Some(super::AclFaultForTest {
				clobber_errno_before_capture: true,
				..Default::default()
			}));
			let _fault_guard = FaultGuard;
			super::start_acl_trace_for_test();
			let misordered = acl_decision_for(&directory);
			let misordered_trace = super::take_acl_trace_for_test();
			assert_eq!(
				misordered,
				super::AncestorAclDecision::InspectionFailed,
				"a capture taken after cleanup must not admit the fixture",
			);
			// The same raw predicate must reject the mis-ordered control for exactly the
			// forbidden reason.
			assert_eq!(
				raw_order_verdict(&misordered_trace),
				Err("cleanup inside the ancestor window"),
				"the control must be rejected by the raw predicate: {misordered_trace:?}",
			);
		}

		/// ACL-REGRESSION-MATRIX bundle 2: a finite bit walk over every field,
		/// plus the structural rows. Pure, so JS and native can assert the same
		/// expectations.
		#[test]
		fn diagnostic_snapshot_acl_full_field_bit_walk() {
			fn representation(
				count: u32,
				entries: usize,
				header: u32,
				flags: u32,
				rights: u32,
			) -> Vec<u8> {
				let mut bytes = vec![0u8; 44 + 24 * entries];
				bytes[0..4].copy_from_slice(&0x012c_c16d_u32.to_le_bytes());
				bytes[36..40].copy_from_slice(&count.to_le_bytes());
				bytes[40..44].copy_from_slice(&header.to_le_bytes());
				for index in 0..entries {
					let base = 44 + index * 24;
					bytes[base..base + 16].copy_from_slice(&super::EVERYONE_GUID);
					bytes[base + 16..base + 20].copy_from_slice(&flags.to_le_bytes());
					bytes[base + 20..base + 24].copy_from_slice(&rights.to_le_bytes());
				}
				bytes
			}
			fn decide(bytes: &[u8]) -> super::AncestorAclDecision {
				super::classify_acl_representation(super::parse_acl_representation(bytes).as_ref())
			}
			let approved = super::AncestorAclDecision::SingleEveryoneDenyDelete;
			let refused = super::AncestorAclDecision::NotAllowlisted;
			let unproven = super::AncestorAclDecision::InspectionFailed;

			assert_eq!(decide(&representation(1, 1, 0, 2, 1 << 4)), approved, "exact approved shape");

			// 32-bit header walk: any header flag at all is outside the contract.
			for bit in 0..32u32 {
				assert_eq!(
					decide(&representation(1, 1, 1u32 << bit, 2, 1 << 4)),
					refused,
					"header bit {bit}",
				);
			}
			// Entry flags: every single-bit value other than the deny tag, and the deny tag
			// with any extra bit, including the low kind bits.
			for bit in 0..32u32 {
				let solo = 1u32 << bit;
				if solo != 2 {
					assert_eq!(
						decide(&representation(1, 1, 0, solo, 1 << 4)),
						refused,
						"entry solo bit {bit}"
					);
				}
				let combined = 2u32 | solo;
				if combined != 2 {
					assert_eq!(
						decide(&representation(1, 1, 0, combined, 1 << 4)),
						refused,
						"entry deny plus bit {bit}",
					);
				}
			}
			assert_eq!(decide(&representation(1, 1, 0, 0, 1 << 4)), refused, "entry flags zero");
			// Rights: every single-bit value other than DELETE, and DELETE with any extra.
			for bit in 0..32u32 {
				let solo = 1u32 << bit;
				if solo != 1 << 4 {
					assert_eq!(
						decide(&representation(1, 1, 0, 2, solo)),
						refused,
						"rights solo bit {bit}"
					);
				}
				let combined = (1u32 << 4) | solo;
				if combined != 1 << 4 {
					assert_eq!(
						decide(&representation(1, 1, 0, 2, combined)),
						refused,
						"rights delete plus bit {bit}",
					);
				}
			}
			assert_eq!(decide(&representation(1, 1, 0, 2, 0)), refused, "rights zero");

			// Cardinality: an entry count other than one is refused, and a count the bytes
			// do not support is unproven.
			for count in [0u32, 2, 5, 128] {
				let expected = if count == 1 { approved } else { refused };
				assert_eq!(
					decide(&representation(count, count as usize, 0, 2, 1 << 4)),
					expected,
					"count {count}"
				);
			}
			assert_eq!(
				decide(&representation(129, 129, 0, 2, 1 << 4)),
				unproven,
				"count 129 exceeds the maximum"
			);
			assert_eq!(
				decide(&representation(0xffff_ffff, 1, 0, 2, 1 << 4)),
				unproven,
				"NOACL sentinel count"
			);
			assert_eq!(
				decide(&representation(2, 1, 0, 2, 1 << 4)),
				unproven,
				"count exceeds the byte length"
			);
			assert_eq!(
				decide(&representation(1, 2, 0, 2, 1 << 4)),
				unproven,
				"byte length exceeds the count"
			);

			// Magic and framing.
			let mut swapped = representation(1, 1, 0, 2, 1 << 4);
			swapped[0..4].copy_from_slice(&0x012c_c16d_u32.to_be_bytes());
			assert_eq!(decide(&swapped), unproven, "byte-swapped magic");
			let mut wrong_magic = representation(1, 1, 0, 2, 1 << 4);
			wrong_magic[0..4].copy_from_slice(&0xdead_beef_u32.to_le_bytes());
			assert_eq!(decide(&wrong_magic), unproven, "wrong magic");

			let full = representation(1, 1, 0, 2, 1 << 4);
			assert_eq!(decide(&full[..43]), unproven, "header truncated");
			assert_eq!(decide(&full[..full.len() - 1]), unproven, "entry truncated");
			let mut plus_one = full.clone();
			plus_one.push(0);
			assert_eq!(decide(&plus_one), unproven, "one trailing byte");
			let mut plus_entry = full.clone();
			plus_entry.extend(std::iter::repeat_n(0u8, 24));
			assert_eq!(decide(&plus_entry), unproven, "one trailing entry without the count");
			assert_eq!(decide(&[]), unproven, "empty");

			// Wrong principal with an otherwise exact shape.
			let mut stranger = representation(1, 1, 0, 2, 1 << 4);
			stranger[44..60].copy_from_slice(&[7u8; 16]);
			assert_eq!(decide(&stranger), refused, "wrong principal");
		}

		/// ACL-CONTRACT: exactly one non-inheriting everyone DENY DELETE ACE on a
		/// trusted ancestor strictly above agentDir is admitted; absence stays
		/// admitted too.
		#[test]
		fn diagnostic_snapshot_admits_single_everyone_deny_delete_ancestor() {
			if !ARCH_ADMITTED {
				let fixture = AncestorFixture::new(b"{}");
				unsupported_before_open(&fixture.selector());
				return;
			}
			let fixture = AncestorFixture::new(b"{\"generation\":\"fixture\"}");
			// Control: an ACL-free ancestor chain is admitted.
			let clean = open_diagnostic_lease(&fixture.selector(), 2000);
			assert!(clean.is_ok(), "ACL-free ancestor chain must be admitted: {:?}", clean.err());
			drop(clean);

			install_acl_spec(&fixture.above, APPROVED_ANCESTOR_ACE);
			let admitted = open_diagnostic_lease(&fixture.selector(), 2000);
			assert!(
				admitted.is_ok(),
				"a single non-inheriting everyone deny delete ACE above agentDir must be admitted: \
				 {:?}",
				admitted.err(),
			);
		}

		/// ACL-CONTRACT: a real positive lease returns the published bytes,
		/// revalidates and closes, with the fixture unchanged by the
		/// observation.
		#[test]
		fn diagnostic_snapshot_positive_lease_reads_and_revalidates() {
			if !ARCH_ADMITTED {
				let fixture = AncestorFixture::new(b"{}");
				unsupported_before_open(&fixture.selector());
				return;
			}
			let payload = b"{\"generation\":\"0123456789abcdef\",\"protocol\":1}";
			let fixture = AncestorFixture::new(payload);
			install_acl_spec(&fixture.above, APPROVED_ANCESTOR_ACE);
			let before = fs::metadata(fixture.publication()).expect("publication metadata");

			let lease = match open_diagnostic_lease(&fixture.selector(), 2000) {
				Ok(lease) => lease,
				Err(failure) => panic!("positive lease must open: {failure:?}"),
			};
			assert_eq!(lease.read_bytes(), Ok(payload.to_vec()));
			assert_eq!(lease.revalidate_edges(), Ok(()));
			// A second read of an unchanged publication is still the same snapshot.
			assert_eq!(lease.read_bytes(), Ok(payload.to_vec()));

			let after = fs::metadata(fixture.publication()).expect("publication metadata");
			assert_eq!(before.mode(), after.mode(), "observation must not change modes");
			assert_eq!(before.len(), after.len(), "observation must not change bytes");
			assert_eq!(fs::read(fixture.publication()).expect("read publication"), payload.to_vec(),);
		}

		/// ACL-CONTRACT: after a successful lease, mutating the task fixture's
		/// own metadata makes the next read and revalidate refuse and withhold
		/// bytes.
		#[test]
		fn diagnostic_snapshot_refuses_after_fixture_mutation() {
			if !ARCH_ADMITTED {
				let fixture = AncestorFixture::new(b"{}");
				unsupported_before_open(&fixture.selector());
				return;
			}
			let payload = b"{\"generation\":\"mutation\"}";
			for mutation in [
				"agent-mode-0755",
				"sdk-mode-0770",
				"agent-acl",
				"sdk-acl",
				"above-allow-acl",
				"above-mode",
			] {
				let fixture = AncestorFixture::new(payload);
				install_acl_spec(&fixture.above, APPROVED_ANCESTOR_ACE);
				let lease = match open_diagnostic_lease(&fixture.selector(), 2000) {
					Ok(lease) => lease,
					Err(failure) => panic!("positive lease must open for {mutation}: {failure:?}"),
				};
				// Unchanged control first.
				assert_eq!(lease.read_bytes(), Ok(payload.to_vec()), "{mutation} baseline");

				match mutation {
					"agent-mode-0755" => {
						fs::set_permissions(&fixture.agent, fs::Permissions::from_mode(0o755))
							.expect("loosen agent mode");
					},
					"sdk-mode-0770" => {
						fs::set_permissions(&fixture.sdk(), fs::Permissions::from_mode(0o770))
							.expect("loosen sdk mode");
					},
					"agent-acl" => install_acl_spec(&fixture.agent, APPROVED_ANCESTOR_ACE),
					"sdk-acl" => install_acl_spec(&fixture.sdk(), APPROVED_ANCESTOR_ACE),
					"above-allow-acl" => install_acl_spec(&fixture.above, "everyone allow write"),
					"above-mode" => {
						fs::set_permissions(&fixture.above, fs::Permissions::from_mode(0o777))
							.expect("loosen ancestor mode");
					},
					other => panic!("unhandled mutation {other}"),
				}

				let read = lease.read_bytes();
				assert!(read.is_err(), "{mutation}: read must refuse, got {read:?}");
				assert!(lease.revalidate_edges().is_err(), "{mutation}: revalidate must refuse");
				let _ = Command::new("/bin/chmod")
					.args(["-N", fixture.sdk().to_str().unwrap_or(".")])
					.status();
			}
		}

		/// ACL-CONTRACT: every ancestor ACL shape outside the exact allowlist
		/// fails closed.
		#[test]
		fn diagnostic_snapshot_rejects_non_allowlisted_ancestor_acls() {
			if !ARCH_ADMITTED {
				let fixture = AncestorFixture::new(b"{}");
				unsupported_before_open(&fixture.selector());
				return;
			}
			let cases: [(&str, &[&str]); 6] = [
				("allow", &["everyone allow read"]),
				("mixed", &["everyone deny delete", "everyone allow read"]),
				("inherited", &["everyone deny delete,file_inherit"]),
				("extra-rights", &["everyone deny delete,write"]),
				("wrong-principal", &["staff deny delete"]),
				("multiple-deny", &["everyone deny delete", "staff deny delete"]),
			];
			for (label, specs) in cases {
				let fixture = AncestorFixture::new(b"{}");
				for spec in specs {
					install_acl_spec(&fixture.above, spec);
				}
				let outcome = open_diagnostic_lease(&fixture.selector(), 2000);
				assert!(outcome.is_err(), "ancestor ACL case {label} must fail closed, got a lease",);
			}
		}

		/// ACL-CONTRACT: the exception stops at agentDir. agentDir, sdk and the
		/// leaf keep strict ACL absence even for the otherwise approved ACE.
		#[test]
		fn diagnostic_snapshot_keeps_agent_boundary_strict() {
			if !ARCH_ADMITTED {
				let fixture = AncestorFixture::new(b"{}");
				unsupported_before_open(&fixture.selector());
				return;
			}
			for target in ["agent", "sdk", "leaf"] {
				let fixture = AncestorFixture::new(b"{}");
				install_acl_spec(&fixture.above, APPROVED_ANCESTOR_ACE);
				let path = match target {
					"agent" => fixture.agent.clone(),
					"sdk" => fixture.sdk(),
					_ => fixture.publication(),
				};
				install_acl_spec(&path, APPROVED_ANCESTOR_ACE);
				let outcome = open_diagnostic_lease(&fixture.selector(), 2000);
				assert!(outcome.is_err(), "the approved ACE must NOT be accepted on {target}",);
				let _ = Command::new("/bin/chmod")
					.args(["-N", path.to_str().unwrap_or(".")])
					.status();
			}
		}

		/// R3: retained-ancestor policy is re-proved against CURRENT metadata.
		///
		/// The end-to-end lease form of this proof needs a whole-chain positive
		/// lease, which the stock home `everyone deny delete` ACL still refuses
		/// (that ACL is deliberately unchanged and the relaxation is not
		/// approved), so the two halves are proved separately here: the
		/// identity-only revalidation accepts a loosened or newly ACL-bearing
		/// directory, while the diagnostics ancestor policy applied
		/// to the current metadata refuses it.
		#[test]
		fn diagnostic_snapshot_reverifies_every_retained_ancestor() {
			let root = TempDir::new();
			let agent = root.publish(b"{}");
			let sdk = agent.join("sdk");
			let publication = sdk.join("broker.json");
			let authority =
				match checked_file_with_policy(&publication, "file", AcquisitionPolicy::ReadOnly) {
					Ok(authority) => authority,
					Err(_) => panic!("retain the fixture publication chain"),
				};

			for directory in [&sdk, &agent] {
				let handle = fs::File::open(directory).expect("open retained directory");
				let baseline = super::fstat(handle.as_raw_fd())
					.ok()
					.expect("fstat directory");
				assert_eq!(
					super::diagnostic_ancestor_admitted(&handle, &baseline),
					Ok(()),
					"unchanged control: {directory:?}",
				);

				// Group-writable: the ancestor policy rejects ambient write on any
				// retained directory. (Exact 0700 for agentDir/sdk is the chain policy.)
				fs::set_permissions(directory, fs::Permissions::from_mode(0o770))
					.expect("loosen retained directory");
				let loosened = super::fstat(handle.as_raw_fd())
					.ok()
					.expect("fstat directory");
				// Identity-only revalidation cannot see this: dev/ino/uid/type are intact.
				assert!(
					super::revalidate_authority(&authority).is_ok(),
					"identity-only revalidation must still accept the loosened chain",
				);
				assert_eq!(
					super::diagnostic_ancestor_admitted(&handle, &loosened),
					Err(DiagnosticFailure::UnsafeDiscovery),
					"a loosened retained directory must fail closed: {directory:?}",
				);
				fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
					.expect("restore retained directory");

				install_acl(directory);
				let with_acl = super::fstat(handle.as_raw_fd())
					.ok()
					.expect("fstat directory");
				assert!(
					super::revalidate_authority(&authority).is_ok(),
					"identity-only revalidation must still accept the ACL-bearing chain",
				);
				assert_eq!(
					super::diagnostic_ancestor_admitted(&handle, &with_acl),
					Err(DiagnosticFailure::UnsafeDiscovery),
					"an ACL added to a retained directory must fail closed: {directory:?}",
				);
				remove_acl(directory);
				assert_eq!(
					super::diagnostic_ancestor_admitted(&handle, &with_acl),
					Ok(()),
					"restored control: {directory:?}",
				);
			}

			// The lease-level outcome is asserted against an EXPLICITLY DETECTED fixture
			// condition instead of the ambient environment: the chain is admissible only
			// when no retained directory carries an extended ACL. Both branches are
			// deterministic, so this test is correct on an ACL-free root as well.
			// `Present` and `InspectionFailed` are NOT the same outcome: an ACE that exists
			// is unsafe_discovery, while an ACL the platform could not answer for is
			// unsupported. Collapsing them would assert a failure mode the product does not
			// produce.
			// Follows the approved contract: trusted ancestors strictly above agentDir may
			// carry exactly one validated everyone DENY DELETE entry, while agentDir and
			// sdk stay strict. The expectation is derived from the same decision the
			// product makes, position by position.
			let mut chain_acl_present = false;
			let mut chain_acl_unproven = false;
			let retained = super::retained_directories(&authority);
			let strict_from = retained.len() - 2;
			for (index, directory) in retained.iter().enumerate() {
				if index >= strict_from {
					match super::strict_acl_inspection(directory.as_raw_fd()) {
						StrictAclInspection::Present => chain_acl_present = true,
						StrictAclInspection::InspectionFailed => chain_acl_unproven = true,
						StrictAclInspection::Absent => {},
					}
					continue;
				}
				match super::ancestor_acl_decision(directory.as_raw_fd()) {
					super::AncestorAclDecision::NotAllowlisted => chain_acl_present = true,
					super::AncestorAclDecision::InspectionFailed => chain_acl_unproven = true,
					super::AncestorAclDecision::Absent
					| super::AncestorAclDecision::SingleEveryoneDenyDelete => {},
				}
			}
			let chain_has_acl = chain_acl_present || chain_acl_unproven;
			let expected = if chain_acl_unproven {
				Err(DiagnosticFailure::Unsupported)
			} else if chain_acl_present {
				Err(DiagnosticFailure::UnsafeDiscovery)
			} else {
				Ok(())
			};
			assert_eq!(
				super::diagnostic_chain_admitted(&authority),
				expected,
				"chain_has_acl={chain_has_acl}"
			);
			assert_eq!(
				diagnostic_reverify_authority(&authority),
				expected,
				"chain_has_acl={chain_has_acl}"
			);

			// An ACL installed on a retained directory by this test is always refused,
			// whatever the surrounding environment looks like.
			install_acl(&sdk);
			assert_eq!(
				super::diagnostic_chain_admitted(&authority),
				Err(DiagnosticFailure::UnsafeDiscovery),
			);
			remove_acl(&sdk);
			assert_eq!(super::diagnostic_chain_admitted(&authority), expected);
		}

		/// R4: interrupted reads are retried within a bounded budget, and a short
		/// read is never reported as a stable snapshot. The faults are injected
		/// into the real production read loop, not into a helper copy of it.
		#[test]
		fn diagnostic_snapshot_read_bounds_interrupts_and_short_reads() {
			let root = TempDir::new();
			let target = root.0.join("payload");
			fs::write(&target, b"payload-bytes").expect("write payload");
			fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).expect("restrict payload");
			let handle = fs::File::open(&target).expect("open payload");
			let far = || std::time::Instant::now() + std::time::Duration::from_millis(5000);

			// Interrupts inside the budget are absorbed and the snapshot still succeeds.
			super::inject_diagnostic_read_interrupts_for_test(super::DIAGNOSTIC_READ_RETRY_BUDGET);
			assert_eq!(
				diagnostic_read_stable(handle.as_raw_fd(), far()),
				Ok(b"payload-bytes".to_vec()),
			);
			assert_eq!(super::pending_diagnostic_read_interrupts_for_test(), 0);

			// One interrupt past the budget stops the read instead of spinning.
			super::inject_diagnostic_read_interrupts_for_test(super::DIAGNOSTIC_READ_RETRY_BUDGET + 1);
			assert_eq!(
				diagnostic_read_stable(handle.as_raw_fd(), far()),
				Err(DiagnosticFailure::Timeout),
			);
			super::inject_diagnostic_read_interrupts_for_test(0);

			// A short read leaves fewer bytes than the file holds: not a snapshot.
			super::inject_diagnostic_short_read_for_test(true);
			assert_eq!(
				diagnostic_read_stable(handle.as_raw_fd(), far()),
				Err(DiagnosticFailure::UnsafeDiscovery),
			);
			super::inject_diagnostic_short_read_for_test(false);

			// Control: with no injected fault the same descriptor still succeeds.
			assert_eq!(
				diagnostic_read_stable(handle.as_raw_fd(), far()),
				Ok(b"payload-bytes".to_vec()),
			);
		}

		/// R4: one read is a stable snapshot or it is a failure.
		#[test]
		fn diagnostic_snapshot_read_requires_a_stable_snapshot() {
			let root = TempDir::new();
			let stable = root.0.join("stable");
			fs::write(&stable, b"stable-bytes").expect("write stable payload");
			fs::set_permissions(&stable, fs::Permissions::from_mode(0o600)).expect("restrict");
			let file = fs::File::open(&stable).expect("open stable payload");
			let far = std::time::Instant::now() + std::time::Duration::from_millis(2000);
			assert_eq!(diagnostic_read_stable(file.as_raw_fd(), far), Ok(b"stable-bytes".to_vec()),);

			// An already expired deadline forbids the read outright.
			assert_eq!(
				diagnostic_read_stable(file.as_raw_fd(), std::time::Instant::now()),
				Err(DiagnosticFailure::Timeout),
			);

			// Same-inode truncate between the read and the post-read metadata check.
			for mutation in ["truncate", "same-size-overwrite"] {
				let target = root.0.join(format!("mutated-{mutation}"));
				fs::write(&target, b"0123456789").expect("write payload");
				fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).expect("restrict");
				let handle = fs::File::open(&target).expect("open payload");
				let (entered_tx, entered_rx) = mpsc::channel();
				let (resume_tx, resume_rx) = mpsc::channel();
				super::set_after_diagnostic_read_hook_for_test(Some((entered_tx, resume_rx)));
				let fd = handle.as_raw_fd();
				let reader = std::thread::spawn(move || {
					diagnostic_read_stable(
						fd,
						std::time::Instant::now() + std::time::Duration::from_millis(5000),
					)
				});
				entered_rx
					.recv()
					.expect("reader reached the post-read barrier");
				if mutation == "truncate" {
					fs::write(&target, b"012").expect("truncate payload");
				} else {
					fs::write(&target, b"abcdefghij").expect("same-size overwrite");
				}
				resume_tx.send(()).expect("resume reader");
				let outcome = reader.join().expect("reader thread");
				assert_eq!(
					outcome,
					Err(DiagnosticFailure::UnsafeDiscovery),
					"mid-read {mutation} must not be reported as a stable snapshot",
				);
				super::set_after_diagnostic_read_hook_for_test(None);
			}
		}

		/// R6: the native capability is gated on the supported runtime tuple, and
		/// the assertion follows the build's own architecture instead of
		/// hard-coding arm64.
		#[test]
		fn diagnostic_snapshot_runtime_tuple_is_gated() {
			assert_eq!(
				diagnostic_runtime_supported(),
				cfg!(all(target_os = "macos", target_arch = "aarch64")),
			);
			// The test module's own admission constant must follow the product gate, so the
			// arch-conditional expectations below cannot drift from what the product does.
			assert_eq!(ARCH_ADMITTED, diagnostic_runtime_supported());
			#[cfg(target_arch = "aarch64")]
			{
				// Supported architecture: a real fixture is admitted up to its own policy.
				let root = TempDir::new();
				let agent = root.agent_dir();
				assert_eq!(
					open_diagnostic_lease(&agent_dir_string(&agent), 2000).err(),
					Some(DiagnosticFailure::Absent),
					"an admissible arm64 fixture reaches publication resolution",
				);
			}
			#[cfg(not(target_arch = "aarch64"))]
			{
				// Unsupported architecture: refused before any path is opened, so even a
				// syntactically fine selector cannot reach publication resolution.
				assert_eq!(
					open_diagnostic_lease("/nonexistent-agent-dir", 2000).err(),
					Some(DiagnosticFailure::Unsupported),
				);
			}
		}

		#[test]
		fn diagnostic_snapshot_requires_local_ownership_enforcing_apfs() {
			let root = TempDir::new();
			let directory = fs::File::open(&root.0).expect("open fixture directory");
			assert_eq!(local_ownership_filesystem(directory.as_raw_fd()), Ok(()));
			let closed = directory.as_raw_fd();
			drop(directory);
			assert_eq!(local_ownership_filesystem(closed), Err(DiagnosticFailure::Unsupported),);
		}

		#[test]
		fn diagnostic_snapshot_read_is_bounded_and_rejects_oversize() {
			let root = TempDir::new();
			let exact = root.0.join("exact");
			let payload = vec![b'x'; DIAGNOSTIC_SNAPSHOT_MAX_BYTES];
			fs::write(&exact, &payload).expect("write exact-size payload");
			let exact_file = fs::File::open(&exact).expect("open exact payload");
			assert_eq!(diagnostic_bounded_read(exact_file.as_raw_fd()), Ok(payload));

			let oversize = root.0.join("oversize");
			fs::write(&oversize, vec![b'x'; DIAGNOSTIC_SNAPSHOT_MAX_BYTES + 1])
				.expect("write oversize payload");
			let oversize_file = fs::File::open(&oversize).expect("open oversize payload");
			assert_eq!(
				diagnostic_bounded_read(oversize_file.as_raw_fd()),
				Err(DiagnosticFailure::UnsafeDiscovery),
			);
		}

		#[test]
		fn diagnostic_snapshot_rejects_unsafe_publication_shapes() {
			let root = TempDir::new();
			let agent = root.agent_dir();
			let publication = agent.join("sdk").join("broker.json");
			let selector = agent_dir_string(&agent);
			if !ARCH_ADMITTED {
				fs::write(&publication, b"{}").expect("write publication");
				unsupported_before_open(&selector);
				return;
			}

			fs::write(&publication, b"{}").expect("write publication");
			fs::set_permissions(&publication, fs::Permissions::from_mode(0o640))
				.expect("loosen publication mode");
			assert_eq!(
				open_diagnostic_lease(&selector, 2000).err(),
				Some(DiagnosticFailure::UnsafeDiscovery),
				"group-readable publication",
			);

			fs::set_permissions(&publication, fs::Permissions::from_mode(0o600))
				.expect("restore publication mode");
			fs::hard_link(&publication, agent.join("sdk").join("extra-link"))
				.expect("create extra hard link");
			assert_eq!(
				open_diagnostic_lease(&selector, 2000).err(),
				Some(DiagnosticFailure::UnsafeDiscovery),
				"multiply linked publication",
			);
			fs::remove_file(agent.join("sdk").join("extra-link")).expect("drop extra link");

			fs::remove_file(&publication).expect("drop publication");
			std::os::unix::fs::symlink(root.0.join("elsewhere"), &publication)
				.expect("publish a symlink");
			assert_eq!(
				open_diagnostic_lease(&selector, 2000).err(),
				Some(DiagnosticFailure::UnsafeDiscovery),
				"symlinked publication",
			);
			fs::remove_file(&publication).expect("drop symlink");

			let fifo =
				std::ffi::CString::new(publication.to_str().expect("utf8 path")).expect("fifo path");
			// SAFETY: the path is NUL-terminated and mkfifo only creates the node.
			assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0, "create fifo");
			assert_eq!(
				open_diagnostic_lease(&selector, 2000).err(),
				Some(DiagnosticFailure::UnsafeDiscovery),
				"fifo publication",
			);
		}

		#[test]
		fn diagnostic_snapshot_rejects_group_writable_and_sticky_ancestors() {
			for mode in [0o770, 0o1700] {
				let root = TempDir::new();
				let agent = root.publish(b"{}");
				fs::set_permissions(&agent, fs::Permissions::from_mode(mode))
					.expect("loosen ancestor mode");
				let selector = agent_dir_string(&agent);
				if !ARCH_ADMITTED {
					unsupported_before_open(&selector);
					continue;
				}
				assert_eq!(
					open_diagnostic_lease(&selector, 2000).err(),
					Some(DiagnosticFailure::UnsafeDiscovery),
					"ancestor mode {mode:o}",
				);
			}
		}

		/// The stock macOS home directory carries a `group:everyone deny delete`
		/// ACL, so the strict no-ACL ancestor policy refuses a publication below
		/// it instead of downgrading to an inspection failure. A positive
		/// whole-chain fixture needs an ACL-free root outside the user's home,
		/// which is an unapproved path in this task.
		#[test]
		fn diagnostic_snapshot_rejects_ancestor_with_extended_acl() {
			let root = TempDir::new();
			let agent = root.publish(b"{\"generation\":\"x\"}");
			let selector = agent_dir_string(&agent);
			if !ARCH_ADMITTED {
				unsupported_before_open(&selector);
				return;
			}
			let outcome = open_diagnostic_lease(&selector, 2000);
			match outcome {
				Ok(lease) => {
					assert_eq!(lease.read_bytes(), Ok(b"{\"generation\":\"x\"}".to_vec()));
					assert_eq!(lease.revalidate_edges(), Ok(()));
				},
				Err(failure) => assert_eq!(
					failure,
					DiagnosticFailure::UnsafeDiscovery,
					"an ACL-bearing ancestor must fail closed as unsafe_discovery",
				),
			}
		}
	}
}

#[cfg(windows)]
pub(crate) use platform::{WindowsReplaceTarget, WindowsSecurityPrivilege};

#[cfg(windows)]
pub(crate) fn copy_file_security(
	source: std::os::windows::io::RawHandle,
	dest: std::os::windows::io::RawHandle,
	copy_full_sacl: bool,
) -> bool {
	platform::copy_handle_security(source.cast(), dest.cast(), copy_full_sacl)
}

#[cfg(windows)]
pub(crate) fn create_owner_only_file_exclusive(
	path: &std::path::Path,
	copy_full_sacl: bool,
) -> std::io::Result<std::fs::File> {
	platform::create_owner_only_file_exclusive(path, copy_full_sacl)
}

#[cfg(windows)]
pub(crate) fn file_is_encrypted(file: &std::fs::File) -> std::io::Result<bool> {
	use std::os::windows::io::AsRawHandle;
	platform::handle_is_encrypted(file.as_raw_handle().cast())
}

#[cfg(windows)]
pub(crate) fn apply_basic_attributes(
	handle: std::os::windows::io::RawHandle,
	attributes: u32,
) -> std::io::Result<()> {
	platform::apply_basic_attributes(handle.cast(), attributes)
}

#[cfg(all(windows, test))]
pub(crate) fn file_basic_attributes_for_test(path: &std::path::Path) -> Option<u32> {
	platform::file_basic_attributes_for_test(path)
}

#[cfg(all(windows, test))]
pub(crate) fn set_basic_attributes_for_test(path: &std::path::Path, attributes: u32) -> bool {
	platform::set_basic_attributes_for_test(path, attributes)
}

#[cfg(all(windows, test))]
pub(crate) fn encrypt_file_for_test(path: &std::path::Path) -> bool {
	platform::encrypt_file_for_test(path)
}

#[cfg(all(windows, test))]
pub(crate) fn security_label_bytes_for_test(path: &std::path::Path) -> Option<Vec<u8>> {
	platform::security_label_bytes_for_test(path)
}

#[cfg(all(windows, test))]
pub(crate) fn set_security_label_for_test(path: &std::path::Path, sddl: &str) -> bool {
	platform::set_security_label_for_test(path, sddl)
}

#[cfg(all(windows, test))]
pub(crate) fn verify_owner_only_file_handle(
	handle: std::os::windows::io::RawHandle,
	kind: &str,
) -> bool {
	platform::verify_owner_only_handle_for_test(handle.cast(), kind)
}

#[cfg(all(windows, test))]
pub(crate) fn dacl_state_for_test(path: &std::path::Path) -> Option<(bool, u32, Vec<u8>)> {
	platform::dacl_state_for_test(path)
}

#[cfg(all(windows, test))]
pub(crate) fn set_after_windows_replace_rename_hook_for_test(hook: Box<dyn FnOnce()>) {
	platform::set_after_windows_replace_rename_hook_for_test(hook)
}

#[cfg(all(windows, test))]
pub(crate) fn set_before_named_stream_copy_hook_for_test(hook: Box<dyn FnOnce()>) {
	platform::set_before_named_stream_copy_hook_for_test(hook)
}

#[cfg(windows)]
mod platform {
	use std::{
		ffi::{OsString, c_void},
		mem::{align_of, size_of},
		os::windows::ffi::{OsStrExt, OsStringExt},
		path::{Component, Path, PathBuf},
		ptr::{null, null_mut},
		sync::{Mutex, MutexGuard},
	};

	use sha2::{Digest, Sha256};
	use windows_sys::Win32::{
		Foundation::{
			CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_FILE_NOT_FOUND,
			ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND, GENERIC_ALL, GENERIC_READ, GENERIC_WRITE,
			GetLastError, HANDLE, INVALID_HANDLE_VALUE, LocalFree,
		},
		Security::{
			ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_REVISION, ACL_SIZE_INFORMATION,
			ATTRIBUTE_SECURITY_INFORMATION, AclSizeInformation, AddAccessAllowedAceEx,
			AdjustTokenPrivileges,
			Authorization::{
				ConvertSidToStringSidW, GetSecurityInfo, SE_FILE_OBJECT, SetSecurityInfo,
			},
			DACL_SECURITY_INFORMATION, EqualSid, GROUP_SECURITY_INFORMATION, GetAce,
			GetAclInformation, GetLengthSid, GetTokenInformation, INHERITED_ACE, InitializeAcl,
			InitializeSecurityDescriptor, IsValidSid, LABEL_SECURITY_INFORMATION, LUID_AND_ATTRIBUTES,
			LookupAccountSidW, LookupPrivilegeValueW, OWNER_SECURITY_INFORMATION,
			PROTECTED_DACL_SECURITY_INFORMATION, PROTECTED_SACL_SECURITY_INFORMATION,
			SACL_SECURITY_INFORMATION, SCOPE_SECURITY_INFORMATION, SE_PRIVILEGE_ENABLED,
			SE_SECURITY_NAME, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR, SetSecurityDescriptorControl,
			SetSecurityDescriptorDacl, SetSecurityDescriptorOwner, TOKEN_ADJUST_PRIVILEGES,
			TOKEN_PRIVILEGES, TOKEN_QUERY, TOKEN_USER, UNPROTECTED_DACL_SECURITY_INFORMATION,
			UNPROTECTED_SACL_SECURITY_INFORMATION,
		},
		Storage::FileSystem::{
			BY_HANDLE_FILE_INFORMATION, CREATE_NEW, CreateFileW, FILE_ALL_ACCESS,
			FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_ENCRYPTED,
			FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_NOT_CONTENT_INDEXED,
			FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_SYSTEM,
			FILE_BASIC_INFO, FILE_BEGIN, FILE_DISPOSITION_INFO, FILE_END_OF_FILE_INFO,
			FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
			FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_STREAM_INFO,
			FILE_TRAVERSE, FILE_WRITE_ATTRIBUTES, FileBasicInfo, FileDispositionInfo,
			FileEndOfFileInfo, FileStreamInfo, FlushFileBuffers, GetFileInformationByHandle,
			GetFinalPathNameByHandleW, GetVolumeInformationByHandleW, OPEN_EXISTING, READ_CONTROL,
			ReadFile, SetFileInformationByHandle, SetFilePointerEx, VOLUME_NAME_GUID, WRITE_DAC,
			WRITE_OWNER,
		},
		System::Threading::{GetCurrentProcess, OpenProcessToken},
	};

	use super::{
		EXACT_REPLACE_RETRY_LIMIT, ExactFileIdentity, NativeCanonicalDirectoryIdentity,
		NativeDirectoryTreeEntry, NativeDirectoryTreeResult, NativeDirectoryTreeSnapshot,
		NativeExactUnlinkResult, NativeOwnerOnlySecurityResult, NativePermissionRepairResult,
		STATUS_FILE_IS_A_DIRECTORY, STATUS_INVALID_PARAMETER, STATUS_SHARING_VIOLATION,
		directory_tree_transition_name, native_windows_error_code, ntstatus_code,
		open_with_transient_retry, open_with_transient_retry_limit, owner_only_open_status_code,
		rename_with_transient_retry, retained_file_identity_error, sha256,
		snapshot_child_open_failure, volume_case_sensitivity_from_flags,
	};

	type UvGetOsfhandle = unsafe extern "C" fn(fd: i32) -> isize;

	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn GetModuleHandleW(module_name: *const u16) -> *mut c_void;
		fn GetProcAddress(module: *mut c_void, procedure_name: *const u8) -> *mut c_void;
		fn GetFileInformationByHandleEx(
			file: HANDLE,
			file_information_class: i32,
			file_information: *mut c_void,
			buffer_size: u32,
		) -> i32;
	}

	// Test-only fault injection for the exact-replace destination open retry:
	// the next N destination opens report a synthetic STATUS_SHARING_VIOLATION
	// before the real NtCreateFile runs, letting Windows tests exercise the
	// bounded retry loop without racing a real concurrent holder. Mirrors the
	// rename_exchange injection in the unix platform module.
	#[cfg(test)]
	thread_local! {
		static EXACT_REPLACE_DESTINATION_OPEN_SHARING_VIOLATION_INJECT: std::cell::Cell<u32> =
			const { std::cell::Cell::new(0) };
	}
	#[cfg(test)]
	thread_local! {
		static EXACT_REPLACE_RETAINED_PUBLISH_STATUS_INJECT: std::cell::Cell<Option<i32>> =
			const { std::cell::Cell::new(None) };
	}
	#[cfg(test)]
	thread_local! {
		pub(super) static WINDOWS_PINNED_LOCK_EXIT_BEFORE_PUBLICATION: std::cell::Cell<bool> =
			const { std::cell::Cell::new(false) };
	}

	#[cfg(test)]
	pub(super) fn inject_exact_replace_destination_open_sharing_violations(count: u32) {
		EXACT_REPLACE_DESTINATION_OPEN_SHARING_VIOLATION_INJECT.with(|target| target.set(count));
	}
	#[cfg(test)]
	pub(super) fn inject_exact_replace_retained_publish_status(status: Option<i32>) {
		EXACT_REPLACE_RETAINED_PUBLISH_STATUS_INJECT.with(|target| target.set(status));
	}

	#[cfg(test)]
	fn take_injected_exact_replace_destination_open_sharing_violation() -> bool {
		EXACT_REPLACE_DESTINATION_OPEN_SHARING_VIOLATION_INJECT.with(|target| {
			let current = target.get();
			if current == 0 {
				return false;
			}
			target.set(current - 1);
			true
		})
	}
	#[cfg(test)]
	fn take_injected_exact_replace_retained_publish_status() -> Option<i32> {
		EXACT_REPLACE_RETAINED_PUBLISH_STATUS_INJECT.with(|target| target.replace(None))
	}

	#[cfg(not(test))]
	const fn take_injected_exact_replace_destination_open_sharing_violation() -> bool {
		false
	}

	const SECURITY_OWNER_DACL: u32 = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
	const SECURITY_OWNER_DACL_PROTECTED: u32 =
		SECURITY_OWNER_DACL | PROTECTED_DACL_SECURITY_INFORMATION;
	const SECURITY_DACL_PROTECTED: u32 =
		DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;

	const FILE_RENAME_INFORMATION_CLASS: i32 = 10;
	const FILE_RENAME_INFORMATION_EX_CLASS: i32 = 65;
	const FILE_RENAME_REPLACE_IF_EXISTS: u32 = 0x1;
	const FILE_RENAME_POSIX_SEMANTICS: u32 = 0x2;
	const FILE_CASE_SENSITIVE_INFO_CLASS: i32 = 23;
	const FILE_CS_FLAG_CASE_SENSITIVE_DIR: u32 = 0x1;
	const FILE_ID_INFO_CLASS: i32 = 18;

	#[repr(C)]
	struct FileCaseSensitiveInfo {
		flags: u32,
	}

	#[repr(C)]
	struct FileIdInfo {
		_volume_serial_number: u64,
		file_id:               [u8; 16],
	}

	fn file_system_name(handle: HANDLE) -> Option<String> {
		let mut name_buffer = [0u16; 64];
		let mut file_system_flags = 0;
		let succeeded = unsafe {
			GetVolumeInformationByHandleW(
				handle,
				null_mut(),
				0,
				null_mut(),
				null_mut(),
				&mut file_system_flags,
				name_buffer.as_mut_ptr(),
				name_buffer.len() as u32,
			)
		};
		if succeeded == 0 {
			return None;
		}
		let end = name_buffer
			.iter()
			.position(|unit| *unit == 0)
			.unwrap_or(name_buffer.len());
		String::from_utf16(&name_buffer[..end]).ok()
	}

	fn file_id_info(handle: HANDLE) -> Option<FileIdInfo> {
		let mut information: FileIdInfo = unsafe { std::mem::zeroed() };
		let succeeded = unsafe {
			GetFileInformationByHandleEx(
				handle,
				FILE_ID_INFO_CLASS,
				(&mut information as *mut FileIdInfo).cast(),
				size_of::<FileIdInfo>() as u32,
			)
		};
		if succeeded == 0 {
			None
		} else {
			Some(information)
		}
	}

	fn encode_file_id(file_id: &[u8; 16]) -> String {
		use std::fmt::Write as _;
		let mut encoded = String::with_capacity(32);
		for byte in file_id {
			let _ = write!(&mut encoded, "{byte:02x}");
		}
		encoded
	}

	#[repr(C)]
	struct HandleRenameInformation {
		// `ReplaceIfExists` (BOOLEAN) for the basic class and `Flags` (ULONG) for
		// the extended class share this offset, and both encode replacement as 1.
		flags:            u32,
		root_directory:   HANDLE,
		file_name_length: u32,
		file_name:        [u16; 1],
	}

	fn wide(path: &Path) -> Vec<u16> {
		path.as_os_str().encode_wide().chain(Some(0)).collect()
	}

	fn is_network_path(path: &Path) -> bool {
		let value = path.as_os_str().to_string_lossy();
		if value.starts_with(r"\\?\UNC\") {
			true
		} else if value.starts_with(r"\\?\") {
			false
		} else {
			value.starts_with(r"\\")
		}
	}

	fn last_error_code() -> &'static str {
		super::windows_error_code(unsafe { GetLastError() })
	}

	fn open_path(path: &Path, reparse: bool, desired_access: u32) -> Result<HANDLE, &'static str> {
		if is_network_path(path) {
			return Err("network_unsupported");
		}
		let wide = wide(path);
		let flags = FILE_FLAG_BACKUP_SEMANTICS
			| if reparse {
				FILE_FLAG_OPEN_REPARSE_POINT
			} else {
				0
			};
		let handle = unsafe {
			CreateFileW(
				wide.as_ptr(),
				desired_access,
				FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
				null(),
				OPEN_EXISTING,
				FILE_ATTRIBUTE_NORMAL | flags,
				null_mut(),
			)
		};
		if handle == INVALID_HANDLE_VALUE {
			return Err(last_error_code());
		}
		Ok(handle)
	}

	fn handle_attributes(handle: HANDLE) -> Result<u32, &'static str> {
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
			return Err(last_error_code());
		}
		Ok(information.dwFileAttributes)
	}

	pub(super) fn handle_is_encrypted(handle: HANDLE) -> std::io::Result<bool> {
		handle_attributes(handle)
			.map(|attributes| attributes & FILE_ATTRIBUTE_ENCRYPTED != 0)
			.map_err(io_error_from_code)
	}

	fn ntstatus_to_io(status: i32) -> std::io::Error {
		io_error_from_code(ntstatus_code(status))
	}

	fn is_default_stream_name(name: &[u16]) -> bool {
		name.iter().copied().eq("::$DATA".encode_utf16())
	}

	fn list_handle_streams(handle: HANDLE) -> std::io::Result<Vec<(Vec<u16>, i64)>> {
		let mut capacity = 64usize * 1024;
		for _ in 0..6 {
			let mut buffer = vec![0u64; (capacity + 7) / 8];
			let capacity_u32 = u32::try_from(capacity)
				.map_err(|_| std::io::Error::other("stream buffer too large"))?;
			// SAFETY: handle is live and buffer is writable for capacity bytes.
			let ok = unsafe {
				GetFileInformationByHandleEx(
					handle,
					FileStreamInfo,
					buffer.as_mut_ptr().cast(),
					capacity_u32,
				)
			};
			if ok == 0 {
				let error = unsafe { GetLastError() };
				if error == ERROR_MORE_DATA && capacity < 4 * 1024 * 1024 {
					capacity *= 2;
					continue;
				}
				return Err(std::io::Error::from_raw_os_error(error as i32));
			}
			let base = buffer.as_ptr().cast::<u8>();
			let name_field = std::mem::offset_of!(FILE_STREAM_INFO, StreamName);
			let mut streams = Vec::new();
			let mut offset = 0usize;
			loop {
				let header_end = offset
					.checked_add(name_field)
					.ok_or_else(|| std::io::Error::other("stream info offset overflow"))?;
				if header_end > capacity {
					return Err(std::io::Error::other("stream information is malformed"));
				}
				// SAFETY: offset is within the initialized buffer and each field is
				// read unaligned from its documented FILE_STREAM_INFO offset.
				let next = unsafe {
					std::ptr::read_unaligned(
						base
							.add(offset + std::mem::offset_of!(FILE_STREAM_INFO, NextEntryOffset))
							.cast::<u32>(),
					)
				};
				let name_length = usize::try_from(unsafe {
					std::ptr::read_unaligned(
						base
							.add(offset + std::mem::offset_of!(FILE_STREAM_INFO, StreamNameLength))
							.cast::<u32>(),
					)
				})
				.map_err(|_| std::io::Error::other("stream name is too long"))?;
				let size = unsafe {
					std::ptr::read_unaligned(
						base
							.add(offset + std::mem::offset_of!(FILE_STREAM_INFO, StreamSize))
							.cast::<i64>(),
					)
				};
				if name_length % 2 != 0 {
					return Err(std::io::Error::other("stream name is malformed"));
				}
				let name_start = offset
					.checked_add(name_field)
					.ok_or_else(|| std::io::Error::other("stream name offset overflow"))?;
				let name_end = name_start
					.checked_add(name_length)
					.ok_or_else(|| std::io::Error::other("stream name end overflow"))?;
				if name_end > capacity {
					return Err(std::io::Error::other("stream name is malformed"));
				}
				let name = unsafe {
					std::slice::from_raw_parts(base.add(name_start).cast::<u16>(), name_length / 2)
				};
				streams.push((name.to_vec(), size));
				if next == 0 {
					break;
				}
				offset = offset
					.checked_add(
						usize::try_from(next)
							.map_err(|_| std::io::Error::other("stream entry offset is too large"))?,
					)
					.ok_or_else(|| std::io::Error::other("stream entry offset overflow"))?;
				if offset >= capacity {
					return Err(std::io::Error::other("stream entry is outside the buffer"));
				}
			}
			return Ok(streams);
		}
		Err(std::io::Error::other("stream information exceeded the buffer limit"))
	}

	fn final_path(handle: HANDLE) -> Result<String, &'static str> {
		let mut buffer = vec![0u16; 32_768];
		let length = unsafe {
			GetFinalPathNameByHandleW(
				handle,
				buffer.as_mut_ptr(),
				buffer.len() as u32,
				VOLUME_NAME_GUID,
			)
		};
		if length == 0 {
			// SMB mapped drives can open normally yet reject VOLUME_NAME_GUID with
			// ERROR_PATH_NOT_FOUND. Their final identity cannot be a local volume.
			return Err(match unsafe { GetLastError() } {
				ERROR_PATH_NOT_FOUND => "network_unsupported",
				_ => "identity_unavailable",
			});
		}
		if length as usize >= buffer.len() {
			return Err("identity_unavailable");
		}
		let value =
			String::from_utf16(&buffer[..length as usize]).map_err(|_| "identity_unavailable")?;
		if value.starts_with(r"\\?\UNC\") {
			return Err("network_unsupported");
		}
		if !value.starts_with(r"\\?\Volume{") {
			return Err("identity_unavailable");
		}
		Ok(value)
	}

	pub(super) fn canonical_existing_directory_identity(
		path: &Path,
	) -> NativeCanonicalDirectoryIdentity {
		let handle = match open_path(path, false, FILE_READ_ATTRIBUTES) {
			Ok(handle) => handle,
			Err(code) => return NativeCanonicalDirectoryIdentity::failure(code),
		};
		let attributes = match handle_attributes(handle) {
			Ok(attributes) => attributes,
			Err(code) => {
				unsafe {
					CloseHandle(handle);
				}
				return NativeCanonicalDirectoryIdentity::failure(code);
			},
		};
		if attributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
			unsafe {
				CloseHandle(handle);
			}
			return NativeCanonicalDirectoryIdentity::failure("not_directory");
		}
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		let result = if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
			NativeCanonicalDirectoryIdentity::failure(last_error_code())
		} else {
			let dev = u64::from(information.dwVolumeSerialNumber);
			let ino =
				(u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
			let file_system = file_system_name(handle);
			let file_id = file_id_info(handle).map(|information| encode_file_id(&information.file_id));
			final_path(handle)
				.map(|canonical_path| {
					NativeCanonicalDirectoryIdentity::success(
						"win32",
						canonical_path,
						dev.to_string(),
						ino.to_string(),
						file_id,
						file_system,
					)
				})
				.unwrap_or_else(NativeCanonicalDirectoryIdentity::failure)
		};
		unsafe {
			CloseHandle(handle);
		}
		result
	}

	fn volume_case_sensitivity(handle: HANDLE) -> Option<bool> {
		let mut file_system_flags = 0;
		let succeeded = unsafe {
			GetVolumeInformationByHandleW(
				handle,
				null_mut(),
				0,
				null_mut(),
				null_mut(),
				&mut file_system_flags,
				null_mut(),
				0,
			)
		};
		if succeeded == 0 {
			return None;
		}
		volume_case_sensitivity_from_flags(file_system_flags)
	}

	pub(super) fn directory_case_sensitive(path: &Path) -> Option<bool> {
		let path_wide = wide(path);
		let handle = unsafe {
			CreateFileW(
				path_wide.as_ptr(),
				FILE_READ_ATTRIBUTES,
				FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
				null(),
				OPEN_EXISTING,
				FILE_ATTRIBUTE_NORMAL | FILE_FLAG_BACKUP_SEMANTICS,
				null_mut(),
			)
		};
		if handle == INVALID_HANDLE_VALUE {
			return None;
		}
		let result = (|| {
			let attributes = handle_attributes(handle).ok()?;
			if attributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
				return None;
			}

			let mut information = FileCaseSensitiveInfo { flags: 0 };
			let succeeded = unsafe {
				GetFileInformationByHandleEx(
					handle,
					FILE_CASE_SENSITIVE_INFO_CLASS,
					(&mut information as *mut FileCaseSensitiveInfo).cast(),
					size_of::<FileCaseSensitiveInfo>() as u32,
				)
			};
			if succeeded == 0 {
				// Fall back only when volume metadata proves case-insensitive lookup.
				return volume_case_sensitivity(handle);
			}
			Some(information.flags & FILE_CS_FLAG_CASE_SENSITIVE_DIR != 0)
		})();
		let closed = unsafe { CloseHandle(handle) } != 0;
		if closed { result } else { None }
	}

	pub(super) fn windows_ordinal_case_fold(value: &str) -> String {
		let folded: Vec<u16> = value
			.encode_utf16()
			.map(|unit| unsafe { rtl_upcase_unicode_char(unit) })
			.collect();
		String::from_utf16(&folded).unwrap_or_else(|_| value.to_owned())
	}

	#[repr(C)]
	struct UnicodeString {
		length:         u16,
		maximum_length: u16,
		buffer:         *mut u16,
	}

	#[repr(C)]
	struct ObjectAttributes {
		length: u32,
		root_directory: HANDLE,
		object_name: *mut UnicodeString,
		attributes: u32,
		security_descriptor: *mut c_void,
		security_quality_of_service: *mut c_void,
	}

	#[repr(C)]
	struct IoStatusBlock {
		status:      i32,
		information: usize,
	}

	#[link(name = "ntdll")]
	unsafe extern "system" {
		#[link_name = "RtlUpcaseUnicodeChar"]
		fn rtl_upcase_unicode_char(source_character: u16) -> u16;

		fn NtQueryAttributesFile(
			object_attributes: *mut ObjectAttributes,
			file_information: *mut c_void,
		) -> i32;

		fn NtCreateFile(
			file_handle: *mut HANDLE,
			desired_access: u32,
			object_attributes: *mut ObjectAttributes,
			io_status_block: *mut IoStatusBlock,
			allocation_size: *mut i64,
			file_attributes: u32,
			share_access: u32,
			create_disposition: u32,
			create_options: u32,
			ea_buffer: *mut c_void,
			ea_length: u32,
		) -> i32;

		fn NtSetInformationFile(
			file_handle: HANDLE,
			io_status_block: *mut IoStatusBlock,
			file_information: *mut c_void,
			length: u32,
			file_information_class: i32,
		) -> i32;

		fn NtQueryDirectoryFile(
			file_handle: HANDLE,
			event: HANDLE,
			apc_routine: *mut c_void,
			apc_context: *mut c_void,
			io_status_block: *mut IoStatusBlock,
			file_information: *mut c_void,
			length: u32,
			file_information_class: u32,
			return_single_entry: u8,
			file_name: *mut UnicodeString,
			restart_scan: u8,
		) -> i32;
	}

	const FILE_ID_BOTH_DIRECTORY_INFORMATION: u32 = 37;
	const STATUS_NO_MORE_FILES: i32 = 0x8000_0006u32 as i32;
	const STATUS_BUFFER_OVERFLOW: i32 = 0x8000_0005u32 as i32;

	#[repr(C)]
	struct FileIdBothDirectoryInformation {
		next_entry_offset: u32,
		file_index:        u32,
		creation_time:     i64,
		last_access_time:  i64,
		last_write_time:   i64,
		change_time:       i64,
		end_of_file:       i64,
		allocation_size:   i64,
		file_attributes:   u32,
		file_name_length:  u32,
		ea_size:           u32,
		short_name_length: i8,
		short_name:        [u16; 12],
		file_id:           i64,
		file_name:         [u16; 1],
	}

	const FILE_OPEN: u32 = 1;
	const FILE_CREATE: u32 = 2;
	const FILE_OVERWRITE_IF: u32 = 5;
	const STATUS_OBJECT_NAME_COLLISION: i32 = 0xc000_0035u32 as i32;
	const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
	const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
	const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
	const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
	const SYNCHRONIZE: u32 = 0x0010_0000;
	const WINDOWS_SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

	struct HeldExact {
		target:    HANDLE,
		// Every component is held until the caller has completed its security-sensitive
		// handle operation. This prevents an ancestor junction replacement from changing
		// the parent used by rename, disposition, or ACL changes.
		ancestors: Vec<HANDLE>,
	}

	impl HeldExact {
		fn parent(&self) -> Option<HANDLE> {
			self.ancestors.last().copied()
		}
	}

	impl Drop for HeldExact {
		fn drop(&mut self) {
			unsafe {
				CloseHandle(self.target);
				for handle in self.ancestors.drain(..).rev() {
					CloseHandle(handle);
				}
			}
		}
	}

	fn close_retained(handles: &mut Vec<HANDLE>) {
		unsafe {
			for handle in handles.drain(..).rev() {
				CloseHandle(handle);
			}
		}
	}

	const ACCESS_SYSTEM_SECURITY: u32 = 0x0100_0000;

	#[cfg(test)]
	thread_local! {
		static AFTER_WINDOWS_REPLACE_RENAME: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
	}

	#[cfg(test)]
	fn after_windows_replace_rename() {
		AFTER_WINDOWS_REPLACE_RENAME.with(|slot| {
			if let Some(hook) = slot.borrow_mut().take() {
				hook();
			}
		});
	}

	#[cfg(test)]
	pub(super) fn set_after_windows_replace_rename_hook_for_test(hook: Box<dyn FnOnce()>) {
		AFTER_WINDOWS_REPLACE_RENAME.with(|slot| {
			*slot.borrow_mut() = Some(hook);
		});
	}

	#[cfg(test)]
	thread_local! {
		static BEFORE_NAMED_STREAM_COPY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
			const { std::cell::RefCell::new(None) };
	}

	#[cfg(test)]
	fn before_named_stream_copy() {
		BEFORE_NAMED_STREAM_COPY.with(|slot| {
			if let Some(hook) = slot.borrow_mut().take() {
				hook();
			}
		});
	}

	#[cfg(test)]
	pub(super) fn set_before_named_stream_copy_hook_for_test(hook: Box<dyn FnOnce()>) {
		BEFORE_NAMED_STREAM_COPY.with(|slot| {
			*slot.borrow_mut() = Some(hook);
		});
	}

	/// Basic attributes copied from the retained target onto the staged file.
	/// READONLY, HIDDEN, SYSTEM, ARCHIVE, and NOT_CONTENT_INDEXED are persistent
	/// file metadata. Transient/cache flags (TEMPORARY, OFFLINE, PINNED,
	/// UNPINNED, RECALL_*), storage-layout flags (SPARSE_FILE, COMPRESSED,
	/// ENCRYPTED), and integrity-stream, reparse, and directory flags are
	/// deliberately not copied; encrypted targets fail closed before staging
	/// instead.
	const PRESERVED_FILE_ATTRIBUTES: u32 = FILE_ATTRIBUTE_READONLY
		| FILE_ATTRIBUTE_HIDDEN
		| FILE_ATTRIBUTE_SYSTEM
		| FILE_ATTRIBUTE_ARCHIVE
		| FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;

	fn preserved_basic_attributes(attributes: u32) -> u32 {
		let preserved = attributes & PRESERVED_FILE_ATTRIBUTES;
		if preserved == 0 {
			FILE_ATTRIBUTE_NORMAL
		} else {
			preserved
		}
	}

	pub(super) fn apply_basic_attributes(handle: HANDLE, attributes: u32) -> std::io::Result<()> {
		set_handle_attributes(handle, attributes).map_err(std::io::Error::other)
	}

	static SECURITY_PRIVILEGE_LOCK: Mutex<()> = Mutex::new(());

	fn lock_security_privilege() -> MutexGuard<'static, ()> {
		SECURITY_PRIVILEGE_LOCK
			.lock()
			.unwrap_or_else(std::sync::PoisonError::into_inner)
	}

	/// Enables the process token's SeSecurityPrivilege for the lifetime of the
	/// guard so a call can open handles and copy a full SACL, including audit
	/// entries. The previous token privilege state is restored on drop; when the
	/// privilege is not assigned to the caller this returns None and callers
	/// fall back to preserving the non-audit SACL security labels. A
	/// process-wide lock held from enable until drop serializes the shared
	/// process token across concurrent astEdit calls.
	pub(crate) struct WindowsSecurityPrivilege {
		token:    HANDLE,
		previous: TOKEN_PRIVILEGES,
		enabled:  bool,
		_lock:    MutexGuard<'static, ()>,
	}

	impl WindowsSecurityPrivilege {
		pub(crate) fn enable() -> Option<Self> {
			let lock = lock_security_privilege();
			let mut token: HANDLE = null_mut();
			// SAFETY: token is a writable output pointer and the access mask only
			// requests the rights needed to inspect and adjust one privilege.
			if unsafe {
				OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token)
			} == 0
			{
				return None;
			}
			let mut luid = unsafe { std::mem::zeroed() };
			// SAFETY: SE_SECURITY_NAME is a static NUL-terminated wide string and luid
			// is writable output storage.
			if unsafe { LookupPrivilegeValueW(null(), SE_SECURITY_NAME, &mut luid) } == 0 {
				unsafe { CloseHandle(token) };
				return None;
			}
			let requested = TOKEN_PRIVILEGES {
				PrivilegeCount: 1,
				Privileges:     [LUID_AND_ATTRIBUTES {
					Luid:       luid,
					Attributes: SE_PRIVILEGE_ENABLED,
				}],
			};
			let mut previous: TOKEN_PRIVILEGES = unsafe { std::mem::zeroed() };
			let mut previous_len = 0u32;
			// SAFETY: token is a valid process token handle; requested, previous, and
			// previous_len are live for this call and their sizes match the ABI.
			let adjusted = unsafe {
				AdjustTokenPrivileges(
					token,
					0,
					&requested,
					size_of::<TOKEN_PRIVILEGES>() as u32,
					&mut previous,
					&mut previous_len,
				)
			};
			let error = unsafe { GetLastError() };
			if adjusted == 0 || error != 0 {
				unsafe { CloseHandle(token) };
				return None;
			}
			let _ = previous_len;
			Some(Self { token, previous, enabled: true, _lock: lock })
		}

		#[cfg(test)]
		pub(crate) fn for_test() -> Self {
			Self {
				token:    null_mut(),
				previous: unsafe { std::mem::zeroed() },
				enabled:  false,
				_lock:    lock_security_privilege(),
			}
		}
	}

	impl Drop for WindowsSecurityPrivilege {
		fn drop(&mut self) {
			if self.enabled {
				// SAFETY: token and previous are the process token and prior privilege
				// state captured by enable; restoring restores the pre-call state.
				unsafe {
					AdjustTokenPrivileges(
						self.token,
						0,
						&self.previous,
						size_of::<TOKEN_PRIVILEGES>() as u32,
						null_mut(),
						null_mut(),
					);
				}
			}
			if !self.token.is_null() {
				// SAFETY: token was opened by OpenProcessToken and is owned by this guard.
				unsafe { CloseHandle(self.token) };
			}
		}
	}

	fn io_error_from_code(code: &str) -> std::io::Error {
		let kind = match code {
			"not_found" => std::io::ErrorKind::NotFound,
			"access_denied" | "owner_mismatch" | "permission_denied" => {
				std::io::ErrorKind::PermissionDenied
			},
			"reparse_point" => std::io::ErrorKind::InvalidInput,
			_ => std::io::ErrorKind::Other,
		};
		std::io::Error::new(kind, code.to_owned())
	}

	/// Retained destination handle for a Windows astEdit replacement.
	pub(crate) struct WindowsReplaceTarget {
		held: HeldExact,
		name: OsString,
	}

	impl WindowsReplaceTarget {
		pub(crate) fn open(path: &Path, copy_full_sacl: bool) -> std::io::Result<Self> {
			let name = path
				.file_name()
				.ok_or_else(|| {
					std::io::Error::new(std::io::ErrorKind::InvalidInput, "target has no file name")
				})?
				.to_os_string();
			let desired = GENERIC_READ
				| GENERIC_WRITE
				| READ_CONTROL
				| FILE_READ_ATTRIBUTES
				| 0x0001_0000
				| if copy_full_sacl {
					ACCESS_SYSTEM_SECURITY
				} else {
					0
				};
			let held = open_exact_with_share(
				path,
				"file",
				desired,
				FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			)
			.map_err(|result| io_error_from_code(result.code.as_deref().unwrap_or("io_error")))?;
			let attributes = handle_attributes(held.target).map_err(std::io::Error::other)?;
			if attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
				return Err(std::io::Error::other("target is not a regular file"));
			}
			Ok(Self { held, name })
		}

		pub(crate) fn raw_handle(&self) -> HANDLE {
			self.held.target
		}

		pub(crate) fn is_multiply_linked(&self) -> std::io::Result<bool> {
			let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			// SAFETY: the retained target handle is live and information is writable.
			if unsafe { GetFileInformationByHandle(self.held.target, &mut information) } == 0 {
				return Err(std::io::Error::last_os_error());
			}
			Ok(information.nNumberOfLinks > 1)
		}

		pub(crate) fn encrypted(&self) -> std::io::Result<bool> {
			handle_is_encrypted(self.held.target)
		}

		pub(crate) fn preserved_basic_attributes(&self) -> std::io::Result<u32> {
			let attributes = handle_attributes(self.held.target).map_err(std::io::Error::other)?;
			Ok(preserved_basic_attributes(attributes))
		}

		pub(crate) fn copy_named_streams_to(
			&self,
			staged: &std::fs::File,
			staged_name: &std::ffi::OsStr,
		) -> std::io::Result<()> {
			use std::os::windows::io::{AsRawHandle, FromRawHandle};
			let parent = self
				.held
				.parent()
				.ok_or_else(|| std::io::Error::other("missing retained parent directory handle"))?;
			#[cfg(test)]
			before_named_stream_copy();
			let target_streams: Vec<(Vec<u16>, i64)> = list_handle_streams(self.held.target)?
				.into_iter()
				.filter(|(name, _)| !is_default_stream_name(name))
				.collect();
			for (stream_name, expected_size) in &target_streams {
				let mut source_name: Vec<u16> = self.name.encode_wide().collect();
				source_name.extend_from_slice(stream_name);
				let mut dest_name: Vec<u16> = staged_name.encode_wide().collect();
				dest_name.extend_from_slice(stream_name);
				let source = open_relative_with_disposition(
					parent,
					&OsString::from_wide(&source_name),
					GENERIC_READ,
					false,
					WINDOWS_SHARE_ALL,
					FILE_OPEN,
				)
				.map_err(ntstatus_to_io)?;
				// SAFETY: source is a freshly opened owned handle.
				let mut source = unsafe { std::fs::File::from_raw_handle(source) };
				match handles_same_object_checked(self.held.target, source.as_raw_handle().cast()) {
					Ok(true) => {},
					Ok(false) => {
						return Err(std::io::Error::other(
							"named stream source does not match the retained target",
						));
					},
					Err(code) => return Err(std::io::Error::other(code)),
				}
				let dest = open_relative_with_disposition(
					parent,
					&OsString::from_wide(&dest_name),
					GENERIC_WRITE,
					false,
					WINDOWS_SHARE_ALL,
					FILE_OVERWRITE_IF,
				)
				.map_err(ntstatus_to_io)?;
				// SAFETY: dest is a freshly opened owned handle.
				let mut dest = unsafe { std::fs::File::from_raw_handle(dest) };
				let copied = std::io::copy(&mut source, &mut dest)?;
				if copied != u64::try_from(*expected_size).unwrap_or(u64::MAX) {
					return Err(std::io::Error::other("named stream size changed while copying"));
				}
				dest.sync_all()?;
			}
			let staged_streams: Vec<(Vec<u16>, i64)> =
				list_handle_streams(staged.as_raw_handle().cast())?
					.into_iter()
					.filter(|(name, _)| !is_default_stream_name(name))
					.collect();
			if staged_streams.len() != target_streams.len()
				|| target_streams.iter().any(|(name, size)| {
					!staged_streams
						.iter()
						.any(|(staged_name, staged_size)| staged_name == name && staged_size == size)
				}) {
				return Err(std::io::Error::other("named streams were not retained"));
			}
			Ok(())
		}

		pub(crate) fn publish_staged(&self, staged: &std::fs::File) -> std::io::Result<()> {
			use std::os::windows::io::AsRawHandle;
			let parent = self
				.held
				.parent()
				.ok_or_else(|| std::io::Error::other("missing retained parent directory handle"))?;
			// Re-prove the destination name still names the retained object before
			// publication. A swap after this check is overwritten by the atomic replace,
			// as with ordinary user-file writes.
			let current = open_relative_with_share_status(
				parent,
				&self.name,
				FILE_READ_ATTRIBUTES,
				false,
				FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			)
			.map_err(|status| io_error_from_code(ntstatus_code(status)))?;
			let same = match handles_same_object_checked(self.held.target, current) {
				Ok(same) => same,
				Err(code) => {
					// SAFETY: current was returned by open_relative_with_share_status.
					unsafe { CloseHandle(current) };
					return Err(std::io::Error::other(code));
				},
			};
			// SAFETY: current is a freshly opened owned handle.
			unsafe { CloseHandle(current) };
			if !same {
				return Err(std::io::Error::other(
					"destination was replaced while staging; refusing to overwrite a different file",
				));
			}
			let target_wide: Vec<u16> = self.name.encode_wide().collect();
			// Publish in one replace-if-exists rename so the target pathname always
			// names either the old or the new file, even if the process terminates
			// during publication. The retained target handle is still open, and NTFS
			// refuses a basic replace over an open file with STATUS_ACCESS_DENIED.
			// POSIX semantics unlink the displaced name at once and free the object
			// when its last handle closes, so it needs no separate delete.
			rename_handle_with_class(
				staged.as_raw_handle(),
				parent,
				&target_wide,
				FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS,
				FILE_RENAME_INFORMATION_EX_CLASS,
			)
			.map_err(|status| io_error_from_code(ntstatus_code(status)))?;
			#[cfg(test)]
			after_windows_replace_rename();
			Ok(())
		}
	}

	fn absolute_components(path: &Path) -> Result<(PathBuf, Vec<OsString>), &'static str> {
		if is_network_path(path) {
			return Err("network_unsupported");
		}
		let mut components = path.components();
		let Some(Component::Prefix(prefix)) = components.next() else {
			return Err("identity_unavailable");
		};
		if !matches!(components.next(), Some(Component::RootDir)) {
			return Err("identity_unavailable");
		}
		let mut root = PathBuf::from(prefix.as_os_str());
		root.push("\\");
		let mut names = Vec::new();
		for component in components {
			match component {
				Component::Normal(name) => names.push(name.to_os_string()),
				// Relative, dot, and parent segments would make RootDirectory authority
				// ambiguous; callers must provide an already absolute managed path.
				_ => return Err("identity_unavailable"),
			}
		}
		if names.is_empty() {
			return Err("not_directory");
		}
		Ok((root, names))
	}

	fn open_relative_with_share(
		parent: HANDLE,
		name: &std::ffi::OsStr,
		desired_access: u32,
		directory: bool,
		share_access: u32,
	) -> Result<HANDLE, &'static str> {
		open_relative_with_share_status(parent, name, desired_access, directory, share_access)
			.map_err(ntstatus_code)
	}

	/// Status-returning variant of [`open_relative_with_share`] that keeps the
	/// raw NTSTATUS so each caller classifies the refusal for its own
	/// operation.
	fn open_relative_with_share_status(
		parent: HANDLE,
		name: &std::ffi::OsStr,
		desired_access: u32,
		directory: bool,
		share_access: u32,
	) -> Result<HANDLE, i32> {
		open_relative_with_disposition(
			parent,
			name,
			desired_access,
			directory,
			share_access,
			FILE_OPEN,
		)
	}

	fn open_relative_with_disposition(
		parent: HANDLE,
		name: &std::ffi::OsStr,
		desired_access: u32,
		directory: bool,
		share_access: u32,
		disposition: u32,
	) -> Result<HANDLE, i32> {
		let mut name: Vec<u16> = name.encode_wide().collect();
		if name.is_empty()
			|| name.iter().any(|unit| *unit == 0)
			|| name.len() > (u16::MAX as usize / 2)
		{
			// This never reaches NtCreateFile, so there is no real NTSTATUS to report;
			// STATUS_INVALID_PARAMETER is the synthetic status for this rejection, and
			// [`ntstatus_code`] maps it back to "io_error" for callers of the
			// string-returning wrapper.
			return Err(STATUS_INVALID_PARAMETER);
		}
		let mut object_name = UnicodeString {
			length:         (name.len() * size_of::<u16>()) as u16,
			maximum_length: (name.len() * size_of::<u16>()) as u16,
			buffer:         name.as_mut_ptr(),
		};
		let mut attributes = ObjectAttributes {
			length: size_of::<ObjectAttributes>() as u32,
			root_directory: parent,
			object_name: &mut object_name,
			// Exact child opens must honor the directory's case semantics. In a
			// case-sensitive directory, `Name` and `name` are distinct authorities.
			attributes: 0,
			security_descriptor: null_mut(),
			security_quality_of_service: null_mut(),
		};
		let mut status: IoStatusBlock = unsafe { std::mem::zeroed() };
		let mut handle = INVALID_HANDLE_VALUE;
		let options = FILE_OPEN_REPARSE_POINT
			| FILE_SYNCHRONOUS_IO_NONALERT
			| if directory {
				FILE_DIRECTORY_FILE
			} else {
				FILE_NON_DIRECTORY_FILE
			};
		let create_status = unsafe {
			NtCreateFile(
				&mut handle,
				desired_access | SYNCHRONIZE,
				&mut attributes,
				&mut status,
				null_mut(),
				FILE_ATTRIBUTE_NORMAL,
				share_access,
				disposition,
				options,
				null_mut(),
				0,
			)
		};
		if create_status < 0 {
			return Err(create_status);
		}
		Ok(handle)
	}

	fn open_relative(
		parent: HANDLE,
		name: &std::ffi::OsStr,
		desired_access: u32,
		directory: bool,
	) -> Result<HANDLE, &'static str> {
		open_relative_with_share(
			parent,
			name,
			desired_access,
			directory,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
		)
	}

	fn open_exact_with_share(
		path: &Path,
		kind: &str,
		desired_access: u32,
		final_share_access: u32,
	) -> Result<HeldExact, NativeOwnerOnlySecurityResult> {
		open_exact_mapped(path, kind, desired_access, final_share_access, ntstatus_code)
	}

	/// Exact open whose NTSTATUS failures (every component after the volume
	/// root) are reported through `status_code`.
	fn open_exact_mapped(
		path: &Path,
		kind: &str,
		desired_access: u32,
		final_share_access: u32,
		status_code: fn(i32) -> &'static str,
	) -> Result<HeldExact, NativeOwnerOnlySecurityResult> {
		if !matches!(kind, "directory" | "file") {
			return Err(NativeOwnerOnlySecurityResult::failure("io_error"));
		}
		let (root, names) =
			absolute_components(path).map_err(NativeOwnerOnlySecurityResult::failure)?;
		// Every directory retained as ObjectAttributes.RootDirectory needs traversal
		// authority for the next descriptor-relative NtCreateFile call.
		let root_handle = open_path(&root, true, FILE_READ_ATTRIBUTES | FILE_TRAVERSE)
			.map_err(NativeOwnerOnlySecurityResult::failure)?;
		let root_attributes = match handle_attributes(root_handle) {
			Ok(attributes) => attributes,
			Err(code) => {
				unsafe { CloseHandle(root_handle) };
				return Err(NativeOwnerOnlySecurityResult::failure(code));
			},
		};
		if root_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			unsafe { CloseHandle(root_handle) };
			return Err(NativeOwnerOnlySecurityResult::failure("reparse_point"));
		}
		let canonical_volume = match final_path(root_handle) {
			Ok(value) => value,
			Err(code) => {
				unsafe { CloseHandle(root_handle) };
				return Err(NativeOwnerOnlySecurityResult::failure(code));
			},
		};
		let mut ancestors = vec![root_handle];
		for (index, name) in names.iter().enumerate() {
			let final_component = index + 1 == names.len();
			let parent = *ancestors.last().expect("volume root retained");
			let opened = if final_component {
				open_relative_with_share_status(
					parent,
					name,
					desired_access | FILE_READ_ATTRIBUTES,
					kind == "directory",
					final_share_access,
				)
			} else {
				// This retained directory becomes RootDirectory for the next
				// descriptor-relative NtCreateFile, which requires traversal
				// authority as well as attribute inspection.
				open_relative_with_share_status(
					parent,
					name,
					FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
					true,
					FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
				)
			};
			let handle = match opened.map_err(status_code) {
				Ok(handle) => handle,
				Err(code) => {
					close_retained(&mut ancestors);
					return Err(NativeOwnerOnlySecurityResult::failure(code));
				},
			};
			let attributes = match handle_attributes(handle) {
				Ok(attributes) => attributes,
				Err(code) => {
					unsafe { CloseHandle(handle) };
					close_retained(&mut ancestors);
					return Err(NativeOwnerOnlySecurityResult::failure(code));
				},
			};
			if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
				unsafe { CloseHandle(handle) };
				close_retained(&mut ancestors);
				return Err(NativeOwnerOnlySecurityResult::failure("reparse_point"));
			}
			if final_component {
				let canonical_target = match final_path(handle) {
					Ok(value) => value,
					Err(code) => {
						unsafe { CloseHandle(handle) };
						close_retained(&mut ancestors);
						return Err(NativeOwnerOnlySecurityResult::failure(code));
					},
				};
				if !canonical_target.starts_with(&canonical_volume) {
					unsafe { CloseHandle(handle) };
					close_retained(&mut ancestors);
					return Err(NativeOwnerOnlySecurityResult::failure("identity_unavailable"));
				}
				return Ok(HeldExact { target: handle, ancestors });
			}
			ancestors.push(handle);
		}
		unreachable!("absolute_components rejects a volume root target")
	}

	fn open_exact(
		path: &Path,
		kind: &str,
		desired_access: u32,
	) -> Result<HeldExact, NativeOwnerOnlySecurityResult> {
		open_exact_with_share(
			path,
			kind,
			desired_access,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
		)
	}

	/// Exact open for the owner-only security APIs. A denied component open
	/// keeps their `owner_mismatch` contract (see
	/// [`owner_only_open_status_code`]); the Win32 volume-root open and every
	/// other failure are reported unchanged.
	fn open_owner_only_exact(
		path: &Path,
		kind: &str,
		desired_access: u32,
	) -> Result<HeldExact, NativeOwnerOnlySecurityResult> {
		open_exact_mapped(
			path,
			kind,
			desired_access,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			owner_only_open_status_code,
		)
	}

	fn open_directory_exact(path: &Path) -> Result<HeldExact, String> {
		open_directory_exact_with_access(path, FILE_READ_ATTRIBUTES | FILE_TRAVERSE)
	}

	fn open_directory_exact_with_access(
		path: &Path,
		desired_access: u32,
	) -> Result<HeldExact, String> {
		match open_exact(path, "directory", desired_access) {
			Ok(handle) => Ok(handle),
			Err(result)
				if result.code.as_deref() == Some("not_directory")
					&& path.is_absolute()
					&& path.components().all(|component| {
						matches!(component, Component::Prefix(_) | Component::RootDir)
					}) =>
			{
				// A volume root has no name to open relative to the retained volume handle.
				let target = open_path(path, true, desired_access | FILE_READ_ATTRIBUTES)
					.map_err(str::to_owned)?;
				let handle = HeldExact { target, ancestors: Vec::new() };
				let attributes = handle_attributes(handle.target).map_err(str::to_owned)?;
				if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
					return Err("reparse_point".to_owned());
				}
				if attributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
					return Err("not_directory".to_owned());
				}
				final_path(handle.target).map_err(str::to_owned)?;
				Ok(handle)
			},
			Err(result) => Err(result.code.unwrap_or_else(|| "io_error".to_owned())),
		}
	}

	/// Convert a Windows FILETIME (100-nanosecond ticks since 1601-01-01 UTC) to
	/// Unix-epoch nanoseconds. Bun's `BigIntStats.ctimeNs` and `mtimeNs` use
	/// this same Unix-epoch nanosecond representation on Windows.
	fn windows_filetime_to_unix_ns(filetime: i128) -> i128 {
		(filetime - 116_444_736_000_000_000i128) * 100
	}

	fn handle_identity_matches(
		information: &BY_HANDLE_FILE_INFORMATION,
		identity: &ExactFileIdentity,
	) -> bool {
		let ino =
			(u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
		let size = (u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow);
		let filetime = (u64::from(information.ftLastWriteTime.dwHighDateTime) << 32)
			| u64::from(information.ftLastWriteTime.dwLowDateTime);
		let mtime_ns = windows_filetime_to_unix_ns(i128::from(filetime));
		u64::from(information.dwVolumeSerialNumber) == identity.dev
			&& ino == identity.ino
			&& size == identity.size
			&& mtime_ns == i128::from(identity.mtime_ns)
	}

	/// Validate the mutable Windows metadata generation (ChangeTime) recorded in
	/// the destination snapshot. ACL, ownership, and attribute changes can leave
	/// size and LastWriteTime unchanged while advancing ChangeTime; a staged
	/// replacement must not publish a stale copied security descriptor over
	/// them.
	fn handle_change_time_ns(handle: HANDLE) -> Option<i128> {
		handle_basic_info(handle)
			.map(|basic| windows_filetime_to_unix_ns(i128::from(basic.ChangeTime)))
	}

	fn handle_metadata_change_time_matches(handle: HANDLE, identity: &ExactFileIdentity) -> bool {
		identity
			.ctime_ns
			.is_none_or(|ns| handle_change_time_ns(handle) == Some(i128::from(ns)))
	}

	fn handle_basic_info(handle: HANDLE) -> Option<FILE_BASIC_INFO> {
		let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
		// SAFETY: handle is live and basic is a writable FILE_BASIC_INFO output.
		if unsafe {
			GetFileInformationByHandleEx(
				handle,
				FileBasicInfo,
				(&raw mut basic).cast(),
				u32::try_from(size_of::<FILE_BASIC_INFO>()).expect("FILE_BASIC_INFO size fits u32"),
			)
		} == 0
		{
			return None;
		}
		Some(basic)
	}

	fn handles_same_object_checked(left: HANDLE, right: HANDLE) -> Result<bool, &'static str> {
		let mut left_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		let mut right_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(left, &mut left_information) } == 0
			|| unsafe { GetFileInformationByHandle(right, &mut right_information) } == 0
		{
			return Err(last_error_code());
		}
		Ok(left_information.dwVolumeSerialNumber == right_information.dwVolumeSerialNumber
			&& left_information.nFileIndexHigh == right_information.nFileIndexHigh
			&& left_information.nFileIndexLow == right_information.nFileIndexLow)
	}

	fn handles_same_object(left: HANDLE, right: HANDLE) -> bool {
		handles_same_object_checked(left, right).unwrap_or(false)
	}

	fn rename_handle_status(
		handle: HANDLE,
		parent_handle: HANDLE,
		name: &[u16],
		replace_if_exists: bool,
	) -> Result<(), i32> {
		rename_handle_with_class(
			handle,
			parent_handle,
			name,
			u32::from(replace_if_exists),
			FILE_RENAME_INFORMATION_CLASS,
		)
	}

	fn rename_handle_with_class(
		handle: HANDLE,
		parent_handle: HANDLE,
		name: &[u16],
		flags: u32,
		information_class: i32,
	) -> Result<(), i32> {
		let name_bytes = name
			.len()
			.checked_mul(size_of::<u16>())
			.ok_or(STATUS_INVALID_PARAMETER)?;
		let file_name_offset = std::mem::offset_of!(HandleRenameInformation, file_name);
		let allocation_size = file_name_offset
			.checked_add(name_bytes)
			.ok_or(STATUS_INVALID_PARAMETER)?
			.max(size_of::<HandleRenameInformation>());
		let allocation_size_u32 =
			u32::try_from(allocation_size).map_err(|_| STATUS_INVALID_PARAMETER)?;
		if file_name_offset % align_of::<u16>() != 0 {
			return Err(STATUS_INVALID_PARAMETER);
		}
		let words = allocation_size
			.checked_add(size_of::<usize>() - 1)
			.ok_or(STATUS_INVALID_PARAMETER)?
			/ size_of::<usize>();
		let mut storage = vec![0usize; words];
		let rename = storage.as_mut_ptr().cast::<HandleRenameInformation>();
		// SAFETY: `storage` is usize-aligned and spans the complete fixed ABI
		// structure plus the checked trailing UTF-16 name. The name pointer is
		// computed from the field offset rather than from the one-element flexible
		// array member, so the copy never creates an out-of-bounds array reference.
		unsafe {
			(*rename).flags = flags;
			(*rename).root_directory = parent_handle;
			(*rename).file_name_length =
				u32::try_from(name_bytes).map_err(|_| STATUS_INVALID_PARAMETER)?;
			let file_name = storage
				.as_mut_ptr()
				.cast::<u8>()
				.add(file_name_offset)
				.cast::<u16>();
			std::ptr::copy_nonoverlapping(name.as_ptr(), file_name, name.len());
		}
		// SAFETY: `handle` and `parent_handle` are retained handles, and `storage`
		// supplies the aligned FILE_RENAME_INFORMATION layout through the real
		// `file_name` field offset plus exactly the checked trailing UTF-16 byte
		// length. NtSetInformationFile accepts the retained parent handle as relative
		// rename authority, unlike the Win32 wrapper on all supported filesystems.
		let mut status: IoStatusBlock = unsafe { std::mem::zeroed() };
		let rename_status = unsafe {
			NtSetInformationFile(
				handle,
				&raw mut status,
				storage.as_mut_ptr().cast(),
				allocation_size_u32,
				information_class,
			)
		};
		if rename_status >= 0 {
			Ok(())
		} else {
			Err(rename_status)
		}
	}

	fn rename_handle(
		handle: HANDLE,
		parent_handle: HANDLE,
		name: &[u16],
		replace_if_exists: bool,
	) -> Result<(), &'static str> {
		rename_handle_status(handle, parent_handle, name, replace_if_exists).map_err(ntstatus_code)
	}

	fn rename_pre_retirement_with_transient_retry(
		handle: HANDLE,
		parent_handle: HANDLE,
		name: &[u16],
		replace_if_exists: bool,
	) -> Result<(), i32> {
		// This bounded wait is safe only while the live destination still exists.
		// Never use it for publication after retiring the predecessor: restore the
		// predecessor before any retry delay in that state.
		rename_with_transient_retry(|| {
			rename_handle_status(handle, parent_handle, name, replace_if_exists)
		})
	}

	fn publish_retained_source_once(
		handle: HANDLE,
		parent_handle: HANDLE,
		name: &[u16],
	) -> Result<(), i32> {
		#[cfg(test)]
		if let Some(status) = take_injected_exact_replace_retained_publish_status() {
			return Err(status);
		}
		rename_handle_status(handle, parent_handle, name, false)
	}

	fn retained_replace_rename_failure(status: i32) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure(ntstatus_code(status))
			.with_windows_error_code(native_windows_error_code(status))
	}

	fn detach_directory(
		handle: HANDLE,
		parent_handle: HANDLE,
		source_name: &std::ffi::OsStr,
		quarantine_name: &str,
		detached_path: String,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		let name_wide: Vec<u16> = quarantine_name.encode_utf16().collect();
		let original_name_wide: Vec<u16> = source_name.encode_wide().collect();
		let result = match rename_handle(handle, parent_handle, &name_wide, false) {
			Ok(()) => {
				let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
				let matches = unsafe { GetFileInformationByHandle(handle, &mut information) } != 0
					&& handle_identity_matches(&information, identity)
					&& (identity.directory
						|| (information.nNumberOfLinks == 1
							&& digest_handle(handle).ok().as_ref() == identity.sha256.as_ref()));
				if matches {
					NativeExactUnlinkResult::detached(detached_path)
				} else if rename_handle(handle, parent_handle, &original_name_wide, false).is_ok() {
					NativeExactUnlinkResult::failure("identity_mismatch")
				} else {
					NativeExactUnlinkResult::detached_failure("restore_failed", detached_path)
				}
			},
			Err("quarantine_collision") => NativeExactUnlinkResult::failure("quarantine_collision"),
			Err(code) => NativeExactUnlinkResult::failure(code),
		};
		result
	}

	fn digest_handle(handle: HANDLE) -> Result<[u8; 32], &'static str> {
		if unsafe { SetFilePointerEx(handle, 0, null_mut(), FILE_BEGIN) } == 0 {
			return Err(last_error_code());
		}
		let mut hasher = Sha256::new();
		let mut chunk = [0u8; 64 * 1024];
		loop {
			let mut read = 0u32;
			if unsafe {
				ReadFile(handle, chunk.as_mut_ptr().cast(), chunk.len() as u32, &mut read, null_mut())
			} == 0
			{
				return Err(last_error_code());
			}
			hasher.update(&chunk[..read as usize]);
			if read < chunk.len() as u32 {
				return Ok(hasher.finalize().into());
			}
		}
	}

	fn lexical_absolute_path(path: &Path) -> Result<PathBuf, &'static str> {
		let path = if path.is_absolute() {
			path.to_path_buf()
		} else {
			std::env::current_dir().map_err(|_| "io_error")?.join(path)
		};
		let mut normalized = PathBuf::new();
		for component in path.components() {
			match component {
				Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
				Component::RootDir => normalized.push("\\"),
				Component::CurDir => {},
				Component::ParentDir => {
					if !normalized.pop() {
						return Err("io_error");
					}
				},
				Component::Normal(name) => normalized.push(name),
			}
		}
		if normalized.is_absolute() {
			Ok(normalized)
		} else {
			Err("io_error")
		}
	}
	pub(super) fn exact_replace_path(
		source_path: &Path,
		destination_path: &Path,
		expected_source: &ExactFileIdentity,
		expected_destination: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		exact_replace_path_with_retry_limit(
			source_path,
			destination_path,
			expected_source,
			expected_destination,
			None,
		)
	}

	pub(super) fn exact_replace_path_with_retry_limit(
		source_path: &Path,
		destination_path: &Path,
		expected_source: &ExactFileIdentity,
		expected_destination: &ExactFileIdentity,
		transient_retry_limit: Option<u32>,
	) -> NativeExactUnlinkResult {
		if expected_source.directory
			|| expected_source.detach_only
			|| expected_destination.directory
			|| expected_destination.detach_only
		{
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		if expected_source.parent_dev.is_none()
			|| expected_source.parent_ino.is_none()
			|| expected_destination.parent_dev.is_none()
			|| expected_destination.parent_ino.is_none()
		{
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let source_path = match lexical_absolute_path(source_path) {
			Ok(path) => path,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		let destination_path = match lexical_absolute_path(destination_path) {
			Ok(path) => path,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		if source_path.parent() != destination_path.parent() {
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let source = match open_exact_with_share(
			&source_path,
			"file",
			FILE_READ_ATTRIBUTES | FILE_READ_DATA | 0x0001_0000,
			FILE_SHARE_READ,
		) {
			Ok(handle) => handle,
			Err(result) => {
				return NativeExactUnlinkResult::failure(result.code.as_deref().unwrap_or("io_error"));
			},
		};
		let mut source_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(source.target, &mut source_information) } == 0
			|| source_information.dwFileAttributes
				& (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
				!= 0 || !handle_identity_matches(&source_information, expected_source)
			|| digest_handle(source.target).ok().as_ref() != expected_source.sha256.as_ref()
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if source_information.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		let Some(parent_handle) = source.parent() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		if let Some((expected_parent_dev, expected_parent_ino)) =
			expected_source.parent_dev.zip(expected_source.parent_ino)
		{
			let mut parent_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			if unsafe { GetFileInformationByHandle(parent_handle, &mut parent_information) } == 0
				|| u64::from(parent_information.dwVolumeSerialNumber) != expected_parent_dev
				|| ((u64::from(parent_information.nFileIndexHigh) << 32)
					| u64::from(parent_information.nFileIndexLow))
					!= expected_parent_ino
			{
				return NativeExactUnlinkResult::failure("parent_mismatch");
			}
		}
		if expected_source.parent_dev != expected_destination.parent_dev
			|| expected_source.parent_ino != expected_destination.parent_ino
		{
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let Some(destination_name) = destination_path.file_name() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		// The destination is opened relative to the source's retained no-follow parent;
		// no destination pathname is reopened after this point. This open is the only
		// pre-mutation syscall that can transiently fail with STATUS_SHARING_VIOLATION
		// (a concurrent holder denying delete sharing, issue #4330): it happens before
		// any rename or unlink, so the bounded retry below can never publish twice. The
		// same open in a later phase would be post-mutation evidence and is
		// deliberately NOT retried — a failure there is surfaced with its retained
		// paths instead.
		let retry_limit = transient_retry_limit
			.unwrap_or(EXACT_REPLACE_RETRY_LIMIT - 1)
			.min(EXACT_REPLACE_RETRY_LIMIT - 1);
		let destination_handle = match open_with_transient_retry_limit(
			|| {
				if take_injected_exact_replace_destination_open_sharing_violation() {
					return Err(STATUS_SHARING_VIOLATION);
				}
				open_relative_with_share_status(
					parent_handle,
					destination_name,
					FILE_READ_ATTRIBUTES | 0x0001_0000 | FILE_WRITE_ATTRIBUTES | FILE_READ_DATA,
					false,
					FILE_SHARE_READ | FILE_SHARE_DELETE,
				)
			},
			retry_limit,
		) {
			Ok(handle) => handle,
			Err(status) => {
				return NativeExactUnlinkResult::failure(ntstatus_code(status))
					.with_windows_error_code(native_windows_error_code(status));
			},
		};
		let destination = HeldExact { target: destination_handle, ancestors: Vec::new() };

		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(destination.target, &mut information) } == 0 {
			return NativeExactUnlinkResult::failure(last_error_code());
		}
		if information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return NativeExactUnlinkResult::failure("reparse_point");
		}
		if information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
			|| !handle_identity_matches(&information, expected_destination)
			|| !handle_metadata_change_time_matches(destination.target, expected_destination)
			|| digest_handle(destination.target).ok().as_ref() != expected_destination.sha256.as_ref()
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if information.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		let mut revalidated: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(destination.target, &mut revalidated) } == 0
			|| !handle_identity_matches(&revalidated, expected_destination)
			|| !handle_metadata_change_time_matches(destination.target, expected_destination)
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if revalidated.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		match handles_same_object_checked(source.target, destination.target) {
			Ok(true) => return NativeExactUnlinkResult::failure("identity_mismatch"),
			Ok(false) => {},
			Err(code) => return NativeExactUnlinkResult::failure(code),
		}
		let mut source_revalidated: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(source.target, &mut source_revalidated) } == 0
			|| !handle_identity_matches(&source_revalidated, expected_source)
			|| digest_handle(source.target).ok().as_ref() != expected_source.sha256.as_ref()
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if source_revalidated.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		let retained_name_string =
			format!(".gjc-exact-replace-source-{:x}-{:x}", expected_source.dev, expected_source.ino);
		let retained_path = source_path.with_file_name(&retained_name_string);
		let retained_name: Vec<u16> = retained_name_string.encode_utf16().collect();
		if let Err(code) = rename_handle(source.target, parent_handle, &retained_name, false) {
			return NativeExactUnlinkResult::failure(code);
		}
		let retained_path_string = retained_path.to_string_lossy().into_owned();
		let mut retained_source: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(source.target, &mut retained_source) } == 0
			|| !handle_identity_matches(&retained_source, expected_source)
			|| digest_handle(source.target).ok().as_ref() != expected_source.sha256.as_ref()
		{
			return NativeExactUnlinkResult::detached_failure(
				"identity_mismatch",
				retained_path_string,
			);
		}
		if retained_source.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::detached_failure(
				"hard_link_unsupported",
				retained_path_string,
			);
		}
		let mut destination_revalidated: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(destination.target, &mut destination_revalidated) }
			== 0 || !handle_identity_matches(&destination_revalidated, expected_destination)
			|| !handle_metadata_change_time_matches(destination.target, expected_destination)
			|| digest_handle(destination.target).ok().as_ref() != expected_destination.sha256.as_ref()
		{
			return NativeExactUnlinkResult::detached_failure(
				"identity_mismatch",
				retained_path_string,
			);
		}
		if destination_revalidated.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::detached_failure(
				"hard_link_unsupported",
				retained_path_string,
			);
		}
		let destination_name: Vec<u16> = destination_name.encode_wide().collect();
		let predecessor_name_string = format!(
			".gjc-exact-replace-destination-{:x}-{:x}",
			expected_destination.dev, expected_destination.ino
		);
		let predecessor_path = destination_path.with_file_name(&predecessor_name_string);
		let predecessor_name: Vec<u16> = predecessor_name_string.encode_utf16().collect();
		if let Err(code) = rename_handle(destination.target, parent_handle, &predecessor_name, false)
		{
			return NativeExactUnlinkResult::detached_failure(code, retained_path_string);
		}
		let predecessor_path_string = predecessor_path.to_string_lossy().into_owned();
		match rename_handle(source.target, parent_handle, &destination_name, false) {
			Ok(()) => match delete_handle(destination.target) {
				Ok(()) => {
					let mut result = NativeExactUnlinkResult::success();
					result.identity = published_identity(&destination_path, source.target);
					result
				},
				Err(code) => NativeExactUnlinkResult::detached_failure_with_successor_and_placeholder(
					code,
					predecessor_path_string.clone(),
					destination_path.to_string_lossy().into_owned(),
					predecessor_path_string,
				),
			},
			Err(code) => {
				let restored_destination =
					rename_handle(destination.target, parent_handle, &destination_name, false).is_ok();
				if restored_destination {
					NativeExactUnlinkResult::detached_failure(code, retained_path_string)
				} else {
					NativeExactUnlinkResult::detached_failure_with_successor_and_placeholder(
						code,
						retained_path_string,
						destination_path.to_string_lossy().into_owned(),
						predecessor_path_string,
					)
				}
			},
		}
	}

	fn resolve_sid_to_principal(ace_sid: &[u8]) -> String {
		if valid_sid(ace_sid).is_none() {
			return String::new();
		}
		let sid = ace_sid.as_ptr().cast_mut().cast();
		let mut name_length = 0;
		let mut domain_length = 0;
		let mut sid_use = 0;
		// SAFETY: sid is validated and live; null buffers request the required sizes.
		unsafe {
			LookupAccountSidW(
				null(),
				sid,
				null_mut(),
				&mut name_length,
				null_mut(),
				&mut domain_length,
				&mut sid_use,
			);
		}
		if name_length > 0 {
			let mut name = vec![0u16; name_length as usize];
			let mut domain = vec![0u16; domain_length as usize];
			// SAFETY: both writable buffers have the capacities supplied to the API.
			if unsafe {
				LookupAccountSidW(
					null(),
					sid,
					name.as_mut_ptr(),
					&mut name_length,
					domain.as_mut_ptr(),
					&mut domain_length,
					&mut sid_use,
				)
			} != 0
			{
				let name = String::from_utf16_lossy(&name[..name_length as usize]);
				let domain = String::from_utf16_lossy(&domain[..domain_length as usize]);
				return if domain.is_empty() {
					name
				} else {
					format!("{domain}\\{name}")
				};
			}
		}
		let mut string_sid = null_mut();
		// SAFETY: sid is validated and string_sid is writable output storage.
		if unsafe { ConvertSidToStringSidW(sid, &mut string_sid) } == 0 {
			return String::new();
		}
		// SAFETY: successful conversion returns a NUL-terminated LocalAlloc string,
		// owned here until it is released after copying into the Rust String.
		unsafe {
			let mut length = 0;
			while *string_sid.add(length) != 0 {
				length += 1;
			}
			let principal = String::from_utf16_lossy(std::slice::from_raw_parts(string_sid, length));
			LocalFree(string_sid.cast());
			principal
		}
	}

	fn ace_header_has_inherited_flag(header: ACE_HEADER) -> bool {
		u32::from(header.AceFlags) & INHERITED_ACE != 0
	}

	/// Owner/no-shared-write ACL check for an executable-file candidate.
	/// Unlike the owner-only DACL this module applies to config files (a single
	/// protected ACE granting the owner exactly
	/// `FILE_ALL_ACCESS`/`GENERIC_ALL`), an executable regularly ships a
	/// broader, world-readable/executable DACL, so this only refuses: an owner
	/// mismatch, or any ACCESS_ALLOWED ACE that grants a write-capable right to
	/// a principal other than the verified owner. Read/execute-only ACEs for
	/// other principals are accepted.
	fn verify_executable_ownership_no_shared_write(
		handle: HANDLE,
		side: Option<&str>,
	) -> Result<(), NativeExactUnlinkResult> {
		let sid = match current_user_sid() {
			Ok(sid) => sid,
			Err(()) => return Err(NativeExactUnlinkResult::failure("acl_unavailable")),
		};
		let mut owner = null_mut();
		let mut dacl = null_mut();
		let mut descriptor = null_mut();
		// SAFETY: the retained handle is valid and all output pointers are writable
		// until the returned LocalAlloc descriptor is released below.
		let status = unsafe {
			GetSecurityInfo(
				handle,
				SE_FILE_OBJECT,
				SECURITY_OWNER_DACL,
				&mut owner,
				null_mut(),
				&mut dacl,
				null_mut(),
				&mut descriptor,
			)
		};
		if status != 0 || descriptor.is_null() {
			if !descriptor.is_null() {
				// SAFETY: a non-null descriptor returned by GetSecurityInfo remains owned
				// by this function on the error path.
				unsafe { LocalFree(descriptor) };
			}
			return Err(NativeExactUnlinkResult::failure("acl_unavailable"));
		}
		let mut acl_failure = None;
		let result = (|| {
			if owner.is_null() {
				return Err("acl_unavailable");
			}
			// An elevated token's default owner is BUILTIN\Administrators, so an
			// elevated install and every candidate it downloads are Administrators-owned
			// (#6916); accept the same trusted owners as managed roots (#6420).
			let owner_trusted = super::is_trusted_windows_owner_sid(
				|trusted_sid| {
					// SAFETY: `owner` is inside the live descriptor; `trusted_sid` is the
					// validated current-user SID or the fixed Administrators SID.
					unsafe { EqualSid(owner, trusted_sid.as_ptr().cast_mut().cast()) != 0 }
				},
				&sid,
			);
			if !owner_trusted {
				return Err("owner_mismatch");
			}
			if dacl.is_null() {
				return Err("acl_present");
			}
			// SAFETY: zero is a valid output initialization for ACL_SIZE_INFORMATION.
			let mut acl_info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
			// SAFETY: GetSecurityInfo returned dacl within its still-live descriptor and
			// acl_info is an aligned writable output.
			if unsafe {
				GetAclInformation(
					dacl,
					(&raw mut acl_info).cast(),
					u32::try_from(size_of::<ACL_SIZE_INFORMATION>()).expect("ACL info size fits u32"),
					AclSizeInformation,
				)
			} == 0
			{
				return Err("acl_unavailable");
			}
			let acl_start = dacl as usize;
			let acl_bytes = acl_info.AclBytesInUse as usize;
			let Some(acl_end) = acl_start.checked_add(acl_bytes) else {
				return Err("acl_malformed");
			};
			if acl_bytes < size_of::<ACL>()
				|| !acl_entries_are_structurally_valid(dacl, acl_info.AceCount, acl_start, acl_end)
			{
				return Err("acl_malformed");
			}
			for index in 0..acl_info.AceCount {
				let mut ace: *mut c_void = null_mut();
				// SAFETY: structural validation above proved every ACE up to AceCount is
				// present and bounded; ace is a writable output pointer.
				if unsafe { GetAce(dacl, index, &mut ace) } == 0 || ace.is_null() {
					return Err("acl_malformed");
				}
				// SAFETY: the fixed ACE header range was bounded by structural validation.
				let header = unsafe { std::ptr::read_unaligned(ace.cast::<ACE_HEADER>()) };
				if header.AceType != 0 {
					return Err("acl_present");
				}
				let ace_size = usize::from(header.AceSize);
				let sid_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
				let mask_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, Mask);
				let Some(mask_end) = mask_offset.checked_add(size_of::<u32>()) else {
					return Err("acl_malformed");
				};
				if mask_end > ace_size || sid_offset > ace_size {
					return Err("acl_malformed");
				}
				// SAFETY: structural validation proved the mask range lies inside the
				// live ACE.
				let mask =
					unsafe { std::ptr::read_unaligned(ace.cast::<u8>().add(mask_offset).cast::<u32>()) };
				// SAFETY: structural validation proved the SID range lies inside the
				// live ACE.
				let ace_sid = unsafe {
					std::slice::from_raw_parts(ace.cast::<u8>().add(sid_offset), ace_size - sid_offset)
				};
				if valid_sid(ace_sid).is_none() {
					return Err("acl_malformed");
				}
				let safe = super::executable_ace_is_safe(
					mask,
					|trusted_sid| {
						// SAFETY: both pointers identify complete validated SIDs that remain
						// live through comparison.
						unsafe {
							EqualSid(
								ace_sid.as_ptr().cast_mut().cast(),
								trusted_sid.as_ptr().cast_mut().cast(),
							) != 0
						}
					},
					&sid,
				);
				if !safe {
					acl_failure =
						Some((resolve_sid_to_principal(ace_sid), ace_header_has_inherited_flag(header)));
					return Err("acl_present");
				}
			}
			Ok(())
		})();
		// SAFETY: GetSecurityInfo allocated descriptor with LocalAlloc and it is
		// released exactly once after all reads have completed.
		unsafe { LocalFree(descriptor) };
		result.map_err(|code| {
			let mut failure = NativeExactUnlinkResult::failure(code);
			match acl_failure {
				Some((principal, inherited)) if !principal.is_empty() => {
					failure = failure
						.with_acl_failure_principal(principal)
						.with_acl_failure_inherited(inherited);
					if let Some(s) = side {
						failure = failure.with_acl_failure_side(s.to_owned());
					}
					failure
				},
				_ => failure,
			}
		})
	}

	/// D4-safe in-place replacement mirroring [`exact_replace_path`]'s validated
	/// preflight checks, but never deleting the retired predecessor. Windows has
	/// no atomic two-name exchange primitive, so the sequence is: rename the
	/// live, fully-validated destination handle (already opened with
	/// `FILE_SHARE_READ | FILE_SHARE_DELETE` at most, denying external
	/// delete/write) directly to the caller-preauthorized `backup_name` -- never
	/// through an unrecorded process-ID-derived private name -- and only then
	/// rename the validated source onto the destination name. If the publish
	/// rename fails, the predecessor is restored to `destination_name` with an
	/// exact no-replace rename whenever that name is still vacant; if it is not
	/// (an external successor claimed it), the predecessor remains durably
	/// recoverable at exactly its caller-recorded `backup_name`.
	/// `STATUS_SHARING_VIOLATION` on the destination open and transient
	/// `STATUS_ACCESS_DENIED`/`STATUS_SHARING_VIOLATION` failures retiring the
	/// predecessor are retried only while the live destination still exists. The
	/// source publication is attempted once after retirement; a failure restores
	/// the predecessor immediately before returning, so the public path is never
	/// vacant during a retry delay. Pre-mutation results retain the native
	/// status; failures after retirement preserve the recovery paths.
	pub(super) fn exact_replace_retained(
		source_path: &Path,
		destination_path: &Path,
		backup_name: &str,
		expected_source: &ExactFileIdentity,
		expected_destination: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		if expected_source.directory
			|| expected_source.detach_only
			|| expected_source.allow_hard_link
			|| expected_destination.directory
			|| expected_destination.detach_only
			|| expected_destination.allow_hard_link
		{
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		if expected_source.parent_dev.is_none()
			|| expected_source.parent_ino.is_none()
			|| expected_destination.parent_dev.is_none()
			|| expected_destination.parent_ino.is_none()
		{
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let source_path = match lexical_absolute_path(source_path) {
			Ok(path) => path,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		let destination_path = match lexical_absolute_path(destination_path) {
			Ok(path) => path,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		if source_path == destination_path {
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		if source_path.parent() != destination_path.parent() {
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		match std::fs::symlink_metadata(destination_path.with_file_name(backup_name)) {
			Ok(_) => return NativeExactUnlinkResult::failure("quarantine_collision"),
			Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
			Err(_) => return NativeExactUnlinkResult::failure("io_error"),
		}
		let source = match open_exact_with_share(
			&source_path,
			"file",
			FILE_READ_ATTRIBUTES | FILE_READ_DATA | READ_CONTROL | 0x0001_0000,
			FILE_SHARE_READ,
		) {
			Ok(handle) => handle,
			Err(result) => {
				return NativeExactUnlinkResult::failure(result.code.as_deref().unwrap_or("io_error"));
			},
		};
		let mut source_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(source.target, &mut source_information) } == 0
			|| source_information.dwFileAttributes
				& (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
				!= 0 || !handle_identity_matches(&source_information, expected_source)
			|| digest_handle(source.target).ok().as_ref() != expected_source.sha256.as_ref()
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if source_information.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		if let Err(failure) =
			verify_executable_ownership_no_shared_write(source.target, Some("source"))
		{
			return failure;
		}
		let Some(parent_handle) = source.parent() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		if let Some((expected_parent_dev, expected_parent_ino)) =
			expected_source.parent_dev.zip(expected_source.parent_ino)
		{
			let mut parent_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			if unsafe { GetFileInformationByHandle(parent_handle, &mut parent_information) } == 0
				|| u64::from(parent_information.dwVolumeSerialNumber) != expected_parent_dev
				|| ((u64::from(parent_information.nFileIndexHigh) << 32)
					| u64::from(parent_information.nFileIndexLow))
					!= expected_parent_ino
			{
				return NativeExactUnlinkResult::failure("parent_mismatch");
			}
		}
		if expected_source.parent_dev != expected_destination.parent_dev
			|| expected_source.parent_ino != expected_destination.parent_ino
		{
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let Some(destination_name) = destination_path.file_name() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		// Pre-mutation, retryable-sharing-violation destination open -- identical
		// boundary to exact_replace_path. Any access-denied status is still
		// classified as a publication failure, not an ownership mismatch.
		let destination_handle = match open_with_transient_retry(|| {
			if take_injected_exact_replace_destination_open_sharing_violation() {
				return Err(STATUS_SHARING_VIOLATION);
			}
			open_relative_with_share_status(
				parent_handle,
				destination_name,
				FILE_READ_ATTRIBUTES
					| 0x0001_0000
					| FILE_WRITE_ATTRIBUTES
					| FILE_READ_DATA
					| READ_CONTROL,
				false,
				FILE_SHARE_READ | FILE_SHARE_DELETE,
			)
		}) {
			Ok(handle) => handle,
			Err(status) => {
				return NativeExactUnlinkResult::failure(ntstatus_code(status))
					.with_windows_error_code(native_windows_error_code(status));
			},
		};
		let destination = HeldExact { target: destination_handle, ancestors: Vec::new() };
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(destination.target, &mut information) } == 0 {
			return NativeExactUnlinkResult::failure(last_error_code());
		}
		if information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return NativeExactUnlinkResult::failure("reparse_point");
		}
		if information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
			|| !handle_identity_matches(&information, expected_destination)
			|| !handle_metadata_change_time_matches(destination.target, expected_destination)
			|| digest_handle(destination.target).ok().as_ref() != expected_destination.sha256.as_ref()
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if information.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		if let Err(failure) =
			verify_executable_ownership_no_shared_write(destination.target, Some("destination"))
		{
			return failure;
		}
		match handles_same_object_checked(source.target, destination.target) {
			Ok(true) => return NativeExactUnlinkResult::failure("identity_mismatch"),
			Ok(false) => {},
			Err(code) => return NativeExactUnlinkResult::failure(code),
		}
		let mut source_revalidated: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(source.target, &mut source_revalidated) } == 0
			|| !handle_identity_matches(&source_revalidated, expected_source)
			|| digest_handle(source.target).ok().as_ref() != expected_source.sha256.as_ref()
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if source_revalidated.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		let backup_path = destination_path.with_file_name(backup_name);
		let backup_path_string = backup_path.to_string_lossy().into_owned();
		let backup_name_wide: Vec<u16> = backup_name.encode_utf16().collect();
		let destination_name_wide: Vec<u16> = destination_name.encode_wide().collect();
		let mut destination_pre_retirement: BY_HANDLE_FILE_INFORMATION =
			unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(destination.target, &mut destination_pre_retirement) }
			== 0 || !handle_identity_matches(&destination_pre_retirement, expected_destination)
			|| !handle_metadata_change_time_matches(destination.target, expected_destination)
			|| digest_handle(destination.target).ok().as_ref() != expected_destination.sha256.as_ref()
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if destination_pre_retirement.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		// Retire the predecessor directly into the caller-preauthorized backup_name
		// slot -- this handle already denies external delete/write (opened above
		// with FILE_SHARE_READ | FILE_SHARE_DELETE at most), so no unrecorded
		// source/predecessor staging name is ever created. This is the only
		// namespace mutation before the source is published: a crash before it
		// commits leaves both objects exactly as already validated above, and a
		// crash after it commits leaves the predecessor durably at the exact
		// caller-recorded `backup_name` with `destination_name` vacant -- both
		// states are fully described by evidence the caller already holds.
		if let Err(status) = rename_pre_retirement_with_transient_retry(
			destination.target,
			parent_handle,
			&backup_name_wide,
			false,
		) {
			return retained_replace_rename_failure(status);
		}
		let mut retired_destination: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(destination.target, &mut retired_destination) } == 0
			|| !handle_identity_matches(&retired_destination, expected_destination)
			|| digest_handle(destination.target).ok().as_ref() != expected_destination.sha256.as_ref()
		{
			return NativeExactUnlinkResult::detached_failure("identity_mismatch", backup_path_string);
		}
		if retired_destination.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::detached_failure(
				"hard_link_unsupported",
				backup_path_string,
			);
		}
		let mut source_revalidated_again: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		let source_readable =
			unsafe { GetFileInformationByHandle(source.target, &mut source_revalidated_again) } != 0;
		let source_still_valid = source_readable
			&& handle_identity_matches(&source_revalidated_again, expected_source)
			&& digest_handle(source.target).ok().as_ref() == expected_source.sha256.as_ref()
			&& source_revalidated_again.nNumberOfLinks == 1;
		if !source_still_valid {
			// The publish never began: restore the predecessor to its original name
			// with an exact no-replace rename -- never a scrub or delete -- whenever
			// that name is still vacant.
			let code = if source_readable && source_revalidated_again.nNumberOfLinks != 1 {
				"hard_link_unsupported"
			} else {
				"identity_mismatch"
			};
			return if rename_handle(destination.target, parent_handle, &destination_name_wide, false)
				.is_ok()
			{
				NativeExactUnlinkResult::failure(code)
			} else {
				NativeExactUnlinkResult::detached_failure(code, backup_path_string)
			};
		}
		match publish_retained_source_once(source.target, parent_handle, &destination_name_wide) {
			Ok(()) => NativeExactUnlinkResult::detached(backup_path_string),
			Err(status) => {
				let code = ntstatus_code(status);
				// The source publish is attempted once after retirement: waiting here
				// would leave the public name vacant. Restore the predecessor
				// immediately with an exact no-replace rename, never overwriting a
				// name that is no longer vacant.
				let restored_destination =
					rename_handle(destination.target, parent_handle, &destination_name_wide, false)
						.is_ok();
				if restored_destination {
					NativeExactUnlinkResult::failure(code)
				} else {
					// The original name is no longer vacant (an external successor claimed
					// it) while the predecessor remains durably recoverable at its exact
					// caller-recorded backup_name.
					NativeExactUnlinkResult {
						ok: false,
						code: Some(code.to_owned()),
						identity: None,
						payload_durable: None,
						detached_path: Some(backup_path_string),
						retained_successor_path: None,
						retained_placeholder_path: None,
						retained_unknown_path: Some(destination_path.to_string_lossy().into_owned()),
						windows_error_code: None,
						acl_failure_principal: None,
						acl_failure_inherited: None,
						acl_failure_side: None,
					}
				}
			},
		}
	}

	#[cfg(test)]
	mod exact_replace_retained_retry_tests {
		use std::{
			fs,
			os::windows::io::AsRawHandle,
			path::{Path, PathBuf},
			sync::atomic::{AtomicU64, Ordering},
		};

		use super::{
			super::{ExactFileIdentity, STATUS_ACCESS_DENIED, apply_owner_only_path_security, sha256},
			BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle, HANDLE, exact_replace_retained,
			inject_exact_replace_retained_publish_status, open_directory_exact,
			windows_filetime_to_unix_ns,
		};

		static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

		struct TempDir(PathBuf);

		impl TempDir {
			fn new() -> Self {
				let path = std::env::temp_dir().join(format!(
					"gjc-exact-replace-retained-{}-{}",
					std::process::id(),
					NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
				));
				fs::create_dir(&path).expect("create retained replace temp directory");
				Self(path)
			}
		}

		impl Drop for TempDir {
			fn drop(&mut self) {
				let _ = fs::remove_dir_all(&self.0);
			}
		}

		fn file_information(handle: HANDLE) -> BY_HANDLE_FILE_INFORMATION {
			let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			assert_ne!(
				unsafe { GetFileInformationByHandle(handle, &mut information) },
				0,
				"read file identity",
			);
			information
		}

		fn identity(path: &Path, parent: &Path, bytes: &[u8]) -> ExactFileIdentity {
			let file = fs::File::open(path).expect("open retained replace file");
			let information = file_information(file.as_raw_handle() as HANDLE);
			let parent = open_directory_exact(parent).expect("open retained replace parent");
			let parent_information = file_information(parent.target);
			let filetime = (u64::from(information.ftLastWriteTime.dwHighDateTime) << 32)
				| u64::from(information.ftLastWriteTime.dwLowDateTime);
			let mtime_ns = windows_filetime_to_unix_ns(i128::from(filetime));
			ExactFileIdentity {
				dev:               u64::from(information.dwVolumeSerialNumber),
				ino:               (u64::from(information.nFileIndexHigh) << 32)
					| u64::from(information.nFileIndexLow),
				nlink:             Some(u64::from(information.nNumberOfLinks)),
				parent_dev:        Some(u64::from(parent_information.dwVolumeSerialNumber)),
				parent_ino:        Some(
					(u64::from(parent_information.nFileIndexHigh) << 32)
						| u64::from(parent_information.nFileIndexLow),
				),
				size:              (u64::from(information.nFileSizeHigh) << 32)
					| u64::from(information.nFileSizeLow),
				mtime_ns:          i64::try_from(mtime_ns).expect("mtime fits i64"),
				ctime_ns:          None,
				directory:         false,
				detach_only:       false,
				quarantine_name:   None,
				sha256:            Some(sha256(bytes)),
				allow_hard_link:   false,
				require_hard_link: false,
			}
		}

		struct ResetPublishFailureInjection;

		impl Drop for ResetPublishFailureInjection {
			fn drop(&mut self) {
				inject_exact_replace_retained_publish_status(None);
			}
		}

		#[test]
		fn denied_source_publish_restores_live_predecessor_without_retrying_vacancy() {
			let temporary = TempDir::new();
			let source = temporary.0.join("staging.exe");
			let destination = temporary.0.join("gjc.exe");
			let backup_name = "gjc.exe.backup";
			let backup = temporary.0.join(backup_name);
			fs::write(&source, b"new binary").expect("write staged executable");
			fs::write(&destination, b"old binary").expect("write installed executable");
			for path in [&source, &destination] {
				let secured = apply_owner_only_path_security(
					path.to_string_lossy().into_owned(),
					"file".to_owned(),
				);
				assert!(secured.ok, "owner-only security failed: {:?}", secured.code);
			}
			let source_identity = identity(&source, &temporary.0, b"new binary");
			let destination_identity = identity(&destination, &temporary.0, b"old binary");
			let _reset_injection = ResetPublishFailureInjection;
			inject_exact_replace_retained_publish_status(Some(STATUS_ACCESS_DENIED));

			let result = exact_replace_retained(
				&source,
				&destination,
				backup_name,
				&source_identity,
				&destination_identity,
			);

			assert!(!result.ok);
			assert_eq!(result.code.as_deref(), Some("access_denied"));
			assert_eq!(result.detached_path, None);
			assert_eq!(fs::read(&destination).expect("read restored executable"), b"old binary");
			assert_eq!(fs::read(&source).expect("read retained staged executable"), b"new binary");
			assert!(!backup.exists(), "the predecessor must be restored before returning");
		}
	}

	/// Windows implements no-replace renames natively, so the POSIX hard-link
	/// stand-in is never requested here and is reported as unavailable rather
	/// than emulated.
	pub(super) fn link_path_no_replace(_: &Path, _: &Path) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("atomic_unavailable")
	}

	pub(super) fn rename_directory_path_no_replace(_: &Path, _: &Path) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("atomic_unavailable")
	}

	pub(super) fn flush_directory_entry_path(path: &Path) -> NativeExactUnlinkResult {
		let handle =
			match open_directory_exact_with_access(path, GENERIC_READ | GENERIC_WRITE | FILE_TRAVERSE)
			{
				Ok(handle) => handle,
				Err(code) => return NativeExactUnlinkResult::failure(&code),
			};
		let flushed = unsafe { FlushFileBuffers(handle.target) } != 0;
		if flushed {
			NativeExactUnlinkResult::success()
		} else {
			NativeExactUnlinkResult::failure(last_error_code())
		}
	}

	pub(super) fn rename_path_no_replace(
		source_path: &Path,
		destination_path: &Path,
		identity: Option<&mut Option<super::RecoveryFsIdentity>>,
		expected_source: Option<&ExactFileIdentity>,
	) -> NativeExactUnlinkResult {
		let source_path = match lexical_absolute_path(source_path) {
			Ok(path) => path,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		let destination_path = match lexical_absolute_path(destination_path) {
			Ok(path) => path,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		let source_kind = match std::fs::symlink_metadata(&source_path) {
			Ok(metadata) if metadata.file_type().is_dir() => "directory",
			Ok(_) => "file",
			Err(error)
				if error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32)
					|| error.raw_os_error() == Some(ERROR_PATH_NOT_FOUND as i32) =>
			{
				return NativeExactUnlinkResult::failure("not_found");
			},
			Err(_) => return NativeExactUnlinkResult::failure("io_error"),
		};
		let access = FILE_READ_ATTRIBUTES | 0x0001_0000;
		let opened = if expected_source.is_some() {
			if source_kind != "file" {
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
			// Deny writes and renames while hashing and renaming by handle.
			open_exact_with_share(&source_path, "file", access | FILE_READ_DATA, FILE_SHARE_READ)
		} else {
			open_exact(&source_path, source_kind, access)
		};
		let source = match opened {
			Ok(handle) => handle,
			Err(result) => {
				return NativeExactUnlinkResult::failure(result.code.as_deref().unwrap_or("io_error"));
			},
		};
		let Some(destination_parent_path) = destination_path.parent() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let Some(destination_name) = destination_path.file_name() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let destination_parent = match open_directory_exact(destination_parent_path) {
			Ok(handle) => handle,
			Err(code) => {
				return NativeExactUnlinkResult::failure(&code);
			},
		};
		let destination_name: Vec<u16> = destination_name.encode_wide().collect();
		if let Some(expected) = expected_source {
			// SAFETY: the retained handles outlive both queries and info is writable.
			let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			if let Some((dev, ino)) = expected.parent_dev.zip(expected.parent_ino) {
				let Some(parent) = source.parent() else {
					return NativeExactUnlinkResult::failure("identity_mismatch");
				};
				// SAFETY: parent is retained by source.
				if unsafe { GetFileInformationByHandle(parent, &mut info) } == 0
					|| u64::from(info.dwVolumeSerialNumber) != dev
					|| ((u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow)) != ino
				{
					return NativeExactUnlinkResult::failure("identity_mismatch");
				}
			}
			// SAFETY: the exclusive source handle is live and info is writable.
			if unsafe { GetFileInformationByHandle(source.target, &mut info) } == 0
				|| info.nNumberOfLinks != 1
				|| !handle_identity_matches(&info, expected)
				|| digest_handle(source.target).ok() != expected.sha256
				|| !handle_metadata_change_time_matches(source.target, expected)
			{
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
		}
		match rename_handle(source.target, destination_parent.target, &destination_name, false) {
			Ok(()) => {
				if let Some(output) = identity {
					*output = published_identity(&destination_path, source.target);
				}
				NativeExactUnlinkResult::success()
			},
			Err(code) => NativeExactUnlinkResult::failure(code),
		}
	}

	fn published_identity(path: &Path, source: HANDLE) -> Option<super::RecoveryFsIdentity> {
		let destination = open_exact(path, "file", FILE_READ_ATTRIBUTES).ok()?;
		if !handles_same_object(source, destination.target) {
			return None;
		}
		// SAFETY: zero initializes the writable output for the live destination handle.
		let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		// SAFETY: destination remains open and info is writable throughout the call.
		if unsafe { GetFileInformationByHandle(destination.target, &mut info) } == 0
			|| info.nNumberOfLinks != 1
		{
			return None;
		}
		let basic = handle_basic_info(destination.target)?;
		let ino = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
		let size = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
		let unix_ns = |time: i64| windows_filetime_to_unix_ns(i128::from(time));
		Some(super::RecoveryFsIdentity {
			dev:      info.dwVolumeSerialNumber.to_string(),
			ino:      ino.to_string(),
			nlink:    info.nNumberOfLinks.to_string(),
			size:     size.to_string(),
			mtime_ns: unix_ns(basic.LastWriteTime).to_string(),
			ctime_ns: unix_ns(basic.ChangeTime).to_string(),
			sha256:   None,
		})
	}

	fn retained_windows_info(handle: HANDLE) -> Result<BY_HANDLE_FILE_INFORMATION, &'static str> {
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
			return Err(last_error_code());
		}
		Ok(information)
	}

	fn retained_windows_size(information: &BY_HANDLE_FILE_INFORMATION) -> u64 {
		(u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow)
	}

	fn windows_path_names_named_stream(path: &Path) -> bool {
		path.components().any(|component| match component {
			Component::Normal(name) => name.to_string_lossy().contains(':'),
			_ => false,
		})
	}

	pub(super) fn windows_payload_absent(path: &Path, dev: u64, ino: u64, directory: bool) -> bool {
		if windows_path_names_named_stream(path) {
			return false;
		}
		let kind = if directory { "directory" } else { "file" };
		let Ok(handle) = open_exact(path, kind, FILE_READ_ATTRIBUTES | FILE_READ_DATA) else {
			return false;
		};
		let Ok(info) = retained_windows_info(handle.target) else {
			return false;
		};
		let file_index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
		if u64::from(info.dwVolumeSerialNumber) != dev
			|| file_index != ino
			|| info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
			|| (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
			|| (!directory && retained_windows_size(&info) != 0)
		{
			return false;
		}
		windows_handle_streams_empty(handle.target, directory)
	}

	fn windows_handle_streams_empty(handle: HANDLE, directory: bool) -> bool {
		match list_handle_streams(handle) {
			Ok(streams) => streams
				.iter()
				.all(|(name, size)| is_default_stream_name(name) && *size == 0),
			// A directory with no data streams can report EOF rather than a list.
			Err(error) => {
				directory
					&& error.raw_os_error()
						== Some(windows_sys::Win32::Foundation::ERROR_HANDLE_EOF as i32)
			},
		}
	}

	fn windows_reject_handle_named_streams(handle: HANDLE) -> Result<(), &'static str> {
		let streams = list_handle_streams(handle).map_err(|error| {
			error
				.raw_os_error()
				.map_or("io_error", |code| super::windows_error_code(code as u32))
		})?;
		if streams
			.iter()
			.any(|(name, _)| !is_default_stream_name(name))
		{
			return Err("named_stream_unsupported");
		}
		Ok(())
	}

	fn windows_handle_has_payload_identity(
		handle: HANDLE,
		identity: &ExactFileIdentity,
	) -> Result<bool, &'static str> {
		let before = retained_windows_info(handle)?;
		if before.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
			|| !handle_identity_matches(&before, identity)
			|| before.nNumberOfLinks != 1
		{
			return Ok(false);
		}
		let Some(before_change_time) = handle_change_time_ns(handle) else {
			return Err("identity_mismatch");
		};
		let digest = digest_handle(handle).ok();
		let after = retained_windows_info(handle)?;
		if after.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
			|| !handle_identity_matches(&after, identity)
			|| after.nNumberOfLinks != 1
			|| handle_change_time_ns(handle) != Some(before_change_time)
		{
			return Ok(false);
		}
		Ok(digest.as_ref() == identity.sha256.as_ref())
	}

	fn windows_zero_object_matches(
		handle: HANDLE,
		identity: &ExactFileIdentity,
	) -> Result<(), &'static str> {
		let information = retained_windows_info(handle)?;
		let ino =
			(u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
		if information.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
			!= 0 || u64::from(information.dwVolumeSerialNumber) != identity.dev
			|| ino != identity.ino
			|| information.nNumberOfLinks != 1
			|| retained_windows_size(&information) != 0
		{
			return Err("identity_mismatch");
		}
		windows_reject_handle_named_streams(handle)?;
		Ok(())
	}

	fn windows_named_object_is(
		parent: HANDLE,
		name: &std::ffi::OsStr,
		handle: HANDLE,
	) -> Result<bool, &'static str> {
		let opened = open_relative_with_share(
			parent,
			name,
			FILE_READ_ATTRIBUTES | FILE_READ_DATA,
			false,
			WINDOWS_SHARE_ALL,
		)?;
		let named = CloseOnDrop(opened);
		handles_same_object_checked(named.get(), handle)
	}

	fn sync_scrubbed_windows_handle(
		handle: HANDLE,
		parent: HANDLE,
		identity: &ExactFileIdentity,
		quarantine_name: &str,
	) -> Result<(), &'static str> {
		let quarantine_os = std::ffi::OsStr::new(quarantine_name);
		windows_zero_object_matches(handle, identity)?;
		if !windows_named_object_is(parent, quarantine_os, handle)? {
			return Err("identity_mismatch");
		}
		if unsafe { FlushFileBuffers(handle) } == 0 {
			return Err(last_error_code());
		}
		if unsafe { FlushFileBuffers(parent) } == 0 {
			return Err(last_error_code());
		}
		windows_zero_object_matches(handle, identity)?;
		if !windows_named_object_is(parent, quarantine_os, handle)? {
			return Err("identity_mismatch");
		}
		Ok(())
	}

	fn scrub_windows_retained_handle(
		handle: HANDLE,
		parent: HANDLE,
		identity: &ExactFileIdentity,
		quarantine_name: &str,
		resumed: bool,
	) -> Result<(), &'static str> {
		let information = retained_windows_info(handle)?;
		let ino =
			(u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
		if information.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
			!= 0 || u64::from(information.dwVolumeSerialNumber) != identity.dev
			|| ino != identity.ino
			|| information.nNumberOfLinks != 1
		{
			return Err("identity_mismatch");
		}
		windows_reject_handle_named_streams(handle)?;
		let size = retained_windows_size(&information);
		if size != identity.size || !handle_identity_matches(&information, identity) {
			return Err("identity_mismatch");
		}
		if identity.size == 0 && identity.sha256.as_ref() != Some(&sha256(&[])) {
			return Err("identity_mismatch");
		}
		let expected_change_time = handle_change_time_ns(handle).ok_or("identity_mismatch")?;
		if resumed && identity.ctime_ns.map(i128::from) != Some(expected_change_time) {
			return Err("identity_mismatch");
		}
		if !windows_handle_has_payload_identity(handle, identity)? {
			return Err("identity_mismatch");
		}
		if handle_change_time_ns(handle) != Some(expected_change_time) {
			return Err("identity_mismatch");
		}
		if !windows_named_object_is(parent, std::ffi::OsStr::new(quarantine_name), handle)? {
			return Err("identity_mismatch");
		}
		// Persist the quarantine before the final generation check and truncation.
		if unsafe { FlushFileBuffers(parent) } == 0 {
			return Err(last_error_code());
		}
		windows_reject_handle_named_streams(handle)?;
		if !windows_handle_has_payload_identity(handle, identity)? {
			return Err("identity_mismatch");
		}
		if handle_change_time_ns(handle) != Some(expected_change_time) {
			return Err("identity_mismatch");
		}
		if !windows_named_object_is(parent, std::ffi::OsStr::new(quarantine_name), handle)? {
			return Err("identity_mismatch");
		}
		let mut end_of_file = FILE_END_OF_FILE_INFO { EndOfFile: 0 };
		if unsafe {
			SetFileInformationByHandle(
				handle,
				FileEndOfFileInfo,
				(&raw mut end_of_file).cast(),
				size_of::<FILE_END_OF_FILE_INFO>() as u32,
			)
		} == 0
		{
			return Err(last_error_code());
		}
		sync_scrubbed_windows_handle(handle, parent, identity, quarantine_name)
	}

	pub(super) fn exact_unlink_retained(
		path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		if let Some(code) = retained_file_identity_error(identity) {
			return NativeExactUnlinkResult::failure(code);
		}
		let Some(quarantine_name) = identity.quarantine_name.as_deref() else {
			return NativeExactUnlinkResult::failure("quarantine_destination_required");
		};
		if windows_path_names_named_stream(path) || quarantine_name.contains(':') {
			return NativeExactUnlinkResult::failure("named_stream_unsupported");
		}
		let path = match lexical_absolute_path(path) {
			Ok(path) => path,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		let Some(parent_path) = path.parent() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let Some(original_name) = path.file_name() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let parent = match open_directory_exact_with_access(
			parent_path,
			GENERIC_READ | GENERIC_WRITE | FILE_TRAVERSE | FILE_READ_ATTRIBUTES,
		) {
			Ok(handle) => handle,
			Err(code) => return NativeExactUnlinkResult::failure(&code),
		};
		let Some((expected_parent_dev, expected_parent_ino)) =
			identity.parent_dev.zip(identity.parent_ino)
		else {
			return NativeExactUnlinkResult::failure("parent_mismatch");
		};
		let parent_information = match retained_windows_info(parent.target) {
			Ok(information) => information,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		if u64::from(parent_information.dwVolumeSerialNumber) != expected_parent_dev
			|| ((u64::from(parent_information.nFileIndexHigh) << 32)
				| u64::from(parent_information.nFileIndexLow))
				!= expected_parent_ino
			|| parent_information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
		{
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let desired_access = GENERIC_READ | GENERIC_WRITE | FILE_READ_ATTRIBUTES | 0x0001_0000;
		let target = match open_relative_with_share(
			parent.target,
			original_name,
			desired_access,
			false,
			FILE_SHARE_READ,
		) {
			Ok(handle) => CloseOnDrop(handle),
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		let detached_path = parent_path
			.join(quarantine_name)
			.to_string_lossy()
			.into_owned();
		let resumed = original_name
			.encode_wide()
			.eq(quarantine_name.encode_utf16());
		match retained_windows_info(target.get()) {
			Ok(information) => {
				let ino =
					(u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
				if information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
					return NativeExactUnlinkResult::failure("reparse_point");
				}
				if information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
					return NativeExactUnlinkResult::failure("not_regular_file");
				}
				if u64::from(information.dwVolumeSerialNumber) != identity.dev
					|| ino != identity.ino
					|| information.nNumberOfLinks != 1
					|| !handle_identity_matches(&information, identity)
				{
					return NativeExactUnlinkResult::failure("identity_mismatch");
				}
			},
			Err(code) => return NativeExactUnlinkResult::failure(code),
		}
		if let Err(code) = windows_reject_handle_named_streams(target.get()) {
			return NativeExactUnlinkResult::failure(code);
		}
		if resumed {
			return match scrub_windows_retained_handle(
				target.get(),
				parent.target,
				identity,
				quarantine_name,
				true,
			) {
				Ok(()) => NativeExactUnlinkResult::retained_durable_success(detached_path),
				Err(code) => NativeExactUnlinkResult::detached_failure(code, detached_path),
			};
		}
		if digest_handle(target.get()).ok().as_ref() != identity.sha256.as_ref()
			|| !handle_metadata_change_time_matches(target.get(), identity)
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		// Revalidate the original generation immediately before the rename.
		match windows_handle_has_payload_identity(target.get(), identity) {
			Ok(true) => {},
			Ok(false) => return NativeExactUnlinkResult::failure("identity_mismatch"),
			Err(code) => return NativeExactUnlinkResult::failure(code),
		}
		if !handle_metadata_change_time_matches(target.get(), identity) {
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		match windows_named_object_is(parent.target, original_name, target.get()) {
			Ok(true) => {},
			Ok(false) => return NativeExactUnlinkResult::failure("identity_mismatch"),
			Err(code) => return NativeExactUnlinkResult::failure(code),
		}
		if let Err(code) = windows_reject_handle_named_streams(target.get()) {
			return NativeExactUnlinkResult::failure(code);
		}
		let quarantine_wide: Vec<u16> = quarantine_name.encode_utf16().collect();
		let original_wide: Vec<u16> = original_name.encode_wide().collect();
		if let Err(code) = rename_handle(target.get(), parent.target, &quarantine_wide, false) {
			return NativeExactUnlinkResult::failure(code);
		}
		let detached_matches = (|| -> Result<bool, &'static str> {
			if !windows_handle_has_payload_identity(target.get(), identity)? {
				return Ok(false);
			}
			windows_named_object_is(parent.target, std::ffi::OsStr::new(quarantine_name), target.get())
		})();
		match detached_matches {
			Ok(true) => {},
			Ok(false) => {
				return if rename_handle(target.get(), parent.target, &original_wide, false).is_ok() {
					NativeExactUnlinkResult::failure("identity_mismatch")
				} else {
					NativeExactUnlinkResult::detached_failure("identity_mismatch", detached_path)
				};
			},
			Err(code) => {
				return if rename_handle(target.get(), parent.target, &original_wide, false).is_ok() {
					NativeExactUnlinkResult::failure(code)
				} else {
					NativeExactUnlinkResult::detached_failure(code, detached_path)
				};
			},
		}
		match scrub_windows_retained_handle(
			target.get(),
			parent.target,
			identity,
			quarantine_name,
			false,
		) {
			Ok(()) => NativeExactUnlinkResult::retained_durable_success(detached_path),
			Err(code) => NativeExactUnlinkResult::detached_failure(code, detached_path),
		}
	}

	pub(super) fn exact_unlink(
		path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		if windows_path_names_named_stream(path) {
			return NativeExactUnlinkResult::failure("named_stream_unsupported");
		}
		let kind = if identity.directory {
			"directory"
		} else {
			"file"
		};
		// DELETE is deliberately requested on the opened final handle: disposition or
		// rename then applies to that object, not to a later pathname replacement.
		let desired_access = FILE_READ_ATTRIBUTES
			| 0x0001_0000
			| if !identity.directory && !identity.detach_only {
				FILE_WRITE_ATTRIBUTES
			} else {
				0
			} | if identity.directory {
			0
		} else {
			FILE_READ_DATA
		};
		let handle = match if identity.directory {
			open_exact(path, kind, desired_access)
		} else {
			open_exact_with_share(path, kind, desired_access, FILE_SHARE_READ)
		} {
			Ok(handle) => handle,
			Err(result) => {
				return NativeExactUnlinkResult {
					ok: false,
					code: result.code,
					identity: None,
					payload_durable: None,
					detached_path: None,
					retained_successor_path: None,
					retained_placeholder_path: None,
					retained_unknown_path: None,
					windows_error_code: None,
					acl_failure_principal: None,
					acl_failure_inherited: None,
					acl_failure_side: None,
				};
			},
		};
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle.target, &mut information) } == 0 {
			return NativeExactUnlinkResult::failure(last_error_code());
		}
		if !handle_identity_matches(&information, identity) {
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if !identity.directory && !identity.allow_hard_link && information.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		if !identity.directory
			&& identity.require_hard_link
			&& (information.nNumberOfLinks < 2 || identity.nlink.is_some_and(|nlink| nlink < 2))
		{
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		// A rename advances ChangeTime, so validate the caller's directory generation
		// before renaming it into quarantine; post-rename checks must not compare
		// ChangeTime against the pre-rename value.
		if (!identity.directory
			&& digest_handle(handle.target).ok().as_ref() != identity.sha256.as_ref())
			|| !handle_metadata_change_time_matches(handle.target, identity)
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if !identity.directory && !identity.detach_only {
			if let Some((expected_parent_dev, expected_parent_ino)) =
				identity.parent_dev.zip(identity.parent_ino)
			{
				let Some(parent_handle) = handle.parent() else {
					return NativeExactUnlinkResult::failure("io_error");
				};
				let mut parent_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
				if unsafe { GetFileInformationByHandle(parent_handle, &mut parent_information) } == 0
					|| u64::from(parent_information.dwVolumeSerialNumber) != expected_parent_dev
					|| ((u64::from(parent_information.nFileIndexHigh) << 32)
						| u64::from(parent_information.nFileIndexLow))
						!= expected_parent_ino
				{
					return NativeExactUnlinkResult::failure("parent_mismatch");
				}
			}
		}
		if identity.directory || identity.detach_only {
			let Some(quarantine_name) = identity.quarantine_name.as_deref() else {
				return NativeExactUnlinkResult::failure("quarantine_destination_required");
			};
			let Some(parent_handle) = handle.parent() else {
				return NativeExactUnlinkResult::failure("io_error");
			};
			if let Some((expected_parent_dev, expected_parent_ino)) =
				identity.parent_dev.zip(identity.parent_ino)
			{
				let mut parent_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
				if unsafe { GetFileInformationByHandle(parent_handle, &mut parent_information) } == 0
					|| u64::from(parent_information.dwVolumeSerialNumber) != expected_parent_dev
					|| ((u64::from(parent_information.nFileIndexHigh) << 32)
						| u64::from(parent_information.nFileIndexLow))
						!= expected_parent_ino
				{
					return NativeExactUnlinkResult::failure("parent_mismatch");
				}
			}
			let Some(original_name) = path.file_name() else {
				return NativeExactUnlinkResult::failure("io_error");
			};
			let Some(parent_path) = path.parent() else {
				return NativeExactUnlinkResult::failure("io_error");
			};
			let detached_path = parent_path
				.join(quarantine_name)
				.to_string_lossy()
				.into_owned();
			return detach_directory(
				handle.target,
				parent_handle,
				original_name,
				quarantine_name,
				detached_path,
				identity,
			);
		}
		if !identity.directory && identity.require_hard_link {
			let mut revalidated: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			if unsafe { GetFileInformationByHandle(handle.target, &mut revalidated) } == 0 {
				return NativeExactUnlinkResult::failure(last_error_code());
			}
			if !handle_identity_matches(&revalidated, identity) {
				return NativeExactUnlinkResult::failure("identity_mismatch");
			}
			if revalidated.nNumberOfLinks < 2 || identity.nlink.is_some_and(|nlink| nlink < 2) {
				return NativeExactUnlinkResult::failure("hard_link_unsupported");
			}
		}
		match delete_handle(handle.target) {
			Ok(()) => NativeExactUnlinkResult::success(),
			Err(code) => NativeExactUnlinkResult::failure(code),
		}
	}

	/// Regular-file exact unlink on Windows already operates on the validated
	/// handle, so the direct debris path can reuse it without creating a
	/// quarantine or exchange placeholder.
	pub(super) fn exact_unlink_direct(
		path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		if identity.directory || identity.detach_only {
			return NativeExactUnlinkResult::failure("invalid_request");
		}
		exact_unlink(path, identity)
	}

	pub(super) fn exact_unlink_direct_with_fallback(
		path: &Path,
		identity: &ExactFileIdentity,
		_: bool,
	) -> NativeExactUnlinkResult {
		exact_unlink_direct(path, identity)
	}

	pub(super) fn exact_unlink_open_file(
		path: &Path,
		caller_fd: i32,
		_quarantine_name: &str,
	) -> NativeExactUnlinkResult {
		let caller = match retained_caller_handle(caller_fd) {
			Ok(handle) => handle,
			Err(result) => {
				return NativeExactUnlinkResult::failure(
					result.code.as_deref().unwrap_or("identity_unavailable"),
				);
			},
		};
		let attributes = match handle_attributes(caller.target) {
			Ok(attributes) => attributes,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(caller.target, &mut information) } == 0 {
			return NativeExactUnlinkResult::failure(last_error_code());
		}
		let size = (u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow);
		if attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
			|| size != 0
			|| information.nNumberOfLinks != 1
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		let path_handle = match open_exact_with_share(
			path,
			"file",
			FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | 0x0001_0000,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
		) {
			Ok(handle) => handle,
			Err(result) => {
				return NativeExactUnlinkResult::failure(
					result.code.as_deref().unwrap_or("identity_unavailable"),
				);
			},
		};
		match same_file_identity(path_handle.target, caller.target) {
			Ok(true) => {},
			Ok(false) => return NativeExactUnlinkResult::failure("identity_mismatch"),
			Err(result) => {
				return NativeExactUnlinkResult::failure(
					result.code.as_deref().unwrap_or("identity_unavailable"),
				);
			},
		}
		let attributes = match handle_attributes(path_handle.target) {
			Ok(attributes) => attributes,
			Err(code) => return NativeExactUnlinkResult::failure(code),
		};
		let mut path_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(path_handle.target, &mut path_information) } == 0 {
			return NativeExactUnlinkResult::failure(last_error_code());
		}
		let path_size = (u64::from(path_information.nFileSizeHigh) << 32)
			| u64::from(path_information.nFileSizeLow);
		if attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
			|| path_size != 0
			|| path_information.nNumberOfLinks != 1
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		match delete_handle(path_handle.target) {
			Ok(()) => NativeExactUnlinkResult::success(),
			Err(code) => NativeExactUnlinkResult::failure(code),
		}
	}

	pub(super) fn exact_restore(
		detached_path: &Path,
		original_path: &Path,
		identity: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		let kind = if identity.directory {
			"directory"
		} else {
			"file"
		};
		let desired_access = FILE_READ_ATTRIBUTES
			| 0x0001_0000
			| if identity.directory {
				0
			} else {
				FILE_READ_DATA
			};
		let handle = match if identity.directory {
			open_exact(detached_path, kind, desired_access)
		} else {
			open_exact_with_share(detached_path, kind, desired_access, FILE_SHARE_READ)
		} {
			Ok(handle) => handle,
			Err(result) => {
				return NativeExactUnlinkResult {
					ok: false,
					code: result.code,
					identity: None,
					payload_durable: None,
					detached_path: None,
					retained_successor_path: None,
					retained_placeholder_path: None,
					retained_unknown_path: None,
					windows_error_code: None,
					acl_failure_principal: None,
					acl_failure_inherited: None,
					acl_failure_side: None,
				};
			},
		};
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle.target, &mut information) } == 0 {
			return NativeExactUnlinkResult::failure(last_error_code());
		}
		if !handle_identity_matches(&information, identity)
			|| (!identity.directory
				&& digest_handle(handle.target).ok().as_ref() != identity.sha256.as_ref())
		{
			return NativeExactUnlinkResult::failure("identity_mismatch");
		}
		if !identity.directory && information.nNumberOfLinks != 1 {
			return NativeExactUnlinkResult::failure("hard_link_unsupported");
		}
		if identity.parent_dev.is_none() || identity.parent_ino.is_none() {
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		let Some(source_name) = detached_path.file_name() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let Some(quarantine_name) = original_path.file_name().and_then(|name| name.to_str()) else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let Some(detached_parent_handle) = handle.parent() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let Some(original_parent_path) = original_path.parent() else {
			return NativeExactUnlinkResult::failure("io_error");
		};
		let original_parent = match open_directory_exact(original_parent_path) {
			Ok(parent) => parent,
			Err(code) => return NativeExactUnlinkResult::failure(&code),
		};
		if !handles_same_object(detached_parent_handle, original_parent.target) {
			return NativeExactUnlinkResult::failure("parent_mismatch");
		}
		if let Some((expected_parent_dev, expected_parent_ino)) =
			identity.parent_dev.zip(identity.parent_ino)
		{
			let mut parent_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			if unsafe { GetFileInformationByHandle(original_parent.target, &mut parent_information) }
				== 0 || u64::from(parent_information.dwVolumeSerialNumber) != expected_parent_dev
				|| ((u64::from(parent_information.nFileIndexHigh) << 32)
					| u64::from(parent_information.nFileIndexLow))
					!= expected_parent_ino
			{
				return NativeExactUnlinkResult::failure("parent_mismatch");
			}
		}
		let result = detach_directory(
			handle.target,
			original_parent.target,
			source_name,
			quarantine_name,
			original_path.to_string_lossy().into_owned(),
			identity,
		);
		match result {
			NativeExactUnlinkResult { ok: true, .. } => NativeExactUnlinkResult::success(),
			NativeExactUnlinkResult { code: Some(code), .. } if code == "quarantine_collision" => {
				NativeExactUnlinkResult::failure("collision")
			},
			result => result,
		}
	}

	fn valid_sid(sid: &[u8]) -> Option<usize> {
		const SID_HEADER_SIZE: usize = 8;
		let sub_authorities = usize::from(*sid.get(1)?);
		let length = SID_HEADER_SIZE.checked_add(sub_authorities.checked_mul(size_of::<u32>())?)?;
		if length > sid.len() || (sid.as_ptr() as usize) % align_of::<u32>() != 0 {
			return None;
		}
		// SAFETY: the checked SID header and sub-authority count keep the complete SID
		// inside `sid`, which is u32-aligned storage, so the Windows validator may
		// inspect it.
		(unsafe { IsValidSid(sid.as_ptr().cast_mut().cast()) } != 0).then_some(length)
	}

	fn current_user_sid() -> Result<Vec<u8>, ()> {
		let mut token: HANDLE = null_mut();
		// SAFETY: the current-process pseudo-handle is valid and `token` is writable
		// for the API.
		if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
			return Err(());
		}
		let mut size = 0u32;
		// SAFETY: this size probe has a valid token and writable size pointer; its null
		// buffer is required by the documented probe form.
		unsafe { GetTokenInformation(token, 1, null_mut(), 0, &mut size) };
		let bytes = usize::try_from(size).map_err(|_| ())?;
		if bytes < size_of::<TOKEN_USER>() {
			// SAFETY: `token` was returned by OpenProcessToken and is closed exactly once
			// here.
			unsafe { CloseHandle(token) };
			return Err(());
		}
		let words = bytes.checked_add(size_of::<usize>() - 1).ok_or(())? / size_of::<usize>();
		let mut token_user = vec![0usize; words];
		let capacity =
			u32::try_from(words.checked_mul(size_of::<usize>()).ok_or(())?).map_err(|_| ())?;
		// SAFETY: the aligned allocation has at least the probed byte capacity and the
		// token and out-size pointer remain valid for the synchronous call.
		let ok = unsafe {
			GetTokenInformation(token, 1, token_user.as_mut_ptr().cast(), capacity, &mut size)
		} != 0;
		// SAFETY: `token` was returned by OpenProcessToken and is closed exactly once
		// here.
		unsafe { CloseHandle(token) };
		if !ok || usize::try_from(size).map_err(|_| ())? < size_of::<TOKEN_USER>() || size > capacity
		{
			return Err(());
		}
		// SAFETY: the successful API wrote at least TOKEN_USER bytes into usize-aligned
		// storage.
		let user = unsafe { &*token_user.as_ptr().cast::<TOKEN_USER>() };
		let base = token_user.as_ptr().cast::<u8>() as usize;
		let returned_bytes = usize::try_from(size).map_err(|_| ())?;
		let end = base.checked_add(returned_bytes).ok_or(())?;
		let sid_ptr = user.User.Sid.cast::<u8>();
		let sid_start = sid_ptr as usize;
		if sid_start < base || sid_start.checked_add(8).ok_or(())? > end {
			return Err(());
		}
		let available = end.checked_sub(sid_start).ok_or(())?;
		// SAFETY: the pointer range is bounded by the exact byte count returned by the
		// successful token-information query, not by rounded allocation capacity.
		let sid_bytes = unsafe { std::slice::from_raw_parts(sid_ptr, available) };
		let sid_length = valid_sid(sid_bytes).ok_or(())?;
		// SAFETY: valid_sid proved the returned SID's exact length lies in `sid_bytes`.
		let reported_length =
			usize::try_from(unsafe { GetLengthSid(user.User.Sid) }).map_err(|_| ())?;
		if reported_length != sid_length {
			return Err(());
		}
		Ok(sid_bytes[..sid_length].to_vec())
	}

	const OBJECT_INHERIT_ACE: u8 = 0x01;
	const CONTAINER_INHERIT_ACE: u8 = 0x02;
	const SE_DACL_PROTECTED: u16 = 0x1000;
	const SE_SACL_PROTECTED: u16 = 0x2000;

	fn owner_only_ace_mask_is_safe(mask: u32) -> bool {
		matches!(mask, GENERIC_ALL | FILE_ALL_ACCESS)
	}

	fn owner_only_dacl(sid: &[u8], kind: &str) -> Result<Vec<usize>, ()> {
		let sid_length = valid_sid(sid).ok_or(())?;
		let size = size_of::<ACL>()
			.checked_add(size_of::<ACCESS_ALLOWED_ACE>())
			.and_then(|size| size.checked_add(sid_length))
			.ok_or(())?;
		let size_u32 = u32::try_from(size).map_err(|_| ())?;
		let words = size.checked_add(size_of::<usize>() - 1).ok_or(())? / size_of::<usize>();
		let mut buffer = vec![0usize; words];
		let acl = buffer.as_mut_ptr().cast::<ACL>();
		let ace_flags = if kind == "directory" {
			OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
		} else {
			0
		};
		// SAFETY: `buffer` is ACL-aligned, has the checked u32 byte capacity, and `sid`
		// was validated as a complete aligned SID that remains live for both
		// synchronous API calls.
		if unsafe { InitializeAcl(acl, size_u32, ACL_REVISION) } == 0
			// SAFETY: InitializeAcl initialized the aligned ACL allocation and its checked size
			// leaves room for the requested ACE and validated SID.
			|| unsafe {
				AddAccessAllowedAceEx(
					acl,
					ACL_REVISION,
					u32::from(ace_flags),
					FILE_ALL_ACCESS,
					sid.as_ptr().cast_mut().cast(),
				)
			} == 0
		{
			return Err(());
		}
		Ok(buffer)
	}

	#[derive(Clone, Copy)]
	enum OwnerOnlyAclState {
		Clean,
		RepairableMismatch,
		UnsafeMismatch,
		OwnerMismatch,
	}

	fn acl_entries_are_structurally_valid(
		dacl: *mut ACL,
		ace_count: u32,
		acl_start: usize,
		acl_end: usize,
	) -> bool {
		for index in 0..ace_count {
			let mut ace: *mut c_void = null_mut();
			// SAFETY: `dacl` and `ace` remain inside the live descriptor returned by
			// GetSecurityInfo, and `ace` is a writable output pointer.
			if unsafe { GetAce(dacl, index, &mut ace) } == 0 || ace.is_null() {
				return false;
			}
			let ace_start = ace as usize;
			let Some(header_end) = ace_start.checked_add(size_of::<ACE_HEADER>()) else {
				return false;
			};
			if ace_start < acl_start || header_end > acl_end {
				return false;
			}
			// SAFETY: the fixed ACE header range is bounded by the ACL extent; the
			// unaligned read avoids imposing an alignment assumption on GetAce.
			let header = unsafe { std::ptr::read_unaligned(ace.cast::<ACE_HEADER>()) };
			let ace_size = usize::from(header.AceSize);
			let Some(ace_end) = ace_start.checked_add(ace_size) else {
				return false;
			};
			if ace_size < size_of::<ACE_HEADER>() || ace_end > acl_end {
				return false;
			}
			if header.AceType == 0 {
				let sid_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
				let Some(sid_end) = sid_offset.checked_add(8) else {
					return false;
				};
				if sid_end > ace_size {
					return false;
				}
				// SAFETY: `sid_offset..ace_size` lies within the checked ACE and ACL
				// extents, and the descriptor remains live through validation.
				let ace_sid = unsafe {
					std::slice::from_raw_parts(ace.cast::<u8>().add(sid_offset), ace_size - sid_offset)
				};
				if valid_sid(ace_sid).is_none() {
					return false;
				}
			}
		}
		true
	}

	fn inspect_owner_only_acl(
		handle: HANDLE,
		kind: &str,
		sid: &[u8],
	) -> Result<OwnerOnlyAclState, &'static str> {
		let mut owner = null_mut();
		let mut dacl = null_mut();
		let mut descriptor = null_mut();
		// SAFETY: the retained handle is valid and all output pointers are writable
		// until the returned LocalAlloc descriptor is released below.
		let status = unsafe {
			GetSecurityInfo(
				handle,
				SE_FILE_OBJECT,
				SECURITY_OWNER_DACL,
				&mut owner,
				null_mut(),
				&mut dacl,
				null_mut(),
				&mut descriptor,
			)
		};
		if status != 0 {
			if !descriptor.is_null() {
				// SAFETY: a non-null descriptor returned by GetSecurityInfo remains owned by
				// this function on the error path.
				unsafe { LocalFree(descriptor) };
			}
			return Err("acl_unavailable");
		}
		if descriptor.is_null() {
			return Err("acl_unavailable");
		}
		let result = if owner.is_null() {
			Err("acl_unavailable")
		} else {
			let owner_matches = super::is_trusted_windows_owner_sid(
				|trusted_sid| {
					// SAFETY: `owner` is returned by GetSecurityInfo within the live
					// descriptor. `trusted_sid` is either the validated current-user SID or
					// the fixed, well-formed BUILTIN Administrators SID.
					unsafe { EqualSid(owner, trusted_sid.as_ptr().cast_mut().cast()) != 0 }
				},
				sid,
			);
			if !owner_matches {
				Ok(OwnerOnlyAclState::OwnerMismatch)
			} else {
				let mut control = 0u16;
				let mut revision = 0u32;
				// SAFETY: `descriptor` is the live allocation returned by GetSecurityInfo
				// and both outputs are writable local scalars.
				let control_ok = unsafe {
					windows_sys::Win32::Security::GetSecurityDescriptorControl(
						descriptor,
						&mut control,
						&mut revision,
					)
				} != 0;
				if !control_ok {
					Ok(OwnerOnlyAclState::UnsafeMismatch)
				} else {
					let protected_dacl = control & SE_DACL_PROTECTED != 0;
					// SAFETY: zero is a valid output initialization for ACL_SIZE_INFORMATION.
					let mut acl_info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
					let acl_ok = !dacl.is_null()
						// SAFETY: GetSecurityInfo returned `dacl` within its still-live
						// descriptor and `acl_info` is an aligned writable output.
						&& unsafe {
							GetAclInformation(
								dacl,
								(&raw mut acl_info).cast(),
								u32::try_from(size_of::<ACL_SIZE_INFORMATION>())
									.expect("ACL info size fits u32"),
								AclSizeInformation,
							)
						} != 0;
					if !acl_ok {
						Ok(OwnerOnlyAclState::UnsafeMismatch)
					} else {
						let acl_start = dacl as usize;
						let acl_bytes = acl_info.AclBytesInUse as usize;
						let acl_end = acl_start.checked_add(acl_bytes);
						let structurally_valid = acl_bytes >= size_of::<ACL>()
							&& acl_end.is_some_and(|end| {
								acl_entries_are_structurally_valid(dacl, acl_info.AceCount, acl_start, end)
							});
						if !structurally_valid {
							Ok(OwnerOnlyAclState::UnsafeMismatch)
						} else {
							let expected_flags = if kind == "directory" {
								OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
							} else {
								0
							};
							let exact_owner_ace = if acl_info.AceCount == 1 {
								let mut ace: *mut c_void = null_mut();
								// SAFETY: structural validation above proved that this single ACE
								// is present and bounded; `ace` is a writable output pointer.
								if unsafe { GetAce(dacl, 0, &mut ace) } == 0 || ace.is_null() {
									false
								} else {
									let header =
										unsafe { std::ptr::read_unaligned(ace.cast::<ACE_HEADER>()) };
									let ace_size = usize::from(header.AceSize);
									let sid_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
									let mask_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, Mask);
									if header.AceType != 0
										|| header.AceFlags != expected_flags
										|| mask_offset
											.checked_add(size_of::<u32>())
											.is_none_or(|end| end > ace_size)
										|| sid_offset > ace_size
									{
										false
									} else {
										// SAFETY: structural validation proved the mask and SID ranges
										// are inside the live ACE.
										let mask = unsafe {
											std::ptr::read_unaligned(
												ace.cast::<u8>().add(mask_offset).cast::<u32>(),
											)
										};
										let ace_sid = unsafe {
											std::slice::from_raw_parts(
												ace.cast::<u8>().add(sid_offset),
												ace_size - sid_offset,
											)
										};
										owner_only_ace_mask_is_safe(mask)
											&& valid_sid(ace_sid).is_some()
											// SAFETY: both pointers identify complete validated SIDs
											// that remain live through comparison.
											&& unsafe {
												EqualSid(
													ace_sid.as_ptr().cast_mut().cast(),
													sid.as_ptr().cast_mut().cast(),
												)
											} != 0
									}
								}
							} else {
								false
							};
							if protected_dacl && exact_owner_ace {
								Ok(OwnerOnlyAclState::Clean)
							} else {
								Ok(OwnerOnlyAclState::RepairableMismatch)
							}
						}
					}
				}
			}
		};
		// SAFETY: GetSecurityInfo allocated `descriptor` with LocalAlloc and it is
		// released once after all owner, ACL, and ACE reads have completed.
		unsafe { LocalFree(descriptor) };
		result
	}

	fn verify_owner_only_handle(handle: HANDLE, kind: &str) -> NativeOwnerOnlySecurityResult {
		let sid = match current_user_sid() {
			Ok(sid) => sid,
			Err(()) => return NativeOwnerOnlySecurityResult::failure("acl_unavailable"),
		};
		match inspect_owner_only_acl(handle, kind, &sid) {
			Ok(OwnerOnlyAclState::Clean) => NativeOwnerOnlySecurityResult::success(),
			Ok(OwnerOnlyAclState::OwnerMismatch) => {
				NativeOwnerOnlySecurityResult::failure("owner_mismatch")
			},
			Ok(OwnerOnlyAclState::RepairableMismatch | OwnerOnlyAclState::UnsafeMismatch) => {
				NativeOwnerOnlySecurityResult::failure("acl_verify_failed")
			},
			Err(code) => NativeOwnerOnlySecurityResult::failure(code),
		}
	}

	fn set_owner_only_acl(
		handle: HANDLE,
		kind: &str,
		sid: &[u8],
		repair_owner: bool,
	) -> NativeOwnerOnlySecurityResult {
		let dacl = match owner_only_dacl(sid, kind) {
			Ok(dacl) => dacl,
			Err(()) => return NativeOwnerOnlySecurityResult::failure("acl_apply_failed"),
		};
		let status = unsafe {
			SetSecurityInfo(
				handle,
				SE_FILE_OBJECT,
				if repair_owner {
					SECURITY_OWNER_DACL_PROTECTED
				} else {
					SECURITY_DACL_PROTECTED
				},
				if repair_owner {
					sid.as_ptr().cast_mut().cast()
				} else {
					null_mut()
				},
				null_mut(),
				dacl.as_ptr().cast(),
				null_mut(),
			)
		};
		if status == 0 {
			NativeOwnerOnlySecurityResult::success()
		} else {
			NativeOwnerOnlySecurityResult::failure("acl_apply_failed")
		}
	}

	pub(super) fn create_owner_only_file_exclusive(
		path: &Path,
		copy_full_sacl: bool,
	) -> std::io::Result<std::fs::File> {
		use std::os::windows::io::FromRawHandle;
		let sid = current_user_sid().map_err(|()| {
			std::io::Error::new(std::io::ErrorKind::PermissionDenied, "cannot read current user SID")
		})?;
		let dacl = owner_only_dacl(&sid, "file").map_err(|()| {
			std::io::Error::new(std::io::ErrorKind::PermissionDenied, "cannot build owner-only DACL")
		})?;
		// SAFETY: zero is a valid initialization for SECURITY_DESCRIPTOR.
		let mut sd: SECURITY_DESCRIPTOR = unsafe { std::mem::zeroed() };
		let sd_ptr = (&raw mut sd).cast::<c_void>();
		// SAFETY: sd is live and writable; the revision is SECURITY_DESCRIPTOR_REVISION
		// (1).
		let initialized = unsafe { InitializeSecurityDescriptor(sd_ptr, 1) } != 0
			// SAFETY: sd is initialized, sid is a validated live SID.
			&& unsafe { SetSecurityDescriptorOwner(sd_ptr, sid.as_ptr().cast_mut().cast(), 0) } != 0
			// SAFETY: sd is initialized and dacl is a live, aligned ACL allocation.
			&& unsafe { SetSecurityDescriptorDacl(sd_ptr, 1, dacl.as_ptr().cast::<ACL>(), 0) } != 0
			// SAFETY: sd is initialized; protect the DACL from parent inheritance.
			&& unsafe {
				SetSecurityDescriptorControl(sd_ptr, SE_DACL_PROTECTED, SE_DACL_PROTECTED)
			} != 0;
		if !initialized {
			return Err(std::io::Error::new(
				std::io::ErrorKind::PermissionDenied,
				"cannot build owner-only security descriptor",
			));
		}
		let sa = SECURITY_ATTRIBUTES {
			nLength:              u32::try_from(size_of::<SECURITY_ATTRIBUTES>()).unwrap_or(0),
			lpSecurityDescriptor: sd_ptr,
			bInheritHandle:       0,
		};
		let wide_path = wide(path);
		// SAFETY: wide_path is NUL-terminated, sa and its referenced descriptor/ACL/SID
		// stay live for the call, the owner-only DACL is applied atomically at
		// creation, the share mode permits copying staged alternate data streams
		// while still refusing concurrent delete or rename opens, and CREATE_NEW
		// never reuses a pre-existing entry.
		let handle = unsafe {
			CreateFileW(
				wide_path.as_ptr(),
				0x0012_0116
					| 0x0002_0000
					| 0x0004_0000
					| 0x0008_0000
					| 0x0001_0000
					| FILE_READ_ATTRIBUTES
					| FILE_READ_DATA
					| if copy_full_sacl {
						ACCESS_SYSTEM_SECURITY
					} else {
						0
					},
				FILE_SHARE_READ | FILE_SHARE_WRITE,
				&sa,
				CREATE_NEW,
				FILE_ATTRIBUTE_NORMAL,
				null_mut(),
			)
		};
		if handle == INVALID_HANDLE_VALUE {
			return Err(std::io::Error::last_os_error());
		}
		// SAFETY: handle is a freshly owned successful CreateFileW handle.
		Ok(unsafe { std::fs::File::from_raw_handle(handle) })
	}

	pub(super) fn create_pinned_lock_file(
		path: &Path,
		parent_dev: u64,
		parent_ino: u64,
		data: &[u8],
	) -> Result<String, String> {
		create_pinned_lock_file_with(
			path,
			parent_dev,
			parent_ino,
			data,
			write_windows_pinned_lock_record,
		)
	}

	#[cfg(test)]
	pub(super) fn create_pinned_lock_file_with_record_writer(
		path: &Path,
		parent_dev: u64,
		parent_ino: u64,
		data: &[u8],
		write_record: impl FnOnce(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
	) -> Result<String, String> {
		create_pinned_lock_file_with(path, parent_dev, parent_ino, data, write_record)
	}

	fn create_pinned_lock_file_with(
		path: &Path,
		parent_dev: u64,
		parent_ino: u64,
		data: &[u8],
		write_record: impl FnOnce(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
	) -> Result<String, String> {
		use std::os::windows::io::AsRawHandle;

		let leaf = super::pinned_lock_leaf_name(path)?;
		super::validate_pinned_lock_data(data)?;
		let parent_path = path.parent().ok_or_else(|| "invalid_request".to_owned())?;
		let parent = open_directory_exact(parent_path)?;
		let mut parent_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		// SAFETY: parent.target is the live retained no-reparse directory handle and
		// parent_information is writable output storage.
		if unsafe { GetFileInformationByHandle(parent.target, &mut parent_information) } == 0 {
			return Err(last_error_code().to_owned());
		}
		if !expected_handle_identity_matches(&parent_information, parent_dev, parent_ino)
			|| parent_information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
		{
			return Err("identity_mismatch".to_owned());
		}
		let leaf_os = std::ffi::OsStr::new(leaf);
		// Preserve the existing-entry fast path without touching the directory;
		// publication still rechecks atomically in case a contender wins later.
		if windows_pinned_lock_entry_exists(parent.target, leaf_os)? {
			return Ok("exists".to_owned());
		}
		// The private staging entry is the only object this call may write. It
		// receives the owner-only ACL and the complete synced record before any
		// publication can expose the `.lock` name.
		let (staging, mut file, created) = create_windows_pinned_lock_staging(parent.target)?;
		let raw: HANDLE = file.as_raw_handle().cast();
		let staging_os = std::ffi::OsStr::new(&staging);
		let cleanup_staging = || remove_failed_windows_pinned_lock(parent.target, staging_os, raw);
		if created.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
			|| created.nNumberOfLinks != 1
		{
			cleanup_staging();
			return Err("not_regular_file".to_owned());
		}
		let dev = u64::from(created.dwVolumeSerialNumber);
		let ino = (u64::from(created.nFileIndexHigh) << 32) | u64::from(created.nFileIndexLow);
		let sid = match current_user_sid() {
			Ok(sid) => sid,
			Err(()) => {
				cleanup_staging();
				return Err("acl_unavailable".to_owned());
			},
		};
		let applied = set_owner_only_acl(raw, "file", &sid, false);
		if !applied.ok {
			let code = applied
				.code
				.unwrap_or_else(|| "acl_apply_failed".to_owned());
			cleanup_staging();
			return Err(code);
		}
		let verified = verify_owner_only_handle(raw, "file");
		if !verified.ok {
			let code = verified
				.code
				.unwrap_or_else(|| "acl_verify_failed".to_owned());
			cleanup_staging();
			return Err(code);
		}
		if let Err(error) = write_record(&mut file, data) {
			let code = error
				.raw_os_error()
				.map_or("io_error", |code| super::windows_error_code(code as u32))
				.to_owned();
			cleanup_staging();
			return Err(code);
		}
		if !windows_named_object_is(parent.target, staging_os, raw).unwrap_or(false) {
			cleanup_staging();
			return Err("identity_mismatch".to_owned());
		}
		#[cfg(test)]
		if WINDOWS_PINNED_LOCK_EXIT_BEFORE_PUBLICATION.with(|exit| exit.get()) {
			std::process::exit(75);
		}
		let target_wide: Vec<u16> = leaf_os.encode_wide().collect();
		match rename_handle_status(raw, parent.target, &target_wide, false) {
			Ok(()) => {
				if !windows_named_object_is(parent.target, leaf_os, raw).unwrap_or(false) {
					return Err("identity_mismatch".to_owned());
				}
				Ok(format!("{dev}:{ino}"))
			},
			Err(status)
				if status == STATUS_OBJECT_NAME_COLLISION || status == STATUS_FILE_IS_A_DIRECTORY =>
			{
				cleanup_staging();
				Ok("exists".to_owned())
			},
			Err(status) => {
				let exists = windows_pinned_lock_entry_exists(parent.target, leaf_os).unwrap_or(false);
				cleanup_staging();
				if exists {
					Ok("exists".to_owned())
				} else {
					Err(ntstatus_code(status).to_owned())
				}
			},
		}
	}

	#[cfg(test)]
	pub(super) fn windows_file_identity_for_test(path: &Path) -> String {
		let handle = match open_exact(path, "file", FILE_READ_ATTRIBUTES) {
			Ok(handle) => handle,
			Err(result) => panic!("open identity file: {:?}", result.code),
		};
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		// SAFETY: handle.target is a live file handle and information is writable
		// output storage.
		assert_ne!(unsafe { GetFileInformationByHandle(handle.target, &mut information) }, 0);
		let dev = u64::from(information.dwVolumeSerialNumber);
		let ino =
			(u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
		format!("{dev}:{ino}")
	}

	fn write_windows_pinned_lock_record(
		file: &mut std::fs::File,
		data: &[u8],
	) -> std::io::Result<()> {
		use std::io::Write as _;

		file.write_all(data).and_then(|()| file.sync_all())
	}

	const WINDOWS_PINNED_LOCK_ACCESS: u32 =
		GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC | 0x0001_0000;

	fn pinned_lock_staging_name() -> String {
		static NEXT_PINNED_LOCK_STAGING: std::sync::atomic::AtomicU64 =
			std::sync::atomic::AtomicU64::new(0);
		let sequence = NEXT_PINNED_LOCK_STAGING.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
		let nanos = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map_or(0, |duration| duration.as_nanos());
		format!(".gjc-pinned-lock-stage-{:x}-{:x}-{:x}", std::process::id(), sequence, nanos,)
	}

	fn create_windows_pinned_lock_staging(
		parent: HANDLE,
	) -> Result<(String, std::fs::File, BY_HANDLE_FILE_INFORMATION), String> {
		use std::os::windows::io::{AsRawHandle, FromRawHandle};

		const STAGING_ATTEMPTS: u32 = 16;

		for _ in 0..STAGING_ATTEMPTS {
			let staging = pinned_lock_staging_name();
			let staging_os = std::ffi::OsStr::new(&staging);
			match open_relative_with_disposition(
				parent,
				staging_os,
				WINDOWS_PINNED_LOCK_ACCESS,
				false,
				FILE_SHARE_READ,
				FILE_CREATE,
			) {
				Ok(handle) => {
					// SAFETY: handle was freshly created by NtCreateFile and is owned by
					// this call; File closes it exactly once on every return.
					let file = unsafe { std::fs::File::from_raw_handle(handle) };
					let raw: HANDLE = file.as_raw_handle().cast();
					let mut created: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
					// SAFETY: raw is the live creation handle and created is writable output
					// storage.
					if unsafe { GetFileInformationByHandle(raw, &mut created) } == 0 {
						let code = last_error_code().to_owned();
						remove_failed_windows_pinned_lock(parent, staging_os, raw);
						return Err(code);
					}
					return Ok((staging, file, created));
				},
				Err(status)
					if status == STATUS_OBJECT_NAME_COLLISION
						|| status == STATUS_FILE_IS_A_DIRECTORY => {},
				Err(status) => return Err(ntstatus_code(status).to_owned()),
			}
		}
		Err("quarantine_collision".to_owned())
	}

	fn windows_pinned_lock_entry_exists(
		parent: HANDLE,
		name: &std::ffi::OsStr,
	) -> Result<bool, &'static str> {
		let mut name: Vec<u16> = name.encode_wide().collect();
		if name.is_empty()
			|| name.iter().any(|unit| *unit == 0)
			|| name.len() > (u16::MAX as usize / 2)
		{
			return Err("invalid_request");
		}
		let name_bytes = (name.len() * size_of::<u16>()) as u16;
		let mut object_name = UnicodeString {
			length:         name_bytes,
			maximum_length: name_bytes,
			buffer:         name.as_mut_ptr(),
		};
		let mut attributes = ObjectAttributes {
			length: size_of::<ObjectAttributes>() as u32,
			root_directory: parent,
			object_name: &mut object_name,
			attributes: 0,
			security_descriptor: null_mut(),
			security_quality_of_service: null_mut(),
		};
		let mut information: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
		// SAFETY: attributes names a live UTF-16 leaf relative to the retained parent
		// handle, and information is writable FILE_BASIC_INFORMATION-sized storage.
		let status = unsafe { NtQueryAttributesFile(&mut attributes, (&raw mut information).cast()) };
		if status >= 0 {
			Ok(true)
		} else if ntstatus_code(status) == "not_found" {
			Ok(false)
		} else {
			Err(ntstatus_code(status))
		}
	}

	fn remove_failed_windows_pinned_lock(parent: HANDLE, leaf: &std::ffi::OsStr, handle: HANDLE) {
		if windows_named_object_is(parent, leaf, handle).unwrap_or(false) {
			let _ = delete_handle(handle);
		}
	}

	#[cfg(test)]
	pub(super) fn file_basic_attributes_for_test(path: &Path) -> Option<u32> {
		let held = open_exact_with_share(
			path,
			"file",
			FILE_READ_ATTRIBUTES,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
		)
		.ok()?;
		handle_attributes(held.target).ok()
	}

	#[cfg(test)]
	pub(super) fn set_basic_attributes_for_test(path: &Path, attributes: u32) -> bool {
		let Ok(held) = open_exact_with_share(
			path,
			"file",
			FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
		) else {
			return false;
		};
		set_handle_attributes(held.target, attributes).is_ok()
	}

	#[cfg(test)]
	pub(super) fn encrypt_file_for_test(path: &Path) -> bool {
		let wide_path = wide(path);
		// SAFETY: wide_path is NUL-terminated and EncryptFileW only marks the file.
		unsafe { windows_sys::Win32::Storage::FileSystem::EncryptFileW(wide_path.as_ptr()) != 0 }
	}

	#[cfg(test)]
	pub(super) fn verify_owner_only_handle_for_test(handle: HANDLE, kind: &str) -> bool {
		verify_owner_only_handle(handle, kind).ok
	}

	#[cfg(test)]
	pub(super) fn security_label_bytes_for_test(path: &Path) -> Option<Vec<u8>> {
		let held = open_exact_with_share(
			path,
			"file",
			READ_CONTROL | FILE_READ_ATTRIBUTES,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
		)
		.ok()?;
		read_handle_security_snapshot(held.target, LABEL_SECURITY_INFORMATION, true)
			.ok()?
			.bytes
	}

	#[cfg(test)]
	pub(super) fn dacl_state_for_test(path: &Path) -> Option<(bool, u32, Vec<u8>)> {
		let held = open_exact_with_share(
			path,
			"file",
			READ_CONTROL | FILE_READ_ATTRIBUTES,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
		)
		.ok()?;
		let mut dacl = null_mut();
		let mut descriptor = null_mut();
		// SAFETY: held.target is live and the output pointers are writable until
		// the returned LocalAlloc descriptor is released below.
		let status = unsafe {
			GetSecurityInfo(
				held.target,
				SE_FILE_OBJECT,
				DACL_SECURITY_INFORMATION,
				null_mut(),
				null_mut(),
				&mut dacl,
				null_mut(),
				&mut descriptor,
			)
		};
		if status != 0 || descriptor.is_null() {
			if !descriptor.is_null() {
				// SAFETY: GetSecurityInfo allocated this descriptor with LocalAlloc.
				unsafe { LocalFree(descriptor) };
			}
			return None;
		}
		let mut control = 0u16;
		let mut revision = 0u32;
		// SAFETY: descriptor is live and both outputs are writable local scalars.
		let control_ok = unsafe {
			windows_sys::Win32::Security::GetSecurityDescriptorControl(
				descriptor,
				&mut control,
				&mut revision,
			)
		} != 0;
		let snapshot = snapshot_acl(dacl, false).ok();
		let mut inherited = 0u32;
		if !dacl.is_null() {
			// SAFETY: zero is a valid initialized representation for this output struct.
			let mut information: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
			let info_size =
				u32::try_from(size_of::<ACL_SIZE_INFORMATION>()).expect("ACL info size fits u32");
			// SAFETY: dacl is live in the descriptor and information is writable output.
			if unsafe {
				GetAclInformation(
					dacl.cast(),
					(&raw mut information).cast(),
					info_size,
					AclSizeInformation,
				)
			} != 0
			{
				for index in 0..information.AceCount {
					let mut ace: *mut c_void = null_mut();
					// SAFETY: dacl is live and ace is a writable output pointer.
					if unsafe { GetAce(dacl, index, &mut ace) } != 0 && !ace.is_null() {
						// SAFETY: the ACE header lies within the live ACL entry.
						let header = unsafe { std::ptr::read_unaligned(ace.cast::<ACE_HEADER>()) };
						if ace_header_has_inherited_flag(header) {
							inherited += 1;
						}
					}
				}
			}
		}
		// SAFETY: GetSecurityInfo allocated descriptor with LocalAlloc and all reads
		// completed above.
		unsafe { LocalFree(descriptor) };
		if !control_ok {
			return None;
		}
		let bytes = snapshot?.bytes.unwrap_or_default();
		Some((control & SE_DACL_PROTECTED != 0, inherited, bytes))
	}

	#[cfg(test)]
	pub(super) fn set_security_label_for_test(path: &Path, sddl: &str) -> bool {
		let wide_sddl: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
		let mut descriptor = null_mut();
		// SAFETY: wide_sddl is NUL-terminated and descriptor is writable output
		// storage owned until LocalFree below on success.
		if unsafe {
			windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW(
				wide_sddl.as_ptr(),
				windows_sys::Win32::Security::Authorization::SDDL_REVISION_1,
				&mut descriptor,
				null_mut(),
			)
		} == 0
		{
			return false;
		}
		let mut present = 0i32;
		let mut sacl = null_mut();
		let mut defaulted = 0i32;
		// SAFETY: descriptor is a live SDDL descriptor and all outputs are writable.
		let has_sacl = unsafe {
			windows_sys::Win32::Security::GetSecurityDescriptorSacl(
				descriptor,
				&mut present,
				&mut sacl,
				&mut defaulted,
			)
		} != 0;
		let mut applied = false;
		if has_sacl && present != 0 && !sacl.is_null() {
			if let Ok(held) = open_exact_with_share(
				path,
				"file",
				WRITE_OWNER | READ_CONTROL,
				FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			) {
				// SAFETY: held.target is live and sacl points into the live SDDL
				// descriptor, which remains allocated until after this call.
				applied = unsafe {
					SetSecurityInfo(
						held.target,
						SE_FILE_OBJECT,
						LABEL_SECURITY_INFORMATION,
						null_mut(),
						null_mut(),
						null(),
						sacl,
					)
				} == 0;
			}
		}
		// SAFETY: descriptor was allocated by ConvertString... with LocalAlloc.
		unsafe { LocalFree(descriptor) };
		applied
	}

	#[derive(PartialEq, Eq)]
	struct AclSnapshot {
		bytes: Option<Vec<u8>>,
	}

	fn snapshot_acl(
		sacl: *mut ACL,
		treat_empty_as_absent: bool,
	) -> Result<AclSnapshot, &'static str> {
		if sacl.is_null() {
			return Ok(AclSnapshot { bytes: None });
		}
		let mut information: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
		let info_size =
			u32::try_from(size_of::<ACL_SIZE_INFORMATION>()).map_err(|_| "acl_malformed")?;
		// SAFETY: sacl is live in the descriptor returned by GetSecurityInfo and
		// information is aligned writable output storage.
		if unsafe {
			GetAclInformation(
				sacl.cast(),
				(&raw mut information).cast(),
				info_size,
				AclSizeInformation,
			)
		} == 0
		{
			return Err("acl_unavailable");
		}
		if treat_empty_as_absent && information.AceCount == 0 {
			return Ok(AclSnapshot { bytes: None });
		}
		let length = usize::try_from(information.AclBytesInUse).map_err(|_| "acl_malformed")?;
		if length < size_of::<ACL>() {
			return Err("acl_malformed");
		}
		let mut bytes = vec![0u8; length];
		// SAFETY: GetAclInformation reported this live ACL extent in AclBytesInUse.
		unsafe { std::ptr::copy_nonoverlapping(sacl.cast::<u8>(), bytes.as_mut_ptr(), length) };
		Ok(AclSnapshot { bytes: Some(bytes) })
	}

	fn read_handle_security_control(
		handle: HANDLE,
		security_info: u32,
	) -> Result<u16, &'static str> {
		let mut sacl = null_mut();
		let mut descriptor = null_mut();
		// SAFETY: handle is live and the output pointers are writable until the
		// returned LocalAlloc descriptor is released below.
		let status = unsafe {
			GetSecurityInfo(
				handle,
				SE_FILE_OBJECT,
				security_info,
				null_mut(),
				null_mut(),
				null_mut(),
				&mut sacl,
				&mut descriptor,
			)
		};
		if status != 0 || descriptor.is_null() {
			if !descriptor.is_null() {
				// SAFETY: GetSecurityInfo allocated descriptor with LocalAlloc.
				unsafe { LocalFree(descriptor) };
			}
			return Err("acl_unavailable");
		}
		let mut control = 0u16;
		let mut revision = 0u32;
		// SAFETY: descriptor is live and both outputs are writable local scalars.
		let ok = unsafe {
			windows_sys::Win32::Security::GetSecurityDescriptorControl(
				descriptor,
				&mut control,
				&mut revision,
			)
		} != 0;
		// SAFETY: GetSecurityInfo allocated descriptor with LocalAlloc.
		unsafe { LocalFree(descriptor) };
		if ok {
			Ok(control)
		} else {
			Err("acl_unavailable")
		}
	}

	fn read_handle_security_snapshot(
		handle: HANDLE,
		security_info: u32,
		treat_empty_as_absent: bool,
	) -> Result<AclSnapshot, &'static str> {
		let mut sacl = null_mut();
		let mut descriptor = null_mut();
		// SAFETY: handle is live and the output pointers are writable until the
		// returned LocalAlloc descriptor is released below.
		let status = unsafe {
			GetSecurityInfo(
				handle,
				SE_FILE_OBJECT,
				security_info,
				null_mut(),
				null_mut(),
				null_mut(),
				&mut sacl,
				&mut descriptor,
			)
		};
		if status != 0 || descriptor.is_null() {
			if !descriptor.is_null() {
				// SAFETY: GetSecurityInfo allocated descriptor with LocalAlloc.
				unsafe { LocalFree(descriptor) };
			}
			return Err("acl_unavailable");
		}
		let result = snapshot_acl(sacl, treat_empty_as_absent);
		// SAFETY: GetSecurityInfo allocated descriptor with LocalAlloc and the
		// snapshot copied the ACL bytes before this release.
		unsafe { LocalFree(descriptor) };
		result
	}

	fn apply_security_sacl(
		handle: HANDLE,
		security_info: u32,
		snapshot: &AclSnapshot,
		empty_when_absent: bool,
	) -> Result<(), &'static str> {
		let Some(bytes) = snapshot.bytes.as_ref() else {
			if !empty_when_absent {
				return Ok(());
			}
			let size = u32::try_from(size_of::<ACL>()).map_err(|_| "acl_apply_failed")?;
			let words = (size as usize + size_of::<usize>() - 1) / size_of::<usize>();
			let mut buffer = vec![0usize; words];
			// SAFETY: buffer is aligned and large enough for an empty ACL.
			if unsafe { InitializeAcl(buffer.as_mut_ptr().cast::<ACL>(), size, ACL_REVISION) } == 0 {
				return Err("acl_apply_failed");
			}
			// SAFETY: handle is live and buffer is a valid initialized empty ACL.
			let status = unsafe {
				SetSecurityInfo(
					handle,
					SE_FILE_OBJECT,
					security_info,
					null_mut(),
					null_mut(),
					null(),
					buffer.as_ptr().cast::<ACL>(),
				)
			};
			return if status == 0 {
				Ok(())
			} else {
				Err("acl_apply_failed")
			};
		};
		if bytes.len() < size_of::<ACL>() {
			return Err("acl_malformed");
		}
		let words = (bytes.len() + size_of::<usize>() - 1) / size_of::<usize>();
		let mut buffer = vec![0usize; words];
		// SAFETY: buffer is aligned and large enough for the complete ACL bytes.
		unsafe {
			std::ptr::copy_nonoverlapping(
				bytes.as_ptr(),
				buffer.as_mut_ptr().cast::<u8>(),
				bytes.len(),
			)
		};
		// SAFETY: handle is live and buffer holds the complete self-relative ACL.
		let status = unsafe {
			SetSecurityInfo(
				handle,
				SE_FILE_OBJECT,
				security_info,
				null_mut(),
				null_mut(),
				null(),
				buffer.as_ptr().cast::<ACL>(),
			)
		};
		if status == 0 {
			Ok(())
		} else {
			Err("acl_apply_failed")
		}
	}

	fn copy_non_audit_sacl_policy(
		source: HANDLE,
		dest: HANDLE,
		can_copy_scope: bool,
	) -> Result<(), &'static str> {
		for info in
			[LABEL_SECURITY_INFORMATION, ATTRIBUTE_SECURITY_INFORMATION, SCOPE_SECURITY_INFORMATION]
		{
			let source_value = read_handle_security_snapshot(source, info, true)?;
			if source_value.bytes.is_some() {
				if info == SCOPE_SECURITY_INFORMATION && !can_copy_scope {
					// Preserving a central access policy scope requires
					// ACCESS_SYSTEM_SECURITY; fail closed when it cannot be copied.
					return Err("sacl_scope_unavailable");
				}
				apply_security_sacl(dest, info, &source_value, false)?;
			}
			let dest_value = read_handle_security_snapshot(dest, info, true)?;
			if dest_value != source_value {
				return Err("sacl_verify_failed");
			}
		}
		Ok(())
	}

	pub(super) fn copy_handle_security(source: HANDLE, dest: HANDLE, copy_full_sacl: bool) -> bool {
		copy_handle_security_result(source, dest, copy_full_sacl).is_ok()
	}

	fn copy_handle_security_result(
		source: HANDLE,
		dest: HANDLE,
		copy_full_sacl: bool,
	) -> Result<(), &'static str> {
		let mut owner = null_mut();
		let mut group = null_mut();
		let mut dacl = null_mut();
		let mut descriptor = null_mut();
		let info =
			OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
		// SAFETY: both handles are live and every output pointer is writable until the
		// returned LocalAlloc descriptor is released below.
		let status = unsafe {
			GetSecurityInfo(
				source,
				SE_FILE_OBJECT,
				info,
				&mut owner,
				&mut group,
				&mut dacl,
				null_mut(),
				&mut descriptor,
			)
		};
		if status != 0 || descriptor.is_null() {
			if !descriptor.is_null() {
				// SAFETY: GetSecurityInfo owns this LocalAlloc descriptor on the error path.
				unsafe { LocalFree(descriptor) };
			}
			return Err("acl_unavailable");
		}
		let mut control = 0u16;
		let mut revision = 0u32;
		// SAFETY: descriptor is live and both outputs are writable local scalars.
		if unsafe {
			windows_sys::Win32::Security::GetSecurityDescriptorControl(
				descriptor,
				&mut control,
				&mut revision,
			)
		} == 0
		{
			// SAFETY: descriptor was allocated by GetSecurityInfo with LocalAlloc.
			unsafe { LocalFree(descriptor) };
			return Err("acl_unavailable");
		}
		let source_dacl_protected = control & SE_DACL_PROTECTED != 0;
		let source_dacl = match snapshot_acl(dacl, false) {
			Ok(snapshot) => snapshot,
			Err(code) => {
				// SAFETY: descriptor was allocated by GetSecurityInfo with LocalAlloc.
				unsafe { LocalFree(descriptor) };
				return Err(code);
			},
		};
		let dacl_protection = if source_dacl_protected {
			PROTECTED_DACL_SECURITY_INFORMATION
		} else {
			UNPROTECTED_DACL_SECURITY_INFORMATION
		};
		// SAFETY: descriptor is live and its owner/group/DACL pointers remain valid
		// for this call. Mirror the source DACL's protection state so a protected
		// DACL stays exact and an unprotected one continues to inherit parent ACL
		// changes instead of inheriting the staging parent's default ACL.
		let set = unsafe {
			SetSecurityInfo(
				dest,
				SE_FILE_OBJECT,
				info | dacl_protection,
				owner,
				group,
				dacl,
				null_mut(),
			)
		};
		let mut dest_owner = null_mut();
		let mut dest_group = null_mut();
		let mut dest_dacl = null_mut();
		let mut dest_descriptor = null_mut();
		let mut verified = set == 0;
		if verified {
			let dest_status = unsafe {
				GetSecurityInfo(
					dest,
					SE_FILE_OBJECT,
					info,
					&mut dest_owner,
					&mut dest_group,
					&mut dest_dacl,
					null_mut(),
					&mut dest_descriptor,
				)
			};
			if dest_status != 0 || dest_descriptor.is_null() {
				if !dest_descriptor.is_null() {
					// SAFETY: GetSecurityInfo allocated dest_descriptor with LocalAlloc.
					unsafe { LocalFree(dest_descriptor) };
				}
				verified = false;
			} else {
				let owner_matches = match (owner.is_null(), dest_owner.is_null()) {
					(true, true) => true,
					(false, false) => unsafe { EqualSid(owner, dest_owner) != 0 },
					_ => false,
				};
				let group_matches = match (group.is_null(), dest_group.is_null()) {
					(true, true) => true,
					(false, false) => unsafe { EqualSid(group, dest_group) != 0 },
					_ => false,
				};
				let mut dest_control = 0u16;
				let mut dest_revision = 0u32;
				// SAFETY: dest_descriptor is live and both outputs are writable local
				// scalars.
				let dest_control_ok = unsafe {
					windows_sys::Win32::Security::GetSecurityDescriptorControl(
						dest_descriptor,
						&mut dest_control,
						&mut dest_revision,
					)
				} != 0;
				let dacl_protection_matches = dest_control_ok
					&& ((dest_control & SE_DACL_PROTECTED != 0) == source_dacl_protected);
				let dacl_matches = snapshot_acl(dest_dacl, false).ok().as_ref() == Some(&source_dacl);
				verified = owner_matches && group_matches && dacl_matches && dacl_protection_matches;
				// SAFETY: dest_descriptor was allocated by GetSecurityInfo with LocalAlloc.
				unsafe { LocalFree(dest_descriptor) };
			}
		}
		// SAFETY: GetSecurityInfo allocated descriptor with LocalAlloc and it is
		// released exactly once after SetSecurityInfo and ownership verification.
		unsafe { LocalFree(descriptor) };
		if !verified {
			return Err("acl_verify_failed");
		}
		if copy_full_sacl {
			let source_sacl = read_handle_security_snapshot(source, SACL_SECURITY_INFORMATION, true)?;
			let source_sacl_protected =
				read_handle_security_control(source, SACL_SECURITY_INFORMATION)? & SE_SACL_PROTECTED
					!= 0;
			let sacl_protection = if source_sacl_protected {
				PROTECTED_SACL_SECURITY_INFORMATION
			} else {
				UNPROTECTED_SACL_SECURITY_INFORMATION
			};
			apply_security_sacl(
				dest,
				SACL_SECURITY_INFORMATION | sacl_protection,
				&source_sacl,
				true,
			)?;
			// SACL_SECURITY_INFORMATION covers only audit ACEs; the integrity label,
			// resource attributes, and policy scope each need their own request.
			copy_non_audit_sacl_policy(source, dest, true)?;
			let dest_sacl = read_handle_security_snapshot(dest, SACL_SECURITY_INFORMATION, true)?;
			if dest_sacl != source_sacl {
				return Err("sacl_verify_failed");
			}
			let dest_sacl_protected =
				read_handle_security_control(dest, SACL_SECURITY_INFORMATION)? & SE_SACL_PROTECTED != 0;
			if dest_sacl_protected != source_sacl_protected {
				return Err("sacl_verify_failed");
			}
			Ok(())
		} else {
			copy_non_audit_sacl_policy(source, dest, false)
		}
	}
	pub(super) fn apply_owner_only_path_security(
		path: &Path,
		kind: &str,
	) -> NativeOwnerOnlySecurityResult {
		let mut handle = match open_owner_only_exact(path, kind, WRITE_DAC | READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		let sid = match current_user_sid() {
			Ok(sid) => sid,
			Err(()) => return NativeOwnerOnlySecurityResult::failure("acl_unavailable"),
		};
		let repair_owner = match inspect_owner_only_acl(handle.target, kind, &sid) {
			Ok(OwnerOnlyAclState::Clean) => false,
			Ok(OwnerOnlyAclState::OwnerMismatch) => true,
			Ok(OwnerOnlyAclState::RepairableMismatch) => false,
			Ok(OwnerOnlyAclState::UnsafeMismatch) => {
				return NativeOwnerOnlySecurityResult::failure("acl_verify_failed");
			},
			Err(code) => return NativeOwnerOnlySecurityResult::failure(code),
		};
		if repair_owner {
			let owner_handle =
				match open_owner_only_exact(path, kind, WRITE_OWNER | WRITE_DAC | READ_CONTROL) {
					Ok(handle) => handle,
					Err(result) => return result,
				};
			match same_file_identity(handle.target, owner_handle.target) {
				Ok(true) => handle = owner_handle,
				Ok(false) => return NativeOwnerOnlySecurityResult::failure("identity_mismatch"),
				Err(result) => return result,
			}
		}
		let applied = set_owner_only_acl(handle.target, kind, &sid, repair_owner);
		if !applied.ok {
			return applied;
		}
		let verified = verify_owner_only_handle(handle.target, kind);
		let reopened = match open_owner_only_exact(path, kind, READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		match same_file_identity(handle.target, reopened.target) {
			Ok(true) => verified,
			Ok(false) => NativeOwnerOnlySecurityResult::failure("identity_mismatch"),
			Err(result) => result,
		}
	}

	pub(super) fn repair_config_file_permissions(
		_: &Path,
		_: &ExactFileIdentity,
		_: u32,
		_: bool,
	) -> NativePermissionRepairResult {
		NativePermissionRepairResult::refused("unsupported_platform")
	}

	pub(super) fn verify_owner_only_path_security(
		path: &Path,
		kind: &str,
	) -> NativeOwnerOnlySecurityResult {
		let handle = match open_owner_only_exact(path, kind, READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		verify_owner_only_handle(handle.target, kind)
	}
	pub(super) fn verify_owner_only_path_security_expected(
		path: &Path,
		kind: &str,
		expected_dev: u64,
		expected_ino: u64,
	) -> NativeOwnerOnlySecurityResult {
		let handle = match open_owner_only_exact(path, kind, READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut initial_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle.target, &mut initial_information) } == 0 {
			return NativeOwnerOnlySecurityResult::failure(last_error_code());
		}
		if !expected_handle_identity_matches(&initial_information, expected_dev, expected_ino) {
			return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
		}
		let verified = verify_owner_only_handle(handle.target, kind);
		// SAFETY: zero is a valid initialized representation for this output struct.
		let mut final_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle.target, &mut final_information) } == 0 {
			return NativeOwnerOnlySecurityResult::failure(last_error_code());
		}
		if !expected_handle_identity_matches(&final_information, expected_dev, expected_ino) {
			return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
		}
		let reopened = match open_owner_only_exact(path, kind, READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		let mut rebound_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(reopened.target, &mut rebound_information) } == 0 {
			return NativeOwnerOnlySecurityResult::failure(last_error_code());
		}
		if !expected_handle_identity_matches(&rebound_information, expected_dev, expected_ino) {
			return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
		}
		verified
	}

	fn expected_handle_identity_matches(
		information: &BY_HANDLE_FILE_INFORMATION,
		expected_dev: u64,
		expected_ino: u64,
	) -> bool {
		let ino =
			(u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
		u64::from(information.dwVolumeSerialNumber) == expected_dev && ino == expected_ino
	}

	pub(super) fn repair_owner_only_path_security_expected(
		path: &Path,
		kind: &str,
		expected_dev: u64,
		expected_ino: u64,
	) -> NativeOwnerOnlySecurityResult {
		let mut handle = match open_owner_only_exact(path, kind, WRITE_DAC | READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle.target, &mut information) } == 0 {
			return NativeOwnerOnlySecurityResult::failure(last_error_code());
		}
		if !expected_handle_identity_matches(&information, expected_dev, expected_ino) {
			return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
		}
		let sid = match current_user_sid() {
			Ok(sid) => sid,
			Err(()) => return NativeOwnerOnlySecurityResult::failure("acl_unavailable"),
		};
		let (requires_apply, repair_owner) = match inspect_owner_only_acl(handle.target, kind, &sid) {
			Ok(OwnerOnlyAclState::Clean) => (false, false),
			Ok(OwnerOnlyAclState::OwnerMismatch) => (true, true),
			Ok(OwnerOnlyAclState::RepairableMismatch) => (true, false),
			Ok(OwnerOnlyAclState::UnsafeMismatch) => {
				return NativeOwnerOnlySecurityResult::failure("acl_verify_failed");
			},
			Err(code) => return NativeOwnerOnlySecurityResult::failure(code),
		};
		if repair_owner {
			let owner_handle =
				match open_owner_only_exact(path, kind, WRITE_OWNER | WRITE_DAC | READ_CONTROL) {
					Ok(handle) => handle,
					Err(result) => return result,
				};
			let mut owner_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			if unsafe { GetFileInformationByHandle(owner_handle.target, &mut owner_information) } == 0
			{
				return NativeOwnerOnlySecurityResult::failure(last_error_code());
			}
			if !expected_handle_identity_matches(&owner_information, expected_dev, expected_ino) {
				return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
			}
			handle = owner_handle;
		}
		if requires_apply {
			let applied = set_owner_only_acl(handle.target, kind, &sid, repair_owner);
			if !applied.ok {
				return applied;
			}
		}
		let mut final_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle.target, &mut final_information) } == 0 {
			return NativeOwnerOnlySecurityResult::failure(last_error_code());
		}
		if !expected_handle_identity_matches(&final_information, expected_dev, expected_ino) {
			return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
		}
		let verified = verify_owner_only_handle(handle.target, kind);
		let reopened = match open_owner_only_exact(path, kind, READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		let mut rebound_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(reopened.target, &mut rebound_information) } == 0 {
			return NativeOwnerOnlySecurityResult::failure(last_error_code());
		}
		if !expected_handle_identity_matches(&rebound_information, expected_dev, expected_ino) {
			return NativeOwnerOnlySecurityResult::failure("identity_mismatch");
		}
		verified
	}

	fn uv_osfhandle(caller_fd: i32) -> Option<isize> {
		let module = unsafe { GetModuleHandleW(null()) };
		if module.is_null() {
			return None;
		}
		let procedure = unsafe { GetProcAddress(module, b"uv_get_osfhandle\0".as_ptr()) };
		if procedure.is_null() {
			return None;
		}
		// SAFETY: `uv_get_osfhandle` is libuv's C ABI descriptor conversion exported
		// by Node-compatible hosts. Its descriptor table belongs to the host that
		// supplied `caller_fd`, unlike this addon's CRT table.
		let conversion: UvGetOsfhandle = unsafe { std::mem::transmute(procedure) };
		Some(unsafe { conversion(caller_fd) })
	}

	fn retained_caller_handle(caller_fd: i32) -> Result<HeldExact, NativeOwnerOnlySecurityResult> {
		if caller_fd < 0 {
			return Err(NativeOwnerOnlySecurityResult::failure("identity_unavailable"));
		}
		let Some(raw_handle) = uv_osfhandle(caller_fd) else {
			return Err(NativeOwnerOnlySecurityResult::failure("identity_unavailable"));
		};
		if raw_handle == -1 {
			return Err(NativeOwnerOnlySecurityResult::failure("identity_unavailable"));
		}
		let handle = raw_handle as HANDLE;
		if handle.is_null() || handle == INVALID_HANDLE_VALUE {
			return Err(NativeOwnerOnlySecurityResult::failure("identity_unavailable"));
		}
		let process = unsafe { GetCurrentProcess() };
		let mut retained = INVALID_HANDLE_VALUE;
		if unsafe {
			DuplicateHandle(process, handle, process, &mut retained, 0, 0, DUPLICATE_SAME_ACCESS)
		} == 0
		{
			return Err(NativeOwnerOnlySecurityResult::failure("identity_unavailable"));
		}
		Ok(HeldExact { target: retained, ancestors: Vec::new() })
	}

	fn same_file_identity(
		left: HANDLE,
		right: HANDLE,
	) -> Result<bool, NativeOwnerOnlySecurityResult> {
		let mut left_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		let mut right_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(left, &mut left_information) } == 0
			|| unsafe { GetFileInformationByHandle(right, &mut right_information) } == 0
		{
			return Err(NativeOwnerOnlySecurityResult::failure("identity_unavailable"));
		}
		Ok(left_information.dwVolumeSerialNumber == right_information.dwVolumeSerialNumber
			&& left_information.nFileIndexHigh == right_information.nFileIndexHigh
			&& left_information.nFileIndexLow == right_information.nFileIndexLow)
	}

	fn checked_caller_handle(
		path: &Path,
		kind: &str,
		caller_fd: i32,
		desired_access: u32,
	) -> Result<(HeldExact, HeldExact), NativeOwnerOnlySecurityResult> {
		let caller = retained_caller_handle(caller_fd)?;
		let path_handle = open_owner_only_exact(path, kind, desired_access)?;
		if !same_file_identity(path_handle.target, caller.target)? {
			return Err(NativeOwnerOnlySecurityResult::failure("identity_mismatch"));
		}
		Ok((path_handle, caller))
	}

	pub(super) fn apply_owner_only_fd_security(
		path: &Path,
		kind: &str,
		caller_fd: i32,
	) -> NativeOwnerOnlySecurityResult {
		let (mut path_handle, caller) =
			match checked_caller_handle(path, kind, caller_fd, READ_CONTROL | WRITE_DAC) {
				Ok(handles) => handles,
				Err(result) => return result,
			};
		let sid = match current_user_sid() {
			Ok(sid) => sid,
			Err(()) => return NativeOwnerOnlySecurityResult::failure("acl_unavailable"),
		};
		let (requires_apply, repair_owner) =
			match inspect_owner_only_acl(path_handle.target, kind, &sid) {
				Ok(OwnerOnlyAclState::Clean) => (false, false),
				Ok(OwnerOnlyAclState::OwnerMismatch) => (true, true),
				Ok(OwnerOnlyAclState::RepairableMismatch) => (true, false),
				Ok(OwnerOnlyAclState::UnsafeMismatch) => {
					return NativeOwnerOnlySecurityResult::failure("acl_verify_failed");
				},
				Err(code) => return NativeOwnerOnlySecurityResult::failure(code),
			};
		if repair_owner {
			let owner_handle =
				match open_owner_only_exact(path, kind, READ_CONTROL | WRITE_DAC | WRITE_OWNER) {
					Ok(handle) => handle,
					Err(result) => return result,
				};
			match same_file_identity(owner_handle.target, caller.target) {
				Ok(true) => path_handle = owner_handle,
				Ok(false) => return NativeOwnerOnlySecurityResult::failure("identity_mismatch"),
				Err(result) => return result,
			}
		}
		if requires_apply {
			let applied = set_owner_only_acl(path_handle.target, kind, &sid, repair_owner);
			if !applied.ok {
				return applied;
			}
		}
		match same_file_identity(path_handle.target, caller.target) {
			Ok(true) => {},
			Ok(false) => return NativeOwnerOnlySecurityResult::failure("identity_mismatch"),
			Err(result) => return result,
		}
		let reopened = match open_owner_only_exact(path, kind, READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		match same_file_identity(reopened.target, caller.target) {
			Ok(true) => verify_owner_only_handle(path_handle.target, kind),
			Ok(false) => NativeOwnerOnlySecurityResult::failure("identity_mismatch"),
			Err(result) => result,
		}
	}

	pub(super) fn verify_owner_only_fd_security(
		path: &Path,
		kind: &str,
		caller_fd: i32,
	) -> NativeOwnerOnlySecurityResult {
		let (path_handle, caller) = match checked_caller_handle(path, kind, caller_fd, READ_CONTROL) {
			Ok(handles) => handles,
			Err(result) => return result,
		};
		let verified = verify_owner_only_handle(path_handle.target, kind);
		match same_file_identity(path_handle.target, caller.target) {
			Ok(true) => {},
			Ok(false) => return NativeOwnerOnlySecurityResult::failure("identity_mismatch"),
			Err(result) => return result,
		}
		let reopened = match open_owner_only_exact(path, kind, READ_CONTROL) {
			Ok(handle) => handle,
			Err(result) => return result,
		};
		match same_file_identity(reopened.target, caller.target) {
			Ok(true) => verified,
			Ok(false) => NativeOwnerOnlySecurityResult::failure("identity_mismatch"),
			Err(result) => result,
		}
	}
	#[cfg(test)]
	mod tests {
		use std::{
			path::PathBuf,
			sync::atomic::{AtomicU64, Ordering},
		};

		use super::{
			ACE_HEADER, FILE_ALL_ACCESS, FILE_READ_DATA, GENERIC_ALL, INHERITED_ACE,
			ace_header_has_inherited_flag, exact_remove_directory_tree_with_mode,
			owner_only_ace_mask_is_safe, resolve_sid_to_principal, snapshot_directory_tree,
		};

		static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

		#[test]
		fn sid_to_principal_resolves_local_system_account() {
			let principal =
				resolve_sid_to_principal(super::super::WINDOWS_LOCAL_SYSTEM_SID.0.as_slice());
			// Account names are localized, but the resolved domain/name shape is stable.
			let (domain, name) = principal.split_once('\\').expect("resolved DOMAIN\\name");
			assert!(!domain.is_empty());
			assert!(!name.is_empty());
			assert!(!principal.starts_with("S-1-"));
		}

		#[test]
		fn sid_to_principal_falls_back_to_unmapped_sid_string() {
			let mut sid = vec![1, 5, 0, 0, 0, 0, 0, 5];
			for sub_authority in [21u32, u32::MAX, u32::MAX, u32::MAX, u32::MAX - 1] {
				sid.extend_from_slice(&sub_authority.to_le_bytes());
			}
			assert_eq!(
				resolve_sid_to_principal(&sid),
				"S-1-5-21-4294967295-4294967295-4294967295-4294967294"
			);
		}

		#[test]
		fn sid_to_principal_rejects_truncated_sid_without_calling_windows() {
			assert!(resolve_sid_to_principal(&[]).is_empty());
			assert!(resolve_sid_to_principal(&[1, 1, 0, 0, 0, 0, 0, 5]).is_empty());
		}

		#[test]
		fn inherited_flag_distinguishes_inheritance_from_audit_and_propagation_flags() {
			for (flags, expected) in
				[(0, false), (0x0f, false), (0x80, false), (0x10, true), (0x9f, true)]
			{
				assert_eq!(
					ace_header_has_inherited_flag(ACE_HEADER {
						AceType:  0,
						AceFlags: flags,
						AceSize:  4,
					}),
					expected,
					"ACE flags {flags:#x}"
				);
			}
			assert_eq!(INHERITED_ACE, 0x10);
		}

		struct TempDir(PathBuf);

		impl TempDir {
			fn new() -> Self {
				let path = std::env::temp_dir().join(format!(
					"gjc-lock-retirement-collision-{}-{}",
					std::process::id(),
					NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
				));
				std::fs::create_dir(&path).expect("create lock-retirement temp directory");
				Self(path)
			}
		}

		impl Drop for TempDir {
			fn drop(&mut self) {
				let _ = std::fs::remove_dir_all(&self.0);
			}
		}

		#[test]
		fn owner_only_ace_mask_accepts_legacy_and_current_full_access_masks() {
			assert!(owner_only_ace_mask_is_safe(GENERIC_ALL));
			assert!(owner_only_ace_mask_is_safe(FILE_ALL_ACCESS));
		}

		#[test]
		fn owner_only_ace_mask_rejects_partial_and_combined_masks() {
			assert!(!owner_only_ace_mask_is_safe(FILE_ALL_ACCESS & !FILE_READ_DATA));
			assert!(!owner_only_ace_mask_is_safe(GENERIC_ALL | FILE_READ_DATA));
		}

		#[test]
		fn retirement_collision_preserves_canonical_owner_metadata() {
			let root = TempDir::new();
			let canonical = root.0.join("index.jsonl.lock");
			let retired = root.0.join("index.jsonl.lock.removing");
			std::fs::create_dir(&canonical).expect("create canonical lock");
			std::fs::write(canonical.join("info"), b"canonical-owner").expect("write canonical owner");
			std::fs::create_dir(&retired).expect("create occupied retirement path");
			std::fs::write(retired.join("info"), b"predecessor-owner")
				.expect("write predecessor owner");

			let snapshot = snapshot_directory_tree(&canonical)
				.snapshot
				.expect("snapshot canonical lock");
			let result = exact_remove_directory_tree_with_mode(&canonical, &snapshot, None, true);
			assert!(!result.ok);
			assert_eq!(result.code.as_deref(), Some("quarantine_collision"));
			assert_eq!(
				std::fs::read(canonical.join("info")).expect("canonical owner remains"),
				b"canonical-owner"
			);
			assert_eq!(
				std::fs::read(retired.join("info")).expect("predecessor owner remains"),
				b"predecessor-owner"
			);
		}

		#[test]
		fn generic_removal_does_not_reserve_the_lock_retirement_name() {
			let root = TempDir::new();
			let canonical = root.0.join("plugin");
			let retired = root.0.join("plugin.removing");
			std::fs::create_dir(&canonical).expect("create generic tree");
			std::fs::write(canonical.join("payload"), b"generic payload")
				.expect("write generic payload");
			std::fs::create_dir(&retired).expect("create occupied retirement path");
			std::fs::write(retired.join("payload"), b"unrelated retirement")
				.expect("write unrelated payload");

			let snapshot = snapshot_directory_tree(&canonical)
				.snapshot
				.expect("snapshot generic tree");
			let result = exact_remove_directory_tree_with_mode(&canonical, &snapshot, None, false);
			assert!(result.ok);
			assert!(!canonical.exists());
			assert_eq!(
				std::fs::read(retired.join("payload")).expect("unrelated payload remains"),
				b"unrelated retirement"
			);
		}
	}
	fn hex_digest(digest: [u8; 32]) -> String {
		digest.iter().map(|byte| format!("{byte:02x}")).collect()
	}

	fn directory_names(handle: HANDLE) -> Result<Vec<(String, OsString)>, &'static str> {
		let mut names = Vec::new();
		let mut restart_scan = 1u8;
		loop {
			let mut buffer = vec![0u8; 64 * 1024];
			// SAFETY: zero is a valid initial NT I/O status block and the kernel writes it
			// only through this exclusive, properly aligned mutable reference.
			let mut status: IoStatusBlock = unsafe { std::mem::zeroed() };
			// SAFETY: `handle` remains open, `buffer` is writable for its checked u32
			// length, and `status` outlives the synchronous NT call.
			let result = unsafe {
				NtQueryDirectoryFile(
					handle,
					null_mut(),
					null_mut(),
					null_mut(),
					&mut status,
					buffer.as_mut_ptr().cast(),
					buffer.len() as u32,
					FILE_ID_BOTH_DIRECTORY_INFORMATION,
					0,
					null_mut(),
					restart_scan,
				)
			};
			restart_scan = 0;
			if result == STATUS_NO_MORE_FILES {
				return Ok(names);
			}
			if result < 0 && result != STATUS_BUFFER_OVERFLOW {
				return Err("io_error");
			}
			if status.information > buffer.len() {
				return Err("io_error");
			}
			let used = status.information;
			if used == 0 {
				return if result == 0 {
					Ok(names)
				} else {
					Err("io_error")
				};
			}
			let minimum = std::mem::offset_of!(FileIdBothDirectoryInformation, file_name);
			let name_length_offset =
				std::mem::offset_of!(FileIdBothDirectoryInformation, file_name_length);
			let mut offset = 0usize;
			while offset < used {
				let available = used.checked_sub(offset).ok_or("io_error")?;
				if available < minimum {
					return Err("io_error");
				}
				let next = u32::from_le_bytes(
					buffer[offset..offset.checked_add(size_of::<u32>()).ok_or("io_error")?]
						.try_into()
						.map_err(|_| "io_error")?,
				) as usize;
				let record_size = if next == 0 {
					available
				} else if next >= minimum && next <= available {
					next
				} else {
					return Err("io_error");
				};
				let length_start = offset.checked_add(name_length_offset).ok_or("io_error")?;
				let length_end = length_start
					.checked_add(size_of::<u32>())
					.ok_or("io_error")?;
				let length = u32::from_le_bytes(
					buffer
						.get(length_start..length_end)
						.ok_or("io_error")?
						.try_into()
						.map_err(|_| "io_error")?,
				) as usize;
				if length % size_of::<u16>() != 0 || length > record_size - minimum {
					return Err("io_error");
				}
				let name_start = offset.checked_add(minimum).ok_or("io_error")?;
				let name_end = name_start.checked_add(length).ok_or("io_error")?;
				let units = buffer
					.get(name_start..name_end)
					.ok_or("io_error")?
					.chunks_exact(size_of::<u16>())
					.map(|bytes| u16::from_le_bytes([bytes[0], bytes[1]]))
					.collect::<Vec<_>>();
				let name = String::from_utf16(&units).map_err(|_| "not_utf8")?;
				if name != "." && name != ".." {
					names.push((name, OsString::from_wide(&units)));
				}
				if next == 0 {
					break;
				}
				offset = offset.checked_add(next).ok_or("io_error")?;
			}
		}
	}

	fn tree_entry(
		handle: HANDLE,
		relative_path: String,
		kind: &str,
	) -> Result<NativeDirectoryTreeEntry, &'static str> {
		let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
		if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
			return Err(last_error_code());
		}
		let attributes = information.dwFileAttributes;
		if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return Err("reparse_point");
		}
		let is_directory = attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
		if (kind == "directory") != is_directory {
			return Err("unsupported_entry");
		}
		// Tree snapshots represent only default data. Reject other streams on
		// the very handle whose identity we record or revalidate before detach.
		if is_directory {
			if !windows_handle_streams_empty(handle, true) {
				return Err("named_stream_unsupported");
			}
		} else {
			if information.nNumberOfLinks != 1 {
				return Err("hard_link_unsupported");
			}
			windows_reject_handle_named_streams(handle)?;
		}
		let ino =
			(u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
		let size = (u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow);
		// Bun's BigIntStats.ctimeNs exposes NTFS ChangeTime, not LastWriteTime.
		// The snapshot must carry the same metadata generation the GC compares
		// against, including after a rename leaves mtime and ctime distinct.
		let basic = handle_basic_info(handle).ok_or("io_error")?;
		let mtime_ns = windows_filetime_to_unix_ns(i128::from(basic.LastWriteTime));
		let ctime_ns = windows_filetime_to_unix_ns(i128::from(basic.ChangeTime));
		Ok(NativeDirectoryTreeEntry {
			relative_path,
			kind: kind.to_owned(),
			dev: u64::from(information.dwVolumeSerialNumber).to_string(),
			quarantine_dev: None,
			ino: ino.to_string(),
			nlink: information.nNumberOfLinks.to_string(),
			size: size.to_string(),
			mtime_ns: mtime_ns.to_string(),
			ctime_ns: ctime_ns.to_string(),
			sha256: if is_directory {
				None
			} else {
				Some(hex_digest(digest_handle(handle)?))
			},
		})
	}

	/// Closes one Win32 handle on every return, including `?` error paths.
	/// Tree snapshot and removal used to `CloseHandle` only after a later
	/// check. A sharing violation or hard-link rejection then leaked the child
	/// handle inside this process, so the same staging directory stayed
	/// undeletable (`sharing_violation`) and unrenameable (`access_denied`).
	struct CloseOnDrop(HANDLE);

	impl Drop for CloseOnDrop {
		fn drop(&mut self) {
			if !self.0.is_null() {
				// SAFETY: the handle was opened by this module and is not used
				// again after this guard drops.
				unsafe { CloseHandle(self.0) };
			}
		}
	}

	impl CloseOnDrop {
		const fn get(&self) -> HANDLE {
			self.0
		}
	}

	/// Open one snapshot child, first as a file and then as a directory. When
	/// both opens fail, the reported code comes from
	/// [`snapshot_child_open_failure`], so a held, denied, or delete-pending
	/// file child is not misreported as the directory reopen's failure.
	fn open_snapshot_child(
		parent: HANDLE,
		name: &std::ffi::OsStr,
	) -> Result<(CloseOnDrop, &'static str), &'static str> {
		let access = FILE_READ_ATTRIBUTES | FILE_READ_DATA;
		let share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
		let (child, kind) = match open_relative_with_share_status(parent, name, access, false, share)
		{
			Ok(child) => (child, "file"),
			Err(file_status) => {
				match open_relative_with_share_status(parent, name, access, true, share) {
					Ok(child) => (child, "directory"),
					Err(directory_status) => {
						return Err(ntstatus_code(snapshot_child_open_failure(
							file_status,
							directory_status,
						)));
					},
				}
			},
		};
		Ok((CloseOnDrop(child), kind))
	}

	fn snapshot_tree_handle(
		handle: HANDLE,
		relative: &str,
		entries: &mut Vec<NativeDirectoryTreeEntry>,
	) -> Result<(), &'static str> {
		entries.push(tree_entry(handle, relative.to_owned(), "directory")?);
		let mut names = directory_names(handle)?;
		names.sort_by(|left, right| left.0.cmp(&right.0));
		for (name, name_os) in names {
			let child_relative = if relative.is_empty() {
				name
			} else {
				format!("{relative}/{name}")
			};
			// `CloseOnDrop` closes the child on every exit, including `?`.
			let (child, kind) = open_snapshot_child(handle, &name_os)?;
			let attributes = handle_attributes(child.get())?;
			if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
				return Err("reparse_point");
			}
			if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
				snapshot_tree_handle(child.get(), &child_relative, entries)?;
			} else {
				entries.push(tree_entry(child.get(), child_relative, kind)?);
			}
		}
		Ok(())
	}

	fn directory_handle_is_empty(handle: HANDLE) -> Result<bool, &'static str> {
		let mut restart_scan = 1u8;
		loop {
			let mut buffer = vec![0u8; 1024];
			// SAFETY: zero is a valid initial NT I/O status block and the kernel writes it
			// only through this exclusive, properly aligned mutable reference.
			let mut status: IoStatusBlock = unsafe { std::mem::zeroed() };
			// SAFETY: `handle` remains open, `buffer` is writable for its checked u32
			// length, and `status` outlives the synchronous NT call. Requesting a single
			// record bounds enumeration without accumulating directory names.
			let result = unsafe {
				NtQueryDirectoryFile(
					handle,
					null_mut(),
					null_mut(),
					null_mut(),
					&mut status,
					buffer.as_mut_ptr().cast(),
					buffer.len() as u32,
					FILE_ID_BOTH_DIRECTORY_INFORMATION,
					1,
					null_mut(),
					restart_scan,
				)
			};
			restart_scan = 0;
			if result == STATUS_NO_MORE_FILES {
				return Ok(true);
			}
			if result < 0 || status.information > buffer.len() {
				return Err("io_error");
			}
			let used = status.information;
			if used == 0 {
				return Err("io_error");
			}
			let minimum = std::mem::offset_of!(FileIdBothDirectoryInformation, file_name);
			let name_length_offset =
				std::mem::offset_of!(FileIdBothDirectoryInformation, file_name_length);
			if used < minimum {
				return Err("io_error");
			}
			let length_end = name_length_offset
				.checked_add(size_of::<u32>())
				.ok_or("io_error")?;
			let name_length = u32::from_le_bytes(
				buffer
					.get(name_length_offset..length_end)
					.ok_or("io_error")?
					.try_into()
					.map_err(|_| "io_error")?,
			) as usize;
			if name_length % size_of::<u16>() != 0 || name_length > used - minimum {
				return Err("io_error");
			}
			let name_end = minimum.checked_add(name_length).ok_or("io_error")?;
			let name = buffer.get(minimum..name_end).ok_or("io_error")?;
			if name == [b'.', 0] || name == [b'.', 0, b'.', 0] {
				continue;
			}
			return Ok(false);
		}
	}

	fn tree_entry_matches(
		handle: HANDLE,
		expected: &NativeDirectoryTreeEntry,
	) -> Result<bool, &'static str> {
		let attributes = handle_attributes(handle)?;
		if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return Ok(false);
		}
		let kind = if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
			"directory"
		} else {
			"file"
		};
		let actual = tree_entry(handle, expected.relative_path.clone(), kind)?;
		Ok(actual.kind == expected.kind
			&& actual.dev == expected.dev
			&& actual.ino == expected.ino
			&& (kind == "directory"
				|| (actual.size == expected.size
					&& actual.mtime_ns == expected.mtime_ns
					&& actual.sha256 == expected.sha256)))
	}

	fn expected_tree_entry<'a>(
		expected: &'a [NativeDirectoryTreeEntry],
		relative: &str,
	) -> Option<&'a NativeDirectoryTreeEntry> {
		expected
			.iter()
			.find(|entry| entry.relative_path == relative)
	}

	fn tree_quarantine_name(expected: &NativeDirectoryTreeEntry) -> String {
		let mut material = expected.relative_path.as_bytes().to_vec();
		material.push(0);
		material.extend_from_slice(
			expected
				.quarantine_dev
				.as_deref()
				.unwrap_or(&expected.dev)
				.as_bytes(),
		);
		material.push(0);
		material.extend_from_slice(expected.ino.as_bytes());
		format!(".pi-tree-detached-{}", hex_digest(sha256(&material)))
	}

	fn expected_quarantined_tree_entry<'a>(
		expected: &'a [NativeDirectoryTreeEntry],
		relative: &str,
		name: &str,
	) -> Option<&'a NativeDirectoryTreeEntry> {
		if !name.starts_with(".pi-tree-detached-") {
			return None;
		}
		let mut matching = expected.iter().filter(|entry| {
			let parent_matches = entry
				.relative_path
				.rsplit_once('/')
				.map_or(relative.is_empty(), |(parent, _)| parent == relative);
			!entry.relative_path.is_empty() && parent_matches && tree_quarantine_name(entry) == name
		});
		let entry = matching.next()?;
		matching.next().is_none().then_some(entry)
	}

	fn quarantine_tree_child(
		handle: HANDLE,
		parent: HANDLE,
		expected: &NativeDirectoryTreeEntry,
	) -> Result<(), &'static str> {
		let name: Vec<u16> = tree_quarantine_name(expected).encode_utf16().collect();
		rename_handle(handle, parent, &name, false)
	}

	/// Opens a directory with DELETE for its own quarantine or delete. Sharing
	/// only READ denies concurrent DELETE/WRITE, matching the file child
	/// opens, so the identity proven on this handle is the object removed.
	fn open_directory_for_delete(
		parent: HANDLE,
		name: &std::ffi::OsStr,
	) -> Result<HANDLE, &'static str> {
		open_relative_with_share(
			parent,
			name,
			FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | 0x0001_0000,
			true,
			FILE_SHARE_READ,
		)
	}

	fn set_handle_attributes(handle: HANDLE, attributes: u32) -> Result<(), &'static str> {
		let mut basic = FILE_BASIC_INFO {
			CreationTime:   0,
			LastAccessTime: 0,
			LastWriteTime:  0,
			ChangeTime:     0,
			FileAttributes: attributes,
		};
		if unsafe {
			SetFileInformationByHandle(
				handle,
				FileBasicInfo,
				(&raw mut basic).cast(),
				size_of::<FILE_BASIC_INFO>() as u32,
			)
		} == 0
		{
			return Err(last_error_code());
		}
		Ok(())
	}

	fn delete_handle(handle: HANDLE) -> Result<(), &'static str> {
		let original_attributes = handle_attributes(handle)?;
		let readonly = original_attributes & FILE_ATTRIBUTE_READONLY != 0;
		if readonly {
			set_handle_attributes(handle, original_attributes & !FILE_ATTRIBUTE_READONLY)?;
		}
		let mut disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
		if unsafe {
			SetFileInformationByHandle(
				handle,
				FileDispositionInfo,
				(&raw mut disposition).cast(),
				size_of::<FILE_DISPOSITION_INFO>() as u32,
			)
		} == 0
		{
			let code = last_error_code();
			if readonly && set_handle_attributes(handle, original_attributes).is_err() {
				return Err("restore_failed");
			}
			return Err(code);
		}
		Ok(())
	}

	/// Validate the complete retained tree before any handle rename or deletion.
	/// Entries absent from the snapshot subset may have been removed by an
	/// earlier attempt; every entry that remains must still map uniquely to its
	/// logical snapshot identity, including deterministic child quarantine
	/// names.
	fn validate_tree_handle(
		handle: HANDLE,
		relative: &str,
		expected: &[NativeDirectoryTreeEntry],
	) -> Result<(), &'static str> {
		let mut names = directory_names(handle)?;
		names.sort_by(|left, right| left.0.cmp(&right.0));
		let mut seen = std::collections::BTreeSet::new();
		for (name, name_os) in names {
			let direct_relative = if relative.is_empty() {
				name.clone()
			} else {
				format!("{relative}/{name}")
			};
			let expected_direct = expected_tree_entry(expected, &direct_relative);
			let expected_quarantined = expected_quarantined_tree_entry(expected, relative, &name);
			let expected_child = match (expected_direct, expected_quarantined) {
				(Some(entry), None) | (None, Some(entry)) => entry,
				_ => return Err("identity_mismatch"),
			};
			if !seen.insert(expected_child.relative_path.clone()) {
				return Err("identity_mismatch");
			}
			let directory = expected_child.kind == "directory";
			let child = CloseOnDrop(open_relative(
				handle,
				&name_os,
				FILE_READ_ATTRIBUTES | FILE_READ_DATA,
				directory,
			)?);
			let result = if !tree_entry_matches(child.get(), expected_child)? {
				Err("identity_mismatch")
			} else if directory {
				validate_tree_handle(child.get(), &expected_child.relative_path, expected)
			} else {
				Ok(())
			};
			result?;
		}
		Ok(())
	}

	fn remove_tree_handle(
		handle: HANDLE,
		relative: &str,
		expected: &[NativeDirectoryTreeEntry],
	) -> Result<(), &'static str> {
		let mut names = directory_names(handle)?;
		names.sort_by(|left, right| left.0.cmp(&right.0));
		let mut seen = std::collections::BTreeSet::new();
		for (name, name_os) in names {
			let direct_relative = if relative.is_empty() {
				name.clone()
			} else {
				format!("{relative}/{name}")
			};
			let expected_child = expected_tree_entry(expected, &direct_relative)
				.or_else(|| expected_quarantined_tree_entry(expected, relative, &name))
				.ok_or("identity_mismatch")?;
			if !seen.insert(expected_child.relative_path.clone()) {
				return Err("identity_mismatch");
			}
			let directory = expected_child.kind == "directory";
			let quarantine_name = tree_quarantine_name(expected_child);
			let already_quarantined = name == quarantine_name;
			if !directory {
				let child = CloseOnDrop(open_relative_with_share(
					handle,
					&name_os,
					FILE_READ_ATTRIBUTES | FILE_READ_DATA | FILE_WRITE_ATTRIBUTES | 0x0001_0000,
					false,
					FILE_SHARE_READ,
				)?);
				if !tree_entry_matches(child.get(), expected_child)? {
					return Err("identity_mismatch");
				}
				if !already_quarantined {
					quarantine_tree_child(child.get(), handle, expected_child)?;
				}
				if !tree_entry_matches(child.get(), expected_child)? {
					return Err("identity_mismatch");
				}
				delete_handle(child.get())?;
				continue;
			}
			// A rename inside a directory makes the I/O manager open that directory
			// as the rename target without FILE_SHARE_DELETE. Holding the same
			// directory with DELETE access therefore makes every child quarantine
			// fail with a sharing violation. Only hold DELETE while renaming or
			// deleting the directory itself, and traverse it through a handle
			// without DELETE; each reopen is identity-checked by dev/ino.
			// DELETE handles deny external DELETE so the object cannot be renamed
			// away and substituted between the identity check and the delete.
			let quarantine_os = std::ffi::OsString::from(quarantine_name.as_str());
			if !already_quarantined {
				let child = CloseOnDrop(open_directory_for_delete(handle, &name_os)?);
				if !tree_entry_matches(child.get(), expected_child)? {
					return Err("identity_mismatch");
				}
				quarantine_tree_child(child.get(), handle, expected_child)?;
				if !tree_entry_matches(child.get(), expected_child)? {
					return Err("identity_mismatch");
				}
			}
			{
				let traversal = CloseOnDrop(open_relative(
					handle,
					&quarantine_os,
					FILE_READ_ATTRIBUTES | FILE_READ_DATA,
					true,
				)?);
				if !tree_entry_matches(traversal.get(), expected_child)? {
					return Err("identity_mismatch");
				}
				remove_tree_handle(traversal.get(), &expected_child.relative_path, expected)?;
			}
			let child = CloseOnDrop(open_directory_for_delete(handle, &quarantine_os)?);
			if !tree_entry_matches(child.get(), expected_child)? {
				return Err("identity_mismatch");
			}
			delete_handle(child.get())?;
		}
		Ok(())
	}

	pub(super) fn snapshot_empty_directory(path: &Path) -> NativeDirectoryTreeResult {
		let root = match open_exact(path, "directory", FILE_READ_ATTRIBUTES | FILE_READ_DATA) {
			Ok(root) => root,
			Err(result) => {
				return NativeDirectoryTreeResult::failure(
					result.code.as_deref().unwrap_or("io_error"),
				);
			},
		};
		let initial_entry = match tree_entry(root.target, String::new(), "directory") {
			Ok(entry) => entry,
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		};
		match directory_handle_is_empty(root.target) {
			Ok(true) => {},
			Ok(false) => return NativeDirectoryTreeResult::failure("directory_not_empty"),
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		}

		let reopened = match open_exact(path, "directory", FILE_READ_ATTRIBUTES | FILE_READ_DATA) {
			Ok(reopened) => reopened,
			Err(result) => {
				return NativeDirectoryTreeResult::failure(
					result.code.as_deref().unwrap_or("io_error"),
				);
			},
		};
		let (Some(parent), Some(reopened_parent)) = (root.parent(), reopened.parent()) else {
			return NativeDirectoryTreeResult::failure("identity_mismatch");
		};
		match handles_same_object_checked(parent, reopened_parent) {
			Ok(true) => {},
			Ok(false) => return NativeDirectoryTreeResult::failure("identity_mismatch"),
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		}
		match handles_same_object_checked(root.target, reopened.target) {
			Ok(true) => {},
			Ok(false) => return NativeDirectoryTreeResult::failure("identity_mismatch"),
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		}
		match directory_handle_is_empty(root.target) {
			Ok(true) => {},
			Ok(false) => return NativeDirectoryTreeResult::failure("directory_not_empty"),
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		}
		let current_entry = match tree_entry(root.target, String::new(), "directory") {
			Ok(entry) => entry,
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		};
		let named_entry = match tree_entry(reopened.target, String::new(), "directory") {
			Ok(entry) => entry,
			Err(code) => return NativeDirectoryTreeResult::failure(code),
		};
		if current_entry != initial_entry || named_entry != initial_entry {
			return NativeDirectoryTreeResult::failure("identity_mismatch");
		}
		NativeDirectoryTreeResult::success(NativeDirectoryTreeSnapshot {
			root_dev: initial_entry.dev.clone(),
			root_ino: initial_entry.ino.clone(),
			entries:  vec![initial_entry],
		})
	}

	pub(super) fn snapshot_directory_tree(path: &Path) -> NativeDirectoryTreeResult {
		let root = match open_exact(path, "directory", FILE_READ_ATTRIBUTES | FILE_READ_DATA) {
			Ok(root) => root,
			Err(result) => {
				return NativeDirectoryTreeResult::failure(
					result.code.as_deref().unwrap_or("io_error"),
				);
			},
		};
		let mut entries = Vec::new();
		match snapshot_tree_handle(root.target, "", &mut entries) {
			Ok(()) if !entries.is_empty() => {
				NativeDirectoryTreeResult::success(NativeDirectoryTreeSnapshot {
					root_dev: entries[0].dev.clone(),
					root_ino: entries[0].ino.clone(),
					entries,
				})
			},
			Ok(()) => NativeDirectoryTreeResult::failure("identity_mismatch"),
			Err(code) => NativeDirectoryTreeResult::failure(code),
		}
	}

	pub(super) fn exact_remove_directory_tree_with_mode(
		path: &Path,
		expected: &NativeDirectoryTreeSnapshot,
		expected_parent: Option<(u64, u64)>,
		detach_only: bool,
	) -> NativeExactUnlinkResult {
		let planned_path = path.to_string_lossy().into_owned();
		let final_component = match path.file_name().and_then(directory_tree_transition_name) {
			Some(name) => name,
			None => return NativeExactUnlinkResult::failure("io_error"),
		};
		let final_name: Vec<u16> = final_component.encode_wide().collect();
		let mut final_candidate = PathBuf::from(path);
		final_candidate.set_file_name(&final_component);
		let final_path = final_candidate.to_string_lossy().into_owned();
		let input_is_final = planned_path.ends_with(".removing");
		// Detach renames the root itself and needs DELETE on it. Full removal
		// quarantines children inside the root first; holding DELETE on the root
		// there conflicts with the rename target open (no FILE_SHARE_DELETE) and
		// fails every non-empty removal with `sharing_violation`. The root is
		// reopened with DELETE only after its children are gone.
		let root_access = FILE_READ_ATTRIBUTES
			| FILE_READ_DATA
			| FILE_WRITE_ATTRIBUTES
			| if detach_only { 0x0001_0000 } else { 0 };
		let (root, retained_path, already_final, root_name) =
			match open_exact(path, "directory", root_access) {
				Ok(root) => (
					root,
					planned_path.clone(),
					input_is_final,
					path.file_name().map(std::ffi::OsStr::to_os_string),
				),
				Err(result) if !input_is_final && result.code.as_deref() == Some("not_found") => {
					match open_exact(&final_candidate, "directory", root_access) {
						Ok(root) => (root, final_path.clone(), true, Some(final_component.clone())),
						Err(result) => {
							return NativeExactUnlinkResult {
								ok: false,
								code: result.code,
								identity: None,
								payload_durable: None,
								detached_path: None,
								retained_successor_path: None,
								retained_placeholder_path: None,
								retained_unknown_path: None,
								windows_error_code: None,
								acl_failure_principal: None,
								acl_failure_inherited: None,
								acl_failure_side: None,
							};
						},
					}
				},
				Err(result) => {
					return NativeExactUnlinkResult {
						ok: false,
						code: result.code,
						identity: None,
						payload_durable: None,
						detached_path: None,
						retained_successor_path: None,
						retained_placeholder_path: None,
						retained_unknown_path: None,
						windows_error_code: None,
						acl_failure_principal: None,
						acl_failure_inherited: None,
						acl_failure_side: None,
					};
				},
			};
		let root_entry = match tree_entry(root.target, String::new(), "directory") {
			Ok(entry) => entry,
			Err(code) => return NativeExactUnlinkResult::detached_failure(code, retained_path),
		};
		if root_entry.dev != expected.root_dev || root_entry.ino != expected.root_ino {
			return NativeExactUnlinkResult::detached_failure("identity_mismatch", retained_path);
		}
		if let Err(code) = validate_tree_handle(root.target, "", &expected.entries) {
			return NativeExactUnlinkResult::detached_failure(code, retained_path);
		}
		let parent = *root.ancestors.last().expect("directory parent retained");
		if let Some((expected_parent_dev, expected_parent_ino)) = expected_parent {
			let mut parent_information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			if unsafe { GetFileInformationByHandle(parent, &mut parent_information) } == 0
				|| u64::from(parent_information.dwVolumeSerialNumber) != expected_parent_dev
				|| ((u64::from(parent_information.nFileIndexHigh) << 32)
					| u64::from(parent_information.nFileIndexLow))
					!= expected_parent_ino
			{
				return NativeExactUnlinkResult::detached_failure("parent_mismatch", retained_path);
			}
		}
		if detach_only {
			let Ok(quarantine_name) = String::from_utf16(&final_name) else {
				return NativeExactUnlinkResult::failure("io_error");
			};
			// `detach_directory` re-verifies the renamed object through
			// `handle_identity_matches`, so the identity has to come from this
			// retained handle. Placeholder constants never match a directory's
			// non-zero mtime (and zeroing the size would too), which would turn
			// every filter-hosted detach into a spurious identity mismatch.
			let identity = ExactFileIdentity {
				dev:               root_entry.dev.parse().unwrap_or_default(),
				ino:               root_entry.ino.parse().unwrap_or_default(),
				nlink:             None,
				parent_dev:        expected_parent.map(|value| value.0),
				parent_ino:        expected_parent.map(|value| value.1),
				size:              root_entry.size.parse().unwrap_or_default(),
				mtime_ns:          root_entry.mtime_ns.parse().unwrap_or_default(),
				ctime_ns:          None,
				directory:         true,
				detach_only:       true,
				quarantine_name:   Some(quarantine_name.clone()),
				sha256:            None,
				allow_hard_link:   false,
				require_hard_link: false,
			};
			return detach_directory(
				root.target,
				parent,
				path.file_name().expect("validated directory name"),
				&quarantine_name,
				final_path,
				&identity,
			);
		}
		// Keep generic Windows removal at its caller-visible name if payload
		// scrubbing fails. File-lock retirement requests detach_only first and
		// replays this exact removal at `.removing` after the canonical name is
		// safely vacant.
		let retained_path = if already_final {
			retained_path
		} else {
			planned_path
		};
		match tree_entry(root.target, String::new(), "directory") {
			Ok(entry) if entry.dev == expected.root_dev && entry.ino == expected.root_ino => {},
			Ok(_) => {
				return NativeExactUnlinkResult::detached_failure("identity_mismatch", retained_path);
			},
			Err(code) => return NativeExactUnlinkResult::detached_failure(code, retained_path),
		}
		if let Err(code) = remove_tree_handle(root.target, "", &expected.entries) {
			return NativeExactUnlinkResult::detached_failure(code, retained_path);
		}
		let Some(root_name) = root_name else {
			return NativeExactUnlinkResult::detached_failure("io_error", retained_path);
		};
		let deletable = match open_directory_for_delete(parent, &root_name) {
			Ok(handle) => CloseOnDrop(handle),
			Err(code) => return NativeExactUnlinkResult::detached_failure(code, retained_path),
		};
		match tree_entry(deletable.get(), String::new(), "directory") {
			Ok(entry) if entry.dev == expected.root_dev && entry.ino == expected.root_ino => {},
			Ok(_) => {
				return NativeExactUnlinkResult::detached_failure("identity_mismatch", retained_path);
			},
			Err(code) => return NativeExactUnlinkResult::detached_failure(code, retained_path),
		}
		match delete_handle(deletable.get()) {
			Ok(()) => NativeExactUnlinkResult::success(),
			Err(code) => NativeExactUnlinkResult::detached_failure(code, retained_path),
		}
	}

	// Read-only broker diagnostic snapshot is a Darwin-first capability; every
	// other platform reports the fixed unsupported outcome without opening a path.
	// Inhabited but not constructible from outside this module: no caller can mint
	// a lease, and the fixed unsupported answers need no filesystem access.
	pub(super) struct DiagnosticSnapshotLease(());

	impl DiagnosticSnapshotLease {
		pub(super) const fn read_bytes(&self) -> Result<Vec<u8>, &'static str> {
			Err("unsupported")
		}

		pub(super) const fn revalidate_edges(&self) -> Result<(), &'static str> {
			Err("unsupported")
		}
	}

	pub(super) const fn open_diagnostic_snapshot(
		_agent_dir: &str,
		_budget_ms: u32,
	) -> Result<DiagnosticSnapshotLease, &'static str> {
		Err("unsupported")
	}

	#[cfg(test)]
	mod metadata_generation_tests {
		use std::{
			fs,
			path::{Path, PathBuf},
			sync::atomic::{AtomicU64, Ordering},
		};

		use super::*;
		use crate::path_identity::{ExactFileIdentity, sha256};

		static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

		struct TempDir(PathBuf);

		impl TempDir {
			fn new() -> Self {
				let path = std::env::temp_dir().join(format!(
					"gjc-metadata-generation-{}-{}",
					std::process::id(),
					NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
				));
				fs::create_dir(&path).expect("create metadata generation temp directory");
				Self(path)
			}
		}

		impl Drop for TempDir {
			fn drop(&mut self) {
				let _ = fs::remove_dir_all(&self.0);
			}
		}

		fn identity(path: &Path) -> ExactFileIdentity {
			let handle = match open_exact(path, "file", FILE_READ_ATTRIBUTES | FILE_READ_DATA) {
				Ok(handle) => handle,
				Err(result) => panic!("open metadata generation identity file: {:?}", result.code),
			};
			let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			assert_ne!(unsafe { GetFileInformationByHandle(handle.target, &mut info) }, 0);
			let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
			let basic_read = unsafe {
				GetFileInformationByHandleEx(
					handle.target,
					FileBasicInfo,
					(&raw mut basic).cast(),
					u32::try_from(std::mem::size_of::<FILE_BASIC_INFO>())
						.expect("FILE_BASIC_INFO size fits u32"),
				)
			};
			assert_ne!(basic_read, 0);
			let parent = handle.parent().expect("retained parent handle");
			let mut parent_info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			assert_ne!(unsafe { GetFileInformationByHandle(parent, &mut parent_info) }, 0);
			let mtime_ns = windows_filetime_to_unix_ns(i128::from(basic.LastWriteTime));
			let ctime_ns = windows_filetime_to_unix_ns(i128::from(basic.ChangeTime));
			ExactFileIdentity {
				dev:               u64::from(info.dwVolumeSerialNumber),
				ino:               (u64::from(info.nFileIndexHigh) << 32)
					| u64::from(info.nFileIndexLow),
				nlink:             Some(u64::from(info.nNumberOfLinks)),
				parent_dev:        Some(u64::from(parent_info.dwVolumeSerialNumber)),
				parent_ino:        Some(
					(u64::from(parent_info.nFileIndexHigh) << 32) | u64::from(parent_info.nFileIndexLow),
				),
				size:              (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow),
				mtime_ns:          i64::try_from(mtime_ns).expect("mtime fits i64"),
				ctime_ns:          Some(i64::try_from(ctime_ns).expect("ctime fits i64")),
				directory:         false,
				detach_only:       false,
				quarantine_name:   None,
				sha256:            Some(sha256(&fs::read(path).expect("read identity file bytes"))),
				allow_hard_link:   false,
				require_hard_link: false,
			}
		}

		fn directory_identity(path: &Path) -> ExactFileIdentity {
			let handle = match open_exact(path, "directory", FILE_READ_ATTRIBUTES) {
				Ok(handle) => handle,
				Err(result) => panic!("open metadata generation identity directory: {:?}", result.code),
			};
			let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			assert_ne!(unsafe { GetFileInformationByHandle(handle.target, &mut info) }, 0);
			let basic = handle_basic_info(handle.target).expect("read directory basic info");
			let parent = handle.parent().expect("retained parent handle");
			let mut parent_info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
			assert_ne!(unsafe { GetFileInformationByHandle(parent, &mut parent_info) }, 0);
			let mtime_ns = windows_filetime_to_unix_ns(i128::from(basic.LastWriteTime));
			let ctime_ns = windows_filetime_to_unix_ns(i128::from(basic.ChangeTime));
			ExactFileIdentity {
				dev:               u64::from(info.dwVolumeSerialNumber),
				ino:               (u64::from(info.nFileIndexHigh) << 32)
					| u64::from(info.nFileIndexLow),
				nlink:             Some(u64::from(info.nNumberOfLinks)),
				parent_dev:        Some(u64::from(parent_info.dwVolumeSerialNumber)),
				parent_ino:        Some(
					(u64::from(parent_info.nFileIndexHigh) << 32) | u64::from(parent_info.nFileIndexLow),
				),
				size:              (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow),
				mtime_ns:          i64::try_from(mtime_ns).expect("mtime fits i64"),
				ctime_ns:          Some(i64::try_from(ctime_ns).expect("ctime fits i64")),
				directory:         true,
				detach_only:       false,
				quarantine_name:   None,
				sha256:            None,
				allow_hard_link:   false,
				require_hard_link: false,
			}
		}

		#[test]
		fn windows_filetime_conversion_matches_unix_epoch_nanoseconds() {
			assert_eq!(windows_filetime_to_unix_ns(0), -11_644_473_600_000_000_000i128);
			assert_eq!(windows_filetime_to_unix_ns(116_444_736_000_000_000i128), 0);
			assert_eq!(
				windows_filetime_to_unix_ns(116_444_736_000_000_000i128 + 10_000_000),
				1_000_000_000
			);
		}

		#[test]
		fn directory_change_time_mismatch_refuses_detach_but_rename_advance_is_allowed() {
			let temporary = TempDir::new();
			let target = temporary.0.join("target");
			let away = temporary.0.join("away");
			let quarantine = temporary.0.join(".quarantine");
			fs::create_dir(&target).expect("create target directory");
			let original = directory_identity(&target);
			// Rename away and back while preserving inode, size, mtime, and contents;
			// ChangeTime follows the system clock tick, so repeat until it advances.
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
			while directory_identity(&target).ctime_ns == original.ctime_ns {
				assert!(std::time::Instant::now() < deadline, "directory ChangeTime did not advance");
				fs::rename(&target, &away).expect("rename target directory away");
				fs::rename(&away, &target).expect("rename target directory back");
				std::thread::sleep(std::time::Duration::from_millis(20));
			}
			let changed = directory_identity(&target);
			assert_eq!(changed.ino, original.ino);
			assert_eq!(changed.size, original.size);
			assert_eq!(changed.mtime_ns, original.mtime_ns);
			assert_ne!(changed.ctime_ns, original.ctime_ns);

			let mut stale = changed.clone();
			stale.ctime_ns = original.ctime_ns;
			stale.quarantine_name = Some(".quarantine".to_owned());
			let refused = exact_unlink(&target, &stale);
			assert!(!refused.ok);
			assert_eq!(refused.code.as_deref(), Some("identity_mismatch"));
			assert!(target.is_dir(), "mismatched generation must not be quarantined");
			assert!(!quarantine.exists(), "refusal must not create quarantine entry");

			let mut current = directory_identity(&target);
			current.quarantine_name = Some(".quarantine".to_owned());
			let detached = exact_unlink(&target, &current);
			assert!(detached.ok, "detach current directory: {:?}", detached.code);
			assert_eq!(detached.detached_path.as_deref(), Some(quarantine.to_string_lossy().as_ref()));
			assert!(!target.exists());
			assert!(quarantine.is_dir());
		}

		#[test]
		fn exact_replace_path_rejects_destination_metadata_change_after_snapshot() {
			let temporary = TempDir::new();
			let staged = temporary.0.join("staged.tmp");
			let destination = temporary.0.join("destination.tmp");
			fs::write(&staged, b"new bytes").expect("write staged file");
			fs::write(&destination, b"old bytes").expect("write destination file");
			let expected_source = identity(&staged);
			let expected_destination = identity(&destination);
			// ChangeTime follows the system clock tick, so a toggle inside the snapshot's
			// tick leaves it unchanged. Repeat until the metadata generation advances.
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
			while identity(&destination).ctime_ns == expected_destination.ctime_ns {
				assert!(std::time::Instant::now() < deadline, "destination ChangeTime did not advance");
				std::thread::sleep(std::time::Duration::from_millis(20));
				for readonly in [true, false] {
					let mut attributes = fs::metadata(&destination)
						.expect("stat destination file")
						.permissions();
					attributes.set_readonly(readonly);
					fs::set_permissions(&destination, attributes).expect("toggle destination readonly");
				}
			}
			let result =
				exact_replace_path(&staged, &destination, &expected_source, &expected_destination);
			assert!(!result.ok);
			assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
			assert_eq!(fs::read(&destination).expect("read destination"), b"old bytes");
			assert_eq!(fs::read(&staged).expect("read staged"), b"new bytes");
		}

		#[test]
		fn tree_snapshot_records_actual_change_time_for_root_and_child() {
			let temporary = TempDir::new();
			let target = temporary.0.join("target");
			let child = target.join("state.jsonl");
			let away = temporary.0.join("away");
			fs::create_dir(&target).expect("create snapshot target");
			fs::write(&child, b"stable").expect("write snapshot child");
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
			// Attribute and rename changes advance ChangeTime without touching
			// LastWriteTime, so repeat until the child and root diverge from mtime.
			while identity(&child).ctime_ns == Some(identity(&child).mtime_ns) {
				assert!(std::time::Instant::now() < deadline, "child ChangeTime did not advance");
				for readonly in [true, false] {
					let mut permissions = fs::metadata(&child)
						.expect("stat snapshot child")
						.permissions();
					permissions.set_readonly(readonly);
					fs::set_permissions(&child, permissions).expect("toggle snapshot child readonly");
				}
				std::thread::sleep(std::time::Duration::from_millis(20));
			}
			while directory_identity(&target).ctime_ns == Some(directory_identity(&target).mtime_ns) {
				assert!(std::time::Instant::now() < deadline, "root ChangeTime did not advance");
				fs::rename(&target, &away).expect("rename root away");
				fs::rename(&away, &target).expect("rename root back");
				std::thread::sleep(std::time::Duration::from_millis(20));
			}
			let expected_root = directory_identity(&target);
			let expected_child = identity(&child);
			assert_ne!(expected_root.ctime_ns, Some(expected_root.mtime_ns));
			assert_ne!(expected_child.ctime_ns, Some(expected_child.mtime_ns));
			let snapshot = snapshot_directory_tree(&target)
				.snapshot
				.expect("snapshot stable metadata-divergent tree");
			let root_entry = snapshot
				.entries
				.iter()
				.find(|entry| entry.relative_path.is_empty())
				.expect("root snapshot entry");
			let child_entry = snapshot
				.entries
				.iter()
				.find(|entry| entry.relative_path == "state.jsonl")
				.expect("child snapshot entry");
			assert_eq!(root_entry.mtime_ns, expected_root.mtime_ns.to_string());
			assert_eq!(child_entry.mtime_ns, expected_child.mtime_ns.to_string());
			assert_eq!(root_entry.ctime_ns, expected_root.ctime_ns.unwrap().to_string());
			assert_eq!(child_entry.ctime_ns, expected_child.ctime_ns.unwrap().to_string());
			let removed = exact_remove_directory_tree_with_mode(&target, &snapshot, None, false);
			assert!(removed.ok, "stable tree removal failed: {:?}", removed.code);
			assert!(!target.exists());
		}
	}
}

#[cfg(not(any(unix, windows)))]
mod platform {
	use std::path::Path;

	use super::{
		ExactFileIdentity, NativeCanonicalDirectoryIdentity, NativeDirectoryTreeResult,
		NativeDirectoryTreeSnapshot, NativeExactUnlinkResult, NativeOwnerOnlySecurityResult,
		NativePermissionRepairResult,
	};

	pub(super) fn canonical_existing_directory_identity(
		_: &Path,
	) -> NativeCanonicalDirectoryIdentity {
		NativeCanonicalDirectoryIdentity::failure("identity_unavailable")
	}
	pub(super) fn rename_path_no_replace(
		_: &Path,
		_: &Path,
		_: Option<&mut Option<super::RecoveryFsIdentity>>,
		_: Option<&ExactFileIdentity>,
	) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("atomic_unavailable")
	}
	pub(super) fn flush_directory_entry_path(_: &Path) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("atomic_unavailable")
	}
	pub(super) fn rename_directory_path_no_replace(_: &Path, _: &Path) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("atomic_unavailable")
	}
	pub(super) fn link_path_no_replace(_: &Path, _: &Path) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("atomic_unavailable")
	}
	pub(super) fn exact_unlink(_: &Path, _: &ExactFileIdentity) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("identity_unavailable")
	}
	pub(super) fn exact_unlink_direct(_: &Path, _: &ExactFileIdentity) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("identity_unavailable")
	}
	pub(super) fn exact_unlink_direct_with_fallback(
		_: &Path,
		_: &ExactFileIdentity,
		_: bool,
	) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("identity_unavailable")
	}
	pub(super) fn exact_unlink_retained(_: &Path, _: &ExactFileIdentity) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("identity_unavailable")
	}
	pub(super) fn exact_unlink_open_file(_: &Path, _: i32, _: &str) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("identity_unavailable")
	}
	pub(super) fn create_pinned_lock_file(
		_: &Path,
		_: u64,
		_: u64,
		_: &[u8],
	) -> Result<String, String> {
		Err("identity_unavailable".to_owned())
	}
	pub(super) fn exact_restore(
		_: &Path,
		_: &Path,
		_: &ExactFileIdentity,
	) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("identity_unavailable")
	}
	pub(super) fn snapshot_directory_tree(_: &Path) -> NativeDirectoryTreeResult {
		NativeDirectoryTreeResult::failure("tree_authority_unavailable")
	}
	pub(super) fn snapshot_empty_directory(_: &Path) -> NativeDirectoryTreeResult {
		NativeDirectoryTreeResult::failure("tree_authority_unavailable")
	}
	pub(super) fn exact_remove_directory_tree_with_mode(
		_: &Path,
		_: &NativeDirectoryTreeSnapshot,
		_: Option<(u64, u64)>,
		_: bool,
	) -> NativeExactUnlinkResult {
		NativeExactUnlinkResult::failure("tree_authority_unavailable")
	}
	pub(super) fn apply_owner_only_path_security(
		_: &Path,
		_: &str,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}
	pub(super) fn repair_config_file_permissions(
		_: &Path,
		_: &ExactFileIdentity,
		_: u32,
		_: bool,
	) -> NativePermissionRepairResult {
		NativePermissionRepairResult::refused("unsupported_platform")
	}
	pub(super) fn verify_owner_only_path_security(
		_: &Path,
		_: &str,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}
	pub(super) fn verify_owner_only_path_security_expected(
		_: &Path,
		_: &str,
		_: u64,
		_: u64,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}

	pub(super) fn repair_owner_only_path_security_expected(
		_: &Path,
		_: &str,
		_: u64,
		_: u64,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}
	pub(super) fn apply_owner_only_fd_security(
		_: &Path,
		_: &str,
		_: i32,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}
	pub(super) fn verify_owner_only_fd_security(
		_: &Path,
		_: &str,
		_: i32,
	) -> NativeOwnerOnlySecurityResult {
		NativeOwnerOnlySecurityResult::failure("acl_unavailable")
	}

	// Read-only broker diagnostic snapshot is a Darwin-first capability; every
	// other platform reports the fixed unsupported outcome without opening a path.
	// Inhabited but not constructible from outside this module: no caller can mint
	// a lease, and the fixed unsupported answers need no filesystem access.
	pub(super) struct DiagnosticSnapshotLease(());

	impl DiagnosticSnapshotLease {
		pub(super) const fn read_bytes(&self) -> Result<Vec<u8>, &'static str> {
			Err("unsupported")
		}

		pub(super) const fn revalidate_edges(&self) -> Result<(), &'static str> {
			Err("unsupported")
		}
	}

	pub(super) const fn open_diagnostic_snapshot(
		_agent_dir: &str,
		_budget_ms: u32,
	) -> Result<DiagnosticSnapshotLease, &'static str> {
		Err("unsupported")
	}
}
#[cfg(all(test, windows))]
mod owner_only_security_tests {
	use std::{
		path::PathBuf,
		sync::atomic::{AtomicU64, Ordering},
	};

	use super::{
		NativeExactUnlinkResult, NativeNoReplaceResult, apply_owner_only_path_security,
		rename_no_replace_path, verify_owner_only_path_security,
	};

	static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new() -> Self {
			let path = std::env::temp_dir().join(format!(
				"gjc-owner-security-{}-{}",
				std::process::id(),
				NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
			));
			std::fs::create_dir(&path).expect("create owner-security temp directory");
			Self(path)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	#[test]
	fn owner_only_security_round_trips_local_directory_and_file() {
		let dir = TempDir::new();
		let directory = dir.0.to_string_lossy().into_owned();
		let applied_directory =
			apply_owner_only_path_security(directory.clone(), "directory".to_owned());
		assert!(applied_directory.ok, "{:?}", applied_directory.code);
		let verified_directory = verify_owner_only_path_security(directory, "directory".to_owned());
		assert!(verified_directory.ok, "{:?}", verified_directory.code);

		let file = dir.0.join("probe.tmp");
		std::fs::write(&file, b"owner-only").expect("write owner-security probe");
		let file = file.to_string_lossy().into_owned();
		let applied_file = apply_owner_only_path_security(file.clone(), "file".to_owned());
		assert!(applied_file.ok, "{:?}", applied_file.code);
		let verified_file = verify_owner_only_path_security(file, "file".to_owned());
		assert!(verified_file.ok, "{:?}", verified_file.code);
	}
	#[test]
	fn owner_only_security_rejects_missing_wrong_kind_and_reparse_paths() {
		let dir = TempDir::new();

		let missing = dir.0.join("missing.tmp").to_string_lossy().into_owned();
		let missing_result = verify_owner_only_path_security(missing, "file".to_owned());
		assert!(!missing_result.ok);
		assert_eq!(missing_result.code.as_deref(), Some("not_found"));

		let file = dir.0.join("target.tmp");
		std::fs::write(&file, b"owner-only").expect("write owner-security target");
		let wrong_kind = verify_owner_only_path_security(
			file.to_string_lossy().into_owned(),
			"directory".to_owned(),
		);
		assert!(!wrong_kind.ok);

		let link = dir.0.join("target-link.tmp");
		std::os::windows::fs::symlink_file(&file, &link)
			.expect("create owner-security reparse point");
		let reparse =
			verify_owner_only_path_security(link.to_string_lossy().into_owned(), "file".to_owned());
		assert!(!reparse.ok);
		assert_eq!(reparse.code.as_deref(), Some("reparse_point"));
	}
	#[test]
	fn rename_no_replace_uses_retained_parent_authority() {
		let dir = TempDir::new();
		let source = dir.0.join("source.tmp");
		let destination = dir.0.join("d");
		std::fs::write(&source, b"source").expect("write rename source");

		let renamed = rename_no_replace_path(
			source.to_string_lossy().into_owned(),
			destination.to_string_lossy().into_owned(),
		);
		assert!(renamed.ok, "{:?}", renamed.code);
		assert_eq!(renamed.mutation_state, "committed");
		assert_eq!(renamed.durability_state, "not_attempted");
		assert_eq!(renamed.reason, "none");
		assert_eq!(renamed.diagnostic.schema_version, 1);

		assert_eq!(std::fs::read(&destination).expect("read renamed destination"), b"source");

		let collision_source = dir.0.join("collision-source.tmp");
		std::fs::write(&collision_source, b"collision").expect("write collision source");
		let collision = rename_no_replace_path(
			collision_source.to_string_lossy().into_owned(),
			destination.to_string_lossy().into_owned(),
		);
		assert!(!collision.ok);
		assert_eq!(collision.code.as_deref(), Some("quarantine_collision"));
		assert_eq!(collision.mutation_state, "not_committed");
		assert_eq!(collision.reason, "destination_exists");
		assert_eq!(collision.durability_state, "not_attempted");
		assert_eq!(
			std::fs::read(&collision_source).expect("read retained collision source"),
			b"collision"
		);
		assert_eq!(std::fs::read(&destination).expect("read retained destination"), b"source");
	}

	#[test]
	fn rename_no_replace_invalid_request_is_a_preflight_failure() {
		let result =
			NativeNoReplaceResult::from_exact(NativeExactUnlinkResult::failure("invalid_request"));
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("invalid_request"));
		assert_eq!(result.mutation_state, "not_committed");
		assert_eq!(result.durability_state, "not_attempted");
		assert_eq!(result.reason, "invalid_request");
		assert_eq!(result.phase, "preflight");
	}

	#[test]
	fn rename_no_replace_destination_identity_loss_is_terminal() {
		let result = NativeNoReplaceResult::from_exact(NativeExactUnlinkResult::failure(
			"destination_identity_changed",
		));
		assert!(!result.ok);
		assert_eq!(result.mutation_state, "committed");
		assert_eq!(result.durability_state, "not_provable");
		assert_eq!(result.reason, "identity_violation");
		assert_eq!(result.phase, "terminal_identity");
	}

	#[test]
	fn rename_no_replace_rejects_nul_request_before_syscall() {
		let result = rename_no_replace_path("source\0".to_owned(), "destination".to_owned());
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("invalid_request"));
		assert_eq!(result.reason, "invalid_request");
		assert_eq!(result.phase, "preflight");
	}
}
#[cfg(all(test, unix))]
mod retained_broker_publication_tests {
	use std::{
		ffi::CString,
		os::unix::ffi::OsStrExt,
		path::PathBuf,
		sync::{
			atomic::{AtomicU64, Ordering},
			mpsc,
		},
		time::Duration,
	};

	use super::{NativeRetainedBrokerPublication, publication::RetainedPublication};

	static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new() -> Self {
			let path = std::env::temp_dir().join(format!(
				"gjc-retained-broker-publication-{}-{}",
				std::process::id(),
				NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
			));
			std::fs::create_dir(&path).expect("create retained publication temp directory");
			Self(path)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	fn publish(root: &PathBuf) {
		let sdk = root.join("sdk");
		let lock = sdk.join("broker.lock");
		std::fs::create_dir_all(&lock).expect("create broker lock");
		std::fs::write(lock.join("owner.json"), b"owner").expect("write owner record");
		std::fs::write(sdk.join("broker.json"), b"{\"heartbeatAt\":1234567890123}\n")
			.expect("write discovery record");
	}

	#[test]
	fn retained_publication_observes_writes_syncs_and_closes_without_reopening_paths() {
		let dir = TempDir::new();
		publish(&dir.0);
		let publication = RetainedPublication::open(&dir.0).expect("retain published objects");

		assert_eq!(publication.observe(), "owned");
		assert_eq!(publication.heartbeat("1234567890999"), "written");
		assert_eq!(publication.sync(), "synced");
		assert_eq!(
			std::fs::read_to_string(dir.0.join("sdk/broker.json")).expect("read retained discovery"),
			"{\"heartbeatAt\":1234567890999}\n"
		);

		std::fs::remove_file(dir.0.join("sdk/broker.json")).expect("remove published discovery");
		assert_eq!(publication.observe(), "absent");
		assert_eq!(publication.heartbeat("1234567890888"), "written");
		assert!(!dir.0.join("sdk/broker.json").exists());

		let retained = NativeRetainedBrokerPublication::retain(publication);
		assert_eq!(retained.close().kind, "closed");
		assert_eq!(retained.heartbeat_blocking("1234567890777"), "closed");
		assert_eq!(retained.sync_blocking(), "closed");
		assert_eq!(retained.observe().kind, "ambiguous");
	}

	#[test]
	fn retained_publication_reports_replacement_and_rejects_invalid_heartbeat_width() {
		let dir = TempDir::new();
		publish(&dir.0);
		let publication = RetainedPublication::open(&dir.0).expect("retain published objects");
		std::fs::rename(dir.0.join("sdk/broker.lock"), dir.0.join("sdk/replaced-lock"))
			.expect("replace lock namespace");
		std::fs::create_dir(dir.0.join("sdk/broker.lock")).expect("create replacement lock");

		assert_eq!(publication.observe(), "replaced");
		assert_eq!(publication.heartbeat("not-a-timestamp"), "ambiguous");
	}

	#[test]
	fn retained_publication_does_not_block_on_an_owner_fifo() {
		let dir = TempDir::new();
		publish(&dir.0);
		let owner = dir.0.join("sdk/broker.lock/owner.json");
		std::fs::remove_file(&owner).expect("remove regular owner record");
		let owner_name = CString::new(owner.as_os_str().as_bytes()).expect("owner path has no NUL");
		assert_eq!(unsafe { libc::mkfifo(owner_name.as_ptr(), 0o600) }, 0, "create owner FIFO");

		let (sender, receiver) = mpsc::channel();
		let root = dir.0.clone();
		let worker =
			std::thread::spawn(move || sender.send(RetainedPublication::open(&root).is_err()));
		assert!(
			receiver
				.recv_timeout(Duration::from_secs(2))
				.expect("owner FIFO must not block")
		);
		worker
			.join()
			.expect("retained publication probe thread must not panic")
			.expect("retained publication result must be delivered");
	}

	/// The shutdown contract under an unresolved blocking worker (#4704).
	///
	/// A real stalled `pwrite`/`fsync` cannot be produced on demand, but what it
	/// does to this type is exact and reproducible: it occupies the
	/// single-writer lock for an unbounded time. A thread parked while holding
	/// that lock is therefore a faithful stand-in, and it is the state the JS
	/// thread used to deadlock against -- `close()` and `observe()` took the
	/// same mutex.
	#[test]
	fn close_and_observe_never_wait_on_an_unresolved_blocking_worker() {
		let dir = TempDir::new();
		publish(&dir.0);
		let publication = RetainedPublication::open(&dir.0).expect("retain published objects");
		let retained = std::sync::Arc::new(NativeRetainedBrokerPublication::retain(publication));
		let (entered_tx, entered_rx) = std::sync::mpsc::channel();
		let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
		let worker_handle = std::sync::Arc::clone(&retained);
		let worker = std::thread::spawn(move || {
			let handle = worker_handle.acquire().expect("retained handle");
			handle.write_serialized(|_| {
				entered_tx.send(()).expect("report worker entry");
				release_rx.recv().expect("await worker release");
				"written".to_owned()
			})
		});
		entered_rx
			.recv_timeout(std::time::Duration::from_secs(10))
			.expect("worker must hold the single-writer lock");

		// Both run on the JS thread in production and must return regardless of the
		// parked worker. A regression here hangs the test rather than failing it,
		// which is the honest signal: that is what it does to the broker.
		assert_eq!(retained.observe().kind, "owned");
		assert_eq!(retained.close().kind, "closed");
		assert_eq!(retained.observe().kind, "ambiguous");

		// Authority is given up immediately, so work queued behind the parked worker
		// is refused instead of committing against abandoned authority.
		let queued = {
			let queued_handle = std::sync::Arc::clone(&retained);
			std::thread::spawn(move || queued_handle.heartbeat_blocking("1234567890111"))
		};

		release_tx.send(()).expect("release the parked worker");
		// The in-flight worker still completes and propagates its own result: close
		// detaches, it does not cancel or poison what was already committed.
		assert_eq!(worker.join().expect("worker thread"), "written");
		assert_eq!(queued.join().expect("queued thread"), "closed");
		assert_eq!(retained.heartbeat_blocking("1234567890222"), "closed");
		assert_eq!(retained.sync_blocking(), "closed");
	}
}

/// Regression coverage for a large legacy-session migration crashing with
/// `durability_failed`: a signal landing mid-syscall on the no-replace rename
/// primitive (used to publish every migrated artifact file) used to surface
/// as a single unretried EINTR, which the JS layer's exhaustive reason match
/// falls back to classifying as a fatal, unrecoverable durability failure —
/// even though nothing was ever mutated. Migrating thousands of artifacts
/// performs thousands of these renames, making a stray signal increasingly
/// likely to hit over the course of one migration. The fix restarts the
/// syscall on EINTR (bounded, since nothing committed) instead of failing.
#[cfg(all(test, unix))]
mod rename_no_replace_eintr_tests {
	use std::{
		path::PathBuf,
		sync::atomic::{AtomicU64, Ordering},
	};

	use super::{platform, rename_no_replace_path};

	static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new() -> Self {
			let path = std::env::temp_dir().join(format!(
				"gjc-rename-no-replace-eintr-{}-{}",
				std::process::id(),
				NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
			));
			std::fs::create_dir(&path).expect("create eintr temp directory");
			// macOS's default temp root (/var/...) is itself a symlink to
			// /private/var/...; the no-replace rename primitive under test walks
			// every path component with O_NOFOLLOW and fails closed on any
			// symlink, so the canonical (fully resolved) path is required here.
			let resolved = std::fs::canonicalize(&path).expect("canonicalize eintr temp directory");
			Self(resolved)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	#[test]
	fn rename_no_replace_restarts_past_transient_eintr() {
		let dir = TempDir::new();
		let source = dir.0.join("source.tmp");
		let destination = dir.0.join("destination.tmp");
		std::fs::write(&source, b"payload").expect("write rename source");

		// Fewer injected EINTRs than the retry bound: the rename must still
		// commit, proving a stray signal no longer aborts the migration.
		platform::inject_rename_no_replace_eintr(3);
		let result = rename_no_replace_path(
			source.to_string_lossy().into_owned(),
			destination.to_string_lossy().into_owned(),
		);
		assert!(result.ok, "{:?} / {}", result.code, result.reason);
		assert_eq!(result.reason, "none");
		assert_eq!(std::fs::read(&destination).expect("read migrated destination"), b"payload");
	}

	#[test]
	fn rename_no_replace_still_fails_closed_once_eintr_exhausts_the_retry_bound() {
		let dir = TempDir::new();
		let source = dir.0.join("source.tmp");
		let destination = dir.0.join("destination.tmp");
		std::fs::write(&source, b"payload").expect("write rename source");

		// More injected EINTRs than the retry bound: the bound must still be
		// enforced so a genuine signal storm cannot hang the migration forever.
		platform::inject_rename_no_replace_eintr(64);
		let result = rename_no_replace_path(
			source.to_string_lossy().into_owned(),
			destination.to_string_lossy().into_owned(),
		);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("interrupted"));
		assert_eq!(result.reason, "interrupted");
		assert_eq!(result.mutation_state, "not_committed");
		// Nothing committed: the source is untouched and no destination exists.
		assert_eq!(std::fs::read(&source).expect("read retained source"), b"payload");
		assert!(!destination.exists());

		// Clear the injector so later tests in this process are unaffected.
		platform::inject_rename_no_replace_eintr(0);
	}
}

#[cfg(all(test, unix))]
static PATH_IDENTITY_HOOK_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

// These tests pause exact_unlink at internal exchange hooks and block on
// unbounded channel recvs; macOS renameatx_np(RENAME_SWAP) rejects the
// file<->directory placeholder swap, so the hook is never reached and the
// recv hangs the whole nextest run. The exchange protocol they verify is
// only reachable in production through the Linux managed-session path.
#[cfg(all(test, target_os = "linux"))]
mod exact_unlink_placeholder_tests {
	use std::{
		fs,
		os::unix::fs::{MetadataExt, PermissionsExt},
		sync::{MutexGuard, mpsc},
		thread,
		time::{Duration, Instant, SystemTime, UNIX_EPOCH},
	};

	use super::{
		ExactFileIdentity, NativeDirectoryTreeSnapshot, NativeExactUnlinkResult,
		PATH_IDENTITY_HOOK_TEST_LOCK, platform, sha256,
	};

	struct ExchangeHookTestGuard {
		_guard: MutexGuard<'static, ()>,
	}

	impl Drop for ExchangeHookTestGuard {
		fn drop(&mut self) {
			platform::set_after_exchange_hook(None);
			platform::set_before_exchange_hook(None);
			platform::set_after_placeholder_detach_hook(None);
			platform::set_after_tree_validation_hook(None);
			platform::set_before_tree_root_rename_hook(None);
			platform::set_after_tree_scrub_hook(None);
			platform::set_before_tree_child_rename_hook(None);
			platform::set_after_tree_file_link_check_hook(None);
			platform::set_after_file_hash_hook(None);
			platform::EMULATE_NFS_ATTRIBUTE_CACHE.set(false);
		}
	}

	fn exchange_hook_test_guard() -> ExchangeHookTestGuard {
		ExchangeHookTestGuard {
			_guard: PATH_IDENTITY_HOOK_TEST_LOCK
				.lock()
				.unwrap_or_else(|poisoned| poisoned.into_inner()),
		}
	}

	#[test]
	fn ctime_only_change_after_hashing_refuses_exchange() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-unlink-ctime-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.unwrap()
				.as_nanos()
		));
		fs::create_dir(&root).expect("create root");
		let target = root.join("target");
		let alias = root.join("alias");
		fs::write(&target, b"stale").expect("write target");
		let original = fs::metadata(&target).expect("stat target");
		let ctime = original.ctime_nsec() + original.ctime() * 1_000_000_000;
		let identity = ExactFileIdentity {
			dev:               original.dev(),
			ino:               original.ino(),
			nlink:             Some(1),
			parent_dev:        None,
			parent_ino:        None,
			size:              original.size(),
			mtime_ns:          original.mtime_nsec() + original.mtime() * 1_000_000_000,
			ctime_ns:          Some(ctime),
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(b"stale")),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_before_exchange_hook(Some((entered_tx, resume_rx)));
		let path = target.clone();
		let unlink = thread::spawn(move || platform::exact_unlink(&path, &identity));
		entered_rx
			.recv_timeout(std::time::Duration::from_secs(5))
			.expect("before exchange");
		thread::sleep(std::time::Duration::from_millis(10));
		fs::hard_link(&target, &alias).expect("link");
		fs::remove_file(alias).expect("unlink alias");
		let current = fs::metadata(&target).expect("stat changed target");
		resume_tx.send(()).expect("resume");
		let result = unlink.join().expect("exact unlink thread");
		assert_ne!(ctime, current.ctime_nsec() + current.ctime() * 1_000_000_000);
		assert_eq!(current.ino(), original.ino());
		assert_eq!(current.nlink(), 1);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(fs::read(&target).expect("preserved target"), b"stale");
		assert!(!root.join(".quarantine").exists());
		fs::remove_dir_all(root).expect("cleanup");
	}

	#[test]
	fn directory_ctime_change_after_hashing_refuses_exchange() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-unlink-dir-ctime-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.unwrap()
				.as_nanos()
		));
		fs::create_dir(&root).expect("create root");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target directory");
		let original = fs::metadata(&target).expect("stat target");
		let ctime = original.ctime_nsec() + original.ctime() * 1_000_000_000;
		let identity = ExactFileIdentity {
			dev:               original.dev(),
			ino:               original.ino(),
			nlink:             Some(original.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              original.size(),
			mtime_ns:          original.mtime_nsec() + original.mtime() * 1_000_000_000,
			ctime_ns:          Some(ctime),
			directory:         true,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            None,
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_before_exchange_hook(Some((entered_tx, resume_rx)));
		let path = target.clone();
		let unlink = thread::spawn(move || platform::exact_unlink(&path, &identity));
		entered_rx
			.recv_timeout(Duration::from_secs(5))
			.expect("before exchange");
		let deadline = Instant::now() + Duration::from_secs(5);
		let current = loop {
			let current = fs::metadata(&target).expect("stat changed target directory");
			if current.ctime_nsec() + current.ctime() * 1_000_000_000 != ctime {
				break current;
			}
			assert!(Instant::now() < deadline, "directory ctime did not advance");
			let next_mode = if current.mode() & 0o777 == 0o700 {
				0o755
			} else {
				0o700
			};
			fs::set_permissions(&target, fs::Permissions::from_mode(next_mode))
				.expect("change directory mode");
			thread::sleep(Duration::from_millis(10));
		};
		assert_eq!(current.ino(), original.ino());
		assert_eq!(current.size(), original.size());
		assert_eq!(
			current.mtime_nsec() + current.mtime() * 1_000_000_000,
			original.mtime_nsec() + original.mtime() * 1_000_000_000
		);
		resume_tx.send(()).expect("resume");
		let result = unlink.join().expect("exact unlink thread");
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert!(target.is_dir());
		assert!(!root.join(".quarantine").exists());
		fs::remove_dir_all(root).expect("cleanup");
	}

	#[test]
	fn regular_successor_replaces_same_kind_placeholder_and_is_preserved() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-exact-unlink-placeholder-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("endpoint.json");
		let successor = root.join("successor.json");
		let stale = root.join(".quarantine");
		fs::write(&target, b"stale").expect("write stale target");
		fs::write(&successor, b"live successor").expect("write successor");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(b"stale")),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_exchange_hook(Some((entered_tx, resume_rx)));
		let target_for_unlink = target.clone();
		let unlink = thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity));
		entered_rx.recv().expect("wait for exchange");

		assert!(
			fs::metadata(&target)
				.expect("stat regular placeholder")
				.is_file()
		);
		fs::rename(&successor, &target).expect("regular successor replaces regular placeholder");
		resume_tx.send(()).expect("resume unlink");
		let result = unlink.join().expect("exact unlink thread");
		platform::set_after_exchange_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("cleanup_pending"));
		assert_eq!(result.detached_path.as_deref(), Some(stale.to_string_lossy().as_ref()));
		assert_eq!(result.payload_durable, Some(true));
		let retained_successor = result
			.retained_unknown_path
			.as_deref()
			.expect("successor retained at an explicit unknown path");
		assert!(!target.exists(), "unclassified successor must not be restored by pathname");
		assert_eq!(fs::read(retained_successor).expect("read retained successor"), b"live successor");
		assert!(
			fs::read(&stale)
				.expect("stale quarantine scrubbed")
				.is_empty()
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	fn preserves_same_kind_successor(target_is_directory: bool) {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-exact-unlink-same-kind-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let successor = root.join("successor");
		let stale = root.join(".quarantine");
		if target_is_directory {
			fs::create_dir(&target).expect("create target directory");
			fs::create_dir(&successor).expect("create successor directory");
		} else {
			fs::write(&target, b"stale").expect("write stale target");
			fs::write(&successor, b"successor").expect("write successor file");
		}
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         target_is_directory,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            (!target_is_directory).then(|| sha256(b"stale")),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_exchange_hook(Some((entered_tx, resume_rx)));
		let target_for_unlink = target.clone();
		let unlink = thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity));
		entered_rx.recv().expect("wait for exchange");
		let placeholder = fs::metadata(&target).expect("stat placeholder");
		assert_eq!(placeholder.is_dir(), target_is_directory);
		fs::rename(&successor, &target).expect("same-kind successor replaces placeholder");
		resume_tx.send(()).expect("resume unlink");
		let result = unlink.join().expect("exact unlink thread");
		platform::set_after_exchange_hook(None);
		assert!(!result.ok);
		assert!(matches!(result.code.as_deref(), Some("cleanup_pending" | "identity_mismatch")));

		assert_eq!(result.detached_path.as_deref(), Some(stale.to_string_lossy().as_ref()));
		let retained_successor = result
			.retained_unknown_path
			.as_deref()
			.expect("successor retained at an explicit unknown path");
		assert!(!target.exists(), "unclassified successor must not be restored by pathname");
		assert_eq!(
			fs::metadata(retained_successor)
				.expect("stat retained successor")
				.is_dir(),
			target_is_directory
		);
		assert!(stale.exists(), "stale quarantine was not retained");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn regular_target_preserves_regular_successor_after_exchange() {
		preserves_same_kind_successor(false);
	}

	#[test]
	fn directory_target_preserves_directory_successor_after_exchange() {
		preserves_same_kind_successor(true);
	}

	fn mismatch_preserves_same_kind_successor_and_stale_recovery(target_is_directory: bool) {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-exact-unlink-mismatch-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let successor = root.join("successor");
		let stale = root.join(".quarantine");
		if target_is_directory {
			fs::create_dir(&target).expect("create target directory");
			fs::create_dir(&successor).expect("create successor directory");
		} else {
			fs::write(&target, b"stale").expect("write stale target");
			fs::write(&successor, b"successor").expect("write successor file");
		}
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         target_is_directory,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            (!target_is_directory).then(|| sha256(b"stale")),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_exchange_hook(Some((entered_tx, resume_rx)));
		let target_for_unlink = target.clone();
		let unlink = thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity));
		entered_rx.recv().expect("wait for exchange");
		if target_is_directory {
			fs::write(stale.join("mutation"), b"mutated").expect("mutate detached directory");
		} else {
			fs::write(&stale, b"mutated").expect("mutate detached file");
		}
		fs::rename(&successor, &target).expect("same-kind successor replaces placeholder");
		resume_tx.send(()).expect("resume unlink");
		let result = unlink.join().expect("exact unlink thread");
		platform::set_after_exchange_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(result.detached_path.as_deref(), Some(stale.to_string_lossy().as_ref()));
		let retained_successor = result
			.retained_unknown_path
			.as_deref()
			.expect("successor retained at an explicit unknown path");
		assert!(!target.exists(), "unclassified successor must not be restored by pathname");
		assert_eq!(
			fs::metadata(retained_successor)
				.expect("stat retained successor")
				.is_dir(),
			target_is_directory
		);
		assert!(stale.exists(), "mutated stale object was not recoverable at its detached path");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn regular_target_mismatch_preserves_regular_successor_and_stale_recovery() {
		mismatch_preserves_same_kind_successor_and_stale_recovery(false);
	}

	#[test]
	fn directory_target_mismatch_preserves_directory_successor_and_stale_recovery() {
		mismatch_preserves_same_kind_successor_and_stale_recovery(true);
	}

	fn retained_same_kind_placeholder_preserves_successor_after_detach_hook(
		target_is_directory: bool,
	) {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-exact-unlink-placeholder-detach-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let successor = root.join("successor");
		let stale = root.join(".quarantine");
		if target_is_directory {
			fs::create_dir(&target).expect("create target directory");
			fs::create_dir(&successor).expect("create successor directory");
		} else {
			fs::write(&target, b"stale").expect("write stale target");
			fs::write(&successor, b"successor").expect("write successor file");
		}
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         target_is_directory,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            (!target_is_directory).then(|| sha256(b"stale")),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_placeholder_detach_hook(Some((entered_tx, resume_rx)));
		let target_for_unlink = target.clone();
		let unlink = thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity));
		entered_rx
			.recv()
			.expect("wait for verified placeholder detach");
		fs::rename(&successor, &target).expect("same-kind successor fills detached canonical name");
		resume_tx.send(()).expect("resume unlink");
		let result = unlink.join().expect("exact unlink thread");
		platform::set_after_placeholder_detach_hook(None);
		assert!(
			result.ok,
			"placeholder cleanup should not retain internal debris: {:?}",
			result.code
		);
		assert!(result.retained_placeholder_path.is_none());
		assert!(result.retained_unknown_path.is_none());
		if target_is_directory {
			assert_eq!(result.detached_path.as_deref(), Some(stale.to_string_lossy().as_ref()));
		} else {
			assert!(result.detached_path.is_none());
			assert_eq!(
				fs::metadata(&stale)
					.expect("stat scrubbed stale file")
					.len(),
				0
			);
		}
		assert_eq!(fs::metadata(&target).expect("stat successor").is_dir(), target_is_directory);
		assert!(stale.exists(), "stale quarantine was not retained");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn regular_target_retains_regular_placeholder_after_detach_hook() {
		retained_same_kind_placeholder_preserves_successor_after_detach_hook(false);
	}

	#[test]
	fn directory_target_retains_directory_placeholder_after_detach_hook() {
		retained_same_kind_placeholder_preserves_successor_after_detach_hook(true);
	}

	fn poisoned_same_kind_successor_is_retained_without_overwriting_the_next_successor(
		detach_only: bool,
	) {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-exact-unlink-retained-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let first_successor = root.join("first-successor");
		let second_successor = root.join("second-successor");
		let stale = root.join(".quarantine");
		fs::write(&target, b"stale").expect("write stale target");
		fs::write(&first_successor, b"first").expect("write first successor");
		fs::write(&second_successor, b"second").expect("write second successor");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev: metadata.dev(),
			ino: metadata.ino(),
			nlink: Some(metadata.nlink()),
			parent_dev: None,
			parent_ino: None,
			size: metadata.size(),
			mtime_ns: metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns: None,
			directory: false,
			detach_only,
			quarantine_name: Some(".quarantine".to_owned()),
			sha256: Some(sha256(b"stale")),
			allow_hard_link: false,
			require_hard_link: false,
		};
		let (exchange_entered_tx, exchange_entered_rx) = mpsc::channel();
		let (exchange_resume_tx, exchange_resume_rx) = mpsc::channel();
		platform::set_after_exchange_hook(Some((exchange_entered_tx, exchange_resume_rx)));
		let (placeholder_entered_tx, placeholder_entered_rx) = mpsc::channel();
		let (placeholder_resume_tx, placeholder_resume_rx) = mpsc::channel();
		platform::set_after_placeholder_detach_hook(Some((
			placeholder_entered_tx,
			placeholder_resume_rx,
		)));
		let target_for_unlink = target.clone();
		let unlink = thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity));
		exchange_entered_rx.recv().expect("wait for exchange");
		fs::rename(&first_successor, &target).expect("first regular successor replaces placeholder");
		exchange_resume_tx.send(()).expect("resume exchange");
		placeholder_entered_rx
			.recv()
			.expect("wait for first successor detach");
		fs::rename(&second_successor, &target)
			.expect("second regular successor prevents restoration");
		placeholder_resume_tx
			.send(())
			.expect("resume placeholder cleanup");
		let result = unlink.join().expect("exact unlink thread");
		platform::set_after_exchange_hook(None);
		platform::set_after_placeholder_detach_hook(None);

		assert!(!result.ok);
		assert_eq!(
			result.code.as_deref(),
			Some(if detach_only {
				"identity_mismatch"
			} else {
				"cleanup_pending"
			}),
		);
		assert_eq!(result.detached_path.as_deref(), Some(stale.to_string_lossy().as_ref()));
		assert_eq!(result.payload_durable, if detach_only { None } else { Some(true) });
		assert_eq!(fs::read(&target).expect("read second successor"), b"second");
		if detach_only {
			assert_eq!(fs::read(&stale).expect("read retained stale object"), b"stale");
		} else {
			assert!(
				fs::read(&stale)
					.expect("read scrubbed stale object")
					.is_empty()
			);
		}
		let retained = fs::read_dir(&root)
			.expect("read temporary directory")
			.map(|entry| entry.expect("read temporary entry").path())
			.find(|path| {
				path
					.file_name()
					.and_then(|name| name.to_str())
					.is_some_and(|name| name.starts_with(".gjc-exact-unlink-placeholder-"))
			})
			.expect("find retained poisoned successor");
		assert_eq!(fs::read(retained).expect("read retained poisoned successor"), b"first");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn poisoned_successor_after_stale_removal_is_retained() {
		poisoned_same_kind_successor_is_retained_without_overwriting_the_next_successor(false);
	}

	#[test]
	fn poisoned_successor_and_stale_quarantine_are_retained() {
		poisoned_same_kind_successor_is_retained_without_overwriting_the_next_successor(true);
	}

	#[test]
	fn exchange_failure_retains_replaced_placeholder_at_detached_path() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-exact-unlink-exchange-failure-placeholder-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::write(&target, b"stale").expect("write stale target");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(b"stale")),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (exchange_entered_tx, exchange_entered_rx) = mpsc::channel();
		let (exchange_resume_tx, exchange_resume_rx) = mpsc::channel();
		platform::set_before_exchange_hook(Some((exchange_entered_tx, exchange_resume_rx)));
		let (placeholder_entered_tx, placeholder_entered_rx) = mpsc::channel();
		let (placeholder_resume_tx, placeholder_resume_rx) = mpsc::channel();
		platform::set_after_placeholder_detach_hook(Some((
			placeholder_entered_tx,
			placeholder_resume_rx,
		)));
		let target_for_unlink = target.clone();
		let unlink = thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity));
		exchange_entered_rx.recv().expect("wait before exchange");
		fs::remove_file(&target).expect("remove exchange source to force failure");
		exchange_resume_tx.send(()).expect("resume exchange");
		placeholder_entered_rx
			.recv()
			.expect("wait for placeholder cleanup detach");
		let retained = fs::read_dir(&root)
			.expect("read temporary directory")
			.map(|entry| entry.expect("read temporary entry").path())
			.find(|path| {
				path
					.file_name()
					.and_then(|name| name.to_str())
					.is_some_and(|name| name.starts_with(".gjc-exact-unlink-placeholder-"))
			})
			.expect("find detached placeholder");
		let replacement = root.join("replacement");
		fs::write(&replacement, b"unrelated").expect("write distinct replacement inode");
		fs::remove_file(&retained).expect("remove detached placeholder");
		fs::rename(&replacement, &retained).expect("replace detached placeholder");
		placeholder_resume_tx
			.send(())
			.expect("resume placeholder cleanup");
		let result = unlink.join().expect("exact unlink thread");
		platform::set_before_exchange_hook(None);
		platform::set_after_placeholder_detach_hook(None);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("cleanup_failed"));
		assert!(result.detached_path.is_none());
		assert!(result.retained_successor_path.is_none());
		assert!(result.retained_placeholder_path.is_none());
		assert_eq!(
			result.retained_unknown_path.as_deref(),
			Some(retained.to_string_lossy().as_ref())
		);
		assert!(
			!root.join(".quarantine").exists(),
			"unrelated detached object was republished at the canonical cleanup name"
		);
		assert_eq!(fs::read(&retained).expect("read retained unrelated object"), b"unrelated");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn retained_internal_placeholder_is_not_reported_as_a_successor() {
		let result = NativeExactUnlinkResult::retained_placeholder_failure(
			"io_error",
			"/tmp/.gjc-exact-unlink-placeholder-verified".to_owned(),
		);
		assert!(!result.ok);
		assert!(result.detached_path.is_none());
		assert!(result.retained_successor_path.is_none());
		assert_eq!(
			result.retained_placeholder_path.as_deref(),
			Some("/tmp/.gjc-exact-unlink-placeholder-verified")
		);
	}

	fn assert_tree_replay_result(result: &NativeExactUnlinkResult, detached: &std::path::Path) {
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("cleanup_pending"));
		assert_eq!(result.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		assert_eq!(result.payload_durable, Some(true));
		assert!(result.retained_successor_path.is_none());
		assert!(result.retained_placeholder_path.is_none());
		assert!(result.retained_unknown_path.is_none());
	}

	fn tree_is_descriptor_scrubbed(
		observed: &NativeDirectoryTreeSnapshot,
		expected: &NativeDirectoryTreeSnapshot,
	) -> bool {
		let mut observed_identities = observed
			.entries
			.iter()
			.map(|entry| (&entry.kind, &entry.dev, &entry.ino))
			.collect::<Vec<_>>();
		let mut expected_identities = expected
			.entries
			.iter()
			.map(|entry| (&entry.kind, &entry.dev, &entry.ino))
			.collect::<Vec<_>>();
		observed_identities.sort();
		expected_identities.sort();
		observed.root_dev == expected.root_dev
			&& observed.root_ino == expected.root_ino
			&& observed_identities == expected_identities
			&& observed.entries.iter().all(|entry| {
				(entry.relative_path.is_empty() && entry.kind == "directory")
					|| entry.kind == "directory"
					|| (entry.size == "0"
						&& entry.sha256.as_deref()
							== Some("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"))
			})
	}

	fn replay_retains_verified_tree(nested: bool) {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-replay-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		if nested {
			fs::create_dir_all(target.join("nested")).expect("create nested tree");
			fs::write(target.join("root-file"), b"root").expect("write root file");
			fs::write(target.join("nested/file"), b"nested").expect("write nested file");
		}
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let detached = std::path::PathBuf::from(format!("{}.removing", target.to_string_lossy()));

		let first = platform::exact_remove_directory_tree_with_mode(&target, &snapshot, None, false);
		assert_tree_replay_result(&first, &detached);
		let first_snapshot = platform::snapshot_directory_tree(&detached)
			.snapshot
			.expect("snapshot detached");
		assert!(
			tree_is_descriptor_scrubbed(&first_snapshot, &snapshot),
			"first retained tree contains no authorized payload",
		);

		let second = platform::exact_remove_directory_tree_with_mode(&target, &snapshot, None, false);
		assert_tree_replay_result(&second, &detached);
		let second_snapshot = platform::snapshot_directory_tree(&detached)
			.snapshot
			.expect("snapshot detached");
		assert_eq!(second_snapshot, first_snapshot, "replay does not mutate the scrubbed tree");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn empty_tree_retention_replays_on_second_call_with_exact_evidence() {
		replay_retains_verified_tree(false);
	}

	#[test]
	fn nested_tree_retention_replays_on_second_call_with_exact_evidence() {
		replay_retains_verified_tree(true);
	}

	#[test]
	fn root_parent_fsync_failures_withhold_durable_marker_and_replay() {
		let _guard = exchange_hook_test_guard();
		for fail_on_call in [1, 2] {
			let root = std::env::temp_dir().join(format!(
				"gjc-tree-root-fsync-{fail_on_call}-{}-{}",
				std::process::id(),
				SystemTime::now()
					.duration_since(UNIX_EPOCH)
					.expect("system time")
					.as_nanos(),
			));
			fs::create_dir(&root).expect("create temporary directory");
			let target = root.join("target");
			fs::create_dir(&target).expect("create target");
			fs::write(target.join("payload.bin"), b"authorized payload").expect("write payload");
			let snapshot = platform::snapshot_directory_tree(&target)
				.snapshot
				.expect("snapshot target");
			let detached = std::path::PathBuf::from(format!("{}.removing", target.to_string_lossy()));

			platform::inject_root_parent_fsync_failure(fail_on_call);
			let interrupted =
				platform::exact_remove_directory_tree_with_mode(&target, &snapshot, None, false);
			assert!(!interrupted.ok);
			assert_eq!(interrupted.code.as_deref(), Some("io_error"));
			assert_eq!(
				interrupted.detached_path.as_deref(),
				Some(detached.to_string_lossy().as_ref())
			);
			assert_eq!(interrupted.payload_durable, None);

			platform::inject_root_parent_fsync_failure(0);
			let replayed =
				platform::exact_remove_directory_tree_with_mode(&target, &snapshot, None, false);
			assert_tree_replay_result(&replayed, &detached);
			let replayed_snapshot = platform::snapshot_directory_tree(&detached)
				.snapshot
				.expect("snapshot replayed tree");
			assert!(tree_is_descriptor_scrubbed(&replayed_snapshot, &snapshot));
			fs::remove_dir_all(root).expect("remove temporary directory");
		}
	}

	#[test]
	fn detach_only_parks_the_verified_tree_without_scrubbing_the_payload() {
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-detach-only-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		fs::write(target.join("payload.bin"), b"authorized payload").expect("write payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let detached = std::path::PathBuf::from(format!("{}.removing", target.to_string_lossy()));

		let retired = platform::exact_remove_directory_tree_with_mode(&target, &snapshot, None, true);

		assert!(retired.ok);
		assert_eq!(retired.code.as_deref(), None);
		assert_eq!(retired.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		// Detach-only parks the verified tree at the quarantine name; the payload is
		// removed by the replay, never by the detach itself.
		assert_eq!(retired.payload_durable, None);
		assert!(!target.exists());
		assert_eq!(
			fs::read(detached.join("payload.bin")).expect("read retained payload"),
			b"authorized payload"
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_scrub_preserves_a_substituted_root_successor_after_validation() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		fs::write(target.join("state.json"), b"authorized stale payload")
			.expect("write stale payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let detached = target.clone();
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_before_tree_root_rename_hook(Some((entered_tx, resume_rx)));
		let target_for_remove = target.clone();
		let removal = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&target_for_remove, &snapshot, None, false)
		});
		entered_rx.recv().expect("wait for root validation");
		let retained_stale = root.join("retained-stale-root");
		fs::rename(&target, &retained_stale).expect("retain stale root");
		fs::create_dir(&target).expect("publish successor root");
		fs::write(target.join("state.json"), b"substituted successor")
			.expect("write successor payload");
		resume_tx.send(()).expect("resume tree scrub");
		let result = removal.join().expect("tree scrub thread");
		platform::set_before_tree_root_rename_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert!(result.detached_path.is_none());
		assert_eq!(
			result.retained_successor_path.as_deref(),
			Some(detached.to_string_lossy().as_ref())
		);
		assert_eq!(
			fs::read(detached.join("state.json")).expect("read successor"),
			b"substituted successor"
		);
		assert_eq!(
			fs::read(retained_stale.join("state.json")).expect("read stale object"),
			b"authorized stale payload"
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_scrub_restores_a_regular_file_root_successor() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-file-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		fs::write(target.join("state.json"), b"authorized stale payload")
			.expect("write stale payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_before_tree_root_rename_hook(Some((entered_tx, resume_rx)));
		let target_for_remove = target.clone();
		let removal = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&target_for_remove, &snapshot, None, false)
		});
		entered_rx.recv().expect("wait for root validation");
		let retained_stale = root.join("retained-stale-root");
		fs::rename(&target, &retained_stale).expect("retain stale root");
		fs::write(&target, b"regular-file successor").expect("publish file successor");
		resume_tx.send(()).expect("resume tree scrub");
		let result = removal.join().expect("tree scrub thread");
		platform::set_before_tree_root_rename_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(
			result.retained_successor_path.as_deref(),
			Some(target.to_string_lossy().as_ref())
		);
		assert_eq!(fs::read(&target).expect("read successor"), b"regular-file successor");
		assert_eq!(
			fs::read(retained_stale.join("state.json")).expect("read stale object"),
			b"authorized stale payload"
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_scrub_rejects_a_post_scrub_retained_root_successor() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-post-scrub-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let detached = std::path::PathBuf::from(format!("{}.removing", target.to_string_lossy()));
		fs::create_dir(&target).expect("create target");
		fs::write(target.join("state.json"), b"authorized stale payload")
			.expect("write stale payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_tree_scrub_hook(Some((entered_tx, resume_rx)));
		let target_for_remove = target.clone();
		let removal = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&target_for_remove, &snapshot, None, false)
		});
		entered_rx
			.recv()
			.expect("wait for post-scrub receipt boundary");
		let retained_scrubbed = root.join("retained-scrubbed-root");
		fs::rename(&detached, &retained_scrubbed).expect("retain scrubbed root");
		fs::create_dir(&detached).expect("publish retained-name successor");
		fs::write(detached.join("state.json"), b"successor payload")
			.expect("write successor payload");
		resume_tx.send(()).expect("resume durable receipt");
		let result = removal.join().expect("tree scrub thread");
		platform::set_after_tree_scrub_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(result.payload_durable, None);
		assert_eq!(
			result.retained_successor_path.as_deref(),
			Some(detached.to_string_lossy().as_ref())
		);
		assert_eq!(
			fs::read(detached.join("state.json")).expect("read successor"),
			b"successor payload"
		);
		assert_eq!(
			fs::read(retained_scrubbed.join("state.json")).expect("read scrubbed original"),
			b""
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_scrub_rejects_external_hard_links_without_truncation() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-hard-link-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");

		let rejected = root.join("rejected");
		fs::create_dir(&rejected).expect("create rejected tree");
		fs::write(rejected.join("payload.bin"), b"shared payload").expect("write rejected payload");
		fs::hard_link(rejected.join("payload.bin"), root.join("rejected-alias.bin"))
			.expect("link rejected alias");
		let rejected_snapshot = platform::snapshot_directory_tree(&rejected);
		assert!(!rejected_snapshot.ok);
		assert_eq!(rejected_snapshot.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(
			fs::read(root.join("rejected-alias.bin")).expect("read rejected alias"),
			b"shared payload"
		);

		let raced = root.join("raced");
		fs::create_dir(&raced).expect("create raced tree");
		fs::write(raced.join("payload.bin"), b"raced shared payload").expect("write raced payload");
		let raced_snapshot = platform::snapshot_directory_tree(&raced)
			.snapshot
			.expect("snapshot unlinked tree");
		let alias = root.join("raced-alias.bin");
		fs::hard_link(raced.join("payload.bin"), &alias).expect("link raced alias");
		let result =
			platform::exact_remove_directory_tree_with_mode(&raced, &raced_snapshot, None, false);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(result.payload_durable, None);
		let detached = std::path::PathBuf::from(
			result
				.detached_path
				.as_deref()
				.expect("retained detached root"),
		);
		assert_eq!(
			fs::read(detached.join("payload.bin")).expect("read retained payload"),
			b"raced shared payload"
		);
		assert_eq!(fs::read(alias).expect("read external alias"), b"raced shared payload");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_scrub_rechecks_hard_links_at_truncate_boundary() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-late-hard-link-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		fs::write(target.join("payload.bin"), b"late shared payload").expect("write payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_tree_file_link_check_hook(Some((entered_tx, resume_rx)));
		let target_for_remove = target.clone();
		let removal = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&target_for_remove, &snapshot, None, false)
		});
		entered_rx
			.recv()
			.expect("wait for final hard-link check boundary");
		let detached = fs::read_dir(&root)
			.expect("list root")
			.map(|entry| entry.expect("read entry").path())
			.find(|entry| entry.is_dir() && entry.join("payload.bin").exists())
			.expect("find detached root");
		let alias = root.join("late-alias.bin");
		fs::hard_link(detached.join("payload.bin"), &alias).expect("link late alias");
		resume_tx.send(()).expect("resume final hard-link check");
		let result = removal.join().expect("tree scrub thread");
		platform::set_after_tree_file_link_check_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(result.payload_durable, None);
		assert_eq!(fs::read(&alias).expect("read external alias"), b"late shared payload");
		let retained = detached.join("payload.bin");
		assert_eq!(fs::read(retained).expect("read retained artifact"), b"late shared payload");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_scrub_rechecks_payload_digest_at_truncate_boundary() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-late-payload-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		fs::write(target.join("payload.bin"), b"authorized payload").expect("write payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_tree_file_link_check_hook(Some((entered_tx, resume_rx)));
		let target_for_remove = target.clone();
		let removal = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&target_for_remove, &snapshot, None, false)
		});
		entered_rx
			.recv()
			.expect("wait for final payload check boundary");
		let detached = fs::read_dir(&root)
			.expect("list root")
			.map(|entry| entry.expect("read entry").path())
			.find(|entry| entry.is_dir() && entry.join("payload.bin").exists())
			.expect("find detached root");
		fs::write(detached.join("payload.bin"), b"substituted payload")
			.expect("replace payload bytes");
		resume_tx.send(()).expect("resume final payload check");
		let result = removal.join().expect("tree scrub thread");
		platform::set_after_tree_file_link_check_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(
			fs::read(detached.join("payload.bin")).expect("read retained artifact"),
			b"substituted payload"
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn single_file_scrub_refusal_reports_detached_original_without_rollback() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-single-late-hard-link-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let payload = b"late shared payload";
		fs::write(&target, payload).expect("write target payload");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(payload)),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_file_hash_hook(Some((entered_tx, resume_rx)));
		let target_for_unlink = target.clone();
		let identity_for_unlink = identity.clone();
		let unlink =
			thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity_for_unlink));
		entered_rx.recv().expect("wait for post-hash boundary");
		let detached = root.join(".quarantine");
		let alias = root.join("late-alias.bin");
		fs::hard_link(&detached, &alias).expect("link late alias");
		resume_tx.send(()).expect("resume post-hash check");
		let result = unlink.join().expect("single-file scrub thread");
		platform::set_after_file_hash_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(result.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		assert_eq!(result.retained_successor_path, None);
		assert_eq!(
			result.retained_placeholder_path.as_deref(),
			Some(target.to_string_lossy().as_ref())
		);
		assert_eq!(fs::read(&alias).expect("read external alias"), payload);
		assert_eq!(fs::read(&detached).expect("read retained original"), payload);
		// Name-based cleanup cannot bind an unlink to the verified placeholder inode,
		// so the refusal leaves the empty placeholder at the canonical name and
		// reports it as retained instead of risking a concurrent successor's
		// replacement.
		let placeholder = fs::metadata(&target).expect("stat retained placeholder");
		assert!(placeholder.is_file());
		assert_eq!(placeholder.len(), 0);
		let placeholder_debris: Vec<_> = fs::read_dir(&root)
			.expect("list root")
			.map(|entry| entry.expect("read entry").file_name())
			.filter(|name| {
				name
					.to_string_lossy()
					.starts_with(".gjc-exact-unlink-placeholder-")
			})
			.collect();
		assert!(placeholder_debris.is_empty(), "{placeholder_debris:?}");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn single_file_scrub_refusal_preserves_concurrent_canonical_successor() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-single-rollback-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let payload = b"late shared payload";
		fs::write(&target, payload).expect("write target payload");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(payload)),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (hash_entered_tx, hash_entered_rx) = mpsc::channel();
		let (hash_resume_tx, hash_resume_rx) = mpsc::channel();
		platform::set_after_file_hash_hook(Some((hash_entered_tx, hash_resume_rx)));
		let target_for_unlink = target.clone();
		let identity_for_unlink = identity.clone();
		let unlink =
			thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity_for_unlink));
		hash_entered_rx.recv().expect("wait for post-hash boundary");
		let detached = root.join(".quarantine");
		let alias = root.join("late-alias.bin");
		// The scrub has exchanged the canonical owner for its empty placeholder. A
		// concurrent successor may replace that placeholder while the scrub refuses the
		// later hard link; the refusal must leave the successor untouched.
		fs::remove_file(&target).expect("remove exchange placeholder");
		fs::write(&target, b"concurrent successor").expect("publish canonical successor");
		let successor = fs::metadata(&target).expect("stat successor");
		fs::hard_link(&detached, &alias).expect("link late alias");
		hash_resume_tx.send(()).expect("resume post-hash check");
		let result = unlink.join().expect("single-file scrub thread");
		platform::set_after_file_hash_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(result.retained_successor_path, None);
		assert_eq!(result.retained_placeholder_path, None);
		assert_eq!(result.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		let preserved = fs::metadata(&target).expect("stat preserved successor");
		assert_eq!((preserved.dev(), preserved.ino()), (successor.dev(), successor.ino()));
		assert_eq!(fs::read(&target).expect("read preserved successor"), b"concurrent successor");
		assert_eq!(fs::read(&alias).expect("read external alias"), payload);
		assert_eq!(fs::read(&detached).expect("read retained original"), payload);
		let rollback_debris: Vec<_> = fs::read_dir(&root)
			.expect("list root")
			.map(|entry| entry.expect("read entry").file_name())
			.filter(|name| name.to_string_lossy().starts_with(".gjc-exact-unlink-"))
			.collect();
		assert!(rollback_debris.is_empty(), "{rollback_debris:?}");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn single_file_scrub_refusal_leaves_a_substituted_quarantine_leaf_untouched() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-single-substituted-quarantine-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let payload = b"late shared payload";
		fs::write(&target, payload).expect("write target payload");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(payload)),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (hash_entered_tx, hash_entered_rx) = mpsc::channel();
		let (hash_resume_tx, hash_resume_rx) = mpsc::channel();
		platform::set_after_file_hash_hook(Some((hash_entered_tx, hash_resume_rx)));
		let target_for_unlink = target.clone();
		let identity_for_unlink = identity.clone();
		let unlink =
			thread::spawn(move || platform::exact_unlink(&target_for_unlink, &identity_for_unlink));
		hash_entered_rx.recv().expect("wait for post-hash boundary");
		let detached = root.join(".quarantine");
		let alias = root.join("late-alias.bin");
		let moved = root.join("moved-original.bin");
		// A concurrent same-parent mutator moves the quarantine leaf aside and fills
		// the vacant name with an unrelated inode while the scrub still holds the
		// original descriptor open. The later hard-link refusal must not exchange or
		// unlink by name.
		fs::hard_link(&detached, &alias).expect("link late alias");
		fs::rename(&detached, &moved).expect("move quarantine leaf aside");
		let unrelated = b"unrelated replacement";
		fs::write(&detached, unrelated).expect("substitute quarantine leaf");
		let replacement = fs::metadata(&detached).expect("stat replacement");
		hash_resume_tx.send(()).expect("resume post-hash check");
		let result = unlink.join().expect("single-file scrub thread");
		platform::set_after_file_hash_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(result.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		assert_eq!(result.retained_successor_path, None);
		assert_eq!(
			result.retained_placeholder_path.as_deref(),
			Some(target.to_string_lossy().as_ref())
		);
		let placeholder = fs::metadata(&target).expect("stat retained placeholder");
		assert!(placeholder.is_file());
		assert_eq!(placeholder.len(), 0);
		let retained = fs::metadata(&detached).expect("stat substituted quarantine leaf");
		assert_eq!((retained.dev(), retained.ino()), (replacement.dev(), replacement.ino()));
		assert_eq!(fs::read(&detached).expect("read substituted quarantine leaf"), unrelated);
		assert_eq!(fs::read(&moved).expect("read moved original"), payload);
		assert_eq!(fs::read(&alias).expect("read external alias"), payload);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn append_lock_reclaim_scrub_refusal_reports_detached_original_without_rollback() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-append-lock-reclaim-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("gjc-append-lock.append-lock");
		let payload = b"{\"pid\":2147483647,\"token\":\"stale\"}\n";
		fs::write(&target, payload).expect("write target payload");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(payload)),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_file_hash_hook(Some((entered_tx, resume_rx)));
		let target_for_unlink = target.clone();
		let identity_for_unlink = identity.clone();
		let unlink = thread::spawn(move || {
			platform::unlink_append_lock(&target_for_unlink, &identity_for_unlink)
		});
		entered_rx.recv().expect("wait for post-hash boundary");
		let detached = root.join(".quarantine");
		let alias = root.join("late-alias.append-lock");
		fs::hard_link(&detached, &alias).expect("link late alias");
		resume_tx.send(()).expect("resume post-hash check");
		let result = unlink.join().expect("append-lock scrub thread");
		platform::set_after_file_hash_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(result.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		assert_eq!(result.retained_successor_path, None);
		assert_eq!(
			result.retained_placeholder_path.as_deref(),
			Some(target.to_string_lossy().as_ref())
		);
		assert_eq!(fs::read(&alias).expect("read external alias"), payload);
		assert_eq!(fs::read(&detached).expect("read retained lock"), payload);
		let placeholder = fs::metadata(&target).expect("stat retained placeholder");
		assert!(placeholder.is_file());
		assert_eq!(placeholder.len(), 0);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn append_lock_reclaim_scrub_refusal_preserves_concurrent_canonical_successor() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-append-lock-reclaim-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("gjc-append-lock.append-lock");
		let payload = b"{\"pid\":2147483647,\"token\":\"stale\"}\n";
		fs::write(&target, payload).expect("write target payload");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(payload)),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		let (hash_entered_tx, hash_entered_rx) = mpsc::channel();
		let (hash_resume_tx, hash_resume_rx) = mpsc::channel();
		platform::set_after_file_hash_hook(Some((hash_entered_tx, hash_resume_rx)));
		let target_for_unlink = target.clone();
		let identity_for_unlink = identity.clone();
		let unlink = thread::spawn(move || {
			platform::unlink_append_lock(&target_for_unlink, &identity_for_unlink)
		});
		hash_entered_rx.recv().expect("wait for post-hash boundary");
		let detached = root.join(".quarantine");
		let alias = root.join("late-alias.append-lock");
		// Publish a successor over the exchange placeholder while the scrub refuses the
		// later hard link; the refusal must leave that canonical successor untouched.
		fs::remove_file(&target).expect("remove exchange placeholder");
		fs::write(&target, b"concurrent lock successor").expect("publish canonical successor");
		let successor = fs::metadata(&target).expect("stat successor");
		fs::hard_link(&detached, &alias).expect("link late alias");
		hash_resume_tx.send(()).expect("resume post-hash check");
		let result = unlink.join().expect("append-lock scrub thread");
		platform::set_after_file_hash_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(result.retained_successor_path, None);
		assert_eq!(result.retained_placeholder_path, None);
		assert_eq!(result.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		let preserved = fs::metadata(&target).expect("stat preserved successor");
		assert_eq!((preserved.dev(), preserved.ino()), (successor.dev(), successor.ino()));
		assert_eq!(
			fs::read(&target).expect("read preserved successor"),
			b"concurrent lock successor"
		);
		assert_eq!(fs::read(&alias).expect("read external alias"), payload);
		assert_eq!(fs::read(&detached).expect("read retained original"), payload);
		let rollback_debris: Vec<_> = fs::read_dir(&root)
			.expect("list root")
			.map(|entry| entry.expect("read entry").file_name())
			.filter(|name| name.to_string_lossy().starts_with(".gjc-exact-unlink-"))
			.collect();
		assert!(rollback_debris.is_empty(), "{rollback_debris:?}");
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_scrub_rechecks_hard_links_after_hash_before_truncate() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-post-hash-hard-link-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		fs::write(target.join("payload.bin"), b"post-hash shared payload").expect("write payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_file_hash_hook(Some((entered_tx, resume_rx)));
		let target_for_remove = target.clone();
		let removal = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&target_for_remove, &snapshot, None, false)
		});
		entered_rx.recv().expect("wait for post-hash boundary");
		let detached = fs::read_dir(&root)
			.expect("list root")
			.map(|entry| entry.expect("read entry").path())
			.find(|entry| entry.is_dir() && entry.join("payload.bin").exists())
			.expect("find detached root");
		let alias = root.join("late-alias.bin");
		fs::hard_link(detached.join("payload.bin"), &alias).expect("link late alias");
		resume_tx.send(()).expect("resume post-hash check");
		let result = removal.join().expect("tree scrub thread");
		platform::set_after_file_hash_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("hard_link_unsupported"));
		assert_eq!(result.payload_durable, None);
		assert_eq!(fs::read(&alias).expect("read external alias"), b"post-hash shared payload");
		assert_eq!(
			fs::read(detached.join("payload.bin")).expect("read retained artifact"),
			b"post-hash shared payload"
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn single_file_scrub_refuses_nfs_in_place_truncation() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-single-nfs-refusal-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let payload = b"nfs refusal payload";
		fs::write(&target, payload).expect("write target payload");
		let metadata = fs::metadata(&target).expect("stat target");
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        None,
			parent_ino:        None,
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".quarantine".to_owned()),
			sha256:            Some(sha256(payload)),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		platform::EMULATE_NFS_ATTRIBUTE_CACHE.set(true);
		let result = platform::exact_unlink(&target, &identity);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_unavailable"));
		assert_eq!(
			result.retained_placeholder_path.as_deref(),
			Some(target.to_string_lossy().as_ref())
		);
		let placeholder = fs::metadata(&target).expect("stat retained placeholder");
		assert!(placeholder.is_file());
		assert_eq!(placeholder.len(), 0);
		let detached = root.join(".quarantine");
		assert_eq!(result.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		assert_eq!(fs::read(&detached).expect("retained original"), payload);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn single_file_scrub_preserves_post_hash_write_on_nfs() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-single-nfs-post-hash-write-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		let payload = b"nfs concurrent write payload";
		fs::write(&target, payload).expect("write target payload");
		let metadata = fs::metadata(&target).expect("stat target");
		let mtime_ns = metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000;
		let identity = ExactFileIdentity {
			dev: metadata.dev(),
			ino: metadata.ino(),
			nlink: Some(metadata.nlink()),
			parent_dev: None,
			parent_ino: None,
			size: metadata.size(),
			mtime_ns,
			ctime_ns: None,
			directory: false,
			detach_only: false,
			quarantine_name: Some(".quarantine".to_owned()),
			sha256: Some(sha256(payload)),
			allow_hard_link: false,
			require_hard_link: false,
		};
		let replacement = vec![b'X'; payload.len()];
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_file_hash_hook(Some((entered_tx, resume_rx)));
		let target_for_unlink = target.clone();
		let identity_for_unlink = identity.clone();
		let unlink = thread::spawn(move || {
			platform::EMULATE_NFS_ATTRIBUTE_CACHE.set(true);
			platform::exact_unlink(&target_for_unlink, &identity_for_unlink)
		});
		entered_rx.recv().expect("wait for post-hash boundary");
		let detached = root.join(".quarantine");
		fs::write(&detached, &replacement).expect("write concurrent payload");
		// Emulate an NFS attribute cache that hides the writer's timestamp change from
		// the final fstat, so only the NFS refusal stands between the write and
		// in-place truncation.
		let writer = fs::OpenOptions::new()
			.write(true)
			.open(&detached)
			.expect("open detached payload");
		writer
			.set_times(fs::FileTimes::new().set_modified(
				UNIX_EPOCH
					+ std::time::Duration::from_nanos(
						u64::try_from(mtime_ns).expect("non-negative mtime"),
					),
			))
			.expect("restore payload mtime");
		resume_tx.send(()).expect("resume post-hash check");
		let result = unlink.join().expect("single-file scrub thread");
		platform::set_after_file_hash_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_unavailable"));
		assert_eq!(fs::read(&detached).expect("read concurrent payload"), replacement);
		assert_eq!(result.detached_path.as_deref(), Some(detached.to_string_lossy().as_ref()));
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_scrub_refuses_nfs_in_place_truncation() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-nfs-refusal-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		let payload = b"nfs cached tree payload";
		fs::write(target.join("payload.bin"), payload).expect("write payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		platform::EMULATE_NFS_ATTRIBUTE_CACHE.set(true);
		let result = platform::exact_remove_directory_tree_with_mode(&target, &snapshot, None, false);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_unavailable"));
		let detached = fs::read_dir(&root)
			.expect("list root")
			.map(|entry| entry.expect("read entry").path())
			.find(|entry| entry.is_dir() && entry.join("payload.bin").exists())
			.expect("find detached root");
		assert_eq!(fs::read(detached.join("payload.bin")).expect("read retained payload"), payload);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}

	#[test]
	fn tree_child_revalidation_preserves_same_name_successor() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-child-successor-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		fs::write(target.join("state.json"), b"authorized stale payload")
			.expect("write stale payload");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let detached = std::path::PathBuf::from(format!("{}.removing", target.to_string_lossy()));
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_before_tree_child_rename_hook(Some((entered_tx, resume_rx)));
		let target_for_remove = target.clone();
		let removal = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&target_for_remove, &snapshot, None, false)
		});
		entered_rx.recv().expect("wait for child rename boundary");
		let retained_stale = detached.join("retained-stale");
		fs::rename(detached.join("state.json"), &retained_stale).expect("retain authorized object");
		fs::write(detached.join("state.json"), b"same-name successor").expect("publish successor");
		let successor_identity = fs::metadata(detached.join("state.json")).expect("stat successor");
		resume_tx.send(()).expect("resume child rename");
		let result = removal.join().expect("tree scrub thread");
		platform::set_before_tree_child_rename_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(result.payload_durable, None);
		assert_eq!(
			fs::read(detached.join("state.json")).expect("read successor"),
			b"same-name successor"
		);
		let restored_identity =
			fs::metadata(detached.join("state.json")).expect("stat restored successor");
		assert_eq!(restored_identity.dev(), successor_identity.dev());
		assert_eq!(restored_identity.ino(), successor_identity.ino());
		assert_eq!(
			fs::read(retained_stale).expect("read authorized object"),
			b"authorized stale payload"
		);
		assert!(
			fs::read_dir(&detached)
				.expect("list detached root")
				.all(|entry| !entry
					.expect("read entry")
					.file_name()
					.to_string_lossy()
					.starts_with(".pi-tree-detached-"))
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}
	#[test]
	fn aborted_tree_hook_does_not_block_the_next_hook() {
		let _guard = exchange_hook_test_guard();
		let root = std::env::temp_dir().join(format!(
			"gjc-tree-hook-abort-{}-{}",
			std::process::id(),
			SystemTime::now()
				.duration_since(UNIX_EPOCH)
				.expect("system time")
				.as_nanos(),
		));
		fs::create_dir(&root).expect("create temporary directory");
		let target = root.join("target");
		fs::create_dir(&target).expect("create target");
		let snapshot = platform::snapshot_directory_tree(&target)
			.snapshot
			.expect("snapshot target");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		drop(resume_tx);
		platform::set_after_tree_validation_hook(Some((entered_tx, resume_rx)));
		let target_for_remove = target.clone();
		let aborted = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&target_for_remove, &snapshot, None, false)
		});
		entered_rx.recv().expect("wait for aborted hook");
		assert!(aborted.join().is_err(), "disconnected hook did not abort");

		let next = root.join("next");
		fs::create_dir(&next).expect("create next target");
		let snapshot = platform::snapshot_directory_tree(&next)
			.snapshot
			.expect("snapshot next target");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_after_tree_validation_hook(Some((entered_tx, resume_rx)));
		let next_for_remove = next.clone();
		let removal = thread::spawn(move || {
			platform::exact_remove_directory_tree_with_mode(&next_for_remove, &snapshot, None, false)
		});
		entered_rx.recv().expect("wait for next hook");
		resume_tx.send(()).expect("resume next hook");
		assert_eq!(
			removal.join().expect("next removal thread").code.as_deref(),
			Some("cleanup_pending"),
		);
		fs::remove_dir_all(root).expect("remove temporary directory");
	}
}
#[cfg(all(test, unix))]
mod exact_unlink_retained_tests {
	use std::{
		fs,
		os::unix::fs::MetadataExt,
		path::{Path, PathBuf},
		sync::atomic::{AtomicU64, Ordering},
	};

	use super::{ExactFileIdentity, platform, sha256};

	static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new() -> Self {
			let path = std::env::temp_dir().join(format!(
				"gjc-exact-unlink-retained-{}-{}",
				std::process::id(),
				NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
			));
			fs::create_dir(&path).expect("create retained unlink temp directory");
			Self(path)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	fn identity(
		path: &Path,
		parent: &Path,
		bytes: &[u8],
		quarantine_name: &str,
	) -> ExactFileIdentity {
		let metadata = fs::metadata(path).expect("stat retained payload");
		let parent_metadata = fs::metadata(parent).expect("stat retained parent");
		ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        Some(parent_metadata.dev()),
			parent_ino:        Some(parent_metadata.ino()),
			size:              metadata.size(),
			mtime_ns:          metadata.mtime() * 1_000_000_000 + metadata.mtime_nsec(),
			ctime_ns:          Some(metadata.ctime() * 1_000_000_000 + metadata.ctime_nsec()),
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(quarantine_name.to_owned()),
			sha256:            Some(sha256(bytes)),
			allow_hard_link:   false,
			require_hard_link: false,
		}
	}

	#[test]
	fn retained_payload_is_quarantined_and_scrubbed_to_durable_proof() {
		let root = TempDir::new();
		let target = root.0.join("transcript.jsonl");
		let quarantine_name = ".transcript.quarantine";
		let quarantine = root.0.join(quarantine_name);
		fs::write(&target, b"payload bytes").expect("write retained payload");
		let expected = identity(&target, &root.0, b"payload bytes", quarantine_name);

		let result = platform::exact_unlink_retained(&target, &expected);

		assert!(result.ok, "unexpected failure: {:?}", result.code);
		assert_eq!(result.payload_durable, Some(true));
		assert_eq!(result.detached_path.as_deref(), Some(quarantine.to_string_lossy().as_ref()));
		assert!(!target.exists());
		let proof = fs::metadata(&quarantine).expect("stat retained proof");
		assert_eq!(proof.dev(), expected.dev);
		assert_eq!(proof.ino(), expected.ino);
		assert_eq!(proof.nlink(), 1);
		assert_eq!(proof.size(), 0);
		assert!(
			fs::read(&quarantine)
				.expect("read retained proof")
				.is_empty()
		);
	}

	#[test]
	fn retained_identity_mismatch_preserves_original() {
		let root = TempDir::new();
		let target = root.0.join("transcript.jsonl");
		let quarantine_name = ".transcript.quarantine";
		let quarantine = root.0.join(quarantine_name);
		fs::write(&target, b"payload bytes").expect("write retained payload");
		let mut expected = identity(&target, &root.0, b"payload bytes", quarantine_name);
		expected.sha256 = Some(sha256(b"different payload bytes"));

		let result = platform::exact_unlink_retained(&target, &expected);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(fs::read(&target).expect("read preserved original"), b"payload bytes");
		assert!(!quarantine.exists());
	}

	#[test]
	fn interrupted_detach_resumes_scrub_in_place() {
		let root = TempDir::new();
		let target = root.0.join("transcript.jsonl");
		let quarantine_name = ".transcript.quarantine";
		let quarantine = root.0.join(quarantine_name);
		fs::write(&target, b"payload bytes").expect("write retained payload");
		fs::rename(&target, &quarantine).expect("simulate interrupted detach");
		assert!(!target.exists());
		let expected = identity(&quarantine, &root.0, b"payload bytes", quarantine_name);

		let result = platform::exact_unlink_retained(&quarantine, &expected);

		assert!(result.ok, "unexpected failure: {:?}", result.code);
		assert_eq!(result.payload_durable, Some(true));
		assert_eq!(result.detached_path.as_deref(), Some(quarantine.to_string_lossy().as_ref()));
		let proof = fs::metadata(&quarantine).expect("stat resumed proof");
		assert_eq!(proof.dev(), expected.dev);
		assert_eq!(proof.ino(), expected.ino);
		assert_eq!(proof.nlink(), 1);
		assert_eq!(proof.size(), 0);
		assert!(
			fs::read(&quarantine)
				.expect("read resumed proof")
				.is_empty()
		);
		assert!(!target.exists());
	}

	#[test]
	fn stale_ctime_resume_rejects_scrub() {
		let root = TempDir::new();
		let target = root.0.join("transcript.jsonl");
		let quarantine_name = ".transcript.quarantine";
		let quarantine = root.0.join(quarantine_name);
		let alias = root.0.join(".transcript.ctime-alias");
		fs::write(&target, b"payload bytes").expect("write retained payload");
		fs::rename(&target, &quarantine).expect("simulate interrupted detach");
		let expected = identity(&quarantine, &root.0, b"payload bytes", quarantine_name);
		let ctime = |path: &Path| {
			let metadata = fs::metadata(path).expect("stat ctime target");
			i128::from(metadata.ctime()) * 1_000_000_000 + i128::from(metadata.ctime_nsec())
		};
		let before = ctime(&quarantine);
		std::thread::sleep(std::time::Duration::from_millis(10));
		fs::hard_link(&quarantine, &alias).expect("link ctime alias");
		fs::remove_file(&alias).expect("unlink ctime alias");
		let after = ctime(&quarantine);
		assert_ne!(before, after, "ctime must advance after alias link removal");

		let result = platform::exact_unlink_retained(&quarantine, &expected);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(result.payload_durable, None);
		assert_eq!(result.detached_path, None);
		assert_eq!(
			result.retained_unknown_path.as_deref(),
			Some(quarantine.to_string_lossy().as_ref())
		);
		assert_eq!(fs::read(&quarantine).expect("read unverified quarantine"), b"payload bytes");
		assert!(!target.exists());
	}

	#[test]
	fn zero_detached_payload_cannot_prove_nonempty_payload() {
		let root = TempDir::new();
		let target = root.0.join("transcript.jsonl");
		let quarantine_name = ".transcript.quarantine";
		let quarantine = root.0.join(quarantine_name);
		fs::write(&target, b"payload bytes").expect("write retained payload");
		fs::rename(&target, &quarantine).expect("simulate interrupted detach");
		let expected = identity(&quarantine, &root.0, b"payload bytes", quarantine_name);
		fs::OpenOptions::new()
			.write(true)
			.open(&quarantine)
			.expect("open detached payload for external truncation")
			.set_len(0)
			.expect("externally truncate detached payload");

		let result = platform::exact_unlink_retained(&quarantine, &expected);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(result.payload_durable, None);
		assert_eq!(result.detached_path, None);
		assert_eq!(
			result.retained_unknown_path.as_deref(),
			Some(quarantine.to_string_lossy().as_ref())
		);
		assert_eq!(
			fs::metadata(&quarantine)
				.expect("stat externally emptied payload")
				.size(),
			0
		);
		assert!(!target.exists());
	}

	#[test]
	fn authorized_zero_byte_payload_resumes_normally() {
		let root = TempDir::new();
		let target = root.0.join("transcript.jsonl");
		let quarantine_name = ".transcript.quarantine";
		let quarantine = root.0.join(quarantine_name);
		fs::write(&target, b"").expect("write authorized zero-byte payload");
		fs::rename(&target, &quarantine).expect("simulate interrupted zero-byte detach");
		let expected = identity(&quarantine, &root.0, b"", quarantine_name);

		let result = platform::exact_unlink_retained(&quarantine, &expected);

		assert!(result.ok, "unexpected failure: {:?}", result.code);
		assert_eq!(result.payload_durable, Some(true));
		assert_eq!(result.detached_path.as_deref(), Some(quarantine.to_string_lossy().as_ref()));
		let proof = fs::metadata(&quarantine).expect("stat authorized zero-byte proof");
		assert_eq!(proof.dev(), expected.dev);
		assert_eq!(proof.ino(), expected.ino);
		assert_eq!(proof.nlink(), 1);
		assert_eq!(proof.size(), 0);
		assert!(!target.exists());
	}
}

/// The `linkat` stand-in for `renameat2(RENAME_NOREPLACE)` used on filesystems
/// that implement no rename flag at all. These run on any POSIX filesystem: the
/// point is that the fallback's no-overwrite guarantee and its refusal to touch
/// a directory hold everywhere, not only on the NFS mount that needs it.
#[cfg(all(test, unix))]
mod link_no_replace_tests {
	use std::{
		fs,
		os::unix::fs::MetadataExt,
		path::PathBuf,
		sync::atomic::{AtomicU64, Ordering},
		thread,
	};

	use super::{link_no_replace_path, rename_directory_no_replace_path, rename_no_replace_path};

	static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new() -> Self {
			let path = std::env::temp_dir().join(format!(
				"gjc-link-no-replace-{}-{}",
				std::process::id(),
				NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
			));
			fs::create_dir(&path).expect("create link no-replace temp directory");
			Self(path)
		}

		fn join(&self, name: &str) -> String {
			self.0.join(name).to_string_lossy().into_owned()
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	/// The staging name deliberately survives publication. That asymmetry with
	/// `renameat2` is what lets a caller holding a descriptor on the staged
	/// object keep it across publication and unlink the staging name only after
	/// releasing it — the ordering NFS silly-renaming makes mandatory.
	#[test]
	fn link_no_replace_publishes_the_destination_and_keeps_the_staging_name() {
		let temporary = TempDir::new();
		fs::write(temporary.0.join("staging"), b"payload").expect("seed staging");

		let published = link_no_replace_path(temporary.join("staging"), temporary.join("published"));

		assert!(published.ok, "publish must commit: {:?}", published.code);
		assert_eq!(published.reason, "none");
		assert_eq!(published.mutation_state, "committed");
		assert_eq!(
			fs::read(temporary.0.join("published")).expect("read published"),
			b"payload",
			"the destination must carry the staged bytes"
		);
		let staged = fs::metadata(temporary.0.join("staging")).expect("staging survives publication");
		let destination = fs::metadata(temporary.0.join("published")).expect("stat published");
		assert_eq!(
			(staged.dev(), staged.ino()),
			(destination.dev(), destination.ino()),
			"the destination must be a link to the staged inode, not a copy"
		);
	}

	/// The guarantee the fallback exists to preserve: `linkat` reports `EEXIST`
	/// exactly where `renameat2(RENAME_NOREPLACE)` reports it, so standing in
	/// for the missing primitive never authorizes an overwrite.
	#[test]
	fn link_no_replace_refuses_an_occupied_destination_exactly_as_rename_does() {
		let temporary = TempDir::new();
		fs::write(temporary.0.join("staging"), b"payload").expect("seed staging");
		fs::write(temporary.0.join("occupied"), b"existing").expect("seed destination");

		let linked = link_no_replace_path(temporary.join("staging"), temporary.join("occupied"));
		let renamed = rename_no_replace_path(temporary.join("staging"), temporary.join("occupied"));

		assert!(!linked.ok, "an occupied destination must never be published over");
		assert_eq!(linked.reason, "destination_exists");
		assert_eq!(linked.mutation_state, "not_committed");
		assert_eq!(
			linked.reason, renamed.reason,
			"the fallback must classify an occupied destination exactly as the primitive it replaces"
		);
		assert_eq!(
			fs::read(temporary.0.join("occupied")).expect("read destination"),
			b"existing",
			"the occupying file must be left untouched"
		);
	}

	/// `linkat` cannot hard-link a directory. Rejecting one before the syscall
	/// keeps a directory publish from silently degrading into a partial one.
	#[test]
	fn link_no_replace_refuses_a_directory_source() {
		let temporary = TempDir::new();
		fs::create_dir(temporary.0.join("tree")).expect("seed directory source");

		let linked = link_no_replace_path(temporary.join("tree"), temporary.join("published"));

		assert!(!linked.ok, "a directory source must never be published through linkat");
		assert_eq!(linked.reason, "identity_violation");
		assert_eq!(linked.mutation_state, "not_committed");
		assert!(
			!temporary.0.join("published").exists(),
			"a rejected directory publish must leave no destination behind"
		);
	}

	#[test]
	fn directory_fallback_publishes_descriptor_relative_without_overwriting() {
		let temporary = TempDir::new();
		fs::create_dir(temporary.0.join("staging")).expect("seed staging directory");
		fs::write(temporary.0.join("staging/info"), b"owner").expect("seed owner record");

		let published =
			rename_directory_no_replace_path(temporary.join("staging"), temporary.join("published"));

		assert!(published.ok, "directory fallback must publish: {:?}", published.code);
		assert_eq!(published.primitive, "mkdirat_renameat_noreplace");
		assert_eq!(
			fs::read(temporary.0.join("published/info")).expect("read owner record"),
			b"owner"
		);
		assert!(!temporary.0.join("staging").exists(), "staging name must be consumed");

		fs::create_dir(temporary.0.join("staging-again")).expect("seed collision staging");
		fs::write(temporary.0.join("staging-again/info"), b"successor")
			.expect("seed successor record");
		let collision = rename_directory_no_replace_path(
			temporary.join("staging-again"),
			temporary.join("published"),
		);
		assert!(!collision.ok, "an occupied destination must not be replaced");
		assert_eq!(collision.reason, "destination_exists");
		assert_eq!(
			fs::read(temporary.0.join("published/info")).expect("read original owner"),
			b"owner"
		);
	}

	#[test]
	fn directory_fallback_rejects_symlinked_staging_without_following_it() {
		let temporary = TempDir::new();
		fs::create_dir(temporary.0.join("outside")).expect("seed outside directory");
		fs::write(temporary.0.join("outside/info"), b"outside").expect("seed outside owner");
		std::os::unix::fs::symlink(temporary.0.join("outside"), temporary.0.join("staging"))
			.expect("seed staging symlink");

		let rejected =
			rename_directory_no_replace_path(temporary.join("staging"), temporary.join("published"));

		assert!(!rejected.ok, "a symlinked staging path must be rejected");
		assert_eq!(rejected.reason, "identity_violation");
		assert!(
			!temporary.0.join("published").exists(),
			"rejected publish must not create a destination"
		);
		assert!(temporary.0.join("outside").exists(), "outside target must remain untouched");
	}

	#[test]
	fn directory_fallback_allows_only_one_concurrent_contender_to_claim_the_name() {
		let temporary = TempDir::new();
		for name in ["staging-a", "staging-b"] {
			fs::create_dir(temporary.0.join(name)).expect("seed contender directory");
			fs::write(temporary.0.join(name).join("info"), name.as_bytes())
				.expect("seed contender owner");
		}
		let destination = temporary.join("published");
		let left_source = temporary.join("staging-a");
		let right_source = temporary.join("staging-b");
		let left_destination = destination.clone();
		let left =
			thread::spawn(move || rename_directory_no_replace_path(left_source, left_destination));
		let right =
			thread::spawn(move || rename_directory_no_replace_path(right_source, destination));
		let outcomes = [left.join().expect("left contender"), right.join().expect("right contender")];

		assert_eq!(outcomes.iter().filter(|result| result.ok).count(), 1);
		assert_eq!(
			outcomes
				.iter()
				.filter(|result| result.reason == "destination_exists")
				.count(),
			1
		);
		let winner = fs::read(temporary.0.join("published/info")).expect("winner owner record");
		assert!(winner == b"staging-a" || winner == b"staging-b");
	}
}

#[cfg(all(test, unix))]
mod exact_replace_path_tests {
	use std::{
		fs,
		os::unix::fs::MetadataExt,
		path::{Path, PathBuf},
		sync::{
			atomic::{AtomicU64, Ordering},
			mpsc,
		},
		thread,
	};

	use super::{
		ExactFileIdentity, PATH_IDENTITY_HOOK_TEST_LOCK as EXACT_REPLACE_HOOK_LOCK, platform, sha256,
	};

	static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new() -> Self {
			let path = std::env::temp_dir().join(format!(
				"gjc-exact-replace-{}-{}",
				std::process::id(),
				NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
			));
			fs::create_dir(&path).expect("create exact replace temp directory");
			Self(path)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	fn identity(path: &Path, parent: &Path, bytes: &[u8]) -> ExactFileIdentity {
		let metadata = fs::metadata(path).expect("stat exact replace file");
		let parent = fs::metadata(parent).expect("stat exact replace parent");
		ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        Some(parent.dev()),
			parent_ino:        Some(parent.ino()),
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   None,
			sha256:            Some(sha256(bytes)),
			allow_hard_link:   false,
			require_hard_link: false,
		}
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	mod linked_receipts {
		use std::os::unix::fs::PermissionsExt;

		use super::{ExactFileIdentity, MetadataExt, PathBuf, TempDir, fs, identity, platform};
		use crate::path_identity::linked_file_receipt;

		fn fixture() -> (TempDir, PathBuf, PathBuf, ExactFileIdentity) {
			let root = TempDir::new();
			fs::set_permissions(&root.0, fs::Permissions::from_mode(0o700)).unwrap();
			let source = root.0.join("stage");
			let destination = root.0.join("published");
			fs::write(&source, b"payload").unwrap();
			fs::set_permissions(&source, fs::Permissions::from_mode(0o600)).unwrap();
			let mut expected = identity(&source, &root.0, b"payload");
			let stat = fs::metadata(&source).unwrap();
			expected.ctime_ns = Some(stat.ctime() * 1_000_000_000 + stat.ctime_nsec());
			expected.quarantine_name = Some(".private".to_owned());
			(root, source, destination, expected)
		}

		const SLOT: &str = ".gjc-remove-1-18a8b4b7-91fb-4cbd-966a-20a915679831";

		#[test]
		fn transcript_sigkill_boundary_child() {
			let Ok(boundary) = std::env::var("GJC_TEST_TRANSCRIPT_KILL_BOUNDARY") else {
				return;
			};
			let parent = std::env::current_dir().unwrap();
			let source = parent.join("stage");
			let journal = parent.join("journal");
			let mut expected = identity(&source, &parent, b"payload");
			let stat = fs::metadata(&source).unwrap();
			expected.ctime_ns = Some(stat.ctime() * 1_000_000_000 + stat.ctime_nsec());
			expected.quarantine_name = Some(SLOT.to_owned());
			let kill: Box<dyn FnOnce()> = Box::new(|| {
				// SAFETY: raise targets only this dedicated test subprocess.
				unsafe { libc::raise(libc::SIGKILL) };
			});
			match boundary.as_str() {
				"before" => platform::BEFORE_PUBLICATION_DETACH.set(Some(kill)),
				"after" => platform::AFTER_TRANSCRIPT_DETACH.set(Some(kill)),
				_ => unreachable!(),
			}
			platform::retire_transcript(&source, &expected, &journal).unwrap();
			panic!("retirement missed the requested boundary");
		}

		#[test]
		fn transcript_recovery_sigkill_child() {
			let Ok(boundary) = std::env::var("GJC_TEST_TRANSCRIPT_RECOVERY_KILL_BOUNDARY") else {
				return;
			};
			let parent = std::env::current_dir().unwrap();
			let journal = parent.join("journal");
			let kill: Box<dyn FnOnce()> = Box::new(|| {
				// SAFETY: raise targets only this dedicated test subprocess.
				unsafe { libc::raise(libc::SIGKILL) };
			});
			match boundary.as_str() {
				"after_payload_unlink" => platform::AFTER_TRANSCRIPT_PAYLOAD_UNLINK.set(Some(kill)),
				"after_slot_rmdir" => platform::AFTER_TRANSCRIPT_SLOT_RMDIR.set(Some(kill)),
				_ => unreachable!(),
			}
			platform::recover_transcript_retirements(&parent, &journal).unwrap();
			panic!("recovery missed the requested boundary");
		}

		fn killed_transcript(boundary: &str) -> (TempDir, PathBuf, PathBuf, PathBuf) {
			use std::os::unix::process::ExitStatusExt;

			let (root, source, ..) = fixture();
			let journal = root.0.join("journal");
			fs::create_dir(&journal).unwrap();
			fs::set_permissions(&journal, fs::Permissions::from_mode(0o700)).unwrap();
			let status = std::process::Command::new(std::env::current_exe().unwrap())
				.arg("--exact")
				.arg(concat!(
					"path_identity::exact_replace_path_tests::linked_receipts::",
					"transcript_sigkill_boundary_child"
				))
				.env("GJC_TEST_TRANSCRIPT_KILL_BOUNDARY", boundary)
				.current_dir(&root.0)
				.status()
				.unwrap();
			assert_eq!(status.signal(), Some(libc::SIGKILL));
			assert_eq!(fs::read_dir(&journal).unwrap().count(), 1);
			let payload = root.0.join(SLOT).join("payload");
			assert_eq!(payload.exists(), boundary == "after");
			assert_eq!(source.exists(), boundary == "before");
			(root, source, journal, payload)
		}

		fn killed_transcript_recovery(
			boundary: &str,
		) -> Option<(TempDir, PathBuf, PathBuf, PathBuf)> {
			use std::os::unix::process::ExitStatusExt;

			let (root, source, journal, payload) = killed_transcript("after");
			if fs::metadata(&payload).unwrap().created().is_err() {
				return None;
			}
			fs::write(&source, b"successor").unwrap();
			let status = std::process::Command::new(std::env::current_exe().unwrap())
				.arg("--exact")
				.arg(concat!(
					"path_identity::exact_replace_path_tests::linked_receipts::",
					"transcript_recovery_sigkill_child"
				))
				.env("GJC_TEST_TRANSCRIPT_RECOVERY_KILL_BOUNDARY", boundary)
				.current_dir(&root.0)
				.status()
				.unwrap();
			assert_eq!(status.signal(), Some(libc::SIGKILL));
			Some((root, source, journal, payload))
		}

		#[test]
		fn transcript_recovery_finishes_after_payload_unlink_or_slot_rmdir() {
			for boundary in ["after_payload_unlink", "after_slot_rmdir"] {
				let Some((root, source, journal, payload)) = killed_transcript_recovery(boundary)
				else {
					continue;
				};
				let slot = root.0.join(SLOT);
				if boundary == "after_payload_unlink" {
					assert!(!payload.exists());
					assert!(slot.is_dir());
					assert_eq!(fs::read_dir(&slot).unwrap().count(), 0);
				} else {
					assert!(!slot.exists());
				}
				assert_eq!(fs::read_dir(&journal).unwrap().count(), 1);
				assert_eq!(fs::read(&source).unwrap(), b"successor");
				platform::recover_transcript_retirements(&root.0, &journal).unwrap();
				assert!(!slot.exists());
				assert_eq!(fs::read_dir(&journal).unwrap().count(), 0);
				assert_eq!(fs::read(&source).unwrap(), b"successor");
				platform::recover_transcript_retirements(&root.0, &journal).unwrap();
				assert_eq!(fs::read(&source).unwrap(), b"successor");
			}
		}

		#[test]
		fn transcript_replay_never_consumes_the_public_generation() {
			for boundary in ["before", "after"] {
				let (root, source, journal, payload) = killed_transcript(boundary);
				let other = root.0.join("plain");
				fs::create_dir(&other).unwrap();
				fs::set_permissions(&other, fs::Permissions::from_mode(0o755)).unwrap();
				platform::recover_transcript_retirements(&other, &journal).unwrap();
				assert_eq!(fs::read_dir(&journal).unwrap().count(), 1);
				let missing_birth_time =
					boundary == "after" && fs::metadata(&payload).unwrap().created().is_err();
				if boundary == "after" {
					assert_eq!(fs::read(&payload).unwrap(), b"payload");
					fs::write(&source, b"successor").unwrap();
				}
				for _ in 0..2 {
					let outcome = platform::recover_transcript_retirements(&root.0, &journal);
					if missing_birth_time {
						assert_eq!(outcome, Err("retirement_unproven"));
						assert_eq!(fs::read(&payload).unwrap(), b"payload");
						assert_eq!(fs::read_dir(&journal).unwrap().count(), 1);
					} else {
						outcome.unwrap();
						assert!(!root.0.join(SLOT).exists());
						assert_eq!(fs::read_dir(&journal).unwrap().count(), 0);
					}
					let public: &[u8] = if boundary == "after" {
						b"successor"
					} else {
						b"payload"
					};
					assert_eq!(fs::read(&source).unwrap(), public);
				}
			}
		}

		#[test]
		fn transcript_replay_preserves_evidence_without_birth_time() {
			let (root, source, journal, payload) = killed_transcript("after");
			fs::write(&source, b"successor").unwrap();
			let entry = fs::read_dir(&journal)
				.unwrap()
				.next()
				.unwrap()
				.unwrap()
				.path();
			let bytes = fs::read(&entry).unwrap();
			let mut record: serde_json::Value =
				serde_json::from_slice(&bytes[..bytes.len() - 32]).unwrap();
			record["created"] = serde_json::Value::Null;
			let mut updated = serde_json::to_vec(&record).unwrap();
			updated.extend_from_slice(&super::sha256(&updated));
			fs::write(&entry, updated).unwrap();
			for _ in 0..2 {
				assert_eq!(
					platform::recover_transcript_retirements(&root.0, &journal),
					Err("retirement_unproven")
				);
				assert_eq!(fs::read(&payload).unwrap(), b"payload");
				assert_eq!(fs::read_dir(&journal).unwrap().count(), 1);
				assert_eq!(fs::read(&source).unwrap(), b"successor");
			}
		}

		#[test]
		fn transcript_replay_rejects_changed_or_replaced_private_generation() {
			for change in [
				"digest",
				"alias",
				"mode",
				"replacement",
				"slot",
				"extra",
				"intent",
				"reused",
				"unsupported",
				"owner",
			] {
				let (root, source, journal, payload) = killed_transcript("after");
				fs::write(&source, b"successor").unwrap();
				let backup = root.0.join("backup");
				match change {
					"digest" => {
						let mtime = fs::metadata(&payload).unwrap().modified().unwrap();
						fs::write(&payload, b"changed").unwrap();
						fs::File::open(&payload)
							.unwrap()
							.set_modified(mtime)
							.unwrap();
					},
					"alias" => fs::hard_link(&payload, backup).unwrap(),
					"mode" => fs::set_permissions(&payload, fs::Permissions::from_mode(0o644)).unwrap(),
					"replacement" => {
						fs::rename(&payload, backup).unwrap();
						fs::write(&payload, b"payload").unwrap();
						fs::set_permissions(&payload, fs::Permissions::from_mode(0o600)).unwrap();
					},
					"slot" => {
						let slot = root.0.join(SLOT);
						fs::rename(&slot, &backup).unwrap();
						fs::create_dir(&slot).unwrap();
						fs::set_permissions(&slot, fs::Permissions::from_mode(0o700)).unwrap();
						fs::rename(backup.join("payload"), &payload).unwrap();
					},
					"extra" => fs::write(root.0.join(SLOT).join("other"), b"extra").unwrap(),
					"reused" | "unsupported" | "owner" => {
						// Model a different birth time with every other field (even inode and
						// digest) equal, a filesystem without birth-time support, or an intent
						// addressed to another parent directory.
						let entry = fs::read_dir(&journal)
							.unwrap()
							.next()
							.unwrap()
							.unwrap()
							.path();
						let bytes = fs::read(&entry).unwrap();
						let mut record: serde_json::Value =
							serde_json::from_slice(&bytes[..bytes.len() - 32]).unwrap();
						if change == "owner" {
							record["parent"] = serde_json::json!([0, 0]);
						} else {
							record["created"] = if change == "reused" {
								serde_json::to_value(std::time::UNIX_EPOCH).unwrap()
							} else {
								serde_json::Value::Null
							};
						}
						let mut updated = serde_json::to_vec(&record).unwrap();
						updated.extend_from_slice(&super::sha256(&updated));
						fs::write(entry, updated).unwrap();
					},
					"intent" => {
						let entry = fs::read_dir(&journal)
							.unwrap()
							.next()
							.unwrap()
							.unwrap()
							.path();
						fs::rename(&entry, &backup).unwrap();
						fs::copy(backup, entry).unwrap();
					},
					_ => unreachable!(),
				}
				assert!(
					platform::recover_transcript_retirements(&root.0, &journal).is_err(),
					"{change}"
				);
				assert!(payload.exists());
				assert_eq!(fs::read(source).unwrap(), b"successor");
				assert_eq!(fs::read_dir(&journal).unwrap().count(), 1);
			}
		}

		#[test]
		fn transcript_replay_skips_live_writer_and_normal_completion_consumes_intent() {
			let (root, source, journal, mut expected) = fixture();
			fs::create_dir(&journal).unwrap();
			fs::set_permissions(&journal, fs::Permissions::from_mode(0o700)).unwrap();
			expected.quarantine_name = Some(SLOT.to_owned());
			let parent = root.0.clone();
			let dir = journal.clone();
			let before_parent = parent.clone();
			let before_dir = dir.clone();
			platform::BEFORE_TRANSCRIPT_INTENT_LOCK.set(Some(Box::new(move || {
				platform::recover_transcript_retirements(&before_parent, &before_dir).unwrap();
				assert_eq!(fs::read_dir(before_dir).unwrap().count(), 1);
			})));
			platform::AFTER_TRANSCRIPT_DETACH.set(Some(Box::new(move || {
				platform::recover_transcript_retirements(&parent, &dir).unwrap();
				assert_eq!(fs::read(parent.join(SLOT).join("payload")).unwrap(), b"payload");
				assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
				let entry = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
				let bytes = fs::read(&entry).unwrap();
				let record: serde_json::Value =
					serde_json::from_slice(&bytes[..bytes.len() - 32]).unwrap();
				let observed = fs::metadata(parent.join(SLOT).join("payload"))
					.unwrap()
					.created()
					.ok();
				assert_eq!(record["created"], serde_json::to_value(observed).unwrap());
			})));
			platform::retire_transcript(&source, &expected, &journal).unwrap();
			assert!(platform::BEFORE_TRANSCRIPT_INTENT_LOCK.take().is_none());
			assert!(!source.exists() && !root.0.join(SLOT).exists());
			assert_eq!(fs::read_dir(journal).unwrap().count(), 0);
		}

		#[test]
		fn rename_worker_rejects_substitution_and_stale_or_missing_proof() {
			for case in ["swap", "directory", "ctime", "missing", "digest", "parent", "links"] {
				let (root, source, destination, mut expected) = fixture();
				match case {
					"swap" | "directory" => {
						fs::rename(&source, root.0.join("original")).unwrap();
						if case == "swap" {
							fs::write(&source, b"payload").unwrap();
						} else {
							fs::create_dir(&source).unwrap();
						}
					},
					"ctime" => {
						// chmod changes ctime but leaves bytes, size, inode and mtime intact.
						let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
						let mut mode = 0o400;
						loop {
							fs::set_permissions(&source, fs::Permissions::from_mode(mode)).unwrap();
							let stat = fs::metadata(&source).unwrap();
							let ctime = stat.ctime() * 1_000_000_000 + stat.ctime_nsec();
							if Some(ctime) != expected.ctime_ns {
								break;
							}
							assert!(std::time::Instant::now() < deadline, "ctime did not advance");
							std::thread::sleep(std::time::Duration::from_millis(2));
							mode ^= 0o200;
						}
					},
					"missing" => expected.ctime_ns = None,
					"digest" => expected.sha256 = Some([0; 32]),
					"parent" => expected.parent_ino = Some(0),
					"links" => fs::hard_link(&source, root.0.join("alias")).unwrap(),
					_ => unreachable!(),
				}
				let result = crate::path_identity::rename_with_receipt(
					source.to_str().unwrap(),
					destination.to_str().unwrap(),
					false,
					Some(&expected),
				);
				assert_eq!(result.mutation_state, "not_committed", "{case}");
				assert_eq!(result.reason, "identity_violation", "{case}");
				assert!(source.exists() && !destination.exists(), "{case}");
			}
		}

		#[test]
		fn rename_worker_accepts_a_complete_generation_without_parent() {
			let (_root, source, destination, mut expected) = fixture();
			expected.parent_dev = None;
			expected.parent_ino = None;
			let result = crate::path_identity::rename_with_receipt(
				source.to_str().unwrap(),
				destination.to_str().unwrap(),
				true,
				Some(&expected),
			);
			assert!(result.ok, "{:?}", result.code);
			assert_eq!(result.identity.unwrap().ino, expected.ino.to_string());
			assert!(!source.exists());
			assert_eq!(fs::read(destination).unwrap(), b"payload");
		}

		#[test]
		fn owner_only_replacement_returns_the_cleaned_generation() {
			let _guard = super::EXACT_REPLACE_HOOK_LOCK
				.lock()
				.unwrap_or_else(|error| error.into_inner());
			let (root, source, destination, expected) = fixture();
			fs::write(&destination, b"old").unwrap();
			fs::set_permissions(&destination, fs::Permissions::from_mode(0o600)).unwrap();
			let mut previous = identity(&destination, &root.0, b"old");
			let before = fs::metadata(&destination).unwrap();
			previous.ctime_ns = Some(before.ctime() * 1_000_000_000 + before.ctime_nsec());
			let result = platform::exact_replace_path_with_security(
				&source,
				&destination,
				&expected,
				&previous,
				true,
			);
			assert!(result.ok, "{:?}", result.code);
			assert!(!source.exists());
			let receipt = result.identity.unwrap();
			let stat = fs::metadata(&destination).unwrap();
			assert_eq!(stat.ino(), expected.ino);
			assert_eq!(receipt.dev, stat.dev().to_string());
			assert_eq!(receipt.ino, stat.ino().to_string());
			assert_eq!(receipt.nlink, "1");
			assert_eq!(receipt.size, stat.size().to_string());
			assert_eq!(
				receipt.mtime_ns,
				(stat.mtime() * 1_000_000_000 + stat.mtime_nsec()).to_string()
			);
			assert_eq!(
				receipt.ctime_ns,
				(stat.ctime() * 1_000_000_000 + stat.ctime_nsec()).to_string()
			);
		}

		#[test]
		fn linked_receipt_returns_final_generation() {
			let (root, source, destination, expected) = fixture();
			let result =
				linked_file_receipt(platform::publish_linked_file(&source, &destination, &expected));
			assert!(result.ok, "{:?}", result.code);
			assert_eq!(result.primitive, "linkat_noreplace");
			assert_eq!(result.mutation_state, "committed");
			assert_eq!(result.durability_state, "not_attempted");
			assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
			assert_eq!(fs::read(&destination).unwrap(), b"payload");
			let stat = fs::metadata(destination).unwrap();
			let receipt = result.identity.unwrap();
			assert_eq!(receipt.ino, expected.ino.to_string());
			assert_eq!(stat.nlink(), 1);
			assert_eq!(receipt.nlink, "1");
			assert_eq!(
				receipt.ctime_ns,
				(stat.ctime() * 1_000_000_000 + stat.ctime_nsec()).to_string()
			);
			assert_eq!(
				receipt.sha256.as_deref(),
				Some("239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5")
			);
		}

		#[test]
		fn linked_parent_sync_failure_retires_alias_without_receipt() {
			let (root, source, destination, expected) = fixture();
			let result = linked_file_receipt(platform::publish_linked_file_with_sync(
				&source,
				&destination,
				&expected,
				|parent| {
					assert_eq!(parent.metadata().unwrap().ino(), fs::metadata(&root.0).unwrap().ino());
					assert_eq!(fs::metadata(&destination).unwrap().nlink(), 2);
					Err(std::io::Error::from_raw_os_error(libc::EIO))
				},
			));
			assert!(!result.ok);
			assert_eq!(result.code.as_deref(), Some("durability_not_provable"));
			assert_eq!(result.primitive, "linkat_noreplace");
			assert_eq!(result.mutation_state, "committed");
			assert_eq!(result.durability_state, "not_provable");
			assert_eq!(result.reason, "durability_not_provable");
			assert_eq!(result.phase, "destination_parent_sync");
			assert!(result.identity.is_none());
			let stat = fs::metadata(&destination).unwrap();
			assert_eq!(stat.ino(), expected.ino);
			assert_eq!(stat.nlink(), 1);
			assert_eq!(fs::read(destination).unwrap(), b"payload");
			assert!(!source.try_exists().unwrap());
			assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
		}

		#[test]
		fn linked_parent_sync_failure_preserves_substituted_names() {
			for replace_stage in [true, false] {
				let (root, source, destination, expected) = fixture();
				let saved = root.0.join("saved");
				let (replaced, other) = if replace_stage {
					(&source, &destination)
				} else {
					(&destination, &source)
				};
				let result = linked_file_receipt(platform::publish_linked_file_with_sync(
					&source,
					&destination,
					&expected,
					|_| {
						fs::rename(replaced, &saved).unwrap();
						fs::write(replaced, b"unrelated").unwrap();
						Err(std::io::Error::from_raw_os_error(libc::EIO))
					},
				));
				assert!(!result.ok);
				assert_eq!(result.code.as_deref(), Some("destination_identity_changed"));
				assert_eq!(result.reason, "identity_violation");
				assert_eq!(result.phase, "terminal_identity");
				assert_eq!(result.mutation_state, "committed");
				assert_eq!(result.durability_state, "not_provable");
				assert!(result.identity.is_none());
				assert_eq!(fs::read(replaced).unwrap(), b"unrelated");
				assert_eq!(fs::read(other).unwrap(), b"payload");
				assert_eq!(fs::metadata(saved).unwrap().nlink(), 2);
			}
		}

		#[test]
		fn linked_receipt_compensates_without_exchange_or_no_replace_flags() {
			let (root, source, destination, expected) = fixture();
			let receipt =
				platform::publish_linked_file(&source, &destination, &expected).expect("publish");
			let mut terminal = expected;
			terminal.ctime_ns = Some(receipt.ctime_ns.parse().unwrap());
			platform::retire_publication(&destination, &terminal).expect("retire");
			assert_eq!(fs::read_dir(root.0.as_path()).unwrap().count(), 0);
		}

		#[test]
		fn linked_retirement_interrupted_after_detach_leaves_no_payload() {
			const CHILD: &str = "GJC_TEST_INTERRUPTED_RETIREMENT";
			if std::env::var_os(CHILD).is_some() {
				let (_root, source, _, expected) = fixture();
				platform::EXIT_AFTER_PUBLICATION_DETACH.set(true);
				platform::retire_publication(&source, &expected).unwrap();
				panic!("did not stop after rename");
			}
			let parent = TempDir::new();
			let status = std::process::Command::new(std::env::current_exe().unwrap())
				.arg("--exact")
				.arg(concat!(
					"path_identity::exact_replace_path_tests::linked_receipts::",
					"linked_retirement_interrupted_after_detach_leaves_no_payload"
				))
				.env(CHILD, "1")
				.env("TMPDIR", &parent.0)
				.status()
				.unwrap();
			assert_eq!(status.code(), Some(75));
			let root = fs::read_dir(&parent.0)
				.unwrap()
				.next()
				.unwrap()
				.unwrap()
				.path();
			assert!(!root.join("stage").try_exists().unwrap());
			assert!(fs::read(root.join(".private/stage")).unwrap().is_empty());
		}

		#[test]
		fn linked_retirement_rechecks_content_between_first_check_and_lock() {
			let (root, source, _, expected) = fixture();
			let name = source.clone();
			platform::BEFORE_PUBLICATION_LOCK.set(Some(Box::new(move |original| {
				fs::write(&name, b"swapped").unwrap();
				// Simulate a same-size write whose timestamps stayed at the captured
				// coarse value so the stat rechecks cannot mask the digest comparison.
				use std::os::fd::AsRawFd;
				let file = fs::File::open(&name).unwrap();
				let mut stat: libc::stat = unsafe { std::mem::zeroed() };
				assert_eq!(unsafe { libc::fstat(file.as_raw_fd(), &mut stat) }, 0);
				*original = stat;
			})));
			assert_eq!(platform::retire_publication(&source, &expected), Err("identity_mismatch"));
			assert_eq!(fs::read(&source).unwrap(), b"swapped");
			assert!(!root.0.join(".private").try_exists().unwrap());
		}

		#[test]
		fn linked_retirement_interrupted_after_scrub_leaves_only_empty_entries() {
			const CHILD: &str = "GJC_TEST_INTERRUPTED_RETIREMENT_SCRUB";
			if std::env::var_os(CHILD).is_some() {
				let (_root, source, _, expected) = fixture();
				platform::EXIT_AFTER_RETIREMENT_SCRUB.set(true);
				platform::retire_publication(&source, &expected).unwrap();
				panic!("did not stop after scrub");
			}
			let parent = TempDir::new();
			let status = std::process::Command::new(std::env::current_exe().unwrap())
				.arg("--exact")
				.arg(concat!(
					"path_identity::exact_replace_path_tests::linked_receipts::",
					"linked_retirement_interrupted_after_scrub_leaves_only_empty_entries"
				))
				.env(CHILD, "1")
				.env("TMPDIR", &parent.0)
				.status()
				.unwrap();
			assert_eq!(status.code(), Some(75));
			let root = fs::read_dir(&parent.0)
				.unwrap()
				.next()
				.unwrap()
				.unwrap()
				.path();
			assert_eq!(fs::read(root.join("stage")).unwrap(), b"");
			let private = root.join(".private");
			assert!(private.is_dir());
			assert_eq!(fs::read_dir(private).unwrap().count(), 0);
		}

		#[test]
		fn linked_retirement_never_scrubs_a_shared_or_stale_generation() {
			for case in ["alias", "digest", "ctime", "occupied"] {
				let (root, source, destination, mut expected) = fixture();
				match case {
					"alias" => fs::hard_link(&source, &destination).unwrap(),
					"digest" => expected.sha256 = Some([0; 32]),
					"ctime" => expected.ctime_ns = Some(0),
					"occupied" => fs::create_dir(root.0.join(".private")).unwrap(),
					_ => unreachable!(),
				}
				assert!(platform::retire_publication(&source, &expected).is_err(), "{case}");
				assert_eq!(fs::read(&source).unwrap(), b"payload", "{case}");
			}
		}

		#[test]
		fn linked_retirement_rechecks_generation_after_waiting_for_a_writer() {
			use std::os::fd::AsRawFd;
			let (root, source, successor, expected) = fixture();
			let holder = fs::File::open(&source).unwrap();
			// SAFETY: holder owns a live descriptor until the replacement commits.
			assert_eq!(unsafe { libc::flock(holder.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);
			fs::write(&successor, b"updated").unwrap();
			let result = platform::retire_publication(&source, &expected);
			assert_eq!(result, Err("destination_busy"));
			assert_eq!(fs::read(&source).unwrap(), b"payload");
			assert!(!root.0.join(".private").try_exists().unwrap());
			fs::rename(successor, &source).unwrap();
			drop(holder);
			assert_eq!(platform::retire_publication(&source, &expected), Err("identity_mismatch"));
			assert_eq!(fs::read(&source).unwrap(), b"updated");
		}

		#[test]
		fn linked_retirement_excludes_replacement_at_the_detach_boundary() {
			use std::os::fd::AsRawFd;
			let (root, source, _, expected) = fixture();
			let name = source.clone();
			platform::BEFORE_PUBLICATION_DETACH.set(Some(Box::new(move || {
				let writer = fs::File::open(&name).unwrap();
				// SAFETY: a new open of the public name competes for the same inode lock.
				assert_ne!(
					unsafe { libc::flock(writer.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
					0
				);
				assert_eq!(std::io::Error::last_os_error().kind(), std::io::ErrorKind::WouldBlock);
			})));
			platform::retire_publication(&source, &expected).unwrap();
			assert!(platform::BEFORE_PUBLICATION_DETACH.take().is_none());
			assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
		}

		#[test]
		fn linked_publication_holds_the_replacement_lock_through_parent_sync() {
			use std::os::fd::AsRawFd;
			let (root, source, destination, expected) = fixture();
			platform::publish_linked_file_with_sync(&source, &destination, &expected, |parent| {
				assert!(root.0.join(".private").is_dir());
				let competing = fs::File::open(&destination)?;
				// SAFETY: competing is a distinct open of the newly linked inode.
				assert_ne!(
					unsafe { libc::flock(competing.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
					0
				);
				assert_eq!(std::io::Error::last_os_error().kind(), std::io::ErrorKind::WouldBlock);
				parent.sync_all()
			})
			.unwrap();
			assert_eq!(fs::metadata(destination).unwrap().nlink(), 1);
		}

		#[test]
		fn linked_receipt_cleanup_preserves_changed_generation_and_occupied_quarantine() {
			let (root, source, _, expected) = fixture();
			let private = root.0.join(".private");
			fs::create_dir(&private).unwrap();
			fs::write(private.join("peer"), b"evidence").unwrap();
			assert!(platform::retire_publication(&source, &expected).is_err());
			assert_eq!(fs::read(private.join("peer")).unwrap(), b"evidence");
			fs::rename(private, root.0.join("old")).unwrap();
			fs::rename(&source, root.0.join("original")).unwrap();
			fs::write(&source, b"payload").unwrap();
			fs::set_permissions(&source, fs::Permissions::from_mode(0o600)).unwrap();
			assert_eq!(platform::retire_publication(&source, &expected), Err("identity_mismatch"));
			assert_eq!(fs::read(&source).unwrap(), b"payload");
		}

		#[test]
		fn linked_receipt_preserves_existing_destination() {
			let (root, source, destination, expected) = fixture();
			fs::write(&destination, b"winner").unwrap();
			let result =
				linked_file_receipt(platform::publish_linked_file(&source, &destination, &expected));
			assert_eq!(result.reason, "destination_exists");
			assert_eq!(result.mutation_state, "not_committed");
			assert_eq!(fs::read(destination).unwrap(), b"winner");
			assert_eq!(fs::metadata(source).unwrap().nlink(), 1);
			assert!(!root.0.join(".private").try_exists().unwrap());
		}

		#[test]
		fn linked_receipt_rejects_substituted_staging() {
			let (root, source, destination, expected) = fixture();
			fs::rename(&source, root.0.join("previous")).unwrap();
			fs::write(&source, b"payload").unwrap();
			fs::set_permissions(&source, fs::Permissions::from_mode(0o600)).unwrap();
			let result = platform::publish_linked_file(&source, &destination, &expected);
			assert!(matches!(result, Err("identity_mismatch")));
			assert!(!destination.exists());
			assert_eq!(fs::read(source).unwrap(), b"payload");
		}

		#[test]
		fn linked_receipt_rejects_additional_link() {
			let (root, source, destination, mut expected) = fixture();
			fs::hard_link(&source, root.0.join("extra")).unwrap();
			let stat = fs::metadata(&source).unwrap();
			expected.ctime_ns = Some(stat.ctime() * 1_000_000_000 + stat.ctime_nsec());
			let result = platform::publish_linked_file(&source, &destination, &expected);
			assert!(matches!(result, Err("identity_mismatch")));
			assert!(!destination.exists());
			assert_eq!(fs::metadata(source).unwrap().nlink(), 2);
		}

		#[test]
		fn linked_receipt_rejects_unproven_generation() {
			let (_root, source, destination, expected) = fixture();
			for field in ["parent", "ctime", "digest"] {
				let mut wrong = expected.clone();
				match field {
					"parent" => wrong.parent_ino = None,
					"ctime" => wrong.ctime_ns = Some(0),
					_ => wrong.sha256 = Some([0; 32]),
				}
				let result = platform::publish_linked_file(&source, &destination, &wrong);
				assert!(matches!(result, Err("identity_mismatch")), "{field}");
				assert!(!destination.exists());
			}
		}

		#[test]
		fn linked_receipt_quarantine_collision_precedes_link() {
			let (root, source, destination, expected) = fixture();
			let private = root.0.join(".private");
			fs::write(&private, b"unrelated").unwrap();
			let result =
				linked_file_receipt(platform::publish_linked_file(&source, &destination, &expected));
			assert_eq!(result.code.as_deref(), Some("retirement_unavailable"));
			assert_eq!(result.mutation_state, "not_committed");
			assert_eq!(result.reason, "io_failure");
			assert_eq!(result.durability_state, "not_attempted");
			assert!(result.identity.is_none());
			assert_eq!(fs::read(private).unwrap(), b"unrelated");
			assert!(!destination.try_exists().unwrap());
			assert_eq!(fs::metadata(&source).unwrap().nlink(), 1);
			assert_eq!(fs::read(source).unwrap(), b"payload");
		}
	}

	fn assert_no_replace_debris(parent: &Path) {
		for entry in fs::read_dir(parent).expect("read replacement directory") {
			let name = entry.expect("read entry").file_name();
			assert!(!name.to_string_lossy().starts_with(".gjc-exact-replace-"), "{name:?}");
		}
	}

	#[test]
	fn exact_replace_path_commits_and_scrubs_the_predecessor() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let predecessor = fs::File::open(&destination).expect("retain predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");

		let result = platform::exact_replace_path(
			&source,
			&destination,
			&expected_source,
			&expected_destination,
		);

		assert!(result.ok, "exact replacement failed: {:?}", result.code);
		assert_eq!(fs::read(&destination).expect("read committed successor"), b"successor");
		assert!(!source.exists(), "the random staging name must not survive replacement");
		assert_eq!(result.identity.unwrap().ino, expected_source.ino.to_string());
		assert_eq!(predecessor.metadata().expect("stat predecessor").len(), 0);
		assert_no_replace_debris(&temporary.0);
		assert_eq!(fs::read_dir(&temporary.0).expect("read directory").count(), 1);

		// A same-value save still stages a distinct file.
		fs::write(&source, b"successor").expect("stage unchanged bytes");
		let result = platform::exact_replace_path(
			&source,
			&destination,
			&identity(&source, &temporary.0, b"successor"),
			&identity(&destination, &temporary.0, b"successor"),
		);
		assert!(result.ok, "same-value replacement failed: {:?}", result.code);
		assert_no_replace_debris(&temporary.0);
	}

	/// A holder that keeps the destination's `flock` (a peer stopped inside a
	/// locked transcript append) bounds the replacement's wait: it fails with
	/// the retryable `destination_busy` and renames nothing, and the next
	/// attempt after the holder lets go commits.
	#[test]
	fn exact_replace_path_waits_a_bounded_time_for_a_destination_holder() {
		use std::os::fd::AsRawFd;
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		let holder = fs::File::open(&destination).expect("open destination holder");
		// SAFETY: `holder` owns a live descriptor; the lock goes with its close.
		assert_eq!(unsafe { libc::flock(holder.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);

		let started = std::time::Instant::now();
		let busy = platform::exact_replace_path(
			&source,
			&destination,
			&expected_source,
			&expected_destination,
		);
		let waited = started.elapsed();

		assert!(!busy.ok);
		assert_eq!(busy.code.as_deref(), Some("destination_busy"));
		assert_no_replace_debris(&temporary.0);
		assert!(waited >= platform::EXACT_REPLACE_LOCK_BUDGET, "returned after {waited:?}");
		assert!(waited < platform::EXACT_REPLACE_LOCK_BUDGET * 5, "waited {waited:?}");
		assert_eq!(fs::read(&destination).expect("read untouched destination"), b"predecessor");
		assert_eq!(fs::read(&source).expect("read untouched successor"), b"successor");
		drop(holder);

		let result = platform::exact_replace_path(
			&source,
			&destination,
			&expected_source,
			&expected_destination,
		);
		assert!(result.ok, "exact replacement failed: {:?}", result.code);
		assert_eq!(fs::read(&destination).expect("read committed successor"), b"successor");
	}

	/// A destination `flock` that keeps answering EINTR (a FUSE filesystem
	/// whose daemon honours interrupts) is bounded by the same deadline as a
	/// held lock: the replacement fails with `destination_busy` and renames
	/// nothing.
	#[test]
	fn exact_replace_path_bounds_a_destination_lock_that_keeps_being_interrupted() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		let (sender, answered) = mpsc::channel();
		let (call_source, call_destination) = (source.clone(), destination.clone());
		thread::spawn(move || {
			platform::REPLACE_LOCK_ALWAYS_INTERRUPTED.set(true);
			let started = std::time::Instant::now();
			let result = platform::exact_replace_path(
				&call_source,
				&call_destination,
				&expected_source,
				&expected_destination,
			);
			let _ = sender.send((result.code, started.elapsed()));
		});
		let (code, waited) = answered
			.recv_timeout(platform::EXACT_REPLACE_LOCK_BUDGET * 5)
			.expect("an always-interrupted lock must still answer within its budget");
		assert_eq!(code.as_deref(), Some("destination_busy"));
		assert!(waited >= platform::EXACT_REPLACE_LOCK_BUDGET, "returned after {waited:?}");
		assert_eq!(fs::read(&destination).expect("read untouched destination"), b"predecessor");
		assert_eq!(fs::read(&source).expect("read untouched successor"), b"successor");
	}

	struct ResetNfsRemoteFlockEmulation;
	impl ResetNfsRemoteFlockEmulation {
		fn enable() -> Self {
			platform::EMULATE_NFS_REMOTE_FLOCK.set(true);
			Self
		}
	}
	impl Drop for ResetNfsRemoteFlockEmulation {
		fn drop(&mut self) {
			platform::EMULATE_NFS_REMOTE_FLOCK.set(false);
		}
	}

	/// Linux NFS remote `flock` emulation rejects a read-only descriptor for the
	/// converted write lock. The destination fence retries the same no-follow
	/// open for writing and keeps exact identity verification before
	/// replacement.
	#[test]
	fn exact_replace_path_reopens_destination_for_write_under_nfs_remote_lock_emulation() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let _emulation = ResetNfsRemoteFlockEmulation::enable();
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");

		let result = platform::exact_replace_path(
			&source,
			&destination,
			&expected_source,
			&expected_destination,
		);
		assert!(result.ok, "exact replacement failed: {:?}", result.code);
		assert_eq!(fs::read(&destination).expect("read committed successor"), b"successor");
		assert_no_replace_debris(&temporary.0);

		fs::write(&source, b"other-successor").expect("stage another successor");
		let mismatched = platform::exact_replace_path(
			&source,
			&destination,
			&identity(&source, &temporary.0, b"other-successor"),
			&identity(&destination, &temporary.0, b"predecessor"),
		);
		assert!(!mismatched.ok);
		assert_eq!(mismatched.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(fs::read(&destination).expect("read untouched successor"), b"successor");
	}

	#[test]
	fn exact_replace_path_refuses_a_substituted_destination() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		let authorized = temporary.0.join("authorized-predecessor");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		fs::rename(&destination, &authorized).expect("retain authorized predecessor");
		fs::write(&destination, b"substituted").expect("publish substituted destination");

		let result = platform::exact_replace_path(
			&source,
			&destination,
			&expected_source,
			&expected_destination,
		);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(fs::read(&destination).expect("read substituted destination"), b"substituted");
		assert_eq!(fs::read(&source).expect("read untouched successor"), b"successor");
		assert_eq!(fs::read(&authorized).expect("read authorized predecessor"), b"predecessor");
		assert_no_replace_debris(&temporary.0);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn exact_replace_path_detects_predecessor_xattr_change_after_pre_exchange_check() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_before_exchange_hook(Some((entered_tx, resume_rx)));
		let source_for_replace = source.clone();
		let destination_for_replace = destination.clone();
		let replace = thread::spawn(move || {
			platform::exact_replace_path(
				&source_for_replace,
				&destination_for_replace,
				&expected_source,
				&expected_destination,
			)
		});
		entered_rx
			.recv()
			.expect("wait for exact replacement pre-exchange hook");
		let destination_c = std::ffi::CString::new(destination.to_string_lossy().into_owned())
			.expect("destination path contains no NUL");
		let name_c =
			std::ffi::CString::new("user.gjc-predecessor-race").expect("xattr name contains no NUL");
		let value = b"changed";
		// SAFETY: both paths and the value pointer remain live for the call.
		let set_result = unsafe {
			libc::setxattr(
				destination_c.as_ptr(),
				name_c.as_ptr(),
				value.as_ptr().cast(),
				value.len(),
				0,
			)
		};
		assert_eq!(set_result, 0, "set predecessor race xattr: {}", std::io::Error::last_os_error());
		resume_tx.send(()).expect("resume exact replacement");
		let result = replace.join().expect("exact replacement thread");
		platform::set_before_exchange_hook(None);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		let detached = result
			.detached_path
			.as_deref()
			.expect("retained private predecessor path");
		assert_eq!(
			result.retained_unknown_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert_eq!(fs::read(&destination).expect("read published successor"), b"successor");
		assert_eq!(fs::read(detached).expect("read retained predecessor"), b"predecessor");
		let retained_c = std::ffi::CString::new(detached).expect("detached path contains no NUL");
		let mut observed = [0u8; 16];
		// SAFETY: the retained path is live and observed is writable.
		let observed_len = unsafe {
			libc::getxattr(
				retained_c.as_ptr(),
				name_c.as_ptr(),
				observed.as_mut_ptr().cast(),
				observed.len(),
			)
		};
		assert_eq!(observed_len, value.len() as isize);
		assert_eq!(&observed[..value.len()], value);
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	fn check_owner_only_denial(substitute: bool) {
		use std::os::unix::fs::PermissionsExt;

		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let parent = temporary
			.0
			.canonicalize()
			.expect("resolve private directory");
		fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).expect("secure parent");
		let source = parent.join("staging");
		let destination = parent.join("next-id");
		fs::write(&source, b"2\n").expect("stage counter");
		fs::write(&destination, b"1\n").expect("seed counter");
		for path in [&source, &destination] {
			fs::set_permissions(path, fs::Permissions::from_mode(0o600)).expect("secure counter");
		}
		let expected_source = identity(&source, &parent, b"2\n");
		let mut expected_destination = identity(&destination, &parent, b"1\n");
		let before = fs::metadata(&destination).expect("stat counter");
		expected_destination.ctime_ns = Some(before.ctime_nsec() + before.ctime() * 1_000_000_000);
		let private = parent.join(format!(
			".gjc-exact-replace-source-{:x}-{:x}-{:x}",
			expected_source.dev,
			expected_source.ino,
			std::process::id(),
		));
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_before_exchange_hook(Some((entered_tx, resume_rx)));
		let (from, to) = (source.clone(), destination.clone());
		let replace = thread::spawn(move || {
			platform::exact_replace_path_with_security(
				&from,
				&to,
				&expected_source,
				&expected_destination,
				true,
			)
		});
		entered_rx
			.recv_timeout(std::time::Duration::from_secs(10))
			.expect("wait for pinned source");
		let replacement = parent.join("unrelated");
		let replacement_inode = if substitute {
			let file = fs::File::create(&replacement).expect("create unrelated file");
			file.set_len(64 << 20).expect("size sparse replacement");
			fs::rename(&replacement, &private).expect("replace private link");
			Some(file.metadata().expect("stat replacement").ino())
		} else {
			None
		};
		if substitute {
			fs::set_permissions(&destination, fs::Permissions::from_mode(0o644))
				.expect("expose counter");
		} else {
			// Isolate the directory security check from predecessor ctime changes.
			fs::set_permissions(&parent, fs::Permissions::from_mode(0o755)).expect("expose parent");
		}
		resume_tx.send(()).expect("resume replacement");
		let result = replace.join().expect("owner-only replacement thread");
		platform::set_before_exchange_hook(None);
		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(fs::metadata(&destination).expect("stat counter").ino(), before.ino());
		assert_eq!(fs::read(&destination).expect("read counter"), b"1\n");
		assert_eq!(fs::read(&source).expect("read staged counter"), b"2\n");
		assert_eq!(fs::metadata(&source).expect("stat staging").nlink(), 1);
		if let Some(ino) = replacement_inode {
			let retained = fs::metadata(&private).expect("preserve unrelated replacement");
			assert_eq!(retained.ino(), ino);
			assert_eq!(retained.len(), 64 << 20);
			assert_eq!(result.retained_unknown_path.as_deref(), private.to_str());
		} else {
			assert!(result.retained_unknown_path.is_none());
			assert_no_replace_debris(&parent);
		}
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn owner_only_denial_preserves_large_private_link_substitution() {
		check_owner_only_denial(true);
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn owner_only_denial_removes_original_private_link() {
		check_owner_only_denial(false);
	}

	#[test]
	fn exact_replace_path_reports_both_mutated_names_after_pre_exchange_substitution() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		let retained_source = temporary.0.join("authorized-successor");
		let retained_destination = temporary.0.join("authorized-predecessor");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_before_exchange_hook(Some((entered_tx, resume_rx)));
		let source_for_replace = source.clone();
		let destination_for_replace = destination.clone();
		let replace = thread::spawn(move || {
			platform::exact_replace_path(
				&source_for_replace,
				&destination_for_replace,
				&expected_source,
				&expected_destination,
			)
		});
		entered_rx
			.recv()
			.expect("wait for exact replacement pre-exchange hook");
		fs::rename(&source, &retained_source).expect("retain authorized successor");
		fs::write(&source, b"attacker-source").expect("substitute source");
		fs::rename(&destination, &retained_destination).expect("retain authorized predecessor");
		fs::write(&destination, b"attacker-destination").expect("substitute destination");
		resume_tx.send(()).expect("resume exact replacement");
		let result = replace.join().expect("exact replacement thread");
		platform::set_before_exchange_hook(None);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		let detached = result
			.detached_path
			.as_deref()
			.expect("retained private predecessor path");
		assert!(detached.contains(".gjc-exact-replace-source-"));
		assert_eq!(
			result.retained_unknown_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert_eq!(fs::read(&destination).expect("read committed destination"), b"successor");
		assert_eq!(fs::read(&source).expect("read substituted source"), b"attacker-source");
		assert_eq!(
			fs::read(detached).expect("read retained private predecessor"),
			b"attacker-destination"
		);
		assert_eq!(fs::read(&retained_source).expect("read retained successor"), b"successor");
		assert_eq!(
			fs::read(&retained_destination).expect("read retained predecessor"),
			b"predecessor"
		);
	}
	#[test]
	fn exact_replace_path_preserves_substituted_source_after_exchange() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		let predecessor = temporary.0.join("authorized-predecessor");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_exact_replace_after_exchange_hook(Some((entered_tx, resume_rx)));
		let source_for_replace = source.clone();
		let destination_for_replace = destination.clone();
		let replace = thread::spawn(move || {
			platform::exact_replace_path(
				&source_for_replace,
				&destination_for_replace,
				&expected_source,
				&expected_destination,
			)
		});
		entered_rx
			.recv()
			.expect("wait for exact replacement exchange");
		fs::rename(&source, &predecessor).expect("retain authorized predecessor");
		fs::write(&source, b"attacker").expect("substitute source name");
		resume_tx.send(()).expect("resume exact replacement");
		let result = replace.join().expect("exact replacement thread");
		platform::set_exact_replace_after_exchange_hook(None);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(
			result.retained_successor_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert_eq!(result.retained_unknown_path, None);
		assert_eq!(fs::read(&destination).expect("read committed successor"), b"successor");
		assert_eq!(fs::read(&predecessor).expect("read retained source link"), b"successor");
		assert_eq!(fs::read(&source).expect("read substituted source"), b"attacker");
	}

	#[test]
	fn exact_replace_path_preserves_substituted_destination_after_exchange() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		let successor = temporary.0.join("retained-successor");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_exact_replace_after_exchange_hook(Some((entered_tx, resume_rx)));
		let source_for_replace = source.clone();
		let destination_for_replace = destination.clone();
		let replace = thread::spawn(move || {
			platform::exact_replace_path(
				&source_for_replace,
				&destination_for_replace,
				&expected_source,
				&expected_destination,
			)
		});
		entered_rx
			.recv()
			.expect("wait for exact replacement exchange");
		fs::rename(&destination, &successor).expect("retain committed successor");
		fs::write(&destination, b"attacker").expect("substitute destination name");
		resume_tx.send(()).expect("resume exact replacement");
		let result = replace.join().expect("exact replacement thread");
		platform::set_exact_replace_after_exchange_hook(None);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		let detached = result
			.detached_path
			.as_deref()
			.expect("retained private predecessor path");
		assert_eq!(
			result.retained_unknown_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert_eq!(result.retained_successor_path, None);
		assert_eq!(fs::read(&successor).expect("read retained successor"), b"successor");
		assert_eq!(fs::read(&source).expect("read retained source link"), b"successor");
		assert_eq!(fs::read(detached).expect("read retained predecessor"), b"predecessor");
		assert_eq!(fs::read(&destination).expect("read substituted destination"), b"attacker");
	}

	#[test]
	fn exact_replace_path_preserves_successor_moved_before_final_verification() {
		assert_final_verification_rejects(true, |source, destination| {
			fs::rename(destination, source).expect("move committed successor back to staging");
			fs::write(destination, b"attacker").expect("substitute destination name");
		});
	}

	#[test]
	fn exact_replace_path_rejects_ctime_drift_after_source_cleanup() {
		use std::os::unix::fs::PermissionsExt;
		assert_final_verification_rejects(false, |_, destination| {
			let before = fs::metadata(destination).unwrap();
			assert_eq!(before.nlink(), 1);
			thread::sleep(std::time::Duration::from_millis(10));
			fs::set_permissions(destination, fs::Permissions::from_mode(0o400)).unwrap();
			fs::set_permissions(destination, before.permissions()).unwrap();
			let after = fs::metadata(destination).unwrap();
			assert_ne!((before.ctime(), before.ctime_nsec()), (after.ctime(), after.ctime_nsec()));
		});
	}

	fn assert_final_verification_rejects(moved: bool, change: impl FnOnce(&Path, &Path)) {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_exact_replace_before_final_verify_hook(Some((entered_tx, resume_rx)));
		let source_for_replace = source.clone();
		let destination_for_replace = destination.clone();
		let replace = thread::spawn(move || {
			platform::exact_replace_path(
				&source_for_replace,
				&destination_for_replace,
				&expected_source,
				&expected_destination,
			)
		});
		entered_rx
			.recv()
			.expect("wait for final replacement verification");
		change(&source, &destination);
		resume_tx
			.send(())
			.expect("resume final replacement verification");
		let result = replace.join().expect("exact replacement thread");
		platform::set_exact_replace_before_final_verify_hook(None);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(result.detached_path.as_deref(), Some(source.to_string_lossy().as_ref()));
		assert_eq!(
			result.retained_unknown_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert!(result.identity.is_none());
		if moved {
			assert_eq!(fs::read(&source).expect("read retained successor"), b"successor");
			assert_eq!(fs::read(&destination).expect("read substituted destination"), b"attacker");
		} else {
			assert!(!source.exists());
			assert_eq!(fs::read(&destination).unwrap(), b"successor");
		}
	}

	#[test]
	fn exact_replace_path_reports_both_names_after_post_cleanup_substitution() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		let retained_successor = temporary.0.join("retained-successor");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		let (entered_tx, entered_rx) = mpsc::channel();
		let (resume_tx, resume_rx) = mpsc::channel();
		platform::set_exact_replace_before_final_verify_hook(Some((entered_tx, resume_rx)));
		let source_for_replace = source.clone();
		let destination_for_replace = destination.clone();
		let replace = thread::spawn(move || {
			platform::exact_replace_path(
				&source_for_replace,
				&destination_for_replace,
				&expected_source,
				&expected_destination,
			)
		});
		entered_rx
			.recv()
			.expect("wait for final replacement verification");
		fs::rename(&destination, &retained_successor).expect("retain committed successor");
		fs::write(&source, b"attacker-source").expect("substitute source name");
		fs::write(&destination, b"attacker-destination").expect("substitute destination name");
		resume_tx
			.send(())
			.expect("resume final replacement verification");
		let result = replace.join().expect("exact replacement thread");
		platform::set_exact_replace_before_final_verify_hook(None);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(result.detached_path.as_deref(), Some(source.to_string_lossy().as_ref()));
		assert_eq!(
			result.retained_unknown_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert_eq!(fs::read(&retained_successor).expect("read retained successor"), b"successor");
		assert_eq!(fs::read(&source).expect("read substituted source"), b"attacker-source");
		assert_eq!(
			fs::read(&destination).expect("read substituted destination"),
			b"attacker-destination"
		);
	}
	#[test]
	fn exact_replace_path_reports_predecessor_when_retirement_exchange_fails() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("session.replacement");
		let destination = temporary.0.join("session.jsonl");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		platform::inject_rename_exchange_failure(2);

		let result = platform::exact_replace_path(
			&source,
			&destination,
			&expected_source,
			&expected_destination,
		);
		platform::inject_rename_exchange_failure(0);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("identity_mismatch"));
		assert_eq!(result.detached_path, None);
		assert_eq!(
			result.retained_successor_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert_eq!(fs::read(&source).expect("read retained source link"), b"successor");
		assert_eq!(fs::read(&destination).expect("read committed successor"), b"successor");
	}
	#[test]
	fn exact_replace_path_reports_predecessor_when_exchange_fsync_fails() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		platform::inject_root_parent_fsync_failure(1);

		let result = platform::exact_replace_path(
			&source,
			&destination,
			&expected_source,
			&expected_destination,
		);
		platform::inject_root_parent_fsync_failure(0);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("durability_failed"));
		assert_eq!(result.detached_path, None);
		assert_eq!(
			result.retained_successor_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert!(!source.exists());
		assert_eq!(fs::read(&destination).expect("read committed successor"), b"successor");
	}

	#[test]
	fn exact_replace_path_reports_successor_when_final_fsync_fails() {
		let _guard = EXACT_REPLACE_HOOK_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		let temporary = TempDir::new();
		let source = temporary.0.join("staging");
		let destination = temporary.0.join("session.json");
		fs::write(&source, b"successor").expect("seed staged successor");
		fs::write(&destination, b"predecessor").expect("seed destination predecessor");
		let expected_source = identity(&source, &temporary.0, b"successor");
		let expected_destination = identity(&destination, &temporary.0, b"predecessor");
		platform::inject_root_parent_fsync_failure(1);

		let result = platform::exact_replace_path(
			&source,
			&destination,
			&expected_source,
			&expected_destination,
		);
		platform::inject_root_parent_fsync_failure(0);

		assert!(!result.ok);
		assert_eq!(result.code.as_deref(), Some("durability_failed"));
		assert_eq!(result.detached_path, None);
		assert_eq!(
			result.retained_successor_path.as_deref(),
			Some(destination.to_string_lossy().as_ref())
		);
		assert!(!source.exists());
		assert_eq!(fs::read(&destination).expect("read committed successor"), b"successor");
		assert_no_replace_debris(&temporary.0);
	}
}

#[cfg(all(test, unix))]
mod sdk_readiness_lifecycle_tests {
	use std::{
		fs,
		os::unix::fs::{MetadataExt, symlink},
		path::{Path, PathBuf},
		sync::atomic::{AtomicU64, Ordering},
	};

	use super::{ExactFileIdentity, PATH_IDENTITY_HOOK_TEST_LOCK, platform, sha256};

	static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new(base: &Path) -> Self {
			loop {
				let path = base.join(format!(
					"gjc-sdk-readiness-{}-{}",
					std::process::id(),
					NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
				));
				match fs::create_dir(&path) {
					Ok(()) => return Self(path),
					Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {},
					Err(error) => panic!("create readiness temp directory: {error}"),
				}
			}
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	fn identity(path: &Path) -> ExactFileIdentity {
		let metadata = fs::metadata(path).expect("stat readiness file");
		let parent =
			fs::metadata(path.parent().expect("readiness parent")).expect("stat readiness parent");
		ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        Some(parent.dev()),
			parent_ino:        Some(parent.ino()),
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".readiness-cleanup".to_owned()),
			sha256:            Some(sha256(&fs::read(path).expect("read readiness identity bytes"))),
			allow_hard_link:   false,
			require_hard_link: false,
		}
	}

	fn seed(root: &Path) -> (PathBuf, PathBuf) {
		let sdk = root.join("agent").join("sdk");
		fs::create_dir_all(&sdk).expect("create nested SDK directory");
		let staged = sdk.join("ready.staged");
		let ready = sdk.join("ready.json");
		fs::write(&staged, b"new readiness").expect("seed staged readiness");
		fs::write(&ready, b"old readiness").expect("seed existing readiness");
		(staged, ready)
	}

	fn assert_entries(parent: &Path, expected: &[&str]) {
		let mut actual = fs::read_dir(parent)
			.expect("list readiness namespace")
			.map(|entry| entry.expect("read readiness entry").file_name())
			.collect::<Vec<_>>();
		actual.sort();
		let mut expected = expected
			.iter()
			.map(|name| std::ffi::OsString::from(*name))
			.collect::<Vec<_>>();
		expected.sort();
		assert_eq!(actual, expected, "unexpected readiness namespace debris");
	}

	fn replace_and_cleanup(real_root: &Path, operation_root: &Path) {
		let (real_staged, real_ready) = seed(real_root);
		let staged = operation_root.join("agent/sdk/ready.staged");
		let ready = operation_root.join("agent/sdk/ready.json");
		let expected_source = identity(&real_staged);
		let expected_destination = identity(&real_ready);
		let result =
			platform::exact_replace_path(&staged, &ready, &expected_source, &expected_destination);
		assert!(result.ok, "replace readiness: {:?}", result.code);
		assert_eq!(fs::read(&real_ready).expect("read published readiness"), b"new readiness");
		assert!(!real_staged.exists(), "staged readiness must disappear");
		let parent = real_ready.parent().expect("SDK directory");
		assert_entries(parent, &["ready.json"]);

		let published = identity(&real_ready);
		assert_eq!((published.dev, published.ino), (expected_source.dev, expected_source.ino));
		let result = platform::exact_unlink_direct(&ready, &published);
		assert!(result.ok, "clean readiness: {:?}", result.code);
		assert!(!real_ready.exists(), "published readiness must disappear");
		assert_entries(parent, &[]);
	}

	#[test]
	fn readiness_replace_then_direct_cleanup_under_temp_dir() {
		let _guard = PATH_IDENTITY_HOOK_TEST_LOCK
			.lock()
			.unwrap_or_else(|error| error.into_inner());
		let temporary = TempDir::new(&std::env::temp_dir());
		// Keep the lexical temp path: macOS alias translation must run in the native
		// walk.
		replace_and_cleanup(&temporary.0, &temporary.0);
	}

	#[test]
	fn readiness_replace_and_direct_cleanup_refuse_symlinks() {
		let _guard = PATH_IDENTITY_HOOK_TEST_LOCK
			.lock()
			.unwrap_or_else(|error| error.into_inner());
		for case in ["ancestor", "source_leaf", "destination_leaf"] {
			let temporary = TempDir::new(&std::env::temp_dir());
			let (staged, ready) = seed(&temporary.0);
			let expected_source = identity(&staged);
			let expected_destination = identity(&ready);
			let parent = ready.parent().expect("SDK directory");
			let alias = if case == "ancestor" {
				temporary.0.join("alias")
			} else {
				parent.join("alias")
			};
			let (operation_staged, operation_ready, cleanup_path, cleanup_identity) = match case {
				"ancestor" => {
					symlink(temporary.0.join("agent"), &alias).expect("create symlink ancestor");
					(
						alias.join("sdk/ready.staged"),
						alias.join("sdk/ready.json"),
						alias.join("sdk/ready.json"),
						&expected_destination,
					)
				},
				"source_leaf" => {
					symlink(&staged, &alias).expect("create source symlink leaf");
					(alias.clone(), ready.clone(), alias.clone(), &expected_source)
				},
				_ => {
					symlink(&ready, &alias).expect("create destination symlink leaf");
					(staged.clone(), alias.clone(), alias.clone(), &expected_destination)
				},
			};
			let replaced = platform::exact_replace_path(
				&operation_staged,
				&operation_ready,
				&expected_source,
				&expected_destination,
			);
			assert!(!replaced.ok, "replace must refuse {case}");
			assert_eq!(
				replaced.code.as_deref(),
				Some(if case == "ancestor" {
					"reparse_point"
				} else {
					"identity_mismatch"
				})
			);
			let cleaned = platform::exact_unlink_direct(&cleanup_path, cleanup_identity);
			assert!(!cleaned.ok, "cleanup must refuse {case}");
			assert_eq!(cleaned.code.as_deref(), Some("reparse_point"));
			assert_eq!(fs::read(&staged).expect("read untouched staged readiness"), b"new readiness");
			assert_eq!(fs::read(&ready).expect("read untouched old readiness"), b"old readiness");
			assert!(
				fs::symlink_metadata(alias)
					.expect("stat refused symlink")
					.file_type()
					.is_symlink()
			);
			let mut expected_entries = vec!["ready.staged", "ready.json"];
			if case != "ancestor" {
				expected_entries.push("alias");
			}
			assert_entries(parent, &expected_entries);
		}
	}

	#[test]
	fn readiness_replace_and_direct_cleanup_refuse_wrong_parent_or_identity() {
		let _guard = PATH_IDENTITY_HOOK_TEST_LOCK
			.lock()
			.unwrap_or_else(|error| error.into_inner());
		for wrong_parent in [true, false] {
			let temporary = TempDir::new(&std::env::temp_dir());
			let (staged, ready) = seed(&temporary.0);
			let mut expected_source = identity(&staged);
			let mut expected_destination = identity(&ready);
			let expected_code = if wrong_parent {
				let other_parent = fs::metadata(&temporary.0).expect("stat unrelated parent");
				for identity in [&mut expected_source, &mut expected_destination] {
					identity.parent_dev = Some(other_parent.dev());
					identity.parent_ino = Some(other_parent.ino());
				}
				"parent_mismatch"
			} else {
				expected_destination.ino = expected_destination.ino.wrapping_add(1);
				"identity_mismatch"
			};
			let replaced =
				platform::exact_replace_path(&staged, &ready, &expected_source, &expected_destination);
			assert!(!replaced.ok);
			assert_eq!(replaced.code.as_deref(), Some(expected_code));
			let cleaned = platform::exact_unlink_direct(&ready, &expected_destination);
			assert!(!cleaned.ok);
			assert_eq!(cleaned.code.as_deref(), Some(expected_code));
			assert_eq!(fs::read(&staged).expect("read untouched staged readiness"), b"new readiness");
			assert_eq!(fs::read(&ready).expect("read untouched old readiness"), b"old readiness");
			assert_entries(ready.parent().expect("SDK directory"), &["ready.staged", "ready.json"]);
		}
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn readiness_replace_then_direct_cleanup_through_tmp_lexical_alias() {
		let _guard = PATH_IDENTITY_HOOK_TEST_LOCK
			.lock()
			.unwrap_or_else(|error| error.into_inner());
		let temporary = TempDir::new(Path::new("/private/tmp"));
		let lexical = Path::new("/tmp").join(temporary.0.file_name().expect("temp directory name"));
		// Identities come from /private/tmp; only native operations receive /tmp.
		replace_and_cleanup(&temporary.0, &lexical);
	}
}

#[cfg(all(test, unix))]
mod pinned_lock_file_tests {
	use std::{
		fs,
		os::unix::fs::{MetadataExt, PermissionsExt, symlink},
		path::{Path, PathBuf},
		sync::{
			Arc, Barrier,
			atomic::{AtomicU64, Ordering},
		},
	};

	use super::{ExactFileIdentity, platform, sha256};

	static NEXT_TEST_DIR: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new() -> Self {
			let id = NEXT_TEST_DIR.fetch_add(1, Ordering::Relaxed);
			let path =
				std::env::temp_dir().join(format!("gjc-pinned-lock-{}-{id}", std::process::id()));
			fs::create_dir(&path).expect("exclusively create pinned lock test dir");
			fs::set_permissions(&path, fs::Permissions::from_mode(0o700))
				.expect("set pinned lock test dir mode");
			Self(path)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	fn parent_identity(path: &Path) -> (u64, u64) {
		let metadata = fs::metadata(path).expect("stat lock parent directory");
		(metadata.dev(), metadata.ino())
	}

	#[test]
	fn creates_exclusive_owner_only_lock_with_first_record_before_return() {
		let root = TempDir::new();
		let path = root.0.join("scope.lock");
		let (dev, ino) = parent_identity(&root.0);
		let data = b"{\"attempt\":1}\n";
		let created =
			platform::create_pinned_lock_file(&path, dev, ino, data).expect("create pinned lock file");
		let metadata = fs::symlink_metadata(&path).expect("stat created lock");
		assert!(metadata.is_file());
		assert_eq!(metadata.mode() & 0o777, 0o600);
		assert_eq!(metadata.nlink(), 1);
		assert_eq!(metadata.len(), data.len() as u64);
		assert_eq!(created, format!("{}:{}", metadata.dev(), metadata.ino()));
		assert_eq!(fs::read(&path).expect("read lock record"), data);
		let names: Vec<_> = fs::read_dir(&root.0)
			.expect("list lock parent")
			.map(|entry| entry.expect("read lock parent entry").file_name())
			.collect();
		assert_eq!(names, vec![std::ffi::OsString::from("scope.lock")]);
	}

	#[test]
	fn failed_first_record_write_leaves_no_lock_or_private_staging_entry() {
		let root = TempDir::new();
		let path = root.0.join("failed.lock");
		let (dev, ino) = parent_identity(&root.0);
		let result = platform::create_pinned_lock_file_with_record_writer(
			&path,
			dev,
			ino,
			b"{\"attempt\":1}\n",
			|_, _| Err(std::io::Error::other("injected first record failure")),
		);
		assert_eq!(result, Err("io_error".to_owned()));
		assert!(!path.exists(), "failed first record must not publish an empty lock");
		let entries: Vec<_> = fs::read_dir(&root.0)
			.expect("list lock parent")
			.map(|entry| entry.expect("read lock parent entry").file_name())
			.collect();
		assert!(entries.is_empty(), "private staging must be cleaned: {entries:?}");
	}

	#[test]
	fn existing_entry_returns_exists_without_following_or_modifying_it() {
		let root = TempDir::new();
		let (dev, ino) = parent_identity(&root.0);
		let path = root.0.join("existing.lock");
		fs::write(&path, b"existing lease\n").expect("seed existing lock");
		fs::set_permissions(&path, fs::Permissions::from_mode(0o640))
			.expect("set existing lock mode");
		let before = fs::symlink_metadata(&path).expect("stat existing lock");
		let result = platform::create_pinned_lock_file(&path, dev, ino, b"replacement\n");
		assert_eq!(result, Ok("exists".to_owned()));
		let after = fs::symlink_metadata(&path).expect("stat existing lock after");
		assert_eq!(
			(after.dev(), after.ino(), after.mode(), after.len()),
			(before.dev(), before.ino(), before.mode(), before.len())
		);
		assert_eq!(fs::read(&path).expect("read existing lock"), b"existing lease\n");

		let target = root.0.join("target");
		fs::write(&target, b"symlink target\n").expect("seed symlink target");
		let symlink_path = root.0.join("symlink.lock");
		symlink(&target, &symlink_path).expect("create lock symlink");
		let result = platform::create_pinned_lock_file(&symlink_path, dev, ino, b"replacement\n");
		assert_eq!(result, Ok("exists".to_owned()));
		assert_eq!(fs::read(&target).expect("read symlink target"), b"symlink target\n");
		let link_metadata = fs::symlink_metadata(&symlink_path).expect("stat lock symlink");
		assert!(link_metadata.file_type().is_symlink());
	}

	#[test]
	fn concurrent_creators_have_one_winner_and_loser_does_not_modify_record() {
		let root = TempDir::new();
		let path = root.0.join("race.lock");
		let (dev, ino) = parent_identity(&root.0);
		let barrier = Arc::new(Barrier::new(2));
		let mut threads = Vec::new();
		for data in [b"winner-a\n".as_slice(), b"winner-b\n".as_slice()] {
			let barrier = Arc::clone(&barrier);
			let path = path.clone();
			let data = data.to_vec();
			threads.push(std::thread::spawn(move || {
				barrier.wait();
				let result = platform::create_pinned_lock_file(&path, dev, ino, &data);
				(data, result)
			}));
		}
		let mut winner = None;
		let mut exists = 0usize;
		for thread in threads {
			let (data, result) = thread.join().expect("join creator thread");
			match result {
				Ok(value) if value == "exists" => exists += 1,
				Ok(identity) => {
					assert!(winner.is_none(), "two concurrent creators succeeded");
					winner = Some((data, identity));
				},
				Err(code) => panic!("unexpected creator error: {code}"),
			}
		}
		assert_eq!(exists, 1);
		let (winning_data, identity) = winner.expect("one creator wins");
		assert_eq!(fs::read(&path).expect("read raced lock"), winning_data);
		let metadata = fs::symlink_metadata(&path).expect("stat raced lock");
		assert_eq!(identity, format!("{}:{}", metadata.dev(), metadata.ino()));
		let mut names: Vec<_> = fs::read_dir(&root.0)
			.expect("list raced lock parent")
			.map(|entry| entry.expect("read raced lock entry").file_name())
			.collect();
		names.sort();
		assert_eq!(names, vec![std::ffi::OsString::from("race.lock")]);
	}

	#[test]
	fn parent_identity_mismatch_fails_before_touching_the_lock_path() {
		let root = TempDir::new();
		let (dev, ino) = parent_identity(&root.0);
		let wrong_dev = dev.wrapping_add(1);
		let wrong_ino = ino.wrapping_add(1);
		let other = root.0.join("other");
		fs::create_dir(&other).expect("create other parent directory");
		let (_, other_ino) = parent_identity(&other);
		let path = root.0.join("mismatch.lock");
		assert_eq!(
			platform::create_pinned_lock_file(&path, wrong_dev, ino, b"lease\n"),
			Err("identity_mismatch".to_owned())
		);
		assert!(!path.exists());
		assert_eq!(
			platform::create_pinned_lock_file(&path, dev, other_ino, b"lease\n"),
			Err("identity_mismatch".to_owned())
		);
		assert!(!path.exists());
		let existing = root.0.join("existing.lock");
		fs::write(&existing, b"existing lease\n").expect("seed existing lock");
		assert_eq!(
			platform::create_pinned_lock_file(&existing, dev, wrong_ino, b"replacement\n"),
			Err("identity_mismatch".to_owned())
		);
		assert_eq!(fs::read(&existing).expect("read existing lock"), b"existing lease\n");
	}

	#[test]
	fn rejects_non_lock_leaf_trailing_separator_and_invalid_record_sizes() {
		let root = TempDir::new();
		let (dev, ino) = parent_identity(&root.0);
		let non_lock = root.0.join("scope.txt");
		assert_eq!(
			platform::create_pinned_lock_file(&non_lock, dev, ino, b"lease\n"),
			Err("invalid_request".to_owned())
		);
		assert!(!non_lock.exists());
		let child_under_lock = root.0.join("scope.lock").join("child");
		assert_eq!(
			platform::create_pinned_lock_file(&child_under_lock, dev, ino, b"lease\n"),
			Err("invalid_request".to_owned())
		);
		let trailing = PathBuf::from(format!("{}/", root.0.join("trailing.lock").display()));
		assert_eq!(
			platform::create_pinned_lock_file(&trailing, dev, ino, b"lease\n"),
			Err("invalid_request".to_owned())
		);
		let path = root.0.join("sized.lock");
		assert_eq!(
			platform::create_pinned_lock_file(&path, dev, ino, b""),
			Err("invalid_request".to_owned())
		);
		let oversized = vec![b'a'; 4097];
		assert_eq!(
			platform::create_pinned_lock_file(&path, dev, ino, &oversized),
			Err("invalid_request".to_owned())
		);
		assert!(!path.exists());
		let maximum = vec![b'b'; 4096];
		let created = platform::create_pinned_lock_file(&path, dev, ino, &maximum)
			.expect("accept maximum record size");
		let metadata = fs::symlink_metadata(&path).expect("stat maximum lock");
		assert_eq!(metadata.len(), 4096);
		assert_eq!(created, format!("{}:{}", metadata.dev(), metadata.ino()));
		assert_eq!(fs::read(&path).expect("read maximum lock"), maximum);
	}

	#[test]
	fn hardlink_surplus_alias_repair_falls_back_without_no_replace_rename() {
		let root = TempDir::new();
		let staging = root.0.join("staging.lock");
		let published = root.0.join("live.lock");
		let record = b"{\"attempt\":1}\n";
		fs::write(&staging, record).expect("seed staging lock record");
		fs::set_permissions(&staging, fs::Permissions::from_mode(0o600))
			.expect("set staging lock mode");
		fs::hard_link(&staging, &published).expect("link published lock alias");
		let metadata = fs::metadata(&staging).expect("stat staging lock");
		let (parent_dev, parent_ino) = parent_identity(&root.0);
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(metadata.nlink()),
			parent_dev:        Some(parent_dev),
			parent_ino:        Some(parent_ino),
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".ignored-quarantine".to_owned()),
			sha256:            Some(sha256(record)),
			allow_hard_link:   true,
			require_hard_link: true,
		};
		platform::inject_rename_no_replace_unavailable(1);
		let result = platform::exact_unlink_direct(&staging, &identity);
		assert!(result.ok, "direct hardlink alias cleanup: {:?}", result.code);
		assert!(!staging.exists());
		assert_eq!(fs::read(&published).expect("read preserved lock"), record);
		assert_eq!(
			fs::metadata(&published)
				.expect("stat preserved lock")
				.nlink(),
			1
		);
	}

	#[test]
	fn single_link_inert_cleanup_falls_back_without_no_replace_rename() {
		let root = TempDir::new();
		let path = root.0.join("inert.lock");
		let record = b"{\"attempt\":1}\n";
		fs::write(&path, record).expect("seed inert lock record");
		fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).expect("set inert lock mode");
		let metadata = fs::metadata(&path).expect("stat inert lock");
		let (parent_dev, parent_ino) = parent_identity(&root.0);
		let identity = ExactFileIdentity {
			dev:               metadata.dev(),
			ino:               metadata.ino(),
			nlink:             Some(1),
			parent_dev:        Some(parent_dev),
			parent_ino:        Some(parent_ino),
			size:              metadata.size(),
			mtime_ns:          metadata.mtime_nsec() + metadata.mtime() * 1_000_000_000,
			ctime_ns:          None,
			directory:         false,
			detach_only:       false,
			quarantine_name:   Some(".ignored-quarantine".to_owned()),
			sha256:            Some(sha256(record)),
			allow_hard_link:   false,
			require_hard_link: false,
		};
		platform::inject_rename_no_replace_unavailable(1);
		let refused = platform::exact_unlink_direct(&path, &identity);
		assert_eq!(refused.code.as_deref(), Some("invalid_request"));
		assert!(path.exists());
		platform::inject_rename_no_replace_unavailable(1);
		let result = platform::exact_unlink_direct_with_fallback(&path, &identity, true);
		assert!(result.ok, "direct single-link cleanup: {:?}", result.code);
		assert!(!path.exists());
	}

	#[test]
	fn pinned_lock_publication_linkat_fallback_leaves_single_link_record() {
		let root = TempDir::new();
		let path = root.0.join("scope.lock");
		let (dev, ino) = parent_identity(&root.0);
		let data = b"{\"attempt\":1}\n";
		platform::inject_rename_no_replace_unavailable(1);
		let created = platform::create_pinned_lock_file(&path, dev, ino, data)
			.expect("create pinned lock through linkat fallback");
		let metadata = fs::symlink_metadata(&path).expect("stat published lock");
		assert!(metadata.is_file());
		assert_eq!(metadata.nlink(), 1);
		assert_eq!(created, format!("{}:{}", metadata.dev(), metadata.ino()));
		assert_eq!(fs::read(&path).expect("read published record"), data);
		let entries: Vec<_> = fs::read_dir(&root.0)
			.expect("list lock parent")
			.map(|entry| entry.expect("read lock parent entry").file_name())
			.collect();
		assert_eq!(entries, vec![std::ffi::OsString::from("scope.lock")]);
	}

	#[test]
	fn pinned_lock_publication_cleanup_failure_rolls_back_without_live_lock() {
		let root = TempDir::new();
		let path = root.0.join("scope.lock");
		let (dev, ino) = parent_identity(&root.0);
		platform::inject_rename_no_replace_unavailable(1);
		platform::inject_pinned_lock_post_publication_cleanup_failure(1);
		let result = platform::create_pinned_lock_file(&path, dev, ino, b"{\"attempt\":1}\n");
		assert_eq!(result, Err("io_error".to_owned()));
		assert!(!path.exists(), "failed cleanup must not leak a live published lock");
		let entries: Vec<_> = fs::read_dir(&root.0)
			.expect("list lock parent")
			.map(|entry| entry.expect("read lock parent entry").file_name())
			.collect();
		assert!(entries.is_empty(), "rollback must remove staging: {entries:?}");
	}
}

#[cfg(all(test, windows))]
mod pinned_lock_file_windows_tests {
	use std::{
		ffi::OsString,
		fs,
		path::{Path, PathBuf},
		sync::atomic::{AtomicU64, Ordering},
	};

	use super::platform;

	static NEXT_TEST_DIR: AtomicU64 = AtomicU64::new(0);

	struct TempDir(PathBuf);

	impl TempDir {
		fn new() -> Self {
			let id = NEXT_TEST_DIR.fetch_add(1, Ordering::Relaxed);
			let path =
				std::env::temp_dir().join(format!("gjc-pinned-lock-{}-{id}", std::process::id()));
			fs::create_dir(&path).expect("exclusively create pinned lock test dir");
			Self(path)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	fn parent_identity(path: &Path) -> (u64, u64) {
		let identity = platform::canonical_existing_directory_identity(path);
		assert!(identity.ok, "directory identity failed: {:?}", identity.code);
		(
			identity
				.dev
				.expect("directory dev")
				.parse()
				.expect("numeric directory dev"),
			identity
				.ino
				.expect("directory ino")
				.parse()
				.expect("numeric directory ino"),
		)
	}

	fn parent_entries(path: &Path) -> Vec<OsString> {
		let mut entries: Vec<_> = fs::read_dir(path)
			.expect("list lock parent")
			.map(|entry| entry.expect("read lock parent entry").file_name())
			.collect();
		entries.sort();
		entries
	}

	#[test]
	fn windows_pinned_lock_phase_proof_publishes_complete_acl_lock_without_staging() {
		let root = TempDir::new();
		let path = root.0.join("scope.lock");
		let (dev, ino) = parent_identity(&root.0);
		let data = b"{\"attempt\":1}\n";
		let created =
			platform::create_pinned_lock_file(&path, dev, ino, data).expect("create pinned lock");
		let metadata = fs::symlink_metadata(&path).expect("stat created lock");
		assert!(metadata.is_file());
		assert_eq!(metadata.len(), data.len() as u64);
		assert_eq!(created, platform::windows_file_identity_for_test(&path));
		assert_eq!(fs::read(&path).expect("read lock record"), data);
		let verified = platform::verify_owner_only_path_security(&path, "file");
		assert!(verified.ok, "lock ACL is not owner-only: {:?}", verified.code);
		assert_eq!(parent_entries(&root.0), vec![OsString::from("scope.lock")]);
	}

	#[test]
	fn windows_pinned_lock_phase_proof_collision_preserves_existing_entry() {
		let root = TempDir::new();
		let path = root.0.join("scope.lock");
		let existing = b"{\"attempt\":\"winner\"}\n";
		fs::write(&path, existing).expect("seed existing lock");
		let (dev, ino) = parent_identity(&root.0);
		assert_eq!(
			platform::create_pinned_lock_file(&path, dev, ino, b"{\"attempt\":\"loser\"}\n"),
			Ok("exists".to_owned())
		);
		assert_eq!(fs::read(&path).expect("read existing lock"), existing);
		assert_eq!(parent_entries(&root.0), vec![OsString::from("scope.lock")]);

		let directory = root.0.join("directory.lock");
		fs::create_dir(&directory).expect("seed occupied lock directory");
		assert_eq!(
			platform::create_pinned_lock_file(&directory, dev, ino, b"{\"attempt\":\"loser\"}\n"),
			Ok("exists".to_owned())
		);
		assert!(directory.is_dir());
		assert_eq!(parent_entries(&root.0), vec![
			OsString::from("directory.lock"),
			OsString::from("scope.lock")
		]);
	}

	#[test]
	fn windows_pinned_lock_phase_proof_failed_record_cleans_private_staging() {
		let root = TempDir::new();
		let path = root.0.join("failed.lock");
		let (dev, ino) = parent_identity(&root.0);
		let result = platform::create_pinned_lock_file_with_record_writer(
			&path,
			dev,
			ino,
			b"{\"attempt\":1}\n",
			|_, _| Err(std::io::Error::other("injected first record failure")),
		);
		assert_eq!(result, Err("io_error".to_owned()));
		assert!(!path.exists(), "failed record must not publish a partial lock");
		let entries = parent_entries(&root.0);
		assert!(entries.is_empty(), "private staging must be cleaned: {entries:?}");
	}

	#[test]
	fn windows_pinned_lock_phase_proof_interruption_before_publication_leaves_no_final_lock() {
		const CHILD: &str = "GJC_TEST_INTERRUPTED_WINDOWS_PINNED_LOCK";
		const PARENT: &str = "GJC_TEST_PINNED_LOCK_PARENT";
		if std::env::var_os(CHILD).is_some() {
			let root = PathBuf::from(std::env::var_os(PARENT).expect("pinned lock parent env"));
			let path = root.join("scope.lock");
			let (dev, ino) = parent_identity(&root);
			platform::WINDOWS_PINNED_LOCK_EXIT_BEFORE_PUBLICATION.with(|exit| exit.set(true));
			let result = platform::create_pinned_lock_file(&path, dev, ino, b"{\"attempt\":1}\n");
			panic!("did not stop before publication: {result:?}");
		}
		let root = TempDir::new();
		let status = std::process::Command::new(std::env::current_exe().expect("test executable"))
			.arg("--exact")
			.arg(concat!(
				"path_identity::pinned_lock_file_windows_tests::",
				"windows_pinned_lock_phase_proof_interruption_before_publication_leaves_no_final_lock"
			))
			.env(CHILD, "1")
			.env(PARENT, &root.0)
			.status()
			.expect("run interrupted pinned-lock child");
		assert_eq!(status.code(), Some(75));
		assert!(
			!root.0.join("scope.lock").exists(),
			"interrupted staging must not publish the .lock name"
		);
		let entries = parent_entries(&root.0);
		assert_eq!(entries.len(), 1, "expected only private staging: {entries:?}");
		let staging = entries[0].to_string_lossy();
		assert!(staging.starts_with(".gjc-pinned-lock-stage-"), "{staging}");
		assert_eq!(
			fs::read(root.0.join(&entries[0])).expect("read interrupted private staging"),
			b"{\"attempt\":1}\n"
		);
	}
}

#[cfg(test)]
mod sha256_tests {
	use std::io::{self, Read};

	use super::{digest_reader, sha256};
	fn hex(digest: [u8; 32]) -> String {
		digest.iter().map(|byte| format!("{byte:02x}")).collect()
	}

	#[test]
	fn sha256_matches_known_answers_and_block_boundaries() {
		assert_eq!(
			hex(sha256(b"")),
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
		);
		assert_eq!(
			hex(sha256(b"abc")),
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
		);
		for length in [55, 56, 63, 64, 65] {
			let bytes = vec![b'a'; length];
			let mut reader = bytes.as_slice();
			assert_eq!(digest_reader(&mut reader).unwrap(), sha256(&bytes));
		}
	}

	#[test]
	fn digest_reader_streams_large_files_in_bounded_reads() {
		struct ChunkedReader {
			bytes:    Vec<u8>,
			offset:   usize,
			max_read: usize,
		}

		impl Read for ChunkedReader {
			fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
				let remaining = &self.bytes[self.offset..];
				let count = remaining.len().min(buffer.len()).min(self.max_read);
				buffer[..count].copy_from_slice(&remaining[..count]);
				self.offset += count;
				Ok(count)
			}
		}

		let bytes = (0..(1024 * 1024 + 17))
			.map(|index| (index % 251) as u8)
			.collect();
		let mut reader = ChunkedReader { bytes, offset: 0, max_read: 1021 };
		let digest = digest_reader(&mut reader).unwrap();
		assert_eq!(reader.offset, reader.bytes.len());
		assert_eq!(digest, sha256(&reader.bytes));
	}
}

/// Bytes copied out of one read-only broker publication observation.
#[napi(object)]
pub struct NativeDiagnosticSnapshotRead {
	pub ok:     bool,
	pub reason: Option<String>,
	pub bytes:  Option<Uint8Array>,
}

/// Outcome of a read-only publication revalidation.
#[napi(object)]
pub struct NativeDiagnosticSnapshotStatus {
	pub ok:     bool,
	pub reason: Option<String>,
}

/// Exclusive read-only lease over one already published broker document.
///
/// The lease exposes no descriptor, no path, no write method and no publication
/// authority: it can only copy bounded bytes, re-prove the retained descriptor
/// and name edges, and close. `close` is idempotent and never throws; every use
/// after close reports `unsafe_discovery`.
#[napi]
pub struct NativeDiagnosticSnapshot {
	lease:  Mutex<Option<platform::DiagnosticSnapshotLease>>,
	reason: Option<String>,
}

#[napi]
impl NativeDiagnosticSnapshot {
	#[napi(getter)]
	pub const fn ok(&self) -> bool {
		self.reason.is_none()
	}

	#[napi(getter)]
	pub fn reason(&self) -> Option<String> {
		self.reason.clone()
	}

	#[napi]
	pub fn read(&self) -> NativeDiagnosticSnapshotRead {
		let guard = self.lease.lock();
		let Some(lease) = guard.as_ref() else {
			return NativeDiagnosticSnapshotRead {
				ok:     false,
				reason: Some(
					self
						.reason
						.clone()
						.unwrap_or_else(|| "unsafe_discovery".to_owned()),
				),
				bytes:  None,
			};
		};
		match lease.read_bytes() {
			Ok(bytes) => NativeDiagnosticSnapshotRead {
				ok:     true,
				reason: None,
				bytes:  Some(Uint8Array::new(bytes)),
			},
			Err(reason) => NativeDiagnosticSnapshotRead {
				ok:     false,
				reason: Some(reason.to_owned()),
				bytes:  None,
			},
		}
	}

	#[napi]
	pub fn revalidate(&self) -> NativeDiagnosticSnapshotStatus {
		let guard = self.lease.lock();
		let Some(lease) = guard.as_ref() else {
			return NativeDiagnosticSnapshotStatus {
				ok:     false,
				reason: Some(
					self
						.reason
						.clone()
						.unwrap_or_else(|| "unsafe_discovery".to_owned()),
				),
			};
		};
		match lease.revalidate_edges() {
			Ok(()) => NativeDiagnosticSnapshotStatus { ok: true, reason: None },
			Err(reason) => {
				NativeDiagnosticSnapshotStatus { ok: false, reason: Some(reason.to_owned()) }
			},
		}
	}

	#[napi]
	pub fn close(&self) {
		// Taking the lease releases the retained descriptors; a second close observes
		// `None`, so close stays idempotent without an explicit drop of a non-Drop
		// value.
		let _released = self.lease.lock().take();
	}
}

/// Open a read-only lease over the fixed broker publication under `agentDir`.
///
/// The caller supplies only the agent directory: the publication name, the
/// ancestor policy and the read budget are fixed by this adapter.
#[napi]
pub fn diagnostic_snapshot_open(agent_dir: String, budget_ms: u32) -> NativeDiagnosticSnapshot {
	match platform::open_diagnostic_snapshot(&agent_dir, budget_ms) {
		Ok(lease) => NativeDiagnosticSnapshot { lease: Mutex::new(Some(lease)), reason: None },
		Err(reason) => {
			NativeDiagnosticSnapshot { lease: Mutex::new(None), reason: Some(reason.to_owned()) }
		},
	}
}

const PINNED_LOCK_MAX_DATA_BYTES: usize = 4096;

/// Validate that `path` ends in a single normal `.lock` component and cannot
/// escape the descriptor-relative parent lookup.
#[allow(
	clippy::case_sensitive_file_extension_comparisons,
	reason = "the lock component is lowercase"
)]
fn pinned_lock_leaf_name(path: &Path) -> Result<&str, &'static str> {
	let encoded = path.as_os_str().as_encoded_bytes();
	if encoded.is_empty()
		|| encoded.contains(&0)
		|| encoded.ends_with(b"/")
		|| (cfg!(windows) && encoded.ends_with(b"\\"))
	{
		return Err("invalid_request");
	}
	let Some(Component::Normal(name)) = path.components().next_back() else {
		return Err("invalid_request");
	};
	let Some(name) = name.to_str() else {
		return Err("invalid_request");
	};
	if !name.ends_with(".lock") {
		return Err("invalid_request");
	}
	Ok(name)
}

const fn validate_pinned_lock_data(data: &[u8]) -> Result<(), &'static str> {
	if data.is_empty() || data.len() > PINNED_LOCK_MAX_DATA_BYTES {
		Err("invalid_request")
	} else {
		Ok(())
	}
}

/// Create an exclusive owner-only `.lock` file relative to the pinned parent
/// directory.
///
/// The complete record is written and synced through an owner-only private
/// staging handle, then published at the `.lock` name with atomic no-replace
/// semantics. Return `"exists"` for an existing entry or `"dev:ino"` for the
/// newly published file.
///
/// The initial lease record must contain 1..=4096 bytes. A failed record write
/// removes only the verified private staging inode, never an existing or
/// replacement `.lock` entry.
#[napi]
pub fn create_pinned_lock_file(
	path: String,
	parent_dev: String,
	parent_ino: String,
	data: Uint8Array,
) -> napi::Result<String> {
	let parent_dev = parent_dev
		.parse::<u64>()
		.map_err(|_| napi::Error::from_reason("invalid_request"))?;
	let parent_ino = parent_ino
		.parse::<u64>()
		.map_err(|_| napi::Error::from_reason("invalid_request"))?;
	let bytes: &[u8] = data.as_ref();
	platform::create_pinned_lock_file(Path::new(&path), parent_dev, parent_ino, bytes)
		.map_err(napi::Error::from_reason)
}
