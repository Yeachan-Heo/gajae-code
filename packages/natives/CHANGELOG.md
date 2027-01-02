# Changelog

## [Unreleased]

## [0.24.5] - 2027-01-02

## [0.24.4] - 2027-01-01

### Fixed

- The native loader now installs the Tokio runtime only after a candidate addon passes version and capability validation. Rejecting a stale addon during fallback no longer leaves its runtime and Rayon pool alive alongside the accepted addon.

## [0.24.3] - 2026-12-30

### Fixed

- Windows `astEdit` with `rejectHardLinks` no longer fails every write with `access_denied`; the staged replacement now uses a POSIX-semantics rename, which can replace the target while its retained handle is open.
- Windows `astEdit` with `rejectHardLinks` keeps the file's integrity label, resource attributes, and central access policy scope when running elevated; previously only audit entries were copied.

## [0.24.2] - 2026-12-30

### Added

- Added native macOS/POSIX process start-time (`Process.startTimeUtcMs`, `Process.startTimeUtcLstart`), fork-safe own-PID `Process.fromPid` cache, and `hostMachineUuid` (`gethostuuid(2)`) bindings in `pi-shell` / `pi-natives`.
- Added native `putResidentCacheBlob`, `removeTreeNoFollow`, and `sweepResidentCacheRoot` resident-cache helpers in `pi-natives`.
- Added zero-DOM streaming SHA-256 + Rayon parallel `verifyRegistryStateBytes` in `pi-natives` for model-preset registry verification.

- Added a Linux retained-directory exchange for owner-only control records of up to 44 bytes. It requires a locked predecessor and atomic exchange, without changing ordinary transcript replacement or enabling a new artifact format.

### Changed

- Replace O(N^2) quarantined-tree entry lookups in `crates/pi-natives/src/path_identity.rs` with an O(N) `TreeExpectedIndex` while preserving pre- and post-scrub `validate_tree_fd` directory-tree security invariants.

- Added macOS no-mutation fast path in `path_identity::apply_authority` to skip redundant `fchmod`/`acl_set_fd` syscalls when permissions and ACL state already satisfy policy.

- Bounded the thread-local `SCOPE_COLOR_CACHE` in `pi-natives` syntax highlighting to 4,096 entries to prevent unbounded memory growth across long multi-language sessions.

### Fixed

- Windows `astEdit` with `rejectHardLinks` now publishes the staged replacement in one replace-if-exists rename, serializes process `SeSecurityPrivilege` changes across concurrent calls, preserves the source DACL and SACL inheritance protection state, preserves basic attributes such as `HIDDEN` and `SYSTEM`, binds each copied named data stream to the retained target identity, fails closed on EFS-encrypted files rather than staging a replacement that could drop recipient metadata, and macOS replacements preserve extended security attributes such as `com.apple.quarantine`.

### Fixes

- Require an atomic no-replace rename when creating the offline artifact counter on Linux through a retained root. Unsupported filesystems now reject creation rather than risking a second link if the process stops during publication.

- Recheck the live Linux artifact counter after syncing the recovery entry. Offline reservation now reports a post-write error instead of returning a stale success if the counter changed during that step.

## [0.24.1] - 2026-12-26

## [0.24.0] - 2026-12-25

### Added

- Added `confinedOpenRead`, `confinedWriteFileAtomic`, `confinedUnlink`, and `confinedMkdirAll`, which access a path beneath a root through an `openat(..., O_NOFOLLOW)` walk so a symlink below the root fails the operation instead of redirecting it. Each helper takes the root's pinned `"<dev>:<ino>"` identity and rejects an opened root that no longer matches it. Unix only; other platforms throw `confine:unsupported`.
- Added a `rejectHardLinks` option to `grep`, `astGrep`, and `astEdit` that skips a regular file whose opened inode has more than one hard link, for walks confined beneath a root.
- Added `confinedSandboxKill`, which kills every process of the current user running under a Seatbelt profile that grants one directory but not another, found with `sandbox_check`, so a confined shell's detached processes can be ended (macOS; elsewhere it returns zero).

### Fixed

- Native builds now produce the same spacing after `ComputerController` on macOS and other platforms, so rebuilding no longer leaves a stray blank-line change in `index.d.ts`.

## [0.23.4] - 2026-12-20

## [0.23.3] - 2026-12-19

## [0.23.2] - 2026-12-19

## [0.23.1] - 2026-12-19

### Fixed

- Bump tree-sitter-md to 0.5.4 to fix deep-nesting crash in Markdown files (port omp 9a272db26b)

- The loader skips stale native addons that can remove a session owner sidecar without first marking it for removal.

## [0.23.0] - 2026-12-15

### Fixed

- Prevented POSIX configuration saves from leaving empty `.gjc-exact-replace-destination-*` files behind (#8203).

### Performance

- Borrow UTF-16 input strings in `pi-natives` text operations (`visibleWidth`, `visibleWidths`, `truncateToWidth`, `truncateLinesToWidth`, `wrapTextWithAnsi`, `sliceWithWidth`, `extractSegments`) via the thread-local `js::utf16` scratch arena, replace `unsafe` `Vec<u16>` transmutes with safe `Utf16String::from`, add a 4-lane SWAR printable-ASCII fast path in `visible_width_u16_up_to`, avoid double width measurement in truncation, return borrowed `JsString` handles for unchanged rows in `truncateLinesToWidth`, and replace per-token `Vec<u16>` allocations in `split_into_tokens_with_ansi` with zero-copy index ranges.

- Replace Myers diff `Rc<Component>` heap allocations in `crates/pi-diff` with a compacting flat `Vec<ComponentNode>` arena (`u32` parent indices + mark-and-compact reclamation) and an `O(min(old, new))` sliding ring-buffer frontier (keeping retained storage proportional to live frontier paths), add identical and prefix/append/truncate fast paths while preserving keyed `RandomState` token interning, and use zero-copy slices with in-place whitespace deduplication in `diff_words_u16` with byte-identical output.

## [0.22.5] - 2026-12-07

### Changed

- `pruneFileLock` answers `in_use` with the new code `proc_hides_processes` for a `/proc` mounted with `hidepid=`/`subset=pid`, which it previously reported as `process_list_unreadable`. `process_list_unreadable` now means only that the process list could not be read.

### Removed

- Removed hashline-related test fixtures and native binding declarations for hashline edit mode.

## [0.22.4] - 2026-12-04

### Added

- `pruneFileLock(path, minAgeMs, companionPath?, timeoutMs?, markGraceMs?)` removes a lock sidecar in two calls, after a companion file such as its holder record. A sidecar qualifies only when it records an absolute path at which nothing exists, no lock handle holds it, and it was last claimed at least `minAgeMs` ago. Both are checked again while holding the sidecar's lock, after rechecking under it that the path still names the locked file.
  - The first call on a qualifying sidecar marks it for removal (mode 0640, modification time untouched) and reports `marked`.
  - A later call removes the companion and then the sidecar once the mark is at least `markGraceMs` old (default one day: the wall clock now less the sidecar's change time, so a clock stepped forward or a file server whose clock lags shortens it), and reports `removed`. Within the grace it reports `recent`.
  - A marked sidecar that no longer qualifies (its recorded file is back, or it was claimed within `minAgeMs`) has its mark cleared under the lock and reports `kept` or `recent`.
  - It also reports `held`, `absent`, `kept` or `in_use` (below), or the usual `unavailable`, `timed_out` and `failed`. `timeoutMs` bounds the caller's wait.
  - Before removing, it lists the open descriptors of every other process of this user (`/proc` on Linux, matching each descriptor's `fdinfo` inode number against the one its own `fdinfo` shows for the sidecar before any `stat` that would reach the file's filesystem; libproc on macOS). It does so without holding the sidecar's lock but with its descriptor still open, then locks that descriptor again and removes the sidecar only if the path still names it, it is unchanged, and its recorded file is still gone; otherwise it reports `held`, `absent`, `recent` or `kept`. If one holds the sidecar, or one cannot be read, it reports `in_use` and keeps the sidecar and its mark, with a `code` saying why: `open_elsewhere`, `process_list_unreadable`, `process_unreadable`, `descriptor_unreadable` or `gjc_unreadable`. Processes of other users, Apple platform binaries, and on Linux zombies and exiting processes are skipped, and so are non-dumpable processes, ones running with other user or group ids than the caller and ones holding capabilities the caller lacks, unless named `gjc` or `bun` (or `gjc-…`, `bun-…`).
  - Every acquire from before the mark refuses a sidecar with group or other permission bits before it locks, so none of them can lock a marked sidecar, whatever happens to the pruning process. One that opened the path before the mark and has not locked yet still holds its descriptor, which the scan sees. Not covered: such an acquire in another PID namespace than the prune or on another host reaching this one's files through a file server not recognised by name, a renamed non-dumpable, other-id or capability-holding one (Linux), or one that denied debugger attachment (macOS); only one without the post-lock recheck below keeps a lock on a removed file.
  - A prune that cannot trust what it sees neither marks nor removes and reports `in_use`: on Linux outside the host's initial PID namespace (a container, told by `/proc/self/ns/pid`; `nested_pid_namespace`), and wherever the sidecar's directory is not on a local filesystem it trusts (`non_local_filesystem`): on Linux ext2/3/4, XFS, Btrfs, tmpfs, F2FS, ZFS or bcachefs, on macOS APFS or HFS+ mounted local. Network, FUSE, 9p, overlay, FAT/exFAT and unknown filesystems are refused, since an opener on another host is invisible to the scan and a file server's clock sets the mark's age. The sidecar's own filesystem is checked again from its descriptor once locked. It also refuses while this host runs a file server (`file_server_running`): a process named `nfsd`, `smbd`, `ksmbd` (or a `ksmbd:` thread), `afpd`, `ganesha.nfsd` or `AppleFileServer`, or the in-kernel NFS server reporting threads; an unreadable process list, or a `/proc` mounted to hide processes (`hidepid=` other than `0`/`off`, or `subset=pid`), answers `process_list_unreadable`.

### Changed

- `tryAcquireFileLock` checks after locking that the path still names the file it locked, and opens the path again when a prune removed the file in between. With every acquirer making that check, a removal cannot split one lock between two holders; an acquirer from before this change does not make it. Given a `companionPath` (the record a holder writes once locked), it retries a held lock with no such file for about 30 ms, the moment a prune holds the lock before removing the sidecar. A successful acquire refreshes the sidecar's modification time, which a prune reads as its last claim.
- `tryAcquireFileLock` and `probeFileLock` accept a sidecar a prune marked for removal (mode 0640) and refuse every other group or other permission bit as before. An acquire clears the mark once it holds the lock, and fails if it cannot.

### Fixed

- The exact file replacement (`exactReplacePath`, `exactReplaceRetained`) no longer waits without limit for the destination's lock. A holder that keeps it, such as a peer stopped inside a locked transcript append, makes the replacement wait at most about 2 s, after which it fails with the retryable `destination_busy` before renaming anything; a lock call that keeps being interrupted (EINTR, as a FUSE filesystem can answer) counts against the same 2 s, and so does one in the managed transcript lock behind `transcript_busy`. On macOS a session transcript write that hits it is a busy transcript, as `transcript_busy` is on Linux: it does not stop the session from saving, and the next write tries again. Each refused write removes its staged copy of the transcript and its cleanup receipt, so repeated contention does not leave transcript-sized copies behind.

## [0.22.3] - 2026-11-28

### Fixed

- Windows exact-replace-retained binary update now requests READ_CONTROL access on both file handles, enabling GetSecurityInfo() to verify ownership-only ACL enforcement. Without READ_CONTROL, GetSecurityInfo() returned acl_unavailable on every real Windows update, blocking all retained installations with "acl_unavailable" status. (#6096)

- ast_edit and ast_grep trim surrounding whitespace on a raw path, and a literalPath value is kept so a resolved directory name that ends in a space is not rewritten onto a sibling.

- On Linux, a full rewrite of a managed session transcript (for example a compaction) and another process's append to the same transcript no longer overlap. Previously an append that landed while the rewrite was being swapped in could be reported saved and yet be missing from the transcript; its bytes survived only in a `.gjc-managed-replace-*` recovery file. Both now hold an exclusive lock on the transcript across their check and their write or swap. A writer that keeps holding the transcript makes the other wait at most about 2 s, after which it fails with the retryable `transcript_busy`. An append whose file changed after it wrote, and a rewrite whose result no longer checks out after the swap, report `identity_changed_after_write`, distinct from the `identity_mismatch` refusal before writing; a failed check of the names after the swap reports `io_error`.
- This covers local filesystems with `flock` and atomic rename exchange (ext4, xfs, btrfs, tmpfs). It does not cover mounts without rename flags or usable `flock` (NFS, 9p such as WSL `/mnt/c`, some FUSE filesystems), which keep the previous unserialized behaviour, or an older gjc that takes no lock.

- PTY cancel and timeout now reap setsid descendants that double-fork out of the process group, including descendants adopted by a Linux init or child subreaper.

## [0.22.2] - 2026-11-25

### Added

- `tryAcquireFileLock(path, timeoutMs?)`, `probeFileLock(path, timeoutMs?)` and the `FileLock` handle: a non-blocking, kernel-backed exclusive lock on a sidecar file, using an open-file-description lock on Linux and `flock` on macOS. The kernel releases the lock when its holder exits or is killed, and the descriptor is close-on-exec, so spawned children never keep it. The probe reports `free`, `held` or `unknown` with a read-lock query and never takes the lock. Acquire and probe run off the JS thread, and a time budget (default 2 s, clamped to 1-60000 ms) bounds how long the caller waits; past it they answer `timed_out`, while a call stuck in a stalled filesystem keeps its thread until the filesystem answers. `release()` and garbage collection close the descriptor synchronously, with no budget. Only `ENOLCK`, `ENOTSUP`/`EOPNOTSUPP` and an unsupported platform report `unavailable`. A symlinked, non-regular, foreign-owned, group- or other-accessible or multiply-linked sidecar, and every other error, reports `failed`. Every target other than Linux and macOS, Windows included, reports `unavailable` for now. Nothing uses the lock yet.

## [0.22.1] - 2026-11-24

### Fixed

- Keep a live native-build temporary file, and keep the existing index when a rename fails for a reason other than a Windows file-in-use error. A missing or regular `index.js` or `index.d.ts` is written in place without a temporary file or rename: an existing file keeps its inode, mode, owner, and ACL, and a missing one is created with mode 0644 (subject to umask). Temp and rename are used only for a symlink or another non-regular destination. An existing index is truncated only after the opened file is confirmed to be the one that was checked. A symlinked `index.js` or declaration is not read, so a linked private file is never copied into a new index.

- When installing generated native bindings, replace a destination symlink instead of following it. An existing regular index file is updated in place.

- Report Windows `STATUS_ACCESS_DENIED` (`0xC0000022`) as `access_denied` instead of `owner_mismatch` from tree snapshots, exact tree removal and detach, exact unlink and restore, and the exact-replace rename. NTFS refuses to rename a directory while another process holds a handle on one of its children, so a lock directory whose `info` file is being read returned a permanent-looking owner failure for what is transient contention. Callers of `exactReplacePath` and `exactRestore` that matched `owner_mismatch` for a denied open or rename now receive `access_denied`. The owner-only security APIs still report a denied open as `owner_mismatch`, so managed-session repair routing and the skip for foreign-owner tmux state keep their behavior.
- A tree snapshot whose child open fails reports that first failure (for example `sharing_violation` or `access_denied`) instead of the directory reopen's `io_error`.

- On Windows, `Process.observe` reports a process that has exited as `absent` even while a handle to it is still open, by checking the handle's exit state with a zero-timeout wait. It previously reported such a process as `present`, so `gjc sdk` commands failed to clean up a broker that had already exited on a lock failure and hid the lock failure behind a cleanup error.
- On Windows, `Process.observe` no longer needs termination rights to report `present`; a live process that denies termination access but allows query and synchronize access is now `present` with its incarnation instead of `unknown`.

## [0.22.0] - 2026-11-19

## [0.21.1] - 2026-11-17

## [0.21.0] - 2026-11-16

### Fixed

- Windows `exactRemoveDirectoryTree` no longer fails every non-empty removal with `sharing_violation` by holding the directory it quarantines children into with DELETE, and no longer leaks child handles on failed removals. This stops the SDK broker from wedging its session index after the first lock contention on Windows 10.

- Windows process-tree walks (`Process.children()`, `killTree()`, `terminate()` and the bash tool's timeout/cancel cleanup) no longer adopt unrelated processes through a recycled parent PID. Windows keeps a dead parent's PID number on its orphans and reuses that number, so a cleanup walk from a command process that received such a number treated the orphan (for example the SDK broker, which is started through a short-lived hop) and its whole subtree as the command's descendants and terminated them. A process is now walked only when its own handle confirms the parent number and it was created strictly after that parent; the current process and its provable ancestors are never selected; PID 0/4, unreadable processes, equal creation times and processes whose handle reports a different parent number than the snapshot are skipped together with their subtrees.

## [0.20.0] - 2026-11-08

### Fixed

- Isolation git commands drop `GIT_CONFIG_*` from the child environment, so a repository `.env` cannot set `core.hooksPath` while a task worktree is created.

## [0.19.3] - 2026-11-03

### Added

- Added Unix-only `reassertRawTty(fd)`. It applies the `setRawMode(true)` raw transform (libuv `UV_TTY_MODE_RAW`) to the live termios with `TCSANOW`, so the tty never enters an echoing state. It returns `true` when it had to restore raw mode, returns `false` without calling `tcsetattr` when the tty is already raw, and throws when `fd` is not a tty.

- `readOwnerOnlyFile(path, maxBytes)` reads a private regular file (`0600`, single link, owned by the effective user, no extended ACL) under a private `0700` directory on macOS and Linux with a bounded, descriptor-retaining double read. Failures return only a bounded code, never paths or partial bytes. The loader and the addon embedder reject a candidate addon without it, so a retained same-version variant built before the reader is skipped in favor of a compatible one.

### Fixes

- Windows `gjc update` failures on `acl_present` now return structured diagnostic details: the offending principal (account name when resolvable, SID string otherwise) and whether the ACE is inherited. JavaScript layer formats these into actionable error messages that explain the security issue and how to remediate it (e.g. disable inheritance on `%LOCALAPPDATA%\gjc` and remove the offending principal's ACE). The stable error code `acl_present` remains unchanged for compatibility with existing callers and tests (issue #7469).

## [0.19.2] - 2026-10-29

## [0.19.1] - 2026-10-28

### Fixed

- Accept a Windows executable owned by `BUILTIN\Administrators` and carrying the default profile DACL (`SYSTEM`/`Administrators` full control, read/execute for others) during exact replacement, so `gjc update` no longer fails with `owner_mismatch` or `acl_present` on elevated or stock `%LOCALAPPDATA%` installs. Write grants to any other principal are still refused (issues #6096, #6916).

## [0.19.0] - 2026-10-22

### Added

- `astMatch` runs ast-grep patterns against an in-memory source string with an explicit language (a language alias, or a file extension resolved like a path's, e.g. `scss` as CSS), returning paged matches, the total match count, and non-fatal parse diagnostics.

### Fixed

- Expose Windows `access_denied` in canonical-directory identity and owner-only security result types so callers represent ACL-denied operations and classify them accurately (issue #6618).
- Add handle-derived exact unlink for empty staged files whose host-side identity capture fails, preserving replacement files installed at the original pathname.

- Native builds reject `CROSS_TARGET`, `TARGET_PLATFORM`, and `TARGET_ARCH` values that would place the addon or the temporary build directory outside the package `native` directory.

- Report a denied staged-source or destination-parent open in Windows `renameNoReplacePath` as a pre-mutation `access_denied` instead of `owner_mismatch`, so file-lock publication retries the transient denial rather than failing with `Failed to publish file lock: owner_mismatch` (for example `terminal_persistence` notices on cloud-synced or Administrators-owned `.gjc` directories).

## [0.18.12] - 2026-10-16

### Fixed

- Keep local native builds from rewriting the checked-in diagnostic artifact manifest; CI and distribution builds continue updating the trusted record. Local-only embedding verifies the ignored digest without requiring a fresh release manifest, omits stale unused local variants, and keeps mixed/release builds strict. Compiled binaries carry the verified digest and refresh same-sized stale addon caches on rebuild.

- Report Windows retained-replacement `STATUS_ACCESS_DENIED` as `access_denied` and retry transient access-denied or sharing-violation renames within the bounded pre-mutation retry window.

- Reject encodeSixel requests above 4096 pixels on a side or 8000000 pixels in total before the image is resized.

- Reject SVG image elements and bound SVG/SVGZ source size, element count, attributes, and nesting before native rasterization.

- The native loader accepts Windows ARM64 and looks for `pi_natives.win32-arm64.node`.
- On Windows, `libunwind.dll` beside the installed addon is loaded after the `.node` file is copied into the versioned cache.

## [0.18.11] - 2026-10-12

## [0.18.10] - 2026-10-12

## [0.18.9] - 2026-10-11

### Added

- Export a Windows ordinal case-folding primitive for filesystem-aware path identity.

### Fixed

- Use volume capabilities as a conservative fallback when per-directory case flags are unsupported.

## [0.18.8] - 2026-10-08

### Added

- Add a no-follow native empty-directory snapshot that stops at the first child and revalidates root and parent identities without recursive traversal or payload hashing.

### Changed

- Hash the file descriptor already exclusively owned by exact regular-file matching rather than duplicating it, preserving no-follow, byte, identity and post-hash pathname validation with deterministic descriptor cleanup.

### Fixed

- Avoid redundant ancestor metadata probes during POSIX exact deletion while retaining a fresh no-follow directory open for every ancestor, exact parent and file validation, and quarantine safeguards. Failed opens remain failures; symlink diagnostics never authorize retries or deletion.

- Refresh the Darwin ARM64 diagnostic artifact descriptor from a genuine current-source native build after the strict native prerequisite changes. Digest and version validation remain enforced.

- Accept Windows managed roots owned by the built-in Administrators group after elevated setup, while continuing to reject other owner SIDs and validate the root DACL.

## [0.18.7] - 2026-10-04

### Fixed

- Keep owner-only native acquisition policy checks compatible with strict macOS Clippy and regenerate matching diagnostic-artifact provenance without relaxing readonly security or loader validation.

## [0.18.6] - 2026-10-03

### Fixed

- `embed-native --reset` restores the constant null stub before the provenance gate runs, so an untrusted artifact in the directory can no longer block unembedding. Normal embedding still verifies the trusted record before any `require` or output mutation.
- The non-Darwin diagnostic snapshot stubs are lint-clean opaque types with `const` unsupported answers instead of uninhabited enums, and `NativeDiagnosticSnapshot.close` releases the lease without an explicit drop of a non-`Drop` value.
- The unsupported lease stubs keep their method receivers, with the `unused_self` suppression scoped to those two methods so the lease API stays identical on every target.
- Diagnostic loader, provenance and CI-shell test fixtures create their workspaces under the canonical absolute `os.tmpdir()`, so an unset `TMPDIR` no longer produces a relative path that the deletion guard refuses.

- Restored whole-block fuzzy `findMatch` speed after the pi-edit integration: content lines are normalized once per search and each target line is scored with a bit-parallel UTF-16 Levenshtein, so scores stay byte-identical while the scan is about 4x faster.

## [0.18.5] - 2026-09-30

## [0.18.4] - 2026-09-30

## [0.18.3] - 2026-09-30

## [0.18.2] - 2026-09-30

### Fixed

- Fixed flaky thread count assertion in walker pool unavailability test by moving the before-measurement snapshot to immediately before the glob operation, minimizing the time window for unrelated Bun/Tokio background workers to spawn and ensuring the measurement reflects only thread changes caused by the glob itself.

- Restored TypeScript/TSX highlighting speed: `ts`/`tsx` go back to syntect's JavaScript grammar instead of the pinned upstream TypeScript grammars, which made first-use syntax loading ~60x slower (~600ms) and each TypeScript highlight ~3x slower (diff rendering 48ms → 160ms on an 86-hunk edit). Astro frontmatter and expressions now embed the JavaScript grammar.

## [0.18.1] - 2026-09-29

### Fixed

- `MacAppearanceObserver.stop()` no longer hangs forever when called right after `start()`: a stop that arrived before the observer thread entered its run loop was lost.
- `detectMacOSAppearance()` is no longer wrapped in a work-profile region, whose bookkeeping added ~7% to the sub-microsecond query.

- Restored `glob`/`find` speed on large trees: the walker's collect path re-summed every retained path on each new entry, so a 40k-entry scan took ~1.5s (even from the scan cache) instead of ~0.2s.

- macOS directory scans use `getattrlistbulk` again: the attribute request lacked `ATTR_CMN_RETURNED_ATTRS`, so the kernel rejected it and every directory fell back to `std::fs::read_dir`.

## [0.18.0] - 2026-09-27

### Added

- Added the native Mermaid-to-ASCII renderer for flowcharts, sequence, class, ER, state, and XY chart diagrams.

- Add the asynchronous `pdfToMarkdown` native binding backed by the MIT `pdf-inspector` dependency's default features, returning Markdown, document metadata, and pages needing OCR without bundling OCR engines.

- The native power assertion is now exported as `PowerAssertion` and prevents sleep through macOS IOKit, Linux login1/desktop ScreenSaver, and Windows execution-state APIs, using a GJC identity and `power.start`/`power.stop` profile regions.

- Full-language native AST support now includes Emacs Lisp and Fortran; default-language builds keep their existing language set and Perl remains gated by `full-langs`.
- AST search/edit now accepts multi-node JSON pair patterns and collapses byte-identical rewrite edits, avoiding false overlap errors when patterns produce the same replacement.

- Added lazy native diff exports for line runs, line changes, word changes, structured-patch hunks, and streaming diffs, backed by the pinned MIT-licensed `pi-diff` crate.

- Add native SVG/SVGZ-to-PNG rasterization for bounded image previews.

- Added the Unix-only `TtyWriter` N-API class, which queues UTF-8 output to a dedicated thread, tracks pending bytes, detects dead terminal fds, and supports bounded exit flushing.

### Changed

- Re-synced pi-shell output decoding with the pinned upstream implementation. UTF-8 remains preferred; Windows output switches to the system ANSI code page after invalid UTF-8. Local output budgets, truncation reporting, process cancellation, minimizer captures, and shell callbacks remain in place. Recorded shell-output goldens are checked in `phase3-shell-golden.test.ts`; shell builtin divergences are explicitly listed in `fixtures/goldens/accepted-divergences.json`.
- Reconciled brush base builtins change-by-change while keeping `brush-builtins-vendored` as the shell's provider: `cd -P -e`, non-terminal `read -e`/`read -i`, symbolic umasks, `unset -n`, local `declare -I`, `jobs`, `enable`, multi-operand `command -v`/`-V`, completion diagnostics, and `mapfile -C`/`-c`. `true`, `false`, and `:` now have manual pages.
- Deliberately not adopted: `history`, `pwd`, `hash`, `type`, `pushd`, `popd`, and `test` changes require a pi-vfs-backed async filesystem API that the local brush-core fork does not expose; pi-vfs remains internal to pi-shell. `fc` editor mode remains unavailable because the local pi-shell does not materialize brush history. The `exec` subshell-spawn change and upstream `kill`/`wait` expansions are not adopted because their newer process/job APIs do not preserve GJC's process-observation and cancellation contracts. Utility builtins remain excluded under the accepted D3 dependency decision.

- Build the native addon with Rust `nightly-2026-08-12` and align shared Cargo dependencies with the pinned upstream tracked in `docs/rust-porting-inventory.md` (html-to-markdown-rs 3.x, icy_sixel 0.7, brush-parser 0.4, phf 0.14, similar 3.2, smallvec 1.16, dashmap 6.2, tree-sitter-cmake 0.7.5, tree-sitter-r 1.3, syntect with bundled themes and YAML syntax loading).
- `htmlToMarkdown` now uses html-to-markdown-rs 3.x and fails with `Conversion error` when the document exceeds the converter's nesting depth, instead of returning truncated markdown.
- `encodeSixel` output now starts with a SIXEL raster-attributes header (`"1;1;<width>;<height>`), so terminals size the image before drawing it.

- Native isolation now exposes selective copy-on-write tree cloning for APFS, Linux FICLONE, and Windows block-clone backends. Unsupported backends report an explicit unavailable error; local Windows dependency features and secure plain-tree diff traversal remain intact.

- `glob` now uses the shared native filesystem walker and its bounded scan/cache policy, preserving stable sorted results across ignore rules, symlinks, and large directories.
- Walker Rayon pool initialization now fails closed to serial work; `walkerPoolStatus()` exposes a non-forcing diagnostic, and native load failures during discovery no longer become empty results.

- `fuzzyFind` and `listWorkspace` now use the shared filesystem walker while retaining their existing result shapes and pinned pre-sync behavior for hidden, ignored, symlinked, and large directory trees.

- Re-synced native `grep`, `search`, and `hasMatch` with the pinned walker-based implementation. Regex lookarounds and backreferences use a statically bundled PCRE2 build (`PCRE2_SYS_STATIC=1`), so the addon has no dynamic PCRE2 runtime dependency. The existing grep result shape and cached serial fallback are retained; the upstream-only injectable shell filesystem option is omitted because GJC has no caller for it.

- Appearance detection, observer start, and observer stop now publish stable work-profile region tags; the existing dark/light/undefined native result and lazy theme consumer are unchanged.

- Re-synced the HTML-to-Markdown N-API boundary to consume JavaScript strings directly. Recorded native goldens cover headings, links, clean-content preprocessing, skipped images, and the depth-limit error; conversion behavior and exported TypeScript shape remain unchanged.

- Work-profile folded stacks retain the upstream region format, and the `profile_region` helper now has a nested-stack regression guard for module instrumentation.

- Re-synced the existing SIXEL encoder and added its `sixel.encode` profile region. The upstream bounded SIXEL decoder was not adopted because GJC has no consumer for it.

- Add the pinned upstream Julia, Nix, Mermaid, TypeScript, TSX, and Astro syntax grammars. Existing semantic theme colors and GJC highlight caches remain unchanged; accepted output differences for newly covered languages are recorded with the differential goldens.

- Re-synced the process binding to the pinned upstream baseline while preserving identity-aware observations and pinned-root signaling through the local pi-shell process implementation.

- Re-synced the PTY binding to the pinned upstream baseline while retaining GJC's bounded loss-reporting queue, ConPTY single-flight guard, and post-spawn child cleanup.

### Fixed

- Prevent the synthetic N-API UTF-16 terminator from leaking into padded truncation output for non-ASCII text. Preserve the GJC two-cell width contract for Hangul compatibility jamo and U+3164.
- Re-sync key handling with pinned upstream: keep Alt+B/F navigation aliases in legacy mode while treating them as literal Alt keys in Kitty mixed mode, recognize keypad digits when NumLock metadata is omitted, avoid mapping unmodified non-Latin text to its physical base-layout shortcut, and accept the legacy Ctrl+- encoding.

- Windows native loading now installs a bounded Tokio runtime and probed Rayon pool before async or parallel work starts. If no safe Rayon workers can be created, cached grep uses its serial path rather than initializing Rayon’s default global pool.

- Native clipboard reads now decode Windows CF_DIB/CF_DIBV5 images that arboard rejects, and Linux retains its X11 clipboard owner so copied text remains available after the call returns.

- Native panic diagnostics remain opt-in through `GJC_NATIVE_CRASH_DIAGNOSTICS`. When enabled, allocation failures also write a structured report under `~/.gjc/logs`; no panic or allocation hook is installed when the setting is absent.

## [0.17.7] - 2026-09-25

### Changed

- Build the native addon with Rust `nightly-2026-08-12` and align shared Cargo dependencies with the pinned upstream tracked in `docs/rust-porting-inventory.md` (html-to-markdown-rs 3.x, icy_sixel 0.7, brush-parser 0.4, phf 0.14, similar 3.2, smallvec 1.16, dashmap 6.2, tree-sitter-cmake 0.7.5, tree-sitter-r 1.3, syntect with bundled themes and YAML syntax loading).
- `htmlToMarkdown` now uses html-to-markdown-rs 3.x and fails with `Conversion error` when the document exceeds the converter's nesting depth, instead of returning truncated markdown.
- `encodeSixel` output now starts with a SIXEL raster-attributes header (`"1;1;<width>;<height>`), so terminals size the image before drawing it.

## [0.17.6] - 2026-09-24

## [0.17.5] - 2026-09-24

### Fixed

- Bounded managed-recovery cleanup now reaps dead-process replacement evidence after a 2-hour grace and detached regular-file removal evidence after 7 days (plus 5 minutes of clock-skew margin); that seven-day TTL does not apply to quarantined directory trees. New replacement candidates record publisher PID-namespace and boot-scoped generation identities so a recycled or cross-namespace PID cannot reap a live publisher. The link fallback rolls back its new candidate link after a failed source unlink when identity checks prove that rollback safe. Legacy replacement names without namespace identity are conservatively retained, while legacy file evidence uses durable, inode-keyed first-seen markers. A descriptor-relative persistent cursor lets bounded sweeps continue across fresh reaper instances. `RecoveryFsRoot.recoveryReaperMetrics()` exposes per-sweep and cumulative file/byte counters.

## [0.17.4] - 2026-09-23

## [0.17.3] - 2026-09-22

### Fixed

- Split directed SDK delivery drops into bounded, per-cause diagnostics without parsing oversized frames before the response ceiling check.

### Performance

- Reuse completed-line syntax checkpoints when a fenced code block grows by appending, keeping the existing synchronous colored output. Prefix edits, language/theme changes, and first-time large blocks still fully parse.

## [0.17.2] - 2026-09-18

## [0.17.1] - 2026-09-17

## [0.17.0] - 2026-09-17

### Fixed

- `exact_remove_directory_tree` accepts a detach-only mode that renames the validated directory to its no-replace `.removing` quarantine and returns it as a handle-bound detach instead of deleting it, so a host whose filter rejects the exact-removal primitive can still retire a lock tree. The Windows detach-only branch derives its identity from the retained handle, so a directory's non-zero mtime and size match the object being retired instead of failing the detach closed (#5434).
- Recheck full computer-use supervisor state between keys, and report keyboard-event creation failures while retaining pressed keys for cleanup before cursor restoration.

- The committed `native/index.d.ts` matches its generator output again, so building the workspace (`bun run build:native`, `sh scripts/install.sh --dev`) no longer leaves a tracked generated file dirty on a clean checkout.

## [0.16.7] - 2026-09-13

## [0.16.6] - 2026-09-07

## [0.16.5] - 2026-09-07

### Fixed

- The addon loader now honors `GJC_NATIVE_VARIANT`, the x64 variant override named in `docs/natives-architecture.md`, `docs/natives-addon-loader-runtime.md`, and `docs/natives-build-release-debugging.md`. Only the pre-rebrand `PI_NATIVE_VARIANT` was read, so the documented remedy for a machine that loads the wrong variant — including the troubleshooting row that prescribes `GJC_NATIVE_VARIANT=baseline` — silently kept the auto-detected variant. The legacy name still works, the canonical name wins when both are set, an empty canonical value falls through to the alias, and invalid values are still ignored.

## [0.16.4] - 2026-09-05

### Fixed

- Notification WebSocket admission now bounds incomplete handshakes to 16 concurrent tasks and expires them after two seconds without limiting authenticated clients.
- Notification WebSocket admission now drains queued sockets through a reserved descriptor when the process reaches its file-descriptor limit, preventing cleanup starvation and restoring valid loopback upgrades after low-FD saturation.
- Keep Windows-only status constants out of non-Windows test builds and mark the non-Linux atomic-rename rejection helper as constant, keeping native tests and strict Clippy checks warning-free.

## [0.16.3] - 2026-09-04

## [0.16.2] - 2026-09-04

## [0.16.1] - 2026-09-03

### Fixed

- Notification server startup now rejects an empty session token before binding or publishing endpoint discovery, while preserving every nonempty opaque token.

## [0.16.0] - 2026-09-02

- Added exact-identity detached cleanup export for safely removing stale claim files without following replacement paths or retaining the JavaScript lifecycle; cleanup dispatch uses a bounded native worker queue and reports queue admission so callers can retry saturation.

## [0.15.6] - 2026-08-30

## [0.15.5] - 2026-08-29

### Added

- `fuzzyFind` subsequence scoring supports Hangul chosung (초성) matching: a bare consonant jamo in the query matches any syllable with that initial consonant. Exact, prefix, and contains tiers are unchanged, so literal matches keep outranking chosung matches.
## [0.15.4] - 2026-08-29

### Fixed

- `fuzzyFind` NFC-normalizes queries and candidate paths before scoring so composed (NFC) queries match decomposed (NFD) file names as returned by macOS volumes.

## [0.15.3] - 2026-08-27

### Fixed

- Notification hosts can now obtain opaque exact-generation, prerequisite-bound receipts for accepted directed frames and queue a dependent idle on that bounded recipient cohort; raw fallbacks carry their prerequisite and idle in one writer command without global barriers or accumulating timeout waiters.
- Notification frame fan-out can now exclude explicitly opted-in adapter connections that already accepted the matching positioned SDK event, preserving existing delivery for ordinary direct SDK and raw-only legacy subscribers.

## [0.15.2] - 2026-08-25

### Changed

- Version 0.15.1 was tagged but never published: release automation failed while deriving release notes, before any package reached npm. Everything listed under `## [0.15.1]` below ships in this release.

## [0.15.1] - 2026-08-25
### Fixed

- Windows bash-tool children no longer open visible console windows when GJC runs as a console-less ACP/GUI host (#4883). The native brush shell spawned every external command with default creation flags, so from a console-less parent each child (python/cmd/powershell) made Windows allocate its own visible top-level console — a flashing, focus-stealing window per bash call. External spawns now add `CREATE_NO_WINDOW` when the host process has no console (`GetConsoleWindow() == null`), composed with `CREATE_NEW_PROCESS_GROUP` so cancellation still works; a hidden console is inherited by grandchildren instead of letting them allocate fresh visible ones (`DETACHED_PROCESS` is deliberately not used). Console-attached interactive sessions are unchanged: they keep inheriting the parent console. The shell-session `where git` probe gets the same treatment, and the contract is covered by Windows-gated Rust tests plus a live windows-latest regression (`windows-hidden-shell.windows.test.ts`) that detaches the host console and asserts child console-window state via P/Invoke.

## [0.15.0] - 2026-08-22
### Fixed

- Upgraded napi-rs to `napi` 3.12.2 / `napi-derive` 3.6.3. Under Bun 1.4.0 the generated argument-reference container for an async `#[napi]` method asserted on `napi_reference_unref` returning `napi_invalid_arg` during teardown, so an SDK session host aborted with SIGABRT (exit 134) instead of exiting 0 after a graceful `session.close`.
- Windows installed-package addons are loaded from atomically published, content-addressed cache paths instead of directly from `node_modules`, so a running process no longer locks the package-manager replacement target. The loader holds a Windows read handle that denies write/delete sharing from byte validation through pathname-based native loading; concurrent launches reuse only a byte-identical winner, variant fallback order is preserved, and partial, replaceable, or drifted cache entries fail closed without falling back to the install artifact.
- Windows AVX2 PowerShell fallback probes are now bounded to 4 seconds with a hard kill, hidden-window execution, and capped output; timeout, spawn-error, and non-decisive results fail closed to the baseline variant while emitting only bounded shape diagnostics (#4781).
- Windows AVX2 detection no longer flashes a console window on GJC process start (#4652). The native loader and the build-time host probe now ask `kernel32.dll!IsProcessorFeaturePresent(PF_AVX2_INSTRUCTIONS_AVAILABLE)` in-process via `bun:ffi` (no subprocess, no window), fall back to a hidden (`windowsHide`) PowerShell probe using an `Add-Type` P/Invoke that also works on stock Windows PowerShell 5.1, and fail safe to the baseline variant when both are unavailable. Previously the probe ran `[System.Runtime.Intrinsics.X86.Avx2]::IsSupported` — unhedded, so detached console-less parents (SDK broker, session hosts) spawned a visible OpenConsole/WindowsTerminal window per process start, and on PowerShell 5.1 the type does not exist, silently forcing the baseline addon on AVX2-capable machines.

## [0.14.2] - 2026-08-20

### Fixed
- Retained SDK broker heartbeat and watchdog observation run off the JS thread, and shutdown/observation no longer hold the retained writer lock (#4704).
- Notification debris cleanup binds to native identity instead of re-quarantining native exchange debris on recovery.

## [0.14.1] - 2026-08-18
### Fixed

- Windows AVX2 detection no longer flashes a console window on GJC process start (#4652). The native loader and the build-time host probe now ask `kernel32.dll!IsProcessorFeaturePresent(PF_AVX2_INSTRUCTIONS_AVAILABLE)` in-process via `bun:ffi` (no subprocess, no window), fall back to a hidden (`windowsHide`) PowerShell probe using an `Add-Type` P/Invoke that also works on stock Windows PowerShell 5.1, and fail safe to the baseline variant when both are unavailable. Previously the probe ran `[System.Runtime.Intrinsics.X86.Avx2]::IsSupported` — unhedded, so detached console-less parents (SDK broker, session hosts) spawned a visible OpenConsole/WindowsTerminal window per process start, and on PowerShell 5.1 the type does not exist, silently forcing the baseline addon on AVX2-capable machines.

## [0.14.0] - 2026-08-17
### Changed

- Managed session files may now be up to 128 MiB, keeping retained-tree validation aligned with large resumable session transcripts and checkpoints.
- Recovery filesystem roots can now open descriptor-retained regular-file streams with no-follow component traversal for bounded external-session ingestion.

### Added

- `renameNoReplacePathAsync` and `linkNoReplacePathAsync`, async variants of the checked no-replace namespace publication primitives, scheduled on the native blocking-work pool so managed output publication can await the rename/link syscall boundary without blocking the host event loop (#4394).

### Fixed
- Bounded each SDK connection's queued host-directed frames to the positioned-event replay-ring capacity. Slow or stalled subscribers now reject excess directed sends for replay recovery instead of retaining an unbounded in-memory writer backlog; accepted frames remain serialized through the same connection writer.
- `exactReplacePath` now retries transient Windows destination-sharing violations (#4330): when another handle denies delete sharing on the destination, the pre-mutation destination open is retried a bounded 30 × 100 ms before failing, and an exhausted retry reports the specific `sharing_violation` category with the underlying hex NTSTATUS (`windowsErrorCode`, e.g. `0xC0000043`) instead of a bare `io_error`. Only the destination open is retried — never after any namespace mutation — so a retry can never publish twice, and permission, path-not-found, disk-full, and identity failures are never retried.

## [0.13.3] - 2026-08-15

### Fixed
- `break_long_word` no longer spins forever on a lone ESC that is not a valid ANSI sequence inside an over-width word (e.g. binary tool output persisted in a session); a lone ESC is consumed as a zero-width scalar like `truncate`/`slice`/`visible_width` already did, restoring interactive resume of affected sessions (#4437).

## [0.13.2] - 2026-08-13

### Added

- `renameNoReplacePathAsync` and `linkNoReplacePathAsync` schedule checked no-replace namespace publication primitives on the native blocking-work pool, so managed output publication can await the rename/link syscall boundary without blocking the host event loop (#4396 by @Yeachan-Heo; fixes #4394).

## [0.13.1] - 2026-08-11

### Fixed

- `Shell` now exposes `close()`, which aborts in-flight commands and drops the retained session. `abort()` only cancels running commands, so a shell whose command completed kept its session — and its native resources — alive for the rest of the host process. Holding 200 completed one-shot shells retained 14.1 MB with `abort()` versus 6.8 MB with `close()`.
- Code summarization now runs on the native blocking-work pool and returns a promise, keeping the JavaScript render and input loop responsive while tree-sitter parses source.
- The macOS computer batch controller is now warning-free under the workspace's strict Clippy configuration, with infallible result construction represented directly instead of wrapped in redundant `Result` values.
- macOS Terminal.app Meta-wrapped escape sequences such as Option+Arrow are now recognized by the native key matcher and parser.
- POSIX checked file publication now retains an open source descriptor across no-replace rename/link validation, pins exact replacements behind a verified private source link, and can retire one explicitly authorized staging hard-link name without touching the remaining published alias.

### Removed

- Removed the obsolete `NotificationControlServer` N-API surface. Session lifecycle mutations now enter the coding-agent SDK Broker path instead of a provider-owned native control endpoint.

## [0.12.21] - 2026-08-09

## [0.12.20] - 2026-08-09
## [0.12.19] - 2026-08-08

## [0.12.18] - 2026-08-08

## [0.12.17] - 2026-08-08

## [0.12.16] - 2026-08-08

## [0.12.15] - 2026-08-06

## [0.12.14] - 2026-08-06

## [0.12.13] - 2026-08-06

## [0.12.12] - 2026-08-05

## [0.12.11] - 2026-08-03

### Fixed

- Native shared filesystem scans now enforce strict per-scan entry and successful-snapshot retained-capacity budgets, precharge logical ownership before allocation requests, reject allocator-granted excess with whole-scan errors instead of partial prefixes, share immutable snapshots without full-vector clones, and prevent stale in-flight scans from repopulating invalidated or TTL-expired cache entries. The byte budget does not claim a hard allocator or transient RSS ceiling. Cache retention remains compatible with #3774's 128 MiB default and zero-byte cache bypass, is bounded by both key count and aggregate bytes, and includes symlink-following behavior in cache identity (#3769, #3780).
- Side-effecting macOS computer input now restores the global cursor after releasing held input on success, cancellation, action failure, and panic paths. Batches that include input run in one native capture-to-restore transaction; screenshot/wait-only batches stay cursor-neutral, and capture/restore failures are reported without masking the primary action error (#3642, #3781).

## [0.12.10] - 2026-08-03

### Fixed

- Linux retained publish receipts now report the actual `linkat` or `mkdirat` fallback primitive, and a staging `unlinkat` failure after `linkat` publication is reported as committed-but-unproven with bounded errno evidence instead of as a retry-safe pre-mutation failure (#3746).
- The native `fs_cache` scan cache is now bounded by an approximate byte budget in addition to its entry count. A single scan result larger than the budget is not cached at all, and storing a result evicts the oldest entries until the retained set fits; `FS_SCAN_CACHE_MAX_BYTES` (default `134217728`, 128 MiB) tunes it and `0` disables caching entirely. Previously 16 cached entries could each hold an arbitrarily large directory listing, so scanning a few huge trees pinned unbounded native memory for the process lifetime (#3774).
- Managed *replacement* now works on filesystems that implement no `renameat2` rename flags. `replace_managed` reached `renameat2(RENAME_EXCHANGE)` directly and had no fallback, so on such a mount every managed replacement failed with `io_error` — and unlike the publish paths fixed in #3735, this one is reached during ordinary use: the session transcript rewrite (`#persistPatch` / `#rewriteFile` → `replaceSync`) goes through it, not just migration. A directory exchange has no window-free emulation, but this one does: `linkat(2)` gives the displaced object a second name, a plain `renameat(2)` then replaces the destination in a single atomic step that never unoccupies the name, and a final rename parks the displaced object under the candidate name where the exchange would have left it. Both objects end single-linked exactly as `RENAME_EXCHANGE` leaves them, so every identity proof the caller re-runs is unchanged. The rollback link is made durable in its own parent *before* anything is displaced, which is what makes the sequence crash-equivalent rather than only terminal-state-equivalent: the single-step primitive can never let the displaced object lose its last name, while a three-step emulation could if the replacing rename reached the disk and the rollback link did not. That sync is fail-closed — an unprovable rollback link is removed and nothing is published — and once the replacement commits, any later sync or proof failure is reported as committed-but-unproven rather than as a retryable pre-mutation failure. The destination descriptor is released between the rollback link and the replacing rename, because NFS silly-renames a still-open name that a rename displaces, which would otherwise leave the displaced object double-linked and fail its `st_nlink == 1` proof.

## [0.12.8] - 2026-08-02
### Fixed

- POSIX exact directory-tree cleanup now operates only on the caller-authorized retained root, revalidates the root and each direct child against their descriptors before mutation, rejects initial and late hard-link aliases, and scrubs regular-file payloads through verified descriptors. Canonical root detachment remains the separate exact-unlink phase; replayable retained namespaces are never renamed again, and substituted successors are never renamed, unlinked, or truncated.

## [0.12.7] - 2026-07-31

## [0.12.6] - 2026-07-31

### Fixed

- Added `linkNoReplacePath`, the `linkat(2)` stand-in for `renameNoReplacePath` on filesystems that implement no `renameat2` rename flag at all (NFS answers `EINVAL`, kernels older than 3.15 `ENOSYS`). `linkat` fails with `EEXIST` on an occupied destination, so the no-overwrite guarantee is identical on every POSIX filesystem. Unlike a rename it leaves the source name in place, which is what lets a caller hold a descriptor on the staged object across publication and unlink the staging name only after releasing it. Directory sources are rejected before the syscall, since `linkat` cannot hard-link a directory.
- Managed *tree* rename and removal no longer fail outright on those filesystems. `linkat` cannot stand in for a directory, so the no-replace tree rename and `remove_managed_tree`'s quarantine step now claim the destination name with `mkdirat(2)` — which fails `EEXIST` exactly where `RENAME_NOREPLACE` would — and then move the tree onto that freshly owned empty directory with a plain `renameat(2)`, which POSIX refuses to apply to a non-empty destination. A rename that fails after the claim removes the placeholder again, so a rejected publish never leaves an empty directory squatting the destination.
- Retained managed publication and detachment now release their staging descriptor between the `linkat(2)` fallback's publishing link and its staging unlink, so the fallback added in 0.12.0 actually works on the filesystems it was written for. NFS silly-renames a still-open name on `unlinkat` instead of removing it, so the staging link survived as `.nfsXXXX`, the object kept a second link, and the terminal proof rejected it (`st_nlink != 1` → `hard_link`). Two launch failures followed on an NFS home directory: the first publish into a scope reported a correctly committed write as `rollback_unavailable`, and every later launch failed in `remove_managed` while reconciling the staged file after a publish that legitimately lost the no-replace race — that detach error replaced the benign `destination_conflict`, surfacing as `Could not prepare managed session scope (binding_invalid: prepare:binding_publish)`. Descriptor authority is still held across publication itself, and `remove_managed` re-proves the detached object from its quarantined name, so neither path is weaker than the `renameat2` primitive it stands in for.

## [0.12.5] - 2026-07-30

## [0.12.4] - 2026-07-30

## [0.12.3] - 2026-07-30

## [0.12.2] - 2026-07-30

## [0.12.1] - 2026-07-29

## [0.12.0] - 2026-07-28
### Fixed

- Native addon builds now prepend the active `rustup` toolchain's Cargo directory before invoking `napi`, so non-interactive shells without `~/.cargo/bin` on `PATH` no longer fail with opaque `cargo metadata failed to run` errors.
- Retained managed session publication no longer fails closed on filesystems that do not implement `renameat2` rename flags (NFS and some FUSE/overlay mounts reject them with `EINVAL`; kernels older than 3.15 answer `ENOSYS`), which crashed every launch with a session store on an NFS home directory (`Could not prepare managed session scope: … durability_failed`). The no-replace **file** publish paths (binding, receipt/install, and tombstone) now fall back to an atomic `linkat(2)` create — which fails with `EEXIST` when the destination already exists — so the no-overwrite guarantee is preserved rather than weakened, and the staging link is unlinked so the published file stays single-linked. Directory/tree no-replace still requires kernel `renameat2` flag support.

## [0.11.11] - 2026-07-26
### Added

- Added the `probeWindowsJobMemory` native API for advisory Windows Job Object memory-limit and usage snapshots.

## [0.11.8] - 2026-07-23
### Fixed

- No-replace publication now reports dedicated mutation certainty and bounded diagnostics, and retained Linux publication syncs every distinct rename parent without short-circuiting after a failure (#2804).

## [0.11.5] - 2026-07-20
### Added
- `Process.signalRoot` exposes stable root-only process signaling, and identity-bound exact unlink reports stale quarantines, live successors, and retained internal exchange-placeholder cleanup paths as distinct recovery evidence.
- Added Linux-only descriptor-relative recovery filesystem authority with no-follow trusted-root stat, bounded read, exclusive create, no-replace install, fsync, and stable identity operations. Unsupported platforms and unsafe traversal, symlink, special-file, hard-link, oversized-content, or identity-swap evidence fail closed (#2681).
- Linux owner-only path security now treats only definitive `ENOTSUP`/`EOPNOTSUPP` results from the exact POSIX ACL operation as proof that ACL storage is unsupported, while preserving descriptor-relative no-follow traversal, ownership, exact mode, type, identity, replacement, and fail-closed error checks for files and directories (#2687).

## [0.11.2] - 2026-07-19

### Fixed

- The compiled-binary embedded-addon loader now re-extracts a cached native when its byte size does not match the embedded payload, so an intra-version rebuild that adds or removes native exports can no longer be shadowed by a stale same-version extraction in the per-version cache. The version sentinel alone cannot detect intra-version drift.

## [0.11.0] - 2026-07-15

### Fixed

- Prefer a source-workspace native addon over optional platform packages while validating the current version sentinel on every candidate, so stale local or optional binaries fall through with actionable diagnostics instead of shadowing the active loader (#2168).

### Added

- Added additive SDK v3 workflow-gate bridge APIs (#2171): `registerWorkflowGateAsk` preserves a required nonempty `workflowGateId`; `registerArbitratedAsk` and `retireIfUnclaimed` support exact in-process presentation arbitration without exposing claims, receipts, epochs, routes, or other authority state. Legacy `registerAsk` remains uncorrelated and source-compatible.

### Changed

- Resolved the SDK v3 workflow-gate shipping classification (#2171): `workflowGateId` and Q12 diagnostics are additive SDK v3 surfaces, while `action_needed.id` remains the transient, generic `reply.id` authority. `expectedSessionId` omission remains accepted and audited for the entire SDK v3 line; new clients must send it, and mandatory enforcement or removal can occur no earlier than SDK v4 only after at least one full published deprecation release/window with deployed-client notice. Explicit session mismatches fail closed before resolution; mismatched sessions, stale/reissued actions, and unsafe ambiguity never regain authority.
- Documented release pairing: the `@gajae-code/coding-agent` runtime and `@gajae-code/natives` native addon ship from the same source release at exact matching package versions (currently `0.10.2`), with the native loader version sentinel enforcing the pair. Mixed native/runtime versions are unsupported and cannot claim SDK compatibility.

### Added

- Added native canonical existing-directory identity and fail-closed owner-only path-security APIs. POSIX identity is lossless UTF-8 canonicalization; Windows resolves local final volume-GUID paths, rejects network paths, and applies/verifies TokenUser protected-DACL security without following reparse points (#2177).

## [0.10.0] - 2026-07-12
### Fixed

- Preserved two-cell terminal width for Hangul Filler (U+3164), VS16 emoji-presentation graphemes, and emoji-modifier sequences while aligning TUI display-width measurement with native wrapping and truncation (#1979).
- Fixed the native notifications server to capability-gate controlled asks per connection, default-deny until `ask_controls_v1` negotiation (reset on reconnect), and send additive non-actionable `action_unavailable` frames instead of stripped option buttons to non-capable clients (#2029).

### Changed

- Renamed the native notifications SDK crate from `gjc-notifications` to `gjc-sdk` as part of the Gajae-Code SDK rename. Sessions and daemons must restart together across the upgrade because discovery moved from `.gjc/state/notifications/` to `.gjc/state/sdk/` without dual-scan compatibility.

## [0.9.1] - 2026-07-08

### Changed

- Declared the glibc runtime requirement in Linux platform package metadata.

## [0.7.9] - 2026-07-01

### Changed

- Split published prebuilt `.node` artifacts into per-platform optional `@gajae-code/natives-*` packages while keeping `@gajae-code/natives` as the stable loader/types package with legacy local fallback resolution (#1280).

## [0.7.0] - 2026-06-22

### Added

- `gjc-notifications` native core: a per-session loopback WebSocket notification server with token-gated handshake, action lifecycle (ask/idle, resolve, reply rejection), endpoint discovery file, and the camelCase-field/snake_case-type wire protocol that underpins the notifications SDK (#874).

## [0.6.2] - 2026-06-19

### Removed

- Removed the embedded tiktoken/o200k tokenizer: deleted `crates/pi-natives/src/tokens.rs`, the `tiktoken-rs` dependency, and the `countTokens`/`Encoding` napi exports. This shrinks the native addon by ~3.8MB on disk and removes the ~50MB BPE table that previously materialized on first token count (#879).

## [0.6.0] - 2026-06-18

### Fixed

- Fixed computer-use supervisor liveness on macOS by refreshing the kill-switch heartbeat from the live event-tap run loop while idle and clearing liveness on tap/run-loop failure or teardown, preventing false `COMPUTER_SUPERVISOR_NOT_LIVE` rejections without weakening fail-closed input gating.

## [0.5.3] - 2026-06-16

### Fixed

- Hardened the native blocking-task boundary: work runs inside `catch_unwind` and panic payloads are converted to `napi::Error` so a panic can never unwind across the N-API/libuv boundary, cancellation is enforced before work starts, and `CancelToken` honors an already-aborted `AbortSignal`. The shipped `ci`/`local` build profiles now compile the addon with `panic = "unwind"` (instead of inheriting `release`'s `panic = "abort"`), so this guard actually engages in published binaries instead of aborting the process (U1).
- Fixed PTY session lifecycle and native backpressure: dropping a JS `PtySession` kills the child (no orphaned PTY), setup-error paths terminate/reap the child and close handles via an RAII guard with a bounded reap loop, foreground-child exit terminates the PTY process group before the final reader drain, Windows `openpty` is single-flight to cap a hung ConPTY thread, and PTY/shell callback bridges use bounded channels with explicit truncation/loss markers guaranteed at EOF (U2).
- Fixed pi-shell timeout/abort handling: the `timeout` builtin reaps its nested command's process group (captured PGID + TERM/KILL waves) before returning 124, top-level cancellation signals the captured process group so reparented same-group grandchildren are reaped, the `AbortToken` is published before any await to close the abort handoff window, streaming output is bounded with an `OutputBudget` and truncation is surfaced on the result, and `terminate_background_jobs` uses an awaited TERM→KILL escalation (U3).
- Capped oversized inputs at synchronous native entrypoints as defense-in-depth for freeze prevention: `count_tokens` returns the chars/4 heuristic above `PI_NATIVE_MAX_TOKENIZE_BYTES` (16 MiB) without initializing the BPE table, `highlight_code` returns the original code above `PI_NATIVE_MAX_HIGHLIGHT_BYTES` (16 MiB), and fuzzy edit matching reports no match above `PI_NATIVE_MAX_FUZZY_UNITS` (16 Mi UTF-16 units). Normal callers are unaffected because TypeScript call sites already enforce lower caps (#744).

## [0.5.1] - 2026-06-14

- Version aligned with the 0.5.1 monorepo release; no functional changes in this package.

## [0.5.0] - 2026-06-13

### Fixed

- Fixed pi-shell bash fixups on multibyte UTF-8 commands by converting parser source indexes to byte offsets before stripping `head`/`tail` pipelines.

## [0.4.5] - 2026-06-12

### Changed

- Added native build/embed guard plumbing and version-sentinel export checks for the 0.4.5 native package surface, keeping stale `.node` files from silently loading under a new wrapper.
- Refreshed native tokenizer/grammar loading paths for the reduced-memory compiled CLI surface.

## [0.4.4] - 2026-06-10

- Version aligned with the 0.4.4 monorepo release; no functional changes in this package.

## [0.4.0] - 2026-06-06

### Added

- Added a native `diffLines(oldStr, newStr)` export — a byte-identical Rust port of jsdiff's line diff (`crates/pi-natives/src/linediff.rs`) for the coding-agent edit tool, avoiding the pure-JS Myers blowup on large files.
- Added native fuzzy edit matching (`crates/pi-natives/src/edit_fuzzy.rs`) and a native `hashline` helper (`crates/pi-natives/src/hashline.rs`) for the coding-agent edit hot paths.
- Optimized CPU/memory hotspots with native ports (H06 + H02), byte-identical output at roughly 2x or better throughput on the affected paths (#356).

## [0.2.2] - 2026-05-31

### Changed

- Refreshed native package metadata and version sentinel for the GJC 0.2.2 release.

## [0.2.1] - 2026-05-30

### Changed

- Refreshed native package metadata and version sentinel for the GJC 0.2.1 release.

## [0.2.0] - 2026-05-28

### Changed

- Refreshed native package metadata and version sentinel for the GJC 0.2.0 release.

## [0.1.3] - 2026-05-28

### Changed

- Released the current dev branch fixes with refreshed 0.1.3 package metadata.

## [0.1.2] - 2026-05-28

### Changed

- Updated package metadata for the Gajae Code npm publication.

## [15.3.2] - 2026-05-25

### Fixed

- Fixed `matchesKey` claiming `ctrl+m`/`ctrl+j`/`ctrl+i`/`ctrl+h`/`ctrl+[` for the single bytes terminals emit for Enter/Tab/Backspace/Escape in legacy mode. Pressing Enter no longer triggers a `ctrl+m` binding; the named keys now own those bytes and the colliding `ctrl+<letter>` combinations only match when the terminal disambiguates via the Kitty keyboard protocol or `modifyOtherKeys`. The same gate now also applies to `ctrl+alt+<letter>` legacy `ESC + <ctrl-char>` sequences (e.g. `\x1b\r` is Alt+Enter, not Ctrl+Alt+M). ([#1354](https://github.com/can1357/gajae-code/issues/1354))

## [15.0.2] - 2026-05-15

### Added

- Added a per-release version sentinel napi export (`__piNativesV{major}_{minor}_{patch}`). The Rust `js_name` is bumped in lock-step with the package version by `scripts/release.ts`; the JS loader computes the expected name from `package.json#version` and throws an actionable error when the on-disk `.node` doesn't expose it. This converts the silent `<sym> is not a function` crash from a stale addon into a load-time failure pointing at the real fix.
- Added `applyBashFixups(command)` — a synchronous brush-parser-driven rewrite that strips trailing `| head|tail …`, redundant `2>&1`, and the `|&` shorthand from top-level pipelines, returning `{ command, stripped }`. Replaces the hand-rolled top-level mask scanner in `gajae-code`; tokenization, quoting, heredocs, command substitution, and nested compound commands are now handled by the real shell AST instead of regex/character-walking. Lives in `pi_shell::fixup` on the Rust side.

### Fixed

- Fixed `<sym> is not a function` crashes on Windows after `bun install -g @gajae-code/coding-agent` updates while a `gjc` process was running. Bun cannot overwrite a locked `node_modules/@gajae-code/natives/native/pi_natives.win32-x64.node` and silently keeps the old binary alongside the new ESM wrapper, so the next launch loads mismatched code. The loader now mirrors the addon into `~/.gjc/natives/<version>/` on Windows npm installs and prefers that copy at load time — each version gets its own filesystem path, so future updates land in `node_modules` unchallenged. The new version sentinel detects any remaining drift up front.

### Fixed

- Fixed `$env:NAME` PowerShell references being collapsed to `:NAME` when brush forwarded a command to a PowerShell (or any) subprocess. `pi-shell` now defines `env=$env` as a non-exported global on every brush session so the bash parameter expansion of `$env` yields the literal `$env`, leaving `$env:NAME` intact. User-driven assignments (`env=prod`) push their own command-scope binding and shadow the fallback, preserving the bash POSIX contract. ([#1079](https://github.com/can1357/gajae-code/issues/1079))

## [15.0.1] - 2026-05-14
### Breaking Changes

- Raised the minimum required Bun runtime version to >=1.3.14
- Removed `PhotonImage` class, `ImageFormat` enum, and `SamplingFilter` enum from native exports. General-purpose image decode/resize/encode now uses [`Bun.Image`](https://bun.com/docs/runtime/image), which ships in Bun 1.3.14+ with statically-linked libjpeg-turbo, libspng, and libwebp plus SIMD geometry kernels — same operations, zero native-addon footprint. `encodeSixel` stays (no Bun equivalent for the SIXEL terminal protocol).
- Removed `webp` Rust workspace dependency along with `PhotonImage`'s WebP encoder.

## [14.9.9] - 2026-05-12
### Breaking Changes

- Removed `projfsOverlayProbe`, `projfsOverlayStart`, and `projfsOverlayStop` overlays APIs and `ProjfsOverlayProbeResult` type from the public natives interface

### Added

- Added unified isolation APIs `isoBackend`, `isoProbe`, `isoResolve`, `isoStart`, `isoStop`, `isoDiff`, and `isoIsUnavailableError` for selecting, probing, resolving, starting, stopping, and diffing isolated filesystems
- Added `IsoBackendKind`, `IsoChangeKind`, `IsoDiff`, `IsoFileChange`, `IsoProbeResult`, and `IsoResolveResult` type exports to describe isolation backend capabilities and diff outcomes

### Changed

- Changed `native` exports to remove the platform-specific ProjFS-only overlay surface in favor of generic isolation controls

## [14.9.5] - 2026-05-12

### Fixed

- Fixed shell cancellation occasionally killing the harness. The `pi_shell` descendant tracker harvested every descendant's `pgid` into the kill set, so any subprocess that inherited the harness's pgid (any helper spawned via APIs that do not call `setpgid` — sibling LSP/MCP processes, etc.) dragged `harness.pgid` into the list and the follow-up `kill(-harness.pgid, SIGTERM)` terminated the harness alongside the targets. The classifier now only adopts a `pgid` when its leader is itself one of the new descendants, and `kill_process_group` refuses the harness's own process group as a last-line defense.
- Fixed macOS process-tree termination silently doing nothing. The descendant walk relied on `proc_listchildpids`, which on recent darwin kernels (25.4+) returns no entries when a process queries its own children, so `Process::descendants` came back empty and tree-kill cleanup never reached grandchildren. The walk now builds a one-shot `ppid → [pid]` map from `proc_listallpids` + `proc_pidinfo`, matching the approach already used by `find_by_path` and the Windows Toolhelp path.

### Changed

- Removed the 20 Hz background descendant tracker that scanned the harness's process tree for the entire lifetime of every shell command. Cancellation now does a small rescan-and-signal loop on demand (up to three waves — SIGTERM, then SIGKILL, then SIGKILL — with early exit as soon as no descendants remain). The previous tracker existed to pin process identities against PID reuse races, but `Process::from_pid` already pins identity by kernel start time / pidfd, so the constant scanning paid for nothing and added meaningful syscall load on macOS where each scan now does `proc_listallpids` + `proc_pidinfo` per pid.

## [14.9.3] - 2026-05-10
### Added

- Added `idle`, `system`, and `user` options to `MacOSPowerAssertion` so callers can request specific macOS sleep-prevention modes (`caffeinate -i`, `-s`, and `-u`) in addition to the existing `display` option
- Added support for combining multiple macOS power assertion flags in a single `MacOSPowerAssertion` handle

### Changed

- Changed `MacOSPowerAssertion.stop()` documentation to indicate it releases all held assertions and is safe to call repeatedly as a no-op

## [14.9.2] - 2026-05-10

### Added

- Added `listWorkspace`, a native single-pass workspace walker that returns bounded tree entries and AGENTS.md directory-context candidates together.

## [14.7.1] - 2026-05-06

### Added

- Added `size` property to `GlobMatch` for regular files to expose their byte size

### Changed

- Sped up native `grep` files-with-matches searches by stopping after the first match per file, reading small files without mmap overhead, and relying on grep-searcher binary detection instead of a separate full-file NUL scan.

### Fixed

- Fixed native `grep` `filesWithMatches` mode so `totalMatches` reports the number of matching files rather than line-match totals
- Fixed native `grep` count-mode limits applying to files instead of matches, and restored timeout/abort cancellation checks for small native filesystem scans.

## [14.7.0] - 2026-05-04
### Added

- Added `summarizeCode` function to expose native code summarization with `kind`, `startLine`, `endLine`, and optional `text` segments plus parse/elision metadata
- Added `minBodyLines` and `minCommentLines` options to `summarizeCode` to control when function/body and multiline comment elision is applied
- Added `SummaryOptions` and `SummaryResult` TypeScript definitions for typed `summarizeCode` input and output

## [14.6.1] - 2026-05-02
### Changed

- Changed the native package loader from CommonJS analyzer-visible assignments to a template-rendered ESM entry point with explicit named exports

## [14.5.13] - 2026-05-01
### Changed

- Stopped overriding `CARGO_TARGET_DIR` with an internal `target/napi-build/...` directory during native builds, so Cargo now uses the default or caller-provided target directory
- Simplified native build profile suffix formatting without changing `local` and `ci` values
- Changed the native build output behavior to avoid setting an isolated Cargo target directory automatically

### Removed

- Removed the host Zig CPU contract wrapper (`zig-safe-wrapper.ts`) and its `ZIG`/`PI_NATIVE_REAL_ZIG`/`PI_NATIVE_ZIG_TARGET`/`PI_NATIVE_ZIG_CPU` env handling, since the `zlob` Rust dependency that required Zig is gone
- Removed the `ci-release-verify-natives` script and its AVX-512 marker scan from the release pipeline

## [14.5.12] - 2026-04-30
### Breaking Changes

- Changed `waitForExit` to accept a single options object instead of a numeric timeout argument

### Added

- Added a `signal` option to `terminate` for cancelling termination while waiting for process shutdown
- Added abort `signal` support to `waitForExit` via `ProcessWaitOptions`
- Added a `ProcessWaitOptions` type and updated `waitForExit` to accept an options object

## [14.5.9] - 2026-04-30
### Fixed

- Fixed shell minimizer output so successful commands whose noise is fully stripped still return `OK` instead of an artifact-only result

## [14.5.6] - 2026-04-29

### Added

- Added shell minimizer support for CMake, CTest, Ninja, GoogleTest binaries, and Bun/Bunx wrappers that run those tools

## [14.5.2] - 2026-04-26
### Changed

- Changed local native build profile from `dev` to `local` for non-CI builds, updating the profile used by the build and local build output label

## [14.4.2] - 2026-04-26

### Removed

- Removed the `chunk` napi module (`ChunkState`, chunk schema, chunk rendering, chunk edit) and dropped `generate_chunk_schema()` from the build script

## [14.3.0] - 2026-04-25
### Added

- Added `text` to `MinimizerResult` so consumers can replace rewritten output with the minimized replacement text
- Added `settingsHash` to `MinimizerOptions` to verify the minimizer `settingsPath` contents against a xxHash64 digest before applying them
- Added `minimized` output telemetry via `MinimizerResult` on `ShellExecuteResult` and `ShellRunResult`, exposing the applied minimizer filter and original/minimized byte counts when output is rewritten
- Added a new `minimizer` option to `ShellExecuteOptions` and `ShellOptions` to configure per-command output minimization
- Added the `MinimizerOptions` API with controls for enabling minimization, overriding settings via `settingsPath`, allow/deny lists (`only`, `except`), and `maxCaptureBytes` capture limits

### Changed

- Changed the shell output minimizer to more aggressively compact successful test runs, git output, large listings, grep/find results, source reads, and dependency manifests
- Changed compound and piped shell commands to bypass output minimization entirely, keeping minimization limited to eligible whole-command output after the command exits

### Fixed

- Fixed chunk edit batches so later operations can reuse an initially validated checksum after an earlier operation changes that same chunk

### Removed

- Removed `PI_DEV` loader diagnostic env var and associated console logging in the native addon loader

### Security

- Added trust-gated loading for minimizer settings by requiring a matching `settingsHash` before accepting a settings file

## [14.2.0] - 2026-04-23

### Added

- Added Dart support to `astGrep` and `astEdit` through the native tree-sitter Dart grammar ([#748](https://github.com/can1357/gajae-code/pull/748) by [@0fflineuser](https://github.com/0fflineuser))

## [14.1.1] - 2026-04-14

### Added

- Added support for honoring the `ZIG` environment variable when resolving the Zig executable for native builds

### Removed

- Removed the `SearchDb` API from the natives type declarations
- Removed the optional `db` parameter from `fuzzyFind`, `glob`, and `grep`
- Removed the `fuzzyFind`, `glob`, and `grep` cache database argument previously used for search state

## [14.0.5] - 2026-04-11
### Breaking Changes

- Made `tabWidth` parameter required (no longer optional) for `visibleWidth`, `truncateToWidth`, `wrapTextWithAnsi`, `sliceWithWidth`, and `extractSegments`
- Removed `getIndentation`, `getDefaultTabWidth`, and `setDefaultTabWidth` (moved to `@gajae-code/utils`)
- `visibleWidth`, `truncateToWidth`, `wrapTextWithAnsi`, `sliceWithWidth`, and `extractSegments` now require an explicit `tabWidth` argument

## [14.0.4] - 2026-04-10

### Added

- Added `normalizeIndent` option to `EditParams` to control indentation normalization for response rendering and inserted content
- Added `hasConflicts()` method to detect unresolved merge conflicts in parsed files
- Added `conflictCount()` method to count unresolved merge conflicts in the chunk tree

## [14.0.2] - 2026-04-09

### Added

- Added `Decl` variant to `ChunkRegion` enum for accessing semantic declarations without leading trivia
- Added `check:types` script for explicit TypeScript type checking
- Added `lint` script for running Biome linter
- Added `fmt` script for code formatting with Biome
- Added package exports field with typed entry point configuration
- Added turbo.json configuration for build task caching and optimization

### Changed

- Renamed `build:native` script to `build` for simpler invocation
- Updated `check` script to separately call `check:types` for type checking
- Modified tsconfig.json to extend `tsconfig.workspace.json` instead of `tsconfig.base.json`

## [14.0.0] - 2026-04-08

### Breaking Changes

- Changed `ChunkRegion.Inner` enum value to `ChunkRegion.Body` to align with region semantics
- Changed `ChunkRegion` enum values from `Container`, `Prologue`, `Body`, `Epilogue` to `Head`, `Inner`, `Tail` with updated semantics for region targeting
- Replaced `ChunkEditOp` enum values — `AppendChild`, `PrependChild`, `AppendSibling`, `PrependSibling`, and `ReplaceBody` are now `Before`, `After`, `Prepend`, and `Append` with updated semantics for region-scoped operations
- Removed `ReplaceBody` operation — use `Replace` with `region: ChunkRegion.Body` to replace only chunk body content
- Moved package entry point from `src/index.ts` to `native/index.js` — consumers must update imports to use the new native module path
- Removed TypeScript source files from `src/` directory — all APIs now exported from auto-generated `native/index.js` with types in `native/index.d.ts`
- Changed enum exports to runtime objects — `const enum` values are now available at runtime via generated enum exports in `native/index.js`

### Added

- Added `ChunkRegion` enum with `Container`, `Prologue`, `Body`, and `Epilogue` values for targeting specific regions within chunks
- Added `region` parameter to `EditOperation` to specify which chunk region to target (defaults to `Container`)
- Added `UnsupportedRegion` status to `ChunkReadStatus` enum to indicate when a chunk does not support the requested region
- Added `normalizeIndent` parameter to `RenderParams` and `ReadRenderParams` to normalize displayed indentation to canonical tabs
- Added `ReplaceBody` chunk edit operation to replace only the inner body of a chunk while preserving signature and closing delimiter
- Added `ChunkFocusMode` enum with `Expanded`, `Collapsed`, and `Container` modes for controlling chunk participation in focus-scoped render passes
- Added `FocusedPath` interface to pair paths with focus modes for the N-API boundary
- Added `focusedPaths` parameter to `RenderParams` to restrict rendering to specified chunks with their focus modes
- Generated native module bindings in `native/index.js` and `native/index.d.ts` from napi-rs build output
- Added `gen-enums.ts` script to extract and export runtime enum values from TypeScript const enums
- Added `embedded-addon.js` for managing embedded native addon variants and metadata
- Added `MacOSPowerAssertion` for session-scoped macOS idle-sleep prevention without shelling out

### Changed

- Changed `ChunkInfo.name` field to optional `identifier` field — now provides bare chunk identifier without kind prefix instead of display name
- Updated `region` parameter documentation in `EditOperation` to clarify full chunk targeting when omitted instead of container-scoped default
- Updated `ChunkEditOp` documentation to reflect region-scoped semantics — operations now target specific regions rather than chunk structure positions
- Changed `ChunkEditOp.Replace` documentation to clarify substring replacement via `find` parameter instead of line-based replacement
- Changed `EditOperation` interface to use `find` parameter for scoped find/replace operations instead of `line` and `endLine` parameters
- Changed `EditParams` documentation to remove mention of scheduling reordering for line-scoped groups
- Simplified native build pipeline by removing `--dev` flag support; debug builds no longer available through npm scripts
- Updated native module loader to check `XDG_DATA_HOME` environment variable for native addon location before falling back to `~/.gjc/natives`
- Removed native binding validation function that checked for required exports at load time
- Refactored build pipeline to use napi-rs generated bindings instead of hand-written TypeScript wrappers
- Updated `build-native.ts` to generate runtime enum exports after native compilation
- Updated `embed-native.ts` to output JavaScript instead of TypeScript for embedded addon metadata

### Removed

- Removed `dev:native` npm script — use `build:native` for all build scenarios
- Removed inline pi-utils helpers and dependency on `@gajae-code/utils` from native module loader
- Removed `logger.time()` wrapper calls from native module loading
- Removed all TypeScript wrapper modules from `src/` directory (appearance, ast, chunk, clipboard, glob, grep, highlight, html, image, keys, projfs, ps, pty, shell, text, work)
- Removed `src/bindings.ts` and `src/index.ts` entry points
- Removed `src/search-db.ts` and `src/search-db-types.ts`

## [13.16.1] - 2026-03-27

### Added

- Exported `SearchDb` class from main package entry point for direct instantiation
- Added `SearchDb` class for stateful shared search database instances to improve performance across multiple search operations
- Added optional `db` parameter to `grep()`, `glob()`, and `fuzzyFind()` functions to enable database-backed searching

### Changed

- Updated `grep()`, `glob()`, and `fuzzyFind()` function signatures to accept optional `db` parameter for database-backed searching

## [13.12.0] - 2026-03-14
### Breaking Changes

- Changed `abort()` method signature: removed optional `reason` parameter and changed return type from `void` to `Promise<void>`

## [13.4.0] - 2026-03-01
### Breaking Changes

- Changed `AstFindOptions.pattern` to `patterns` (now accepts array of strings instead of single string)
- Replaced `AstReplaceOptions.pattern` and `rewrite` with single `rewrites` option (Record<string, string>)

### Added

- `astGrep` now accepts multiple patterns in a single call; results from all patterns are merged and sorted by file path then position before offset/limit are applied
- `astEdit` now accepts a `rewrites` map (`Record<string, string>`) and applies all patterns per file in a single pass, compiling them once upfront
- Result ordering in `astGrep` is now deterministic: sorted by path, line, column using `BTreeSet`/`BTreeMap`

## [13.3.8] - 2026-02-28
### Added

- Added `astGrep()` function for structural code search using AST patterns with support for language-specific matching, selectors, and meta-variable extraction
- Added `astEdit()` function for structural code rewriting with dry-run mode, replacement limits, and parse error handling
- Added `./ast` export path for accessing AST search and rewrite functionality

## [12.18.0] - 2026-02-21
### Changed

- Replaced custom `TextDecoder` usage with native `toString('utf-8')` for buffer decoding
- Replaced custom debug logging with structured `logger.time()` calls for startup performance tracking

## [12.17.1] - 2026-02-21

### Added

- Expanded package exports to support subpath imports for clipboard, glob, grep, highlight, html, image, keys, ps, pty, shell, text, and work modules
- Added wildcard export patterns (`./*`) for all submodules to enable flexible import paths

### Changed

- Updated package description to clarify native bindings for grep, clipboard, image processing, syntax highlighting, PTY, and shell operations
- Expanded package keywords to include clipboard, image, pty, shell, and syntax-highlighting for better discoverability
- Added README.md to package distribution files

## [12.10.0] - 2026-02-18
### Changed

- Updated addon filename resolution to include default filename fallback in both modern and baseline variant paths

## [12.8.2] - 2026-02-17
### Breaking Changes

- Removed `getSystemInfo()` and `SystemInfo` from package exports, breaking consumers that imported system info APIs from this package

## [12.8.0] - 2026-02-16
### Added

- Added support for x64 CPU variant selection with `TARGET_VARIANT` environment variable (modern/baseline) during build to optimize for specific ISA levels
- Added automatic AVX2 detection on Linux, macOS, and Windows to select optimal native addon variant at runtime
- Added `PI_NATIVE_VARIANT` environment variable to override CPU variant selection at runtime
- Added support for multiple native addon variants per platform (modern with AVX2, baseline without AVX2) for improved performance portability

### Changed

- Changed native addon filename scheme to include CPU variant suffix for x64 builds (e.g., `pi_natives.linux-x64-modern.node`)
- Changed embedded addon structure to support multiple variant files per platform instead of single file
- Changed native addon loader to automatically select appropriate variant based on CPU capabilities or explicit override
- Changed build output to include variant information in console messages

### Removed

- Removed fallback untagged `pi_natives.node` binary creation for native builds; platform-tagged variants are now required

### Fixed

- Fixed regex patterns containing literal braces (e.g. `${platform}`) failing with "repetition quantifier expects a valid decimal" by escaping `{`/`}` that don't form valid repetition quantifiers

## [12.5.0] - 2026-02-15
### Added

- Added `recursive` option to `GlobOptions` to control whether simple patterns match recursively (defaults to true)

### Changed

- Changed default glob pattern behavior to always use recursive matching for simple patterns instead of requiring explicit `**/` prefix
- Updated `fileType` filter documentation to clarify that symlinks match file/dir filters based on their target type

## [12.4.0] - 2026-02-14
### Added

- Exported `sanitizeText` function to strip ANSI codes, remove binary garbage, and normalize line endings in text output

## [12.1.0] - 2026-02-13
### Added

- Added `cache` option to `glob()`, `grep()`, and `fuzzyFind()` to enable shared filesystem scan caching
- Added `invalidateFsScanCache()` function to manually invalidate filesystem scan cache entries

## [11.14.0] - 2026-02-12
### Added

- Added `PtySession` class for PTY-backed interactive command execution with streaming output
- Added `PtyStartOptions` interface to configure pseudo-terminal sessions with command, working directory, environment variables, and terminal dimensions
- Added `PtyRunResult` interface to report command exit code, cancellation, and timeout status
- Added `write()` method to send raw input to PTY stdin
- Added `resize()` method to dynamically adjust PTY column and row dimensions
- Added `kill()` method to force-terminate active commands

## [11.3.0] - 2026-02-06

### Added

- OSC 52 fallback for clipboard operations over SSH/mosh connections
- Termux support with `termux-clipboard-set` integration
- Headless environment guards to prevent clipboard errors when no display server is available
- Async clipboard API with improved error handling and fallback strategies

### Changed

- OSC 52 clipboard emission now only occurs in real terminal environments (when stdout is a TTY), preventing unnecessary output in piped or headless contexts
- Improved error handling for OSC 52 writes to gracefully handle EPIPE errors when stdout is closed or piped to processes that exit early
- Clipboard functions now return promises for better async handling
- Native clipboard operations are now best-effort with graceful degradation

## [11.0.0] - 2026-02-05
### Removed

- Removed legacy type aliases `WasmMatch` and `WasmSearchResult`

## [10.6.0] - 2026-02-04

### Changed

- Added separate grep context before/after options in bindings

## [10.2.2] - 2026-02-02
### Added

- Exported `getWorkProfile` function and `WorkProfile` type for work profiling capabilities

## [10.2.0] - 2026-02-02
### Breaking Changes

- Replaced `find()` with `glob()` - update imports and function calls
- Changed file type filtering from string values to `FileType` enum
- Removed `abortShellExecution()` function - use `Shell.abort()` method instead
- Removed `RequestOptions` parameter from `htmlToMarkdown()` - pass options directly

### Added

- Added `glob()` function for file discovery with glob pattern matching and .gitignore support
- Added `Cancellable` interface for timeout and abort signal support across async operations
- Added `FileType` enum to filter glob results by file type (File, Dir, Symlink)
- Added `signal` parameter to shell operations for cancellation via AbortSignal

### Changed

- Renamed `find()` to `glob()` for file discovery operations
- Renamed `FindMatch` to `GlobMatch` and `FindOptions` to `GlobOptions`
- Moved timeout and abort signal handling into unified `Cancellable` interface across grep, glob, and shell modules
- Updated `Shell.abort()` to accept optional abort reason parameter
- Simplified `htmlToMarkdown()` signature by removing `RequestOptions` parameter

### Removed

- Removed `RequestOptions` type and `wrapRequestOptions()` utility function
- Removed `abortShellExecution()` function; use `Shell.abort()` instead
- Removed `executionId` parameter from `ShellExecuteOptions`

## [10.1.0] - 2026-02-01

### Breaking Changes

- Changed `executionId` parameter type from `string` to `number` in `abortShellExecution()` and `ShellExecuteOptions`
- Removed `sessionKey` field from `ShellExecuteOptions`

### Added

- Added `getWorkProfile()` function to retrieve work scheduling profiling data from a circular buffer of recent activity
- Added `WorkProfile` type with folded stack format, markdown summary, SVG flamegraph, and sample metrics for profiling results

## [9.8.0] - 2026-02-01
### Breaking Changes

- Removed `resize()` function; use `PhotonImage.resize()` method instead
- Removed `terminateImageWorker()` function
- Changed `PhotonImage.new_from_byteslice()` to `PhotonImage.parse()`
- Changed `PhotonImage.get_bytes()` to `encode(ImageFormat.PNG, 100)`
- Changed `PhotonImage.get_bytes_jpeg(quality)` to `encode(ImageFormat.JPEG, quality)`
- Removed `get_width()` and `get_height()` methods; use `width` and `height` properties instead
- Removed manual resource management via `free()` and `Symbol.dispose`

### Added

- Added automatic extraction of embedded native addon to `~/.gjc/natives/<version>` on first run for compiled binaries
- Added `embed:native` build script to embed platform-specific native addon payloads into compiled binaries
- Exported `Shell` class for creating persistent shell sessions with `run()` method and session options
- Exported `ShellOptions`, `ShellRunOptions`, and `ShellRunResult` types for shell session management
- Exported `find()` function for file discovery with glob patterns and .gitignore support
- Exported `FindOptions`, `FindMatch`, and `FindResult` types for file search operations
- Exported `ImageFormat` enum for specifying output formats (PNG, JPEG, WEBP, GIF) in image encoding
- Added `ImageFormat` enum for specifying output format (PNG, JPEG, WEBP, GIF) in `encode()` method
- Added `SamplingFilter` as exported enum instead of object
- Added `Shell` class with persistent session options (`sessionEnv`, `snapshotPath`) and a `run()` command API
- Exported `getSystemInfo()` function and `SystemInfo` type for retrieving system information including distro, kernel, CPU, and disk details
- Exported `copyToClipboard()` and `readImageFromClipboard()` functions for clipboard operations
- Exported `ClipboardImage` type for clipboard image data with MIME type information
- Added `wrapTextWithAnsi()` function to wrap text to a visible width while preserving ANSI escape codes across line breaks
- Added native clipboard helpers for copying text and reading images via arboard

### Changed

- Enhanced native addon loading to prioritize extracted embedded addon for compiled binaries before falling back to system paths
- Improved error messages to provide platform-specific guidance for addon loading failures, including manual download instructions for compiled binaries
- Reorganized native bindings into modular type files with declaration merging via `NativeBindings` interface
- Moved type definitions from implementation files to dedicated `types.ts` modules for better separation of concerns
- Enhanced `SystemInfo` type with additional fields: `os`, `arch`, `hostname`, `shell`, `terminal`, `de`, `wm`, and `gpu`
- Refactored module exports to use direct destructuring from native bindings instead of wrapper functions
- Changed `PhotonImage` API to use instance methods (`resize()`, `encode()`) instead of standalone functions
- Changed `PhotonImage` to use property accessors for `width` and `height` instead of getter methods
- Embedded native addon payload for compiled binaries and extract to `~/.gjc/natives/<version>` on first run

## [9.7.0] - 2026-02-01

### Added

- Exported `killTree` function to kill a process and all its descendants using platform-native APIs
- Exported `listDescendants` function to list all descendant PIDs of a process
- Added `dev:native` npm script to build debug native binaries with `--dev` flag
- Added `GJC_DEV` environment variable support for loading and debugging development native builds
- Exported keyboard parsing and matching functions: `parseKey`, `parseKittySequence`, `matchesLegacySequence`, and `matchesKey` for terminal input handling
- Exported `KeyEventType` enum and `ParsedKittyResult` type for Kitty keyboard protocol support
- Added `parseKey` function to parse terminal input and return normalized key identifiers (e.g., "ctrl+c", "shift+tab")
- Added `parseKittySequence` function to parse Kitty keyboard protocol sequences with codepoint, modifier, and event type information
- Added `matchesLegacySequence` function to match legacy escape sequences for specific keys
- Added `matchesKey` function to match input against key identifiers with support for modifiers and Kitty protocol

### Changed

- Modified native binary build process to support both debug and release builds via `--dev` flag
- Updated native binary search to prioritize platform-tagged builds and separate debug/release candidates
- Changed debug builds to output to `pi_natives.dev.node` instead of mixing with release artifacts
- Improved native binary installation to use atomic rename operations and better fallback handling for Windows DLLs
- Reordered native binary search candidates to prioritize platform-tagged builds and avoid loading stale cross-compiled binaries
- Enhanced cross-compilation detection to prevent installing wrong-platform fallback binaries during cross-compilation builds

### Fixed

- Fixed potential issue where cross-compiled binaries could overwrite platform-specific native builds with incorrect architecture binaries

## [9.6.4] - 2026-02-01
### Breaking Changes

- Changed callback signature for `find()` and `grep()` streaming callbacks to receive `(error, match)` instead of `(match)` for proper error handling

## [9.6.2] - 2026-02-01
### Breaking Changes

- Renamed `EllipsisKind` enum to `Ellipsis`
- Changed `TextInput` type parameter to `string` in `truncateToWidth()`, `visibleWidth()`, `sliceWithWidth()`, and `extractSegments()` functions—Uint8Array is no longer accepted
- Removed `TextInput` type export from public API

### Added

- Added `visibleWidth()` function to measure the visible width of text, excluding ANSI codes

### Changed

- Reordered native module search paths to prioritize repository build artifacts
- Improved JSDoc documentation for `truncateToWidth()` with clearer parameter descriptions and behavior details
- Added early return optimization in `truncateToWidth()` to skip native call when text fits within maxWidth and padding is not requested
- Added early return optimization in `sliceWithWidth()` to return empty result when length is zero or negative

### Removed

- Removed validation checks for `PhotonImage` and `SamplingFilter` native exports
- Removed early return optimization in `truncateToWidth()` when text fits within maxWidth

## [9.6.1] - 2026-02-01
### Added

- Added `matchesKittySequence` function to match Kitty protocol sequences for codepoint and modifier

### Removed

- Removed `visibleWidth` function from text utilities

## [9.6.0] - 2026-02-01
### Added

- Support for cross-compilation via `CARGO_BUILD_TARGET` environment variable
- Support for overriding platform and architecture detection via `TARGET_PLATFORM` and `TARGET_ARCH` environment variables

### Changed

- Native build script now searches for release artifacts in target-specific directories when cross-compiling

## [9.5.0] - 2026-02-01

### Added

- Added `sortByMtime` option to `FindOptions` to sort results by modification time (most recent first) before applying limit
- Added streaming callback support to `grep()` function via optional `onMatch` parameter for real-time match notifications
- Exported `RequestOptions` type for timeout and abort signal configuration across native APIs
- Exported `fuzzyFind` function for fuzzy file path search with gitignore support
- Exported `FuzzyFindOptions`, `FuzzyFindMatch`, and `FuzzyFindResult` types for fuzzy search API
- Added `fuzzyFind` export for fuzzy file path search with gitignore support

### Changed

- Changed `grep()` and `fuzzyFind()` to support timeout and abort signal handling via `RequestOptions`
- Updated `GrepOptions` and `FuzzyFindOptions` to extend `RequestOptions` for consistent timeout/cancellation support
- Refactored `htmlToMarkdown()` to support timeout and abort signal handling

### Removed

- Removed `grepDirect()` function (use `grep()` instead)
- Removed `grepPool()` function (use `grep()` instead)
- Removed `terminate()` export from grep module
- Removed `terminateHtmlWorker` export from html module

### Fixed

- Fixed potential crashes when updating native binaries by using safe copy strategy that avoids overwriting in-memory binaries
