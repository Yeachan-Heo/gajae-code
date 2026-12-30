//! AST-aware structural search and rewrite powered by ast-grep.

use std::{
	cmp::Ordering,
	collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap},
	path::{Path, PathBuf},
};

use ast_grep_core::{
	AstGrep, MatchStrictness,
	matcher::Pattern,
	source::Edit,
	tree_sitter::{LanguageExt, StrDoc},
};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use pi_ast::{
	SupportLang,
	ops::{self as shared_ops},
};

use crate::{fs_cache, glob_util, task};

const DEFAULT_FIND_LIMIT: u32 = 50;

/// ast-grep pattern strictness (controls how patterns match syntax).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum AstMatchStrictness {
	/// Match at the concrete syntax tree level.
	#[napi(value = "cst")]
	Cst,
	/// Balanced default suitable for most searches.
	#[napi(value = "smart")]
	Smart,
	/// Match at the AST level.
	#[napi(value = "ast")]
	Ast,
	/// More permissive matching.
	#[napi(value = "relaxed")]
	Relaxed,
	/// Match structural signatures.
	#[napi(value = "signature")]
	Signature,
	/// Template-style pattern matching.
	#[napi(value = "template")]
	Template,
}

impl From<AstMatchStrictness> for MatchStrictness {
	fn from(value: AstMatchStrictness) -> Self {
		match value {
			AstMatchStrictness::Cst => Self::Cst,
			AstMatchStrictness::Smart => Self::Smart,
			AstMatchStrictness::Ast => Self::Ast,
			AstMatchStrictness::Relaxed => Self::Relaxed,
			AstMatchStrictness::Signature => Self::Signature,
			AstMatchStrictness::Template => Self::Template,
		}
	}
}

fn resolve_strictness(value: Option<AstMatchStrictness>) -> MatchStrictness {
	value.map_or(MatchStrictness::Smart, Into::into)
}

fn is_multiply_linked(file: &pi_vfs::File) -> std::io::Result<bool> {
	let metadata = file.metadata()?;
	// On Windows the link count comes from the opened handle; if it cannot be
	// read (or the platform has no link count), fail closed instead of treating
	// the file as singly linked.
	let nlink = metadata.nlink().ok_or_else(|| {
		std::io::Error::new(
			std::io::ErrorKind::Unsupported,
			"cannot determine hard link count for file",
		)
	})?;
	Ok(nlink > 1)
}

fn multiply_linked_error() -> std::io::Error {
	std::io::Error::new(
		std::io::ErrorKind::PermissionDenied,
		"multiply-linked file is outside the confined scope",
	)
}

fn read_source_file(path: &Path, reject_hard_links: bool) -> std::io::Result<String> {
	let mut file = pi_vfs::File::from(std::fs::File::open(path)?);
	if reject_hard_links && is_multiply_linked(&file)? {
		return Err(multiply_linked_error());
	}
	let mut source = String::new();
	std::io::Read::read_to_string(&mut file, &mut source)?;
	Ok(source)
}

#[cfg(test)]
thread_local! {
	static AFTER_WRITE_LINK_CHECK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
		const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn after_write_link_check() {
	AFTER_WRITE_LINK_CHECK.with(|slot| {
		if let Some(hook) = slot.borrow_mut().take() {
			hook();
		}
	});
}

#[cfg(all(test, windows))]
thread_local! {
	static AFTER_STAGING: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
		const { std::cell::RefCell::new(None) };
}

#[cfg(all(test, windows))]
fn after_staging() {
	AFTER_STAGING.with(|slot| {
		if let Some(hook) = slot.borrow_mut().take() {
			hook();
		}
	});
}

#[cfg(windows)]
struct ReplacementPolicy {
	encrypted:        bool,
	basic_attributes: u32,
	target:           crate::path_identity::WindowsReplaceTarget,
}

#[cfg(windows)]
impl ReplacementPolicy {
	fn capture(target: crate::path_identity::WindowsReplaceTarget) -> std::io::Result<Self> {
		let encrypted = target.encrypted()?;
		let basic_attributes = target.preserved_basic_attributes()?;
		Ok(Self { encrypted, basic_attributes, target })
	}
}

#[cfg(windows)]
fn create_replacement_file(
	path: &Path,
	copy_full_sacl: bool,
) -> std::io::Result<(PathBuf, std::fs::File)> {
	static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
	let parent = path.parent().unwrap_or_else(|| Path::new("."));
	for _ in 0..64 {
		let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
		// Keep the sibling temp name short and independent of the target name so
		// legal basenames at the component limit remain replaceable.
		let candidate = parent.join(format!(".gjc-ast-edit-{}-{seq}.tmp", std::process::id()));
		// Create the staging file with an explicit owner-only, protected security
		// descriptor and deny concurrent opens, so an inheritable parent read ACE
		// cannot grant another principal a handle before the restrictive DACL is
		// installed.
		match crate::path_identity::create_owner_only_file_exclusive(&candidate, copy_full_sacl) {
			Ok(file) => return Ok((candidate, file)),
			Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {},
			Err(err) => return Err(err),
		}
	}
	Err(std::io::Error::new(
		std::io::ErrorKind::AlreadyExists,
		"could not allocate a temporary replacement file",
	))
}

#[cfg(windows)]
fn apply_replacement_policy(
	temp_file: &std::fs::File,
	policy: &ReplacementPolicy,
	copy_full_sacl: bool,
) -> std::io::Result<()> {
	use std::os::windows::io::AsRawHandle;
	if !crate::path_identity::copy_file_security(
		policy.target.raw_handle(),
		temp_file.as_raw_handle(),
		copy_full_sacl,
	) {
		return Err(std::io::Error::new(
			std::io::ErrorKind::PermissionDenied,
			"cannot preserve file security descriptor",
		));
	}
	Ok(())
}

fn write_source_file(path: &Path, content: &str, reject_hard_links: bool) -> std::io::Result<()> {
	if !reject_hard_links {
		return std::fs::write(path, content);
	}
	// Resolve a symlink so replacing the entry keeps the link semantics of
	// writing through `path`.
	let target = std::fs::canonicalize(path)?;
	replace_source_file(&target, content)
}

/// Replace the directory entry instead of truncating the opened inode: a hard
/// link added after the link check can then only keep the old contents, never
/// observe the rewritten bytes.
#[cfg(unix)]
fn replace_source_file(target: &Path, content: &str) -> std::io::Result<()> {
	let opened = crate::confine_fs::ReplacementTarget::open(target)?;
	#[cfg(test)]
	after_write_link_check();
	opened.replace(content.as_bytes())
}

/// Replace the directory entry instead of truncating the opened inode: a hard
/// link added after the link check can then only keep the old contents, never
/// observe the rewritten bytes. The staging file is created private, so even a
/// crash before rename leaves no world-readable partial content.
#[cfg(windows)]
fn replace_source_file(target: &Path, content: &str) -> std::io::Result<()> {
	use std::os::windows::io::AsRawHandle;

	let _privilege = crate::path_identity::WindowsSecurityPrivilege::enable();
	let copy_full_sacl = _privilege.is_some();
	// Opening with write access preserves the base path's write-access probe; the
	// retained handle also supplies publication authority and link/ACL metadata.
	let target_handle = crate::path_identity::WindowsReplaceTarget::open(target, copy_full_sacl)?;
	if target_handle.is_multiply_linked()? {
		return Err(multiply_linked_error());
	}
	let policy = ReplacementPolicy::capture(target_handle)?;
	if policy.encrypted {
		return Err(std::io::Error::new(
			std::io::ErrorKind::PermissionDenied,
			"cannot preserve EFS recipient metadata for staged replacement of an encrypted file",
		));
	}
	#[cfg(test)]
	after_write_link_check();
	let (temp_path, mut temp_file) = create_replacement_file(target, copy_full_sacl)?;
	let temp_name = temp_path
		.file_name()
		.ok_or_else(|| std::io::Error::other("staging file has no name"))?
		.to_os_string();
	let write_result = (|| -> std::io::Result<()> {
		if crate::path_identity::file_is_encrypted(&temp_file)? {
			return Err(std::io::Error::new(
				std::io::ErrorKind::PermissionDenied,
				"cannot preserve file encryption state",
			));
		}
		apply_replacement_policy(&temp_file, &policy, copy_full_sacl)?;
		std::io::Write::write_all(&mut temp_file, content.as_bytes())?;
		temp_file.sync_all()?;
		policy
			.target
			.copy_named_streams_to(&temp_file, &temp_name)?;
		crate::path_identity::apply_basic_attributes(
			temp_file.as_raw_handle(),
			policy.basic_attributes,
		)?;
		Ok(())
	})();
	if let Err(err) = write_result {
		drop(temp_file);
		let _ = std::fs::remove_file(&temp_path);
		return Err(err);
	}
	#[cfg(test)]
	after_staging();
	let result = policy.target.publish_staged(&temp_file);
	drop(temp_file);
	drop(policy);
	if result.is_err() {
		let _ = std::fs::remove_file(&temp_path);
	}
	result
}

#[cfg(not(any(unix, windows)))]
fn replace_source_file(_target: &Path, _content: &str) -> std::io::Result<()> {
	Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "cannot preserve file access policy"))
}

/// Options for `astGrep`: patterns, scan scope, and match limits.
#[napi(object)]
pub struct AstFindOptions<'env> {
	/// ast-grep patterns to search for (OR across patterns).
	pub patterns:          Option<Vec<String>>,
	/// Language override; otherwise inferred from file extension per candidate.
	pub lang:              Option<String>,
	/// Single file or directory to scan (combined with `glob` when set).
	pub path:              Option<String>,
	/// Optional glob filter relative to the search root.
	pub glob:              Option<String>,
	/// Rule selector for multi-rule ast-grep configurations.
	pub selector:          Option<String>,
	/// Pattern strictness; defaults to smart matching when omitted.
	pub strictness:        Option<AstMatchStrictness>,
	/// Maximum matches to return after `offset` (default applies when omitted).
	pub limit:             Option<u32>,
	/// Number of leading matches to skip before applying `limit`.
	pub offset:            Option<u32>,
	/// When true, include meta-variable bindings per match.
	pub include_meta:      Option<bool>,
	/// Reserved for contextual snippets; not used by the current native find
	/// path.
	pub context:           Option<u32>,
	/// Optional cancellation handle (library-specific).
	pub signal:            Option<Unknown<'env>>,
	/// Wall-clock timeout for the worker task in milliseconds.
	pub timeout_ms:        Option<u32>,
	/// When true, `path` was already checked and is not trimmed.
	pub literal_path:      Option<bool>,
	/// Skip files whose opened inode has more than one hard link.
	pub reject_hard_links: Option<bool>,
}

/// One ast-grep match with source range and optional meta-variables.
#[napi(object)]
pub struct AstFindMatch {
	/// Display path of the matching file.
	pub path:           String,
	/// Matched source text.
	pub text:           String,
	/// Start byte offset in the file (UTF-8 byte index).
	pub byte_start:     u32,
	/// End byte offset in the file (exclusive UTF-8 byte index).
	pub byte_end:       u32,
	/// 1-based start line.
	pub start_line:     u32,
	/// 1-based start column.
	pub start_column:   u32,
	/// 1-based end line.
	pub end_line:       u32,
	/// 1-based end column.
	pub end_column:     u32,
	/// Meta-variable name to captured text, when `includeMeta` was enabled.
	pub meta_variables: Option<HashMap<String, String>>,
}

#[derive(Clone, Eq, PartialEq)]
struct AstFindOrderKey {
	path:         String,
	start_line:   u32,
	start_column: u32,
	end_line:     u32,
	end_column:   u32,
	byte_start:   u32,
	byte_end:     u32,
	sequence:     u64,
}

impl Ord for AstFindOrderKey {
	fn cmp(&self, other: &Self) -> Ordering {
		self
			.path
			.cmp(&other.path)
			.then(self.start_line.cmp(&other.start_line))
			.then(self.start_column.cmp(&other.start_column))
			.then(self.end_line.cmp(&other.end_line))
			.then(self.end_column.cmp(&other.end_column))
			.then(self.byte_start.cmp(&other.byte_start))
			.then(self.byte_end.cmp(&other.byte_end))
			.then(self.sequence.cmp(&other.sequence))
	}
}

impl PartialOrd for AstFindOrderKey {
	fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
		Some(self.cmp(other))
	}
}

#[derive(Eq, PartialEq)]
struct RetainedAstFindMatch {
	key:            AstFindOrderKey,
	text:           String,
	meta_variables: Option<HashMap<String, String>>,
}

impl Ord for RetainedAstFindMatch {
	fn cmp(&self, other: &Self) -> Ordering {
		self.key.cmp(&other.key)
	}
}

impl PartialOrd for RetainedAstFindMatch {
	fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
		Some(self.cmp(other))
	}
}

fn retained_find_capacity(offset: u32, limit: u32) -> usize {
	usize::try_from(offset.saturating_add(limit).saturating_add(1)).unwrap_or(usize::MAX)
}

fn should_retain_match(
	retained: &BinaryHeap<RetainedAstFindMatch>,
	capacity: usize,
	key: &AstFindOrderKey,
) -> bool {
	if retained.len() < capacity {
		return true;
	}
	retained
		.peek()
		.is_some_and(|worst_retained| key.cmp(&worst_retained.key).is_lt())
}

fn retain_bounded_match(
	retained: &mut BinaryHeap<RetainedAstFindMatch>,
	capacity: usize,
	candidate: RetainedAstFindMatch,
) {
	if retained.len() < capacity {
		retained.push(candidate);
		return;
	}
	if let Some(mut worst_retained) = retained.peek_mut()
		&& candidate.key.cmp(&worst_retained.key).is_lt()
	{
		*worst_retained = candidate;
	}
}

fn page_retained_matches(
	retained: BinaryHeap<RetainedAstFindMatch>,
	offset: u32,
	limit: u32,
) -> (Vec<RetainedAstFindMatch>, bool) {
	let mut retained_matches = retained.into_vec();
	retained_matches.sort_by(|left, right| left.key.cmp(&right.key));
	let offset = usize::try_from(offset).unwrap_or(usize::MAX);
	let limit = usize::try_from(limit).unwrap_or(usize::MAX);
	let limit_reached = retained_matches.len().saturating_sub(offset) > limit;
	let matches = retained_matches
		.into_iter()
		.skip(offset)
		.take(limit)
		.collect::<Vec<_>>();
	(matches, limit_reached)
}

fn retained_to_find_match(retained: RetainedAstFindMatch) -> AstFindMatch {
	let RetainedAstFindMatch { key, text, meta_variables } = retained;
	AstFindMatch {
		path: key.path,
		text,
		byte_start: key.byte_start,
		byte_end: key.byte_end,
		start_line: key.start_line,
		start_column: key.start_column,
		end_line: key.end_line,
		end_column: key.end_column,
		meta_variables,
	}
}

/// Aggregated search statistics and any parse or compile diagnostics.
#[napi(object)]
pub struct AstFindResult {
	/// Page of matches after sort, offset, and limit.
	pub matches:            Vec<AstFindMatch>,
	/// Total matches found before paging (can exceed `matches.length`).
	pub total_matches:      u32,
	/// Distinct files that contained at least one match.
	pub files_with_matches: u32,
	/// Files examined for the query.
	pub files_searched:     u32,
	/// True when results were truncated by `limit`.
	pub limit_reached:      bool,
	/// Non-fatal parse or pattern errors collected during the run.
	pub parse_errors:       Option<Vec<String>>,
}

/// Options for `astMatch`: run ast-grep patterns against an in-memory source
/// string instead of files on disk.
#[napi(object)]
pub struct AstMatchOptions<'env> {
	/// Source code to match against (parsed in memory, never read from disk).
	pub source:       String,
	/// Language of `source` (required): an alias ("ts", "rust", "python") or a
	/// file extension ("scss"), resolved like a path's extension.
	pub lang:         String,
	/// ast-grep patterns to search for (OR across patterns).
	pub patterns:     Vec<String>,
	/// Rule selector for multi-rule ast-grep configurations.
	pub selector:     Option<String>,
	/// Pattern strictness; defaults to smart matching when omitted.
	pub strictness:   Option<AstMatchStrictness>,
	/// Maximum matches to return after `offset` (default applies when omitted).
	pub limit:        Option<u32>,
	/// Number of leading matches to skip before applying `limit`.
	pub offset:       Option<u32>,
	/// When true, include meta-variable bindings per match.
	pub include_meta: Option<bool>,
	/// Optional cancellation handle (library-specific).
	pub signal:       Option<Unknown<'env>>,
	/// Wall-clock timeout for the worker task in milliseconds.
	pub timeout_ms:   Option<u32>,
}

/// Result of an in-memory `astMatch` run.
#[napi(object)]
pub struct AstMatchResult {
	/// Page of matches after sort, offset, and limit.
	pub matches:       Vec<AstFindMatch>,
	/// Total matches found before paging (can exceed `matches.length`).
	pub total_matches: u32,
	/// True when results were truncated by `limit`.
	pub limit_reached: bool,
	/// Non-fatal parse or pattern-compile errors collected during the run.
	pub parse_errors:  Option<Vec<String>>,
}

/// Options for `astEdit`: rewrite rules, scan scope, safety limits, and
/// dry-run.
#[napi(object)]
pub struct AstReplaceOptions<'env> {
	/// Map of pattern string to replacement template.
	pub rewrites:            Option<HashMap<String, String>>,
	/// Language override; otherwise inferred from discovered files.
	pub lang:                Option<String>,
	/// Single file or directory to rewrite.
	pub path:                Option<String>,
	/// Optional glob filter within the search root.
	pub glob:                Option<String>,
	/// Rule selector for multi-rule configurations.
	pub selector:            Option<String>,
	/// Pattern strictness for rewrites.
	pub strictness:          Option<AstMatchStrictness>,
	/// When true (default), compute changes without writing files.
	pub dry_run:             Option<bool>,
	/// Cap on replacement applications across all files.
	pub max_replacements:    Option<u32>,
	/// Cap on distinct files that may be modified.
	pub max_files:           Option<u32>,
	/// Fail the operation when a file cannot be parsed for rewriting.
	pub fail_on_parse_error: Option<bool>,
	/// Optional cancellation handle.
	pub signal:              Option<Unknown<'env>>,
	/// Wall-clock timeout for the worker task in milliseconds.
	pub timeout_ms:          Option<u32>,
	/// When true, `path` was already checked and is not trimmed.
	pub literal_path:        Option<bool>,
	/// Skip files whose opened inode has more than one hard link.
	pub reject_hard_links:   Option<bool>,
}

/// One textual replacement applied to a file (before/after slice and
/// coordinates).
#[napi(object)]
pub struct AstReplaceChange {
	/// File path for this change.
	pub path:           String,
	/// Original matched text.
	pub before:         String,
	/// Replacement text.
	pub after:          String,
	/// Start byte offset of the replaced span.
	pub byte_start:     u32,
	/// End byte offset of the replaced span (exclusive).
	pub byte_end:       u32,
	/// Length of deleted text in bytes (may differ from `byteEnd - byteStart`
	/// for edge cases).
	pub deleted_length: u32,
	/// 1-based start line of the match.
	pub start_line:     u32,
	/// 1-based start column.
	pub start_column:   u32,
	/// 1-based end line.
	pub end_line:       u32,
	/// 1-based end column.
	pub end_column:     u32,
}

/// Per-file replacement count after an `astEdit` run.
#[napi(object)]
pub struct AstReplaceFileChange {
	/// File that had replacements.
	pub path:  String,
	/// Number of replacements in that file.
	pub count: u32,
}

/// Summary of an ast-grep rewrite pass, including whether disk writes occurred.
#[napi(object)]
pub struct AstReplaceResult {
	/// Individual replacement records (may be large).
	pub changes:            Vec<AstReplaceChange>,
	/// Replacement counts grouped by file.
	pub file_changes:       Vec<AstReplaceFileChange>,
	/// Total replacements applied or previewed.
	pub total_replacements: u32,
	/// Files that had at least one replacement.
	pub files_touched:      u32,
	/// Files considered for rewriting.
	pub files_searched:     u32,
	/// False when `dryRun` prevented writing.
	pub applied:            bool,
	/// True when limits stopped further replacements.
	pub limit_reached:      bool,
	/// Parse or pattern errors when not failing the whole operation.
	pub parse_errors:       Option<Vec<String>>,
}

struct FileCandidate {
	absolute_path: PathBuf,
	display_path:  String,
}

struct PendingFileChange {
	change: AstReplaceChange,
	edit:   Edit<String>,
}

fn to_u32(value: usize) -> u32 {
	value.min(u32::MAX as usize) as u32
}

fn resolve_supported_lang(value: &str) -> Result<SupportLang> {
	shared_ops::resolve_supported_lang(value).map_err(|err| Error::from_reason(err.to_string()))
}

/// Resolve `ast_match`'s `lang`: a language alias, or else a file extension
/// mapped the same way paths are (e.g. `scss` resolves to CSS), so callers that
/// only know a file's extension match exactly what a path-based search would.
fn resolve_match_lang(value: &str) -> Result<SupportLang> {
	resolve_supported_lang(value).or_else(|err| {
		let ext = value.trim_start_matches('.');
		SupportLang::from_path(Path::new(&format!("file.{ext}"))).ok_or(err)
	})
}

fn resolve_language(lang: Option<&str>, file_path: &Path) -> Result<SupportLang> {
	shared_ops::resolve_language(lang, file_path).map_err(|err| Error::from_reason(err.to_string()))
}

/// Returns true if the file's extension resolves to a supported language.
/// When `lang` is explicitly provided, all files are considered candidates
/// (the user chose to treat them as that language). When `lang` is None,
/// only files with recognizable code extensions are included.
fn is_supported_file(file_path: &Path, explicit_lang: Option<&str>) -> bool {
	shared_ops::is_supported_file(file_path, explicit_lang)
}

fn infer_single_replace_lang(
	candidates: &[FileCandidate],
	ct: &task::CancelToken,
) -> Result<String> {
	let mut inferred = BTreeSet::new();
	let mut unresolved = Vec::new();
	for candidate in candidates {
		ct.heartbeat()?;
		match resolve_language(None, &candidate.absolute_path) {
			Ok(language) => {
				inferred.insert(language.canonical_name().to_string());
			},
			Err(err) => unresolved.push(format!("{}: {}", candidate.display_path, err)),
		}
	}
	if !unresolved.is_empty() {
		let details = unresolved
			.into_iter()
			.map(|entry| format!("- {entry}"))
			.collect::<Vec<_>>()
			.join("\n");
		return Err(Error::from_reason(format!(
			"`lang` is required for ast_edit when language cannot be inferred from all \
			 files:\n{details}"
		)));
	}
	if inferred.is_empty() {
		return Err(Error::from_reason(
			"`lang` is required for ast_edit when no files match path/glob".to_string(),
		));
	}
	if inferred.len() > 1 {
		return Err(Error::from_reason(format!(
			"`lang` is required for ast_edit when path/glob resolves to multiple languages: {}",
			inferred.into_iter().collect::<Vec<_>>().join(", ")
		)));
	}
	Ok(inferred.into_iter().next().expect("non-empty inferred set"))
}
fn normalize_search_path(path: Option<String>) -> Result<PathBuf> {
	let raw = path.unwrap_or_else(|| ".".to_string());
	// Do not trim here. The exports trim a raw path once. A literal path is
	// the one the tool already checked; trimming `dir ` selects sibling `dir`.
	let candidate = PathBuf::from(&raw);
	let absolute = if candidate.is_absolute() {
		candidate
	} else {
		std::env::current_dir()
			.map_err(|err| Error::from_reason(format!("Failed to resolve cwd: {err}")))?
			.join(candidate)
	};
	Ok(std::fs::canonicalize(&absolute).unwrap_or(absolute))
}

fn collect_from_entries(
	root: &Path,
	entries: &[fs_cache::GlobMatch],
	glob_set: Option<&globset::GlobSet>,
	mentions_node_modules: bool,
	ct: &task::CancelToken,
) -> Result<Vec<FileCandidate>> {
	let mut files = Vec::new();
	for entry in entries {
		ct.heartbeat()?;
		if entry.file_type != fs_cache::FileType::File {
			continue;
		}
		let relative = entry.path.replace('\\', "/");
		if fs_cache::should_skip_path(Path::new(&relative), mentions_node_modules) {
			continue;
		}
		if let Some(glob_set) = glob_set
			&& !glob_set.is_match(&relative)
		{
			continue;
		}
		files.push(FileCandidate { absolute_path: root.join(&relative), display_path: relative });
	}
	Ok(files)
}

fn collect_candidates(
	path: Option<String>,
	glob: Option<&str>,
	reject_hard_links: bool,
	ct: &task::CancelToken,
) -> Result<Vec<FileCandidate>> {
	let search_path = normalize_search_path(path)?;
	let metadata = std::fs::metadata(&search_path)
		.map_err(|err| Error::from_reason(format!("Path not found: {err}")))?;
	if metadata.is_file() {
		let display_path = search_path
			.file_name()
			.and_then(|name| name.to_str())
			.map_or_else(
				|| search_path.to_string_lossy().into_owned(),
				std::string::ToString::to_string,
			);
		return Ok(vec![FileCandidate { absolute_path: search_path, display_path }]);
	}
	if !metadata.is_dir() {
		return Err(Error::from_reason(format!(
			"Search path must be a file or directory: {}",
			search_path.display()
		)));
	}

	let glob_set = glob_util::try_compile_glob(glob, false)?;
	let mentions_node_modules = glob.is_some_and(|value| value.contains("node_modules"));
	let skip_node_modules = !mentions_node_modules;
	let scan = fs_cache::get_or_scan(
		&search_path,
		fs_cache::ScanOptions {
			include_hidden: true,
			use_gitignore: !reject_hard_links,
			skip_node_modules,
			follow_links: false,
			detail: fs_cache::ScanDetail::Minimal,
		},
		ct,
	)?;
	let mut files = collect_from_entries(
		&search_path,
		&scan.entries,
		glob_set.as_ref(),
		mentions_node_modules,
		ct,
	)?;

	if files.is_empty() && scan.cache_age_ms >= fs_cache::empty_recheck_ms() {
		let fresh = fs_cache::force_rescan(
			&search_path,
			fs_cache::ScanOptions {
				include_hidden: true,
				use_gitignore: !reject_hard_links,
				skip_node_modules,
				follow_links: false,
				detail: fs_cache::ScanDetail::Minimal,
			},
			true,
			ct,
		)?;
		files =
			collect_from_entries(&search_path, &fresh, glob_set.as_ref(), mentions_node_modules, ct)?;
	}

	files.sort_by(|a, b| a.display_path.cmp(&b.display_path));
	Ok(files)
}

/// Trim a raw `astEdit` / `astGrep` path once, with the same `str::trim` the
/// pre-fix normalizer used (Unicode `White_Space`: ASCII space, VT, FF, NBSP).
/// `literal_path` keeps a path the tool already checked.
fn export_search_path(path: Option<String>, literal_path: Option<bool>) -> Option<String> {
	if literal_path == Some(true) {
		return path;
	}
	path.map(|raw| raw.trim().to_string())
}

fn has_parse_error(ast: &AstGrep<StrDoc<SupportLang>>) -> bool {
	// Recovery can insert missing tokens without producing an ERROR node.
	ast.root()
		.dfs()
		.any(|node| node.is_error() || node.is_missing())
}

fn compile_pattern(
	pattern: &str,
	selector: Option<&str>,
	strictness: &MatchStrictness,
	lang: SupportLang,
) -> Result<Pattern> {
	shared_ops::compile_pattern(pattern, selector, strictness, lang)
		.map_err(|err| Error::from_reason(err.to_string()))
}

/// The ast-grep CLI's "Pattern contains an ERROR node" warning for a pattern
/// that compiled although its own parse tree is rooted at an ERROR node. Such
/// a pattern matches loosely or not at all, so callers report it as a parse
/// issue instead of letting an empty result read as absence.
fn error_node_warning(pattern: &str, compiled: &Pattern, language: SupportLang) -> Option<String> {
	compiled.has_error().then(|| {
		// Keep the pattern diagnostic on one bounded display line; the
		// original pattern is still used for matching.
		let mut preview = String::new();
		let mut width = 0;
		for ch in pattern.chars() {
			let escaped = ch.is_control() || (ch.is_whitespace() && ch != ' ');
			let char_width = if escaped {
				ch.escape_unicode().count()
			} else {
				xutf::width_char(ch).max(1)
			};
			if width + char_width > 48 {
				preview.push('…');
				break;
			}
			if escaped {
				preview.extend(ch.escape_unicode());
			} else {
				preview.push(ch);
			}
			width += char_width;
		}
		format!(
			"{preview}: pattern is not valid {} on its own (contains an ERROR node); matches may be \
			 missing or unexpected",
			language.canonical_name()
		)
	})
}

fn apply_edits(content: &str, edits: &[Edit<String>]) -> Result<String> {
	shared_ops::apply_edits(content, edits).map_err(|err| Error::from_reason(err.to_string()))
}

fn normalize_pattern_list(patterns: Option<Vec<String>>) -> Result<Vec<String>> {
	let mut normalized = Vec::new();
	let mut seen = BTreeSet::new();
	for raw in patterns.unwrap_or_default() {
		let pattern = raw.trim();
		if pattern.is_empty() {
			continue;
		}
		if seen.insert(pattern.to_string()) {
			normalized.push(pattern.to_string());
		}
	}
	if normalized.is_empty() {
		return Err(Error::from_reason(
			"`patterns` is required and must include at least one non-empty pattern".to_string(),
		));
	}
	Ok(normalized)
}

fn normalize_rewrite_map(
	rewrites: Option<HashMap<String, String>>,
) -> Result<Vec<(String, String)>> {
	let mut normalized = Vec::new();
	for (pattern, rewrite) in rewrites.unwrap_or_default() {
		if pattern.is_empty() {
			return Err(Error::from_reason(
				"`rewrites` keys must be non-empty pattern strings".to_string(),
			));
		}
		normalized.push((pattern, rewrite));
	}
	if normalized.is_empty() {
		return Err(Error::from_reason(
			"`rewrites` is required and must include at least one pattern->rewrite mapping"
				.to_string(),
		));
	}
	normalized.sort_by(|left, right| left.0.cmp(&right.0));
	Ok(normalized)
}
struct CompiledFindPattern {
	pattern:                String,
	compiled_by_lang:       HashMap<String, Pattern>,
	compile_errors_by_lang: HashMap<String, String>,
}

struct ResolvedCandidate {
	candidate:      FileCandidate,
	language:       Option<SupportLang>,
	language_error: Option<String>,
}

fn resolve_candidates_for_find(
	candidates: Vec<FileCandidate>,
	lang: Option<&str>,
	ct: &task::CancelToken,
) -> Result<(Vec<ResolvedCandidate>, HashMap<String, SupportLang>)> {
	let mut resolved = Vec::with_capacity(candidates.len());
	let mut languages = HashMap::new();

	for candidate in candidates {
		ct.heartbeat()?;
		match resolve_language(lang, &candidate.absolute_path) {
			Ok(language) => {
				let key = language.canonical_name().to_string();
				languages.entry(key).or_insert(language);
				resolved.push(ResolvedCandidate {
					candidate,
					language: Some(language),
					language_error: None,
				});
			},
			Err(err) => {
				resolved.push(ResolvedCandidate {
					candidate,
					language: None,
					language_error: Some(err.to_string()),
				});
			},
		}
	}

	Ok((resolved, languages))
}

fn compile_find_patterns(
	patterns: &[String],
	languages: &HashMap<String, SupportLang>,
	selector: Option<&str>,
	strictness: &MatchStrictness,
	ct: &task::CancelToken,
) -> Result<Vec<CompiledFindPattern>> {
	let mut compiled = Vec::with_capacity(patterns.len());

	for pattern in patterns {
		ct.heartbeat()?;
		let mut compiled_by_lang = HashMap::with_capacity(languages.len());
		let mut compile_errors_by_lang = HashMap::new();

		for (lang_key, &language) in languages {
			ct.heartbeat()?;
			match compile_pattern(pattern, selector, strictness, language) {
				Ok(compiled_pattern) => {
					compiled_by_lang.insert(lang_key.clone(), compiled_pattern);
				},
				Err(err) => {
					compile_errors_by_lang.insert(lang_key.clone(), err.to_string());
				},
			}
		}

		compiled.push(CompiledFindPattern {
			pattern: pattern.clone(),
			compiled_by_lang,
			compile_errors_by_lang,
		});
	}

	Ok(compiled)
}
/// Search source files with ast-grep patterns; returns a promise resolved on a
/// worker thread.
#[napi]
pub fn ast_grep(options: AstFindOptions<'_>) -> task::Promise<AstFindResult> {
	let AstFindOptions {
		patterns,
		lang,
		path,
		glob,
		selector,
		strictness,
		limit,
		offset,
		include_meta,
		context: _,
		signal,
		timeout_ms,
		literal_path,
		reject_hard_links,
	} = options;
	let reject_hard_links = reject_hard_links.unwrap_or(false);
	let path = export_search_path(path, literal_path);

	let ct = task::CancelToken::new(timeout_ms, signal);
	let normalized_limit = limit.unwrap_or(DEFAULT_FIND_LIMIT).max(1);
	let normalized_offset = offset.unwrap_or(0);

	task::blocking("ast_grep", ct, move |ct| {
		let patterns = normalize_pattern_list(patterns)?;
		let strictness = resolve_strictness(strictness);
		let include_meta = include_meta.unwrap_or(false);
		let lang_str = lang.as_deref().map(str::trim).filter(|v| !v.is_empty());
		if let Some(lang) = lang_str {
			resolve_supported_lang(lang)?;
		}
		let candidates: Vec<_> = collect_candidates(path, glob.as_deref(), reject_hard_links, &ct)?
			.into_iter()
			.filter(|candidate| is_supported_file(&candidate.absolute_path, lang_str))
			.collect();

		let (resolved_candidates, languages) =
			resolve_candidates_for_find(candidates, lang_str, &ct)?;
		let compiled_patterns =
			compile_find_patterns(&patterns, &languages, selector.as_deref(), &strictness, &ct)?;
		let files_searched = to_u32(resolved_candidates.len());

		let mut all_matches = Vec::new();
		let mut parse_errors = Vec::new();
		let mut total_matches = 0u32;
		let mut files_with_matches = BTreeSet::new();
		for resolved in resolved_candidates {
			ct.heartbeat()?;
			let ResolvedCandidate { candidate, language, language_error } = resolved;

			if let Some(error) = language_error.as_deref() {
				for compiled in &compiled_patterns {
					parse_errors
						.push(format!("{}: {}: {error}", compiled.pattern, candidate.display_path));
				}
				continue;
			}

			let Some(language) = language else {
				continue;
			};
			let lang_key = language.canonical_name();
			let source = match read_source_file(&candidate.absolute_path, reject_hard_links) {
				Ok(source) => source,
				Err(err) => {
					for compiled in &compiled_patterns {
						parse_errors
							.push(format!("{}: {}: {err}", compiled.pattern, candidate.display_path));
					}
					continue;
				},
			};

			let mut runnable_patterns: Vec<(&str, &Pattern)> = Vec::new();
			for compiled in &compiled_patterns {
				ct.heartbeat()?;
				if let Some(error) = compiled.compile_errors_by_lang.get(lang_key) {
					parse_errors
						.push(format!("{}: {}: {error}", compiled.pattern, candidate.display_path));
					continue;
				}
				if let Some(pattern) = compiled.compiled_by_lang.get(lang_key) {
					runnable_patterns.push((compiled.pattern.as_str(), pattern));
				}
			}
			if runnable_patterns.is_empty() {
				continue;
			}

			let ast = language.ast_grep(source);
			if ast.root().dfs().any(|node| node.is_error()) {
				parse_errors.push(format!(
					"{}: parse error (syntax tree contains error nodes)",
					candidate.display_path
				));
			}

			for (_, pattern) in runnable_patterns {
				ct.heartbeat()?;
				for matched in ast.root().find_all(pattern.clone()) {
					ct.heartbeat()?;
					total_matches = total_matches.saturating_add(1);
					let range = matched.range();
					let start = matched.start_pos();
					let end = matched.end_pos();
					let meta_variables = if include_meta {
						Some(HashMap::<String, String>::from(matched.get_env().clone()))
					} else {
						None
					};
					all_matches.push(AstFindMatch {
						path: candidate.display_path.clone(),
						text: matched.text().into_owned(),
						byte_start: to_u32(range.start),
						byte_end: to_u32(range.end),
						start_line: to_u32(start.line().saturating_add(1)),
						start_column: to_u32(start.column(matched.get_node()).saturating_add(1)),
						end_line: to_u32(end.line().saturating_add(1)),
						end_column: to_u32(end.column(matched.get_node()).saturating_add(1)),
						meta_variables,
					});
					files_with_matches.insert(candidate.display_path.clone());
				}
			}
		}

		all_matches.sort_by(|left, right| {
			left
				.path
				.cmp(&right.path)
				.then(left.start_line.cmp(&right.start_line))
				.then(left.start_column.cmp(&right.start_column))
				.then(left.end_line.cmp(&right.end_line))
				.then(left.end_column.cmp(&right.end_column))
				.then(left.byte_start.cmp(&right.byte_start))
				.then(left.byte_end.cmp(&right.byte_end))
		});

		let visible_matches = all_matches
			.into_iter()
			.skip(normalized_offset as usize)
			.collect::<Vec<_>>();
		let limit_reached = visible_matches.len() > normalized_limit as usize;
		let matches = visible_matches
			.into_iter()
			.take(normalized_limit as usize)
			.collect::<Vec<_>>();

		Ok(AstFindResult {
			matches,
			total_matches,
			files_with_matches: to_u32(files_with_matches.len()),
			files_searched,
			limit_reached,
			parse_errors: (!parse_errors.is_empty()).then_some(parse_errors),
		})
	})
}

/// Match ast-grep patterns against an in-memory source string; returns a
/// promise resolved on a worker thread.
///
/// This is the file-free counterpart to [`ast_grep`]: callers that already hold
/// the source (streaming buffers, generated code, editor contents) avoid a
/// temp-file round trip. `lang` is required since there is no path to infer it
/// from.
#[napi]
pub fn ast_match(options: AstMatchOptions<'_>) -> task::Promise<AstMatchResult> {
	let AstMatchOptions {
		source,
		lang,
		patterns,
		selector,
		strictness,
		limit,
		offset,
		include_meta,
		signal,
		timeout_ms,
	} = options;

	let ct = task::CancelToken::new(timeout_ms, signal);
	let normalized_limit = limit.unwrap_or(DEFAULT_FIND_LIMIT).max(1);
	let normalized_offset = offset.unwrap_or(0);

	task::blocking("ast_match", ct, move |ct| {
		let patterns = normalize_pattern_list(Some(patterns))?;
		let strictness = resolve_strictness(strictness);
		let include_meta = include_meta.unwrap_or(false);
		let lang_str = lang.trim();
		if lang_str.is_empty() {
			return Err(Error::from_reason("`lang` is required for ast_match".to_string()));
		}
		let language = resolve_match_lang(lang_str)?;

		let mut parse_errors = Vec::new();
		let mut compiled_patterns = Vec::with_capacity(patterns.len());
		for pattern in &patterns {
			ct.heartbeat()?;
			match compile_pattern(pattern, selector.as_deref(), &strictness, language) {
				Ok(compiled) => {
					parse_errors.extend(error_node_warning(pattern, &compiled, language));
					compiled_patterns.push(compiled);
				},
				Err(err) => parse_errors.push(format!("{pattern}: {err}")),
			}
		}

		let retained_capacity = retained_find_capacity(normalized_offset, normalized_limit);
		let mut retained_matches = BinaryHeap::new();
		let mut total_matches = 0u32;
		let mut match_sequence = 0u64;
		if !compiled_patterns.is_empty() {
			let ast = language.ast_grep(&source);
			if has_parse_error(&ast) {
				parse_errors.push("parse error (syntax tree contains error nodes)".to_string());
			}
			for pattern in &compiled_patterns {
				ct.heartbeat()?;
				for matched in ast.root().find_all(pattern.clone()) {
					ct.heartbeat()?;
					total_matches = total_matches.saturating_add(1);
					let range = matched.range();
					let start = matched.start_pos();
					let end = matched.end_pos();
					let key = AstFindOrderKey {
						path:         String::new(),
						start_line:   to_u32(start.line().saturating_add(1)),
						start_column: to_u32(start.column(matched.get_node()).saturating_add(1)),
						end_line:     to_u32(end.line().saturating_add(1)),
						end_column:   to_u32(end.column(matched.get_node()).saturating_add(1)),
						byte_start:   to_u32(range.start),
						byte_end:     to_u32(range.end),
						sequence:     match_sequence,
					};
					match_sequence = match_sequence.saturating_add(1);
					if should_retain_match(&retained_matches, retained_capacity, &key) {
						let meta_variables = if include_meta {
							Some(HashMap::<String, String>::from(matched.get_env().clone()))
						} else {
							None
						};
						retain_bounded_match(
							&mut retained_matches,
							retained_capacity,
							RetainedAstFindMatch {
								key,
								text: matched.text().into_owned(),
								meta_variables,
							},
						);
					}
				}
			}
		}

		let (matches, limit_reached) =
			page_retained_matches(retained_matches, normalized_offset, normalized_limit);
		let matches = matches
			.into_iter()
			.map(retained_to_find_match)
			.collect::<Vec<_>>();

		Ok(AstMatchResult {
			matches,
			total_matches,
			limit_reached,
			parse_errors: (!parse_errors.is_empty()).then_some(parse_errors),
		})
	})
}

/// Apply ast-grep rewrite rules to matching files; honors `dryRun` and returns
/// a promise.
#[napi]
pub fn ast_edit(options: AstReplaceOptions<'_>) -> task::Promise<AstReplaceResult> {
	let AstReplaceOptions {
		rewrites,
		lang,
		path,
		glob,
		selector,
		strictness,
		dry_run,
		max_replacements,
		max_files,
		fail_on_parse_error,
		signal,
		timeout_ms,
		literal_path,
		reject_hard_links,
	} = options;
	let reject_hard_links = reject_hard_links.unwrap_or(false);
	let path = export_search_path(path, literal_path);

	let ct = task::CancelToken::new(timeout_ms, signal);
	task::blocking("ast_edit", ct, move |ct| {
		let rewrite_rules = normalize_rewrite_map(rewrites)?;
		let strictness = resolve_strictness(strictness);
		let dry_run = dry_run.unwrap_or(true);
		let max_replacements = max_replacements.unwrap_or(u32::MAX).max(1);
		let max_files = max_files.unwrap_or(u32::MAX).max(1);
		let fail_on_parse_error = fail_on_parse_error.unwrap_or(false);

		let lang_str = lang.as_deref().map(str::trim).filter(|v| !v.is_empty());
		if let Some(lang) = lang_str {
			resolve_supported_lang(lang)?;
		}
		let candidates: Vec<_> = collect_candidates(path, glob.as_deref(), reject_hard_links, &ct)?
			.into_iter()
			.filter(|candidate| is_supported_file(&candidate.absolute_path, lang_str))
			.collect();
		let effective_lang = if let Some(lang) = lang_str {
			lang.to_string()
		} else {
			infer_single_replace_lang(&candidates, &ct)?
		};

		let language = resolve_supported_lang(&effective_lang)?;
		let mut parse_errors = Vec::new();
		let mut compiled_rules = Vec::new();
		for (pattern, rewrite) in rewrite_rules {
			ct.heartbeat()?;
			match compile_pattern(&pattern, selector.as_deref(), &strictness, language) {
				Ok(compiled) => compiled_rules.push((pattern, rewrite, compiled)),
				Err(err) => {
					if fail_on_parse_error {
						return Err(err);
					}
					parse_errors.push(format!("{pattern}: {err}"));
				},
			}
		}
		if compiled_rules.is_empty() {
			return Ok(AstReplaceResult {
				file_changes:       vec![],
				total_replacements: 0,
				files_touched:      0,
				files_searched:     to_u32(candidates.len()),
				applied:            !dry_run,
				limit_reached:      false,
				parse_errors:       (!parse_errors.is_empty()).then_some(parse_errors),
				changes:            vec![],
			});
		}

		let mut changes = Vec::new();
		let mut file_counts: BTreeMap<String, u32> = BTreeMap::new();
		let mut files_touched = 0u32;
		let mut limit_reached = false;

		for candidate in &candidates {
			ct.heartbeat()?;
			let source = match read_source_file(&candidate.absolute_path, reject_hard_links) {
				Ok(source) => source,
				Err(err) => {
					if fail_on_parse_error {
						return Err(Error::from_reason(format!("{}: {err}", candidate.display_path)));
					}
					parse_errors.push(format!("{}: {err}", candidate.display_path));
					continue;
				},
			};

			let ast = language.ast_grep(&source);
			if ast.root().dfs().any(|node| node.is_error()) {
				let parse_issue = format!(
					"{}: parse error (syntax tree contains error nodes)",
					candidate.display_path
				);
				if fail_on_parse_error {
					return Err(Error::from_reason(parse_issue));
				}
				parse_errors.push(parse_issue);
				continue;
			}

			let mut file_changes = Vec::new();
			let mut reached_max_replacements = false;
			'patterns: for (_pattern, rewrite, compiled) in &compiled_rules {
				for matched in ast.root().find_all(compiled.clone()) {
					ct.heartbeat()?;
					if changes.len() + file_changes.len() >= max_replacements as usize {
						limit_reached = true;
						reached_max_replacements = true;
						break 'patterns;
					}
					let edit = matched.replace_by(rewrite.as_str());
					let range = matched.range();
					let start = matched.start_pos();
					let end = matched.end_pos();
					let after = String::from_utf8(edit.inserted_text.clone()).map_err(|err| {
						Error::from_reason(format!(
							"{}: replacement text is not valid UTF-8: {err}",
							candidate.display_path
						))
					})?;
					file_changes.push(PendingFileChange {
						change: AstReplaceChange {
							path: candidate.display_path.clone(),
							before: matched.text().into_owned(),
							after,
							byte_start: to_u32(range.start),
							byte_end: to_u32(range.end),
							deleted_length: to_u32(edit.deleted_length),
							start_line: to_u32(start.line().saturating_add(1)),
							start_column: to_u32(start.column(matched.get_node()).saturating_add(1)),
							end_line: to_u32(end.line().saturating_add(1)),
							end_column: to_u32(end.column(matched.get_node()).saturating_add(1)),
						},
						edit,
					});
				}
			}

			if file_changes.is_empty() {
				if reached_max_replacements {
					break;
				}
				continue;
			}
			if files_touched >= max_files {
				limit_reached = true;
				break;
			}
			files_touched = files_touched.saturating_add(1);
			file_counts.insert(candidate.display_path.clone(), to_u32(file_changes.len()));

			if !dry_run {
				let edits: Vec<Edit<String>> = file_changes
					.iter()
					.map(|entry| Edit {
						position:       entry.edit.position,
						deleted_length: entry.edit.deleted_length,
						inserted_text:  entry.edit.inserted_text.clone(),
					})
					.collect();
				let output = apply_edits(&source, &edits)?;
				if output != source {
					write_source_file(&candidate.absolute_path, &output, reject_hard_links).map_err(
						|err| {
							Error::from_reason(format!(
								"Failed to write {}: {err}",
								candidate.display_path
							))
						},
					)?;
				}
			}

			changes.extend(file_changes.into_iter().map(|entry| entry.change));
			if reached_max_replacements {
				break;
			}
		}

		let file_changes = file_counts
			.into_iter()
			.map(|(path, count)| AstReplaceFileChange { path, count })
			.collect::<Vec<_>>();

		Ok(AstReplaceResult {
			file_changes,
			total_replacements: to_u32(changes.len()),
			files_touched,
			files_searched: to_u32(candidates.len()),
			applied: !dry_run,
			limit_reached,
			parse_errors: (!parse_errors.is_empty()).then_some(parse_errors),
			changes,
		})
	})
}

#[cfg(test)]
mod tests {
	use std::{
		fs,
		path::PathBuf,
		sync::atomic::{AtomicU64, Ordering},
		time::{SystemTime, UNIX_EPOCH},
	};

	use super::*;

	struct TempTree {
		root: PathBuf,
	}

	impl Drop for TempTree {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.root);
		}
	}

	/// Parallel tests may read the same clock value, so the name also carries
	/// the process id and a per-process sequence number.
	fn temp_tree_root(nanos: u128) -> PathBuf {
		static COUNTER: AtomicU64 = AtomicU64::new(0);
		let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
		let pid = std::process::id();
		std::env::temp_dir().join(format!("pi-ast-glob-test-{pid}-{nanos}-{seq}"))
	}

	fn make_temp_tree() -> TempTree {
		let nanos = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.expect("system time should be after UNIX_EPOCH")
			.as_nanos();
		let root = temp_tree_root(nanos);
		fs::create_dir_all(root.join("nested")).expect("temp nested dir should be created");
		fs::write(root.join("a.ts"), "const a = 1;\n").expect("temp file a.ts should be written");
		fs::write(root.join("nested").join("b.ts"), "const b = 2;\n")
			.expect("temp file nested/b.ts should be written");
		TempTree { root }
	}

	#[test]
	fn temp_tree_roots_differ_for_one_clock_value() {
		assert_ne!(temp_tree_root(7), temp_tree_root(7));
	}

	#[test]
	fn rejects_hard_linked_sources_when_confined() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		let alias = tree.root.join("alias.ts");
		fs::hard_link(&source, &alias).expect("hard link should be created");

		assert!(read_source_file(&source, true).is_err(), "confined read must reject hard links");
		assert_eq!(read_source_file(&source, false).unwrap(), "const a = 1;\n");
		assert!(
			write_source_file(&source, "const c = 3;\n", true).is_err(),
			"confined write must reject hard links"
		);
		assert_eq!(fs::read_to_string(&source).unwrap(), "const a = 1;\n");
		assert_eq!(fs::read_to_string(&alias).unwrap(), "const a = 1;\n");

		fs::remove_file(&alias).expect("hard link should be removed");
		assert_eq!(read_source_file(&source, true).unwrap(), "const a = 1;\n");
		write_source_file(&source, "const d = 4;\n", true).expect("single-link write should succeed");
		assert_eq!(fs::read_to_string(&source).unwrap(), "const d = 4;\n");
	}

	#[cfg(unix)]
	#[test]
	fn replacement_requires_target_write_access() {
		use std::os::unix::fs::PermissionsExt;

		// root bypasses DAC checks, so the refusal is unobservable there.
		// SAFETY: geteuid cannot fail.
		if unsafe { libc::geteuid() } == 0 {
			return;
		}
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		fs::set_permissions(&source, fs::Permissions::from_mode(0o444)).expect("chmod readonly");
		assert!(
			write_source_file(&source, "const readonly = 1;\n", true).is_err(),
			"a target the caller cannot open for writing must not be replaced"
		);
		assert_eq!(fs::read_to_string(&source).unwrap(), "const a = 1;\n");

		fs::set_permissions(&source, fs::Permissions::from_mode(0o644)).expect("chmod writable");
		write_source_file(&source, "const writable = 1;\n", true).expect("writable target");
		assert_eq!(fs::read_to_string(&source).unwrap(), "const writable = 1;\n");
	}

	#[test]
	fn hard_link_added_after_write_check_does_not_rewrite_alias() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		let alias = tree.root.join("late-alias.ts");
		let source_for_hook = source.clone();
		let alias_for_hook = alias.clone();
		AFTER_WRITE_LINK_CHECK.with(|slot| {
			*slot.borrow_mut() = Some(Box::new(move || {
				fs::hard_link(&source_for_hook, &alias_for_hook)
					.expect("late hard link should be created");
			}));
		});

		write_source_file(&source, "const late = 5;\n", true)
			.expect("single-link replacement should succeed");
		assert_eq!(fs::read_to_string(&source).unwrap(), "const late = 5;\n");
		assert_eq!(
			fs::read_to_string(&alias).unwrap(),
			"const a = 1;\n",
			"a link added after the check must keep the old inode contents"
		);
	}

	/// Rename `contents` onto the entry `pick` returns once the rewrite is
	/// staged.
	#[cfg(unix)]
	fn substitute_while_staged(tree: &TempTree, pick: fn(&Path) -> PathBuf) {
		let root = tree.root.clone();
		let foreign = root.join("foreign.ts");
		fs::write(&foreign, "foreign").expect("write foreign file");
		crate::confine_fs::set_before_write_hook(Box::new(move |_| {
			fs::rename(&foreign, pick(&root)).expect("substitute the entry");
		}));
	}

	#[cfg(unix)]
	fn staging_entry(root: &Path) -> Option<PathBuf> {
		crate::confine_fs::tests::staging_entries(root).pop()
	}

	#[cfg(unix)]
	#[test]
	fn replacement_never_publishes_or_deletes_a_substituted_staging_entry() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		substitute_while_staged(&tree, |root| staging_entry(root).expect("staging entry"));
		write_source_file(&source, "const b = 2;\n", true)
			.expect_err("a substituted staging entry must not be published");
		assert_eq!(fs::read_to_string(&source).unwrap(), "const a = 1;\n");
		let kept = staging_entry(&tree.root).expect("the other writer's file is kept");
		assert_eq!(fs::read_to_string(kept).unwrap(), "foreign");
	}

	#[cfg(unix)]
	#[test]
	fn replacement_refuses_a_destination_replaced_while_staging() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		substitute_while_staged(&tree, |root| root.join("a.ts"));
		write_source_file(&source, "const b = 2;\n", true)
			.expect_err("a concurrent save must not be overwritten");
		assert_eq!(fs::read_to_string(&source).unwrap(), "foreign");
		assert!(staging_entry(&tree.root).is_none(), "the staged rewrite is removed");
	}

	#[test]
	fn glob_star_matches_only_direct_children() {
		let tree = make_temp_tree();
		let ct = task::CancelToken::default();
		let candidates = collect_candidates(
			Some(tree.root.to_string_lossy().into_owned()),
			Some("*.ts"),
			false,
			&ct,
		)
		.expect("candidate collection should succeed");
		let paths = candidates
			.into_iter()
			.map(|file| file.display_path)
			.collect::<Vec<_>>();
		assert_eq!(paths, vec!["a.ts".to_string()]);
	}

	#[test]
	fn glob_double_star_matches_recursively() {
		let tree = make_temp_tree();
		let ct = task::CancelToken::default();
		let candidates = collect_candidates(
			Some(tree.root.to_string_lossy().into_owned()),
			Some("**/*.ts"),
			false,
			&ct,
		)
		.expect("candidate collection should succeed");
		let paths = candidates
			.into_iter()
			.map(|file| file.display_path)
			.collect::<Vec<_>>();
		assert_eq!(paths, vec!["a.ts".to_string(), "nested/b.ts".to_string()]);
	}
	fn make_mixed_temp_tree() -> TempTree {
		let unique = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.expect("system time should be after UNIX_EPOCH")
			.as_nanos();
		let root = std::env::temp_dir().join(format!("pi-ast-mixed-lang-test-{unique}"));
		fs::create_dir_all(&root).expect("temp mixed-lang dir should be created");
		fs::write(root.join("a.ts"), "const a = 1;\n").expect("temp file a.ts should be written");
		fs::write(root.join("b.rs"), "fn main() {}\n").expect("temp file b.rs should be written");
		TempTree { root }
	}

	#[test]
	fn infers_single_replace_lang_for_uniform_candidates() {
		let tree = make_temp_tree();
		let ct = task::CancelToken::default();
		let candidates = collect_candidates(
			Some(tree.root.to_string_lossy().into_owned()),
			Some("**/*.ts"),
			false,
			&ct,
		)
		.expect("candidate collection should succeed");
		let inferred =
			infer_single_replace_lang(&candidates, &ct).expect("language should be inferred");
		assert_eq!(inferred, "typescript");
	}

	#[test]
	fn rejects_mixed_replace_lang_inference() {
		let tree = make_mixed_temp_tree();
		let ct = task::CancelToken::default();
		let candidates =
			collect_candidates(Some(tree.root.to_string_lossy().into_owned()), None, false, &ct)
				.expect("candidate collection should succeed");
		let err = infer_single_replace_lang(&candidates, &ct)
			.expect_err("mixed language inference should fail");
		assert!(err.to_string().contains("multiple languages"));
	}
	#[test]
	fn resolves_supported_language_aliases() {
		assert_eq!(resolve_supported_lang("ts").ok(), Some(SupportLang::TypeScript));
		assert_eq!(resolve_supported_lang("jsx").ok(), Some(SupportLang::JavaScript));
		assert_eq!(resolve_supported_lang("rs").ok(), Some(SupportLang::Rust));
		#[cfg(feature = "full-langs")]
		{
			assert_eq!(resolve_supported_lang("kotlin").ok(), Some(SupportLang::Kotlin));
			assert_eq!(resolve_supported_lang("tla").ok(), Some(SupportLang::Tlaplus));
			assert_eq!(resolve_supported_lang("pluscal").ok(), Some(SupportLang::Tlaplus));
		}
		#[cfg(not(feature = "full-langs"))]
		{
			let err = resolve_supported_lang("kotlin").expect_err("kotlin should require full-langs");
			assert!(err.to_string().contains("full-langs"));
		}
		assert_eq!(resolve_supported_lang("bash").ok(), Some(SupportLang::Bash));
		assert_eq!(resolve_supported_lang("c").ok(), Some(SupportLang::C));
		assert_eq!(resolve_supported_lang("cpp").ok(), Some(SupportLang::Cpp));
		assert!(resolve_supported_lang("brainfuck").is_err());
		assert_eq!(resolve_match_lang("scss").ok(), Some(SupportLang::Css));
		assert_eq!(resolve_match_lang(".scss").ok(), Some(SupportLang::Css));
		assert_eq!(resolve_match_lang("ts").ok(), Some(SupportLang::TypeScript));
		assert!(resolve_match_lang("brainfuck").is_err());
	}

	#[test]
	fn applies_non_overlapping_edits() {
		let source = "const answer = 41;";
		let edits = vec![
			Edit::<String> { position: 6, deleted_length: 6, inserted_text: b"value".to_vec() },
			Edit::<String> { position: 15, deleted_length: 2, inserted_text: b"42".to_vec() },
		];
		let output = apply_edits(source, &edits).expect("edits should apply");
		assert_eq!(output, "const value = 42;");
	}

	#[test]
	fn rejects_overlapping_edits() {
		let source = "abcdef";
		let edits = vec![
			Edit::<String> { position: 1, deleted_length: 3, inserted_text: b"x".to_vec() },
			Edit::<String> { position: 2, deleted_length: 1, inserted_text: b"y".to_vec() },
		];
		assert!(apply_edits(source, &edits).is_err());
	}

	#[cfg(unix)]
	#[test]
	fn replacement_preserves_mode_and_handles_long_basenames() {
		use std::os::unix::fs::{MetadataExt, PermissionsExt};
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		fs::set_permissions(&source, fs::Permissions::from_mode(0o600)).expect("chmod source");
		let before = fs::metadata(&source).expect("source metadata before");
		write_source_file(&source, "const mode = 6;\n", true).expect("write with mode");
		let after = fs::metadata(&source).expect("source metadata");
		assert_eq!(after.permissions().mode() & 0o777, 0o600);
		assert_eq!((after.uid(), after.gid()), (before.uid(), before.gid()));

		let long_name = format!("{}.ts", "a".repeat(249));
		let long_source = tree.root.join(&long_name);
		fs::write(&long_source, "const a = 1;\n").expect("write long basename");
		write_source_file(&long_source, "const b = 2;\n", true)
			.expect("replace file at component limit");
		assert_eq!(fs::read_to_string(&long_source).expect("read long basename"), "const b = 2;\n");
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
	fn replacement_preserves_selinux_context() {
		const SELINUX: &[u8] = b"security.selinux";
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		let label = b"unconfined_u:object_r:user_home_t:s0";
		let set = set_linux_xattr(&source, SELINUX, label).is_ok();
		let before = linux_xattr(&source, SELINUX).expect("read initial SELinux context");
		write_source_file(&source, "const label = 1;\n", true)
			.expect("replacement must preserve or fail closed on SELinux context");
		let after = linux_xattr(&source, SELINUX).expect("read final SELinux context");
		if set {
			assert_eq!(after.as_deref(), Some(label.as_slice()), "SELinux context must be preserved");
		} else {
			assert_eq!(after, before, "replacement must not alter the existing SELinux context");
		}
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn replacement_preserves_posix_access_acl_and_clears_inherited_default_acl() {
		use std::{
			ffi::CString,
			os::unix::{ffi::OsStrExt, fs::PermissionsExt},
		};
		const ACCESS: &[u8] = b"system.posix_acl_access\0";
		const DEFAULT: &[u8] = b"system.posix_acl_default\0";
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		let acl = posix_acl_v2(&[
			(0x01, 6, u32::MAX),
			(0x02, 4, 65534),
			(0x04, 4, u32::MAX),
			(0x10, 4, u32::MAX),
			(0x20, 0, u32::MAX),
		]);
		if set_linux_xattr(&source, ACCESS, &acl).is_err() {
			return;
		}
		write_source_file(&source, "const acl = 1;\n", true).expect("write with ACL");
		assert_eq!(linux_xattr(&source, ACCESS).expect("read ACL"), Some(acl));

		let inherited = tree.root.join("inherited");
		fs::create_dir(&inherited).expect("create dir");
		let default_acl = posix_acl_v2(&[
			(0x01, 7, u32::MAX),
			(0x02, 5, 65534),
			(0x04, 0, u32::MAX),
			(0x10, 5, u32::MAX),
			(0x20, 0, u32::MAX),
		]);
		if set_linux_xattr(&inherited, DEFAULT, &default_acl).is_err() {
			return;
		}
		let child = inherited.join("target.ts");
		fs::write(&child, "const a = 1;\n").expect("write inherited child");
		let cpath = CString::new(child.as_os_str().as_bytes()).expect("child path");
		let cname = CString::new(b"system.posix_acl_access").expect("acl name");
		// SAFETY: path/name are NUL-terminated; removing a missing ACL is OK.
		unsafe { libc::removexattr(cpath.as_ptr(), cname.as_ptr()) };
		fs::set_permissions(&child, fs::Permissions::from_mode(0o600)).expect("chmod child");
		assert_eq!(linux_xattr(&child, ACCESS).expect("initial ACL"), None);
		write_source_file(&child, "const b = 2;\n", true).expect("write without ACL");
		assert_eq!(
			linux_xattr(&child, ACCESS).expect("final ACL"),
			None,
			"replacement must not inherit parent's default ACL"
		);
		assert_eq!(fs::metadata(&child).expect("metadata").permissions().mode() & 0o777, 0o600);
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn replacement_preserves_quarantine_xattr() {
		use std::{ffi::CString, os::unix::ffi::OsStrExt};
		const NAME: &[u8] = b"com.apple.quarantine\0";
		const VALUE: &[u8] = b"0081;00000000;Safari;";
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		let path = CString::new(source.as_os_str().as_bytes()).expect("source path");
		let name = CString::new("com.apple.quarantine").expect("quarantine name");
		// SAFETY: path/name are NUL-terminated and value is readable for its size.
		if unsafe {
			libc::setxattr(path.as_ptr(), name.as_ptr(), VALUE.as_ptr().cast(), VALUE.len(), 0, 0)
		} != 0
		{
			return;
		}
		write_source_file(&source, "const b = 2;\n", true).expect("replace quarantined source");
		let mut value = vec![0u8; VALUE.len()];
		// SAFETY: path/name are NUL-terminated and value is writable for its size.
		let read = unsafe {
			libc::getxattr(path.as_ptr(), name.as_ptr(), value.as_mut_ptr().cast(), value.len(), 0, 0)
		};
		assert_eq!(read, VALUE.len() as isize, "replacement must retain com.apple.quarantine");
		assert_eq!(value.as_slice(), VALUE);
	}

	#[cfg(windows)]
	#[test]
	fn windows_replacement_preserves_named_data_streams() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		let mut stream_os = source.as_os_str().to_os_string();
		stream_os.push(":Zone.Identifier");
		let stream = PathBuf::from(stream_os);
		let payload = b"[ZoneTransfer]\r\nZoneId=3\r\n";
		fs::write(&stream, payload).expect("write named stream");

		write_source_file(&source, "const b = 2;\n", true).expect("replace source");
		assert_eq!(fs::read_to_string(&source).unwrap(), "const b = 2;\n");
		assert_eq!(
			fs::read(&stream).expect("read retained named stream"),
			payload,
			"replacement must retain named data streams"
		);
	}

	#[cfg(windows)]
	#[test]
	fn windows_replacement_fails_closed_on_efs_encrypted_source() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		if !crate::path_identity::encrypt_file_for_test(&source) {
			return;
		}
		let before = crate::path_identity::file_is_encrypted(
			&fs::File::open(&source).expect("open encrypted source"),
		)
		.expect("read source encryption state");
		if !before {
			return;
		}
		let error = write_source_file(&source, "const b = 2;\n", true)
			.expect_err("staged replacement of an encrypted file must fail closed");
		assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
		assert!(
			error.to_string().contains("EFS recipient metadata"),
			"error must explain the EFS recipient boundary: {error}"
		);
		assert_eq!(fs::read_to_string(&source).unwrap(), "const a = 1;\n");
		let after = crate::path_identity::file_is_encrypted(
			&fs::File::open(&source).expect("reopen encrypted source"),
		)
		.expect("read source encryption state after refusal");
		assert!(after, "source EFS encryption must remain untouched");
		let leftovers: Vec<String> = fs::read_dir(&tree.root)
			.expect("read temp root")
			.filter_map(|entry| entry.ok())
			.map(|entry| entry.file_name().to_string_lossy().into_owned())
			.filter(|name| name.starts_with(".gjc-ast-edit-"))
			.collect();
		assert!(leftovers.is_empty(), "refusal must not leave staging entries: {leftovers:?}");
	}

	#[cfg(windows)]
	#[test]
	fn windows_replacement_preserves_hidden_and_system_attributes() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
		const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
		let hidden_and_system = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM;
		assert!(
			crate::path_identity::set_basic_attributes_for_test(&source, hidden_and_system),
			"set hidden and system attributes"
		);
		write_source_file(&source, "const b = 2;\n", true).expect("replace hidden system source");
		let after = crate::path_identity::file_basic_attributes_for_test(&source)
			.expect("read replaced source attributes");
		assert_eq!(after & hidden_and_system, hidden_and_system);
		assert_eq!(fs::read_to_string(&source).unwrap(), "const b = 2;\n");
	}

	#[cfg(windows)]
	#[test]
	fn windows_replacement_rejects_named_stream_source_substituted_while_copying() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		let original = tree.root.join("original.ts");
		let substitute = tree.root.join("substitute.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		fs::write(&substitute, "const foreign = 1;\n").expect("write substitute");
		let payload = b"[ZoneTransfer]\r\nZoneId=3\r\n";
		for path in [&source, &substitute] {
			let mut stream_os = path.as_os_str().to_os_string();
			stream_os.push(":Zone.Identifier");
			fs::write(PathBuf::from(stream_os), payload).expect("write named stream");
		}
		let source_for_hook = source.clone();
		let original_for_hook = original.clone();
		let substitute_for_hook = substitute.clone();
		crate::path_identity::set_before_named_stream_copy_hook_for_test(Box::new(move || {
			fs::rename(&source_for_hook, &original_for_hook).expect("move original aside");
			fs::rename(&substitute_for_hook, &source_for_hook).expect("place substitute");
		}));
		let source_for_restore = source.clone();
		let original_for_restore = original.clone();
		let substitute_for_restore = substitute.clone();
		AFTER_STAGING.with(|slot| {
			*slot.borrow_mut() = Some(Box::new(move || {
				fs::rename(&source_for_restore, &substitute_for_restore).expect("move substitute away");
				fs::rename(&original_for_restore, &source_for_restore).expect("restore original");
			}));
		});
		let error = write_source_file(&source, "const b = 2;\n", true)
			.expect_err("a transient stream source substitute must fail closed");
		AFTER_STAGING.with(|slot| {
			*slot.borrow_mut() = None;
		});
		assert!(
			error.to_string().contains("named stream source"),
			"error must report the named stream identity mismatch: {error}"
		);
		assert_eq!(fs::read_to_string(&source).unwrap(), "const foreign = 1;\n");
		let leftovers: Vec<String> = fs::read_dir(&tree.root)
			.expect("read temp root")
			.filter_map(|entry| entry.ok())
			.map(|entry| entry.file_name().to_string_lossy().into_owned())
			.filter(|name| name.starts_with(".gjc-ast-edit-"))
			.collect();
		assert!(leftovers.is_empty(), "refusal must remove staging files: {leftovers:?}");
	}

	#[cfg(windows)]
	#[test]
	fn windows_replacement_refuses_a_destination_replaced_while_staging() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		let foreign = tree.root.join("foreign.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		fs::write(&foreign, "foreign").expect("write foreign file");
		let source_for_hook = source.clone();
		let foreign_for_hook = foreign.clone();
		AFTER_STAGING.with(|slot| {
			*slot.borrow_mut() = Some(Box::new(move || {
				fs::rename(&foreign_for_hook, &source_for_hook)
					.expect("concurrent save replaces destination");
			}));
		});

		write_source_file(&source, "const b = 2;\n", true)
			.expect_err("a destination replaced while staging must not be overwritten");
		assert_eq!(fs::read_to_string(&source).unwrap(), "foreign");
		let leftovers: Vec<String> = fs::read_dir(&tree.root)
			.expect("read temp root")
			.filter_map(|entry| entry.ok())
			.map(|entry| entry.file_name().to_string_lossy().into_owned())
			.filter(|name| name.starts_with(".gjc-ast-edit-"))
			.collect();
		assert!(leftovers.is_empty(), "staging entry must be removed: {leftovers:?}");
	}

	#[cfg(windows)]
	#[test]
	fn windows_replacement_preserves_integrity_label() {
		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		if !crate::path_identity::set_security_label_for_test(&source, "S:(ML;;NW;;;LW)") {
			return;
		}
		let before = crate::path_identity::security_label_bytes_for_test(&source)
			.expect("integrity label should be readable");
		assert!(!before.is_empty());

		write_source_file(&source, "const b = 2;\n", true)
			.expect("replacement must preserve the integrity label");
		let after = crate::path_identity::security_label_bytes_for_test(&source)
			.expect("integrity label should remain readable");
		assert_eq!(after, before, "replacement must preserve the source integrity label");
		assert_eq!(fs::read_to_string(&source).unwrap(), "const b = 2;\n");
	}

	#[cfg(windows)]
	#[test]
	fn windows_staging_is_owner_only_despite_inheritable_parent_read_ace() {
		use std::{os::windows::io::AsRawHandle, process::Command};

		fn icacls(args: &[&std::ffi::OsStr]) {
			let status = Command::new("icacls")
				.args(args)
				.status()
				.expect("run icacls");
			assert!(status.success(), "icacls failed: {args:?}");
		}

		let tree = make_temp_tree();
		let root = tree.root.as_os_str();
		// Grant Everyone inheritable read on the parent so any staging file that
		// relies on DACL inheritance exposes a second-principal read handle.
		let everyone_read = std::ffi::OsString::from("*S-1-1-0:(OI)(CI)(R)");
		icacls(&[root, std::ffi::OsStr::new("/grant"), everyone_read.as_os_str()]);

		let source = tree.root.join("a.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		let username = std::env::var("USERNAME").expect("USERNAME");
		let grant = std::ffi::OsString::from(format!("{username}:(F)"));
		icacls(&[
			source.as_os_str(),
			std::ffi::OsStr::new("/inheritance:r"),
			std::ffi::OsStr::new("/grant:r"),
			grant.as_os_str(),
		]);

		let (temp_path, staging) =
			create_replacement_file(&source, false).expect("create staging file");
		assert!(
			crate::path_identity::verify_owner_only_file_handle(staging.as_raw_handle(), "file"),
			"staging file must be owner-only before any rewritten bytes are written"
		);
		drop(staging);
		fs::remove_file(&temp_path).expect("remove staging file");

		write_source_file(&source, "const b = 2;\n", true).expect("write with protected source DACL");
		assert_eq!(fs::read_to_string(&source).unwrap(), "const b = 2;\n");
		let final_file = fs::File::open(&source).expect("open replaced source");
		assert!(
			crate::path_identity::verify_owner_only_file_handle(final_file.as_raw_handle(), "file"),
			"replacement must retain the protected owner-only source DACL"
		);
	}

	#[cfg(windows)]
	#[test]
	fn windows_security_privilege_serializes_guard_drops() {
		use std::{sync::mpsc, thread, time::Duration};

		use crate::path_identity::WindowsSecurityPrivilege;

		let (first_acquired_tx, first_acquired_rx) = mpsc::channel();
		let (release_first_tx, release_first_rx) = mpsc::channel::<()>();
		let first = thread::spawn(move || {
			let guard = WindowsSecurityPrivilege::for_test();
			first_acquired_tx.send(()).expect("report first guard");
			release_first_rx
				.recv()
				.expect("wait for first guard release");
			drop(guard);
		});
		first_acquired_rx.recv().expect("first guard acquired");
		let (second_acquired_tx, second_acquired_rx) = mpsc::channel();
		let second = thread::spawn(move || {
			let guard = WindowsSecurityPrivilege::for_test();
			second_acquired_tx.send(()).expect("report second guard");
			drop(guard);
		});
		assert!(
			second_acquired_rx
				.recv_timeout(Duration::from_millis(200))
				.is_err(),
			"second guard must wait while the first guard owns the process token"
		);
		release_first_tx.send(()).expect("release first guard");
		first.join().expect("first guard thread");
		second_acquired_rx
			.recv_timeout(Duration::from_secs(10))
			.expect("second guard acquires after the first drops");
		second.join().expect("second guard thread");
	}

	#[cfg(windows)]
	#[test]
	fn windows_replacement_keeps_target_present_after_publish_rename() {
		use std::sync::{Arc, Mutex};

		let tree = make_temp_tree();
		let source = tree.root.join("a.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		let root_for_hook = tree.root.clone();
		let present = Arc::new(Mutex::new(None));
		let present_for_hook = Arc::clone(&present);
		crate::path_identity::set_after_windows_replace_rename_hook_for_test(Box::new(move || {
			let names: Vec<String> = fs::read_dir(&root_for_hook)
				.expect("read temp root")
				.filter_map(|entry| entry.ok())
				.map(|entry| entry.file_name().to_string_lossy().into_owned())
				.collect();
			*present_for_hook.lock().expect("record target presence") =
				Some(names.iter().any(|name| name == "a.ts"));
		}));
		write_source_file(&source, "const b = 2;\n", true).expect("replace source");
		assert_eq!(
			present.lock().expect("read recorded presence").take(),
			Some(true),
			"the target name must exist immediately after the publication rename"
		);
		assert_eq!(fs::read_to_string(&source).unwrap(), "const b = 2;\n");
		let leftovers: Vec<String> = fs::read_dir(&tree.root)
			.expect("read temp root")
			.filter_map(|entry| entry.ok())
			.map(|entry| entry.file_name().to_string_lossy().into_owned())
			.filter(|name| name.starts_with(".gjc-ast-edit-"))
			.collect();
		assert!(leftovers.is_empty(), "replacement must leave no staging entries: {leftovers:?}");
	}

	#[cfg(windows)]
	#[test]
	fn windows_replacement_preserves_inherited_dacl_propagation() {
		use std::{ffi::OsString, process::Command};

		fn icacls(args: &[&std::ffi::OsStr]) {
			let status = Command::new("icacls")
				.args(args)
				.status()
				.expect("run icacls");
			assert!(status.success(), "icacls failed: {args:?}");
		}

		let tree = make_temp_tree();
		let root = tree.root.as_os_str();
		let everyone = OsString::from("*S-1-1-0");
		let everyone_read = OsString::from("*S-1-1-0:(OI)(CI)(R)");
		icacls(&[root, std::ffi::OsStr::new("/grant"), everyone_read.as_os_str()]);

		let source = tree.root.join("a.ts");
		fs::write(&source, "const a = 1;\n").expect("write source");
		let before =
			crate::path_identity::dacl_state_for_test(&source).expect("read inherited source DACL");
		assert!(!before.0, "source DACL must be unprotected");
		assert!(before.1 > 0, "source DACL must contain an inherited ACE");

		write_source_file(&source, "const b = 2;\n", true).expect("replace source");
		let replaced =
			crate::path_identity::dacl_state_for_test(&source).expect("read replaced source DACL");
		assert!(!replaced.0, "replacement must keep the source DACL unprotected");
		assert!(replaced.1 > 0, "replacement must keep inherited ACEs");
		assert_eq!(replaced.2, before.2, "replacement must preserve the source DACL");

		icacls(&[root, std::ffi::OsStr::new("/remove"), everyone.as_os_str()]);
		let propagated =
			crate::path_identity::dacl_state_for_test(&source).expect("read propagated source DACL");
		assert!(!propagated.0, "replacement DACL must remain unprotected");
		assert_ne!(propagated.2, replaced.2, "later parent DACL changes must propagate");
	}
}
