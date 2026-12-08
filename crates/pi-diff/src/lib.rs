// Vendored from oh-my-pi (MIT) crates/pi-diff/src/lib.rs @
// a85bd5228d9f0f619deade1db78fa49420a721e1 Local modifications: flat
// `ComponentNode` arena in Myers diff, inline `FxHasher` for token interning,
// and zero-copy slice word tokenization.

//! jsdiff-compatible diff primitives without an FFI dependency.
//!
//! The Myers O(ND) core and line, word, and structured-patch helpers preserve
//! jsdiff v9's default tie-breaking and change coalescing. UTF-16 entry points
//! operate on JavaScript code units, while UTF-8 line helpers serve native Rust
//! callers with the same token and run semantics.

use std::{
	collections::HashMap,
	hash::{BuildHasherDefault, Hash, Hasher},
};

/// UTF-16 code unit for `\n`.
const LF: u16 = 0x000a;

/// Sentinel index for the empty component chain head in [`ComponentNode`].
const NONE_NODE: u32 = u32::MAX;

/// A run of tokens sharing one edit classification, in forward order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Run {
	/// Number of tokens in this run.
	pub count:   u32,
	/// True when this run exists only in the new input.
	pub added:   bool,
	/// True when this run exists only in the old input.
	pub removed: bool,
}

#[derive(Clone, Copy)]
struct ComponentNode {
	count:   u32,
	prev:    u32,
	added:   bool,
	removed: bool,
}

/// Frontier state for one diagonal: furthest old-position reached plus the
/// component chain head index in the Myers arena.
#[derive(Clone, Copy)]
struct PathState {
	old_pos: isize,
	last:    u32,
}

impl PathState {
	const EMPTY: Self = Self { old_pos: isize::MIN, last: NONE_NODE };

	#[inline]
	const fn is_present(self) -> bool {
		self.old_pos != isize::MIN
	}
}

#[inline]
fn push_node(arena: &mut Vec<ComponentNode>, node: ComponentNode) -> u32 {
	assert!(arena.len() < NONE_NODE as usize, "Myers diff arena exceeded u32::MAX nodes");
	let idx = arena.len() as u32;
	arena.push(node);
	idx
}

/// Extend `path` along its diagonal while tokens match, recording the common
/// run. Returns the new-token position (mirrors jsdiff `extractCommon`).
#[inline]
fn extract_common(
	path: &mut PathState,
	new: &[u32],
	old: &[u32],
	diagonal: isize,
	arena: &mut Vec<ComponentNode>,
) -> isize {
	let mut old_pos = path.old_pos;
	let mut new_pos = old_pos - diagonal;
	let old_start = (old_pos + 1) as usize;
	let new_start = (new_pos + 1) as usize;
	let limit = old
		.len()
		.saturating_sub(old_start)
		.min(new.len().saturating_sub(new_start));
	if limit > 0 {
		let old_tail = &old[old_start..old_start + limit];
		let new_tail = &new[new_start..new_start + limit];
		let mut common = 0usize;
		while common < limit && old_tail[common] == new_tail[common] {
			common += 1;
		}
		if common > 0 {
			old_pos += common as isize;
			new_pos += common as isize;
			let count = u32::try_from(common).expect("common run length exceeded u32::MAX");
			path.last = push_node(arena, ComponentNode {
				count,
				prev: path.last,
				added: false,
				removed: false,
			});
		}
	}
	path.old_pos = old_pos;
	new_pos
}

/// Branch from `path` with one added or removed token (mirrors jsdiff
/// `addToPath`, which merges into the previous component when the edit kind
/// repeats). Always pushes a fresh arena node so shared diagonal prefixes stay
/// immutable.
#[inline]
fn add_to_path(
	path: PathState,
	added: bool,
	removed: bool,
	old_pos_inc: isize,
	arena: &mut Vec<ComponentNode>,
) -> PathState {
	let node = if path.last == NONE_NODE {
		ComponentNode { count: 1, prev: NONE_NODE, added, removed }
	} else {
		let last = arena[path.last as usize];
		if last.added == added && last.removed == removed {
			ComponentNode { count: last.count + 1, prev: last.prev, added, removed }
		} else {
			ComponentNode { count: 1, prev: path.last, added, removed }
		}
	};
	PathState { old_pos: path.old_pos + old_pos_inc, last: push_node(arena, node) }
}

/// Convert the winning component chain into forward-ordered runs.
fn build_runs(arena: &[ComponentNode], mut cursor: u32) -> Vec<Run> {
	let mut runs = Vec::new();
	while cursor != NONE_NODE {
		let node = arena[cursor as usize];
		runs.push(Run { count: node.count, added: node.added, removed: node.removed });
		cursor = node.prev;
	}
	runs.reverse();
	runs
}

/// Myers O(ND) diff over interned token ids, replicating jsdiff's default
/// (non-`oneChangePerToken`, no timeout / `maxEditLength`) execution path so
/// the resulting run structure is identical.
pub fn myers_diff(old: &[u32], new: &[u32]) -> Vec<Run> {
	let old_len = old.len() as isize;
	let new_len = new.len() as isize;

	// Seed edit length 0: the content may start (or finish) with common tokens.
	let seed_limit = old.len().min(new.len());
	let mut seed_common = 0usize;
	while seed_common < seed_limit && old[seed_common] == new[seed_common] {
		seed_common += 1;
	}
	if seed_common == old.len() && seed_common == new.len() {
		return if seed_common == 0 {
			Vec::new()
		} else {
			let count = u32::try_from(seed_common).expect("common run length exceeded u32::MAX");
			vec![Run { count, added: false, removed: false }]
		};
	}

	let max_edit = old_len + new_len;
	let mut arena = Vec::with_capacity((old.len() + new.len()).min(4096));
	let mut seed = PathState { old_pos: seed_common as isize - 1, last: NONE_NODE };
	if seed_common > 0 {
		let count = u32::try_from(seed_common).expect("common run length exceeded u32::MAX");
		seed.last = push_node(&mut arena, ComponentNode {
			count,
			prev: NONE_NODE,
			added: false,
			removed: false,
		});
	}

	let mut half_cap = (max_edit + 1).min(256) as usize;
	let mut best = vec![PathState::EMPTY; 2 * half_cap + 1];
	let mut offset = half_cap as isize;
	best[offset as usize] = seed;

	let mut min_diagonal = isize::MIN;
	let mut max_diagonal = isize::MAX;
	let mut edit_length: isize = 1;
	while edit_length <= max_edit {
		let lo_diag = min_diagonal.max(-edit_length);
		let hi_diag = max_diagonal.min(edit_length);
		if lo_diag <= hi_diag {
			let needed_half = ((-lo_diag + 1).max(hi_diag + 1)) as usize;
			if needed_half > half_cap {
				let mut new_half = half_cap * 2;
				while new_half < needed_half {
					new_half *= 2;
				}
				new_half = new_half.min((max_edit + 1) as usize);
				let shift = new_half - half_cap;
				let mut grown = vec![PathState::EMPTY; 2 * new_half + 1];
				grown[shift..shift + best.len()].copy_from_slice(&best);
				best = grown;
				half_cap = new_half;
				offset = new_half as isize;
			}
		}

		let mut diagonal = lo_diag;
		while diagonal <= max_diagonal.min(edit_length) {
			let idx = (diagonal + offset) as usize;
			let remove_path = best[idx - 1];
			best[idx - 1] = PathState::EMPTY;
			let add_path = best[idx + 1];
			let can_add = add_path.is_present() && {
				let add_new_pos = add_path.old_pos - diagonal;
				add_new_pos >= 0 && add_new_pos < new_len
			};
			let can_remove = remove_path.is_present() && remove_path.old_pos + 1 < old_len;
			if !can_add && !can_remove {
				best[idx] = PathState::EMPTY;
				diagonal += 2;
				continue;
			}

			// Branch from the prior path whose old-text position is furthest
			// along, preferring the insertion path on ties (jsdiff order).
			let mut base_path = if !can_remove || (can_add && remove_path.old_pos < add_path.old_pos) {
				add_to_path(add_path, true, false, 0, &mut arena)
			} else {
				add_to_path(remove_path, false, true, 1, &mut arena)
			};
			let new_pos = extract_common(&mut base_path, new, old, diagonal, &mut arena);
			if base_path.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
				return build_runs(&arena, base_path.last);
			}
			if base_path.old_pos + 1 >= old_len {
				max_diagonal = max_diagonal.min(diagonal - 1);
			}
			if new_pos + 1 >= new_len {
				min_diagonal = min_diagonal.max(diagonal + 1);
			}
			best[idx] = base_path;
			diagonal += 2;
		}
		edit_length += 1;
	}
	unreachable!("Myers diff terminates within oldLen + newLen edits")
}

/// Fast non-cryptographic 64-bit `FxHash` for interning trusted line/word
/// slices.
#[derive(Default)]
struct FxHasher {
	hash: u64,
}

impl FxHasher {
	const K: u64 = 0x517cc1b727220a95;

	#[inline]
	const fn add_to_hash(&mut self, word: u64) {
		self.hash = (self.hash.rotate_left(5) ^ word).wrapping_mul(Self::K);
	}
}

impl Hasher for FxHasher {
	#[inline]
	fn write(&mut self, bytes: &[u8]) {
		let (chunks, mut rem) = bytes.as_chunks::<8>();
		for &chunk in chunks {
			self.add_to_hash(u64::from_le_bytes(chunk));
		}
		if rem.len() >= 4 {
			let (head, tail) = rem.split_at(4);
			self.add_to_hash(u64::from(u32::from_le_bytes(head.try_into().expect("4-byte chunk"))));
			rem = tail;
		}
		if rem.len() >= 2 {
			let (head, tail) = rem.split_at(2);
			self.add_to_hash(u64::from(u16::from_le_bytes(head.try_into().expect("2-byte chunk"))));
			rem = tail;
		}
		if let Some(&byte) = rem.first() {
			self.add_to_hash(u64::from(byte));
		}
	}

	#[inline]
	fn write_u8(&mut self, i: u8) {
		self.add_to_hash(u64::from(i));
	}

	#[inline]
	fn write_u16(&mut self, i: u16) {
		self.add_to_hash(u64::from(i));
	}

	#[inline]
	fn write_u32(&mut self, i: u32) {
		self.add_to_hash(u64::from(i));
	}

	#[inline]
	fn write_u64(&mut self, i: u64) {
		self.add_to_hash(i);
	}

	#[inline]
	fn write_usize(&mut self, i: usize) {
		self.add_to_hash(i as u64);
	}

	#[inline]
	fn finish(&self) -> u64 {
		self.hash
	}
}

fn intern_iter<T: Eq + Hash + Copy>(
	old: impl ExactSizeIterator<Item = T>,
	new: impl ExactSizeIterator<Item = T>,
) -> (Vec<u32>, Vec<u32>) {
	type FxHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;
	#[inline]
	fn assign<T: Eq + Hash + Copy>(ids: &mut FxHashMap<T, u32>, token: T) -> u32 {
		let next = ids.len() as u32;
		*ids.entry(token).or_insert(next)
	}
	let cap = old.len().max(new.len()) + old.len().min(new.len()) / 4;
	let mut ids: FxHashMap<T, u32> =
		HashMap::with_capacity_and_hasher(cap, BuildHasherDefault::default());
	let old_ids = old.map(|token| assign(&mut ids, token)).collect();
	let new_ids = new.map(|token| assign(&mut ids, token)).collect();
	(old_ids, new_ids)
}

/// Intern tokens as dense ids under exact equality.
pub fn intern<T: Eq + Hash + Copy>(old: &[T], new: &[T]) -> (Vec<u32>, Vec<u32>) {
	intern_iter(old.iter().copied(), new.iter().copied())
}

fn prepend_common_run(mut runs: Vec<Run>, prefix_common: usize) -> Vec<Run> {
	if prefix_common == 0 {
		return runs;
	}
	let prefix_count = u32::try_from(prefix_common).expect("common run length exceeded u32::MAX");
	if let Some(first) = runs.first_mut()
		&& !first.added
		&& !first.removed
	{
		first.count += prefix_count;
	} else {
		runs.insert(0, Run { count: prefix_count, added: false, removed: false });
	}
	runs
}

/// A joined change value and its edit classification.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change<V> {
	/// Joined token value for this run.
	pub value:   V,
	/// Number of tokens in this run.
	pub count:   u32,
	/// True when this run exists only in the new input.
	pub added:   bool,
	/// True when this run exists only in the old input.
	pub removed: bool,
}

/// Map runs back to values, taking common-run text from `new_tokens`.
pub fn build_changes<'a, T: ?Sized, V>(
	runs: &[Run],
	old_tokens: &[&'a T],
	new_tokens: &[&'a T],
	join: impl Fn(&[&'a T]) -> V,
) -> Vec<Change<V>> {
	let mut old_pos = 0usize;
	let mut new_pos = 0usize;
	runs
		.iter()
		.map(|run| {
			let count = run.count as usize;
			let value = if run.removed {
				let value = join(&old_tokens[old_pos..old_pos + count]);
				old_pos += count;
				value
			} else {
				let value = join(&new_tokens[new_pos..new_pos + count]);
				new_pos += count;
				if !run.added {
					old_pos += count;
				}
				value
			};
			Change { value, count: run.count, added: run.added, removed: run.removed }
		})
		.collect()
}

/// jsdiff line tokenization over UTF-16 code units.
pub fn line_tokens_u16(text: &[u16]) -> Vec<&[u16]> {
	text.split_inclusive(|&unit| unit == LF).collect()
}

/// jsdiff line tokenization over UTF-8 text.
pub fn line_tokens_str(text: &str) -> Vec<&str> {
	text.split_inclusive('\n').collect()
}

fn count_line_tokens_u16(text: &[u16]) -> u32 {
	if text.is_empty() {
		return 0;
	}
	let count =
		text.iter().filter(|&&unit| unit == LF).count() + usize::from(text.last() != Some(&LF));
	u32::try_from(count).expect("line count exceeded u32::MAX")
}

fn count_line_tokens_str(text: &str) -> u32 {
	let count = text.split_inclusive('\n').count();
	u32::try_from(count).expect("line count exceeded u32::MAX")
}

fn diff_line_tokens<T: Eq + Hash + Copy>(old_tokens: &[T], new_tokens: &[T]) -> Vec<Run> {
	let prefix = old_tokens
		.iter()
		.zip(new_tokens.iter())
		.take_while(|(a, b)| a == b)
		.count();
	if prefix == old_tokens.len() && prefix == new_tokens.len() {
		return if prefix == 0 {
			Vec::new()
		} else {
			let count = u32::try_from(prefix).expect("common run length exceeded u32::MAX");
			vec![Run { count, added: false, removed: false }]
		};
	}
	let (old_ids, new_ids) = intern(&old_tokens[prefix..], &new_tokens[prefix..]);
	prepend_common_run(myers_diff(&old_ids, &new_ids), prefix)
}

/// Myers runs for jsdiff line tokens over UTF-16 code units.
pub fn line_runs_u16(old: &[u16], new: &[u16]) -> Vec<Run> {
	if old == new {
		let count = count_line_tokens_u16(new);
		return if count == 0 {
			Vec::new()
		} else {
			vec![Run { count, added: false, removed: false }]
		};
	}
	let old_tokens = line_tokens_u16(old);
	let new_tokens = line_tokens_u16(new);
	diff_line_tokens(&old_tokens, &new_tokens)
}

/// Myers runs for jsdiff line tokens over UTF-8 text.
pub fn line_runs_str(old: &str, new: &str) -> Vec<Run> {
	if old == new {
		let count = count_line_tokens_str(new);
		return if count == 0 {
			Vec::new()
		} else {
			vec![Run { count, added: false, removed: false }]
		};
	}
	let old_tokens = line_tokens_str(old);
	let new_tokens = line_tokens_str(new);
	diff_line_tokens(&old_tokens, &new_tokens)
}

/// Concatenate UTF-16 token slices.
pub fn concat_tokens_u16(tokens: &[&[u16]]) -> Vec<u16> {
	let mut out = Vec::with_capacity(tokens.iter().map(|token| token.len()).sum());
	for token in tokens {
		out.extend_from_slice(token);
	}
	out
}

fn concat_tokens_str(tokens: &[&str]) -> String {
	let mut out = String::with_capacity(tokens.iter().map(|token| token.len()).sum());
	for token in tokens {
		out.push_str(token);
	}
	out
}

/// Line changes with jsdiff `diffLines` semantics over UTF-16 code units.
pub fn diff_lines_u16(old: &[u16], new: &[u16]) -> Vec<Change<Vec<u16>>> {
	if old == new {
		let count = count_line_tokens_u16(new);
		return if count == 0 {
			Vec::new()
		} else {
			vec![Change { value: new.to_vec(), count, added: false, removed: false }]
		};
	}
	let old_tokens = line_tokens_u16(old);
	let new_tokens = line_tokens_u16(new);
	let runs = diff_line_tokens(&old_tokens, &new_tokens);
	build_changes(&runs, &old_tokens, &new_tokens, concat_tokens_u16)
}

/// Line changes with jsdiff `diffLines` semantics over UTF-8 text.
pub fn line_changes_str(old: &str, new: &str) -> Vec<Change<String>> {
	if old == new {
		let count = count_line_tokens_str(new);
		return if count == 0 {
			Vec::new()
		} else {
			vec![Change { value: new.to_owned(), count, added: false, removed: false }]
		};
	}
	let old_tokens = line_tokens_str(old);
	let new_tokens = line_tokens_str(new);
	let runs = diff_line_tokens(&old_tokens, &new_tokens);
	build_changes(&runs, &old_tokens, &new_tokens, concat_tokens_str)
}

/// One hunk of a unified diff.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hunk {
	/// 1-based first line of the hunk in the old text.
	pub old_start: u32,
	/// Number of old-text lines covered by the hunk.
	pub old_lines: u32,
	/// 1-based first line of the hunk in the new text.
	pub new_start: u32,
	/// Number of new-text lines covered by the hunk.
	pub new_lines: u32,
	/// Prefixed hunk body lines without trailing newlines.
	pub lines:     Vec<Vec<u16>>,
}

/// Prepend a unified-diff marker to a UTF-16 line.
fn prefixed_line(prefix: u8, line: &[u16]) -> Vec<u16> {
	let mut out = Vec::with_capacity(1 + line.len());
	out.push(u16::from(prefix));
	out.extend_from_slice(line);
	out
}

/// `\ No newline at end of file`, as UTF-16 code units.
fn no_newline_marker() -> Vec<u16> {
	"\\ No newline at end of file".encode_utf16().collect()
}

/// Build jsdiff-compatible unified hunks from UTF-16 texts.
pub fn structured_patch_hunks_u16(
	old_text: &[u16],
	new_text: &[u16],
	context: Option<u32>,
) -> Vec<Hunk> {
	if old_text == new_text {
		return Vec::new();
	}
	let old_tokens = line_tokens_u16(old_text);
	let new_tokens = line_tokens_u16(new_text);
	let runs = diff_line_tokens(&old_tokens, &new_tokens);
	structured_patch_hunks_from_runs_u16(context, &old_tokens, &new_tokens, &runs)
}

/// Build jsdiff-compatible unified hunks from precomputed line runs.
pub fn structured_patch_hunks_from_runs_u16(
	context: Option<u32>,
	old_tokens: &[&[u16]],
	new_tokens: &[&[u16]],
	runs: &[Run],
) -> Vec<Hunk> {
	let context = context.map_or(4usize, |value| value as usize);

	// Change list with per-change line slices; the trailing sentinel mirrors
	// jsdiff's pushed empty change that flushes the final hunk.
	struct ChangeLines<'a> {
		added:   bool,
		removed: bool,
		lines:   &'a [&'a [u16]],
	}
	let mut list: Vec<ChangeLines> = Vec::with_capacity(runs.len() + 1);
	let mut old_pos = 0usize;
	let mut new_pos = 0usize;
	for run in runs {
		let count = run.count as usize;
		let lines: &[&[u16]] = if run.removed {
			let slice = &old_tokens[old_pos..old_pos + count];
			old_pos += count;
			slice
		} else {
			let slice = &new_tokens[new_pos..new_pos + count];
			new_pos += count;
			if !run.added {
				old_pos += count;
			}
			slice
		};
		list.push(ChangeLines { added: run.added, removed: run.removed, lines });
	}
	list.push(ChangeLines { added: false, removed: false, lines: &[] });

	// Hunk skeleton before the trailing-newline post-pass; lines stay `Vec<u16>`
	// so the pass below can pop terminators in place.
	struct RawHunk {
		old_start: usize,
		old_lines: usize,
		new_start: usize,
		new_lines: usize,
		lines:     Vec<Vec<u16>>,
	}
	let mut hunks: Vec<RawHunk> = Vec::new();
	let mut old_range_start = 0usize;
	let mut new_range_start = 0usize;
	let mut cur_range: Vec<Vec<u16>> = Vec::new();
	let mut old_line = 1usize;
	let mut new_line = 1usize;
	for i in 0..list.len() {
		let current = &list[i];
		if current.added || current.removed {
			// Open a hunk seeded with trailing context from the previous
			// common run.
			if old_range_start == 0 {
				old_range_start = old_line;
				new_range_start = new_line;
				if i > 0 && context > 0 {
					let prev_lines = list[i - 1].lines;
					let take = prev_lines.len().min(context);
					cur_range = prev_lines[prev_lines.len() - take..]
						.iter()
						.map(|line| prefixed_line(b' ', line))
						.collect();
					old_range_start -= cur_range.len();
					new_range_start -= cur_range.len();
				}
			}
			let marker = if current.added { b'+' } else { b'-' };
			for line in current.lines {
				cur_range.push(prefixed_line(marker, line));
			}
			if current.added {
				new_line += current.lines.len();
			} else {
				old_line += current.lines.len();
			}
		} else {
			if old_range_start != 0 {
				if current.lines.len() <= context * 2 && i + 2 < list.len() {
					// Common run small enough to join adjacent hunks.
					for line in current.lines {
						cur_range.push(prefixed_line(b' ', line));
					}
				} else {
					// Close the hunk with leading context.
					let context_size = current.lines.len().min(context);
					for line in &current.lines[..context_size] {
						cur_range.push(prefixed_line(b' ', line));
					}
					hunks.push(RawHunk {
						old_start: old_range_start,
						old_lines: old_line - old_range_start + context_size,
						new_start: new_range_start,
						new_lines: new_line - new_range_start + context_size,
						lines:     std::mem::take(&mut cur_range),
					});
					old_range_start = 0;
					new_range_start = 0;
				}
			}
			old_line += current.lines.len();
			new_line += current.lines.len();
		}
	}

	// Strip trailing newlines and add "no newline at EOF" markers.
	for hunk in &mut hunks {
		let mut i = 0;
		while i < hunk.lines.len() {
			if hunk.lines[i].last() == Some(&LF) {
				hunk.lines[i].pop();
			} else {
				hunk.lines.insert(i + 1, no_newline_marker());
				i += 1;
			}
			i += 1;
		}
	}
	hunks
		.into_iter()
		.map(|hunk| Hunk {
			old_start: hunk.old_start as u32,
			old_lines: hunk.old_lines as u32,
			new_start: hunk.new_start as u32,
			new_lines: hunk.new_lines as u32,
			lines:     hunk.lines,
		})
		.collect()
}

const fn is_word_char(cp: u32) -> bool {
	matches!(cp,
		0x30..=0x39 // 0-9
		| 0x41..=0x5A // A-Z
		| 0x5F // _
		| 0x61..=0x7A // a-z
		| 0xAD
		| 0xC0..=0xD6
		| 0xD8..=0xF6
		| 0xF8..=0x2C6
		| 0x2C8..=0x2D7
		| 0x2DE..=0x2FF
		| 0x1E00..=0x1EFF)
}

/// JavaScript's `\s` / `String.prototype.trim` whitespace set (`WhiteSpace` +
/// `LineTerminator` productions). Every member is a single UTF-16 code unit,
/// so unit-level scans here match jsdiff's code-unit-level scans exactly.
const fn is_js_whitespace(cp: u32) -> bool {
	matches!(
		cp,
		0x09 | 0x0a | 0x0b | 0x0c | 0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000
			..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff
	)
}

const fn is_ws_unit(unit: u16) -> bool {
	is_js_whitespace(unit as u32)
}

fn trim_leading_ws(s: &[u16]) -> &[u16] {
	let start = s
		.iter()
		.position(|&unit| !is_ws_unit(unit))
		.unwrap_or(s.len());
	&s[start..]
}

fn trim_trailing_ws(s: &[u16]) -> &[u16] {
	let end = s
		.iter()
		.rposition(|&unit| !is_ws_unit(unit))
		.map_or(0, |i| i + 1);
	&s[..end]
}

fn leading_ws(s: &[u16]) -> &[u16] {
	&s[..s.len() - trim_leading_ws(s).len()]
}

fn trailing_ws(s: &[u16]) -> &[u16] {
	&s[trim_trailing_ws(s).len()..]
}

fn js_trim(s: &[u16]) -> &[u16] {
	trim_trailing_ws(trim_leading_ws(s))
}

/// Iterator over `(start, code_point, unit_len)` that pairs surrogates and
/// passes unpaired surrogates through as their own code points, exactly like
/// JS regex scanning under the `u` flag.
struct CodePoints<'a> {
	text: &'a [u16],
	pos:  usize,
}

impl Iterator for CodePoints<'_> {
	type Item = (usize, u32, usize);

	fn next(&mut self) -> Option<Self::Item> {
		let &unit = self.text.get(self.pos)?;
		let start = self.pos;
		if matches!(unit, 0xd800..=0xdbff)
			&& let Some(&low) = self.text.get(start + 1)
			&& matches!(low, 0xdc00..=0xdfff)
		{
			self.pos += 2;
			let cp = 0x10000 + ((u32::from(unit & 0x3ff) << 10) | u32::from(low & 0x3ff));
			return Some((start, cp, 2));
		}
		self.pos += 1;
		Some((start, u32::from(unit), 1))
	}
}

const fn code_points(text: &[u16]) -> CodePoints<'_> {
	CodePoints { text, pos: 0 }
}

/// jsdiff `WordDiff.tokenize`: stitch whitespace runs onto adjacent word or
/// punctuation parts, duplicating interior whitespace into both neighbors.
/// Every returned token is a contiguous subslice of `text`.
fn word_tokens(text: &[u16]) -> Vec<&[u16]> {
	if text.is_empty() {
		return Vec::new();
	}
	let mut tokens: Vec<&[u16]> = Vec::with_capacity((text.len() / 4).clamp(4, 128));
	let mut prev_part: Option<(usize, usize, bool)> = None;
	let mut last_start = 0usize;
	let mut iter = code_points(text).peekable();
	while let Some((start, cp, len)) = iter.next() {
		let class = if is_word_char(cp) {
			1u8
		} else if is_js_whitespace(cp) {
			2u8
		} else {
			0u8
		};
		let mut end = start + len;
		if class != 0 {
			while let Some(&(_, next_cp, next_len)) = iter.peek() {
				let same = if class == 1 {
					is_word_char(next_cp)
				} else {
					is_js_whitespace(next_cp)
				};
				if !same {
					break;
				}
				end += next_len;
				iter.next();
			}
		}
		let part_is_ws = class == 2;
		if part_is_ws {
			if prev_part.is_none() {
				tokens.push(&text[start..end]);
				last_start = start;
			} else {
				*tokens
					.last_mut()
					.expect("tokens non-empty after first part") = &text[last_start..end];
			}
		} else if let Some((prev_start, prev_end, true)) = prev_part {
			let last = tokens
				.last_mut()
				.expect("tokens non-empty after whitespace part");
			if last.len() == prev_end - prev_start {
				*last = &text[last_start..end];
			} else {
				tokens.push(&text[prev_start..end]);
				last_start = prev_start;
			}
		} else {
			tokens.push(&text[start..end]);
			last_start = start;
		}
		prev_part = Some((start, end, part_is_ws));
	}
	tokens
}

/// jsdiff `WordDiff.join`: concatenate, stripping leading whitespace from
/// every token after the first.
fn word_join(tokens: &[&[u16]]) -> Vec<u16> {
	let Some((&first, rest)) = tokens.split_first() else {
		return Vec::new();
	};
	let cap = first.len()
		+ rest
			.iter()
			.map(|token| trim_leading_ws(token).len())
			.sum::<usize>();
	let mut out = Vec::with_capacity(cap);
	out.extend_from_slice(first);
	for token in rest {
		out.extend_from_slice(trim_leading_ws(token));
	}
	out
}

fn longest_common_prefix<'a>(a: &'a [u16], b: &[u16]) -> &'a [u16] {
	let len = a.iter().zip(b).take_while(|(x, y)| x == y).count();
	&a[..len]
}

fn longest_common_suffix<'a>(a: &'a [u16], b: &[u16]) -> &'a [u16] {
	let len = a
		.iter()
		.rev()
		.zip(b.iter().rev())
		.take_while(|(x, y)| x == y)
		.count();
	&a[a.len() - len..]
}

/// jsdiff `maximumOverlap`: the longest prefix of `b` that is also a suffix
/// of `a`, via the KMP failure function over code units.
fn maximum_overlap<'a>(a: &[u16], b: &'a [u16]) -> &'a [u16] {
	let start_a = a.len().saturating_sub(b.len());
	let end_b = b.len().min(a.len());
	if end_b == 0 {
		return &[];
	}
	if end_b == 1 {
		return if a.last() == b.first() { &b[..1] } else { &[] };
	}
	let mut stack_map = [0usize; 64];
	let mut heap_map;
	let map = if end_b <= stack_map.len() {
		&mut stack_map[..end_b]
	} else {
		heap_map = vec![0usize; end_b];
		heap_map.as_mut_slice()
	};
	let mut k = 0usize;
	for j in 1..end_b {
		if b[j] == b[k] {
			map[j] = map[k];
		} else {
			map[j] = k;
		}
		while k > 0 && b[j] != b[k] {
			k = map[k];
		}
		if b[j] == b[k] {
			k += 1;
		}
	}
	k = 0;
	for &unit in &a[start_a..] {
		while k > 0 && unit != b[k] {
			k = map[k];
		}
		if unit == b[k] {
			k += 1;
		}
	}
	&b[..k]
}

/// jsdiff `dedupeWhitespaceInChangeObjects` (no segmenter): trim whitespace
/// that the tokenizer duplicated across a keep/delete/insert boundary.
fn dedupe_whitespace(
	changes: &mut [Change<Vec<u16>>],
	start_keep: Option<usize>,
	deletion: Option<usize>,
	insertion: Option<usize>,
	end_keep: Option<usize>,
) {
	match (deletion, insertion) {
		(Some(del), Some(ins)) => {
			let old_ws_prefix_len = leading_ws(&changes[del].value).len();
			let old_ws_suffix_len = trailing_ws(&changes[del].value).len();
			let new_ws_prefix_len = leading_ws(&changes[ins].value).len();
			let new_ws_suffix_len = trailing_ws(&changes[ins].value).len();
			let (common_ws_suffix_len, end_has_prefix) = if let Some(end) = end_keep {
				let del_v = &changes[del].value;
				let ins_v = &changes[ins].value;
				let new_ws_suffix = &ins_v[ins_v.len() - new_ws_suffix_len..];
				let has_prefix = changes[end].value.starts_with(new_ws_suffix);
				let common =
					longest_common_suffix(&del_v[del_v.len() - old_ws_suffix_len..], new_ws_suffix)
						.len();
				(common, has_prefix)
			} else {
				(0, true)
			};
			if let Some(start) = start_keep {
				let common_ws_prefix_len = longest_common_prefix(
					&changes[del].value[..old_ws_prefix_len],
					&changes[ins].value[..new_ws_prefix_len],
				)
				.len();
				assert!(
					changes[start]
						.value
						.ends_with(&changes[ins].value[..new_ws_prefix_len]),
					"value must end with recorded suffix"
				);
				let trim_start = new_ws_prefix_len - common_ws_prefix_len;
				let start_len = changes[start].value.len();
				changes[start].value.truncate(start_len - trim_start);
				if common_ws_prefix_len > 0 {
					changes[del].value.drain(..common_ws_prefix_len);
					changes[ins].value.drain(..common_ws_prefix_len);
				}
			}
			if let Some(end) = end_keep {
				assert!(end_has_prefix, "value must start with recorded prefix");
				let trim_end = new_ws_suffix_len - common_ws_suffix_len;
				if trim_end > 0 {
					changes[end].value.drain(..trim_end);
				}
				let del_len = changes[del].value.len();
				assert!(del_len >= common_ws_suffix_len, "value must end with recorded suffix");
				changes[del].value.truncate(del_len - common_ws_suffix_len);
				let ins_len = changes[ins].value.len();
				assert!(ins_len >= common_ws_suffix_len, "value must end with recorded suffix");
				changes[ins].value.truncate(ins_len - common_ws_suffix_len);
			}
		},
		(None, Some(ins)) => {
			if start_keep.is_some() {
				let ws_len = leading_ws(&changes[ins].value).len();
				if ws_len > 0 {
					changes[ins].value.drain(..ws_len);
				}
			}
			if let Some(end) = end_keep {
				let ws_len = leading_ws(&changes[end].value).len();
				if ws_len > 0 {
					changes[end].value.drain(..ws_len);
				}
			}
		},
		(Some(del), None) => match (start_keep, end_keep) {
			(Some(start), Some(end)) => {
				let new_ws_full_len = leading_ws(&changes[end].value).len();
				let del_ws_start_len = leading_ws(&changes[del].value).len();
				let del_ws_end_len = trailing_ws(&changes[del].value).len();
				let new_ws_start_len = longest_common_prefix(
					&changes[end].value[..new_ws_full_len],
					&changes[del].value[..del_ws_start_len],
				)
				.len();
				let new_ws_end_len = {
					let del_v = &changes[del].value;
					longest_common_suffix(
						&changes[end].value[new_ws_start_len..new_ws_full_len],
						&del_v[del_v.len() - del_ws_end_len..],
					)
					.len()
				};
				assert!(
					changes[start]
						.value
						.ends_with(&changes[end].value[..new_ws_full_len]),
					"value must end with recorded suffix"
				);
				if new_ws_start_len > 0 {
					changes[del].value.drain(..new_ws_start_len);
				}
				let del_len = changes[del].value.len();
				assert!(del_len >= new_ws_end_len, "value must end with recorded suffix");
				changes[del].value.truncate(del_len - new_ws_end_len);
				let trim_end = new_ws_full_len - new_ws_end_len;
				if trim_end > 0 {
					changes[end].value.drain(..trim_end);
				}
				let start_len = changes[start].value.len();
				changes[start].value.truncate(start_len - new_ws_end_len);
			},
			(None, Some(end)) => {
				let overlap_len = {
					let end_keep_ws_prefix = leading_ws(&changes[end].value);
					let deletion_ws_suffix = trailing_ws(&changes[del].value);
					maximum_overlap(deletion_ws_suffix, end_keep_ws_prefix).len()
				};
				let del_len = changes[del].value.len();
				changes[del].value.truncate(del_len - overlap_len);
			},
			(Some(start), None) => {
				let overlap_len = {
					let start_keep_ws_suffix = trailing_ws(&changes[start].value);
					let deletion_ws_prefix = leading_ws(&changes[del].value);
					maximum_overlap(start_keep_ws_suffix, deletion_ws_prefix).len()
				};
				if overlap_len > 0 {
					changes[del].value.drain(..overlap_len);
				}
			},
			(None, None) => {},
		},
		(None, None) => {},
	}
}

/// jsdiff `WordDiff.postProcess` under default options.
fn word_post_process(changes: &mut [Change<Vec<u16>>]) {
	let mut last_keep: Option<usize> = None;
	let mut insertion: Option<usize> = None;
	let mut deletion: Option<usize> = None;
	for i in 0..changes.len() {
		if changes[i].added {
			insertion = Some(i);
		} else if changes[i].removed {
			deletion = Some(i);
		} else {
			if insertion.is_some() || deletion.is_some() {
				dedupe_whitespace(changes, last_keep, deletion, insertion, Some(i));
			}
			last_keep = Some(i);
			insertion = None;
			deletion = None;
		}
	}
	if insertion.is_some() || deletion.is_some() {
		dedupe_whitespace(changes, last_keep, deletion, insertion, None);
	}
}

/// Word diff with jsdiff `diffWords` semantics over UTF-16 code units.
pub fn diff_words_u16(old_text: &[u16], new_text: &[u16]) -> Vec<Change<Vec<u16>>> {
	if old_text == new_text {
		let tokens = word_tokens(new_text);
		return if tokens.is_empty() {
			Vec::new()
		} else {
			let count = u32::try_from(tokens.len()).expect("token count exceeded u32::MAX");
			vec![Change { value: new_text.to_vec(), count, added: false, removed: false }]
		};
	}
	let old_tokens = word_tokens(old_text);
	let new_tokens = word_tokens(new_text);
	// Equality is whitespace-insensitive: intern by trimmed text.
	let prefix = old_tokens
		.iter()
		.zip(new_tokens.iter())
		.take_while(|&(&a, &b)| js_trim(a) == js_trim(b))
		.count();
	if prefix == old_tokens.len() && prefix == new_tokens.len() {
		let count = u32::try_from(prefix).expect("token count exceeded u32::MAX");
		return if count == 0 {
			Vec::new()
		} else {
			vec![Change { value: new_text.to_vec(), count, added: false, removed: false }]
		};
	}
	let (old_ids, new_ids) = intern_iter(
		old_tokens[prefix..].iter().map(|&token| js_trim(token)),
		new_tokens[prefix..].iter().map(|&token| js_trim(token)),
	);
	let runs = prepend_common_run(myers_diff(&old_ids, &new_ids), prefix);
	let mut changes = build_changes(&runs, &old_tokens, &new_tokens, word_join);
	word_post_process(&mut changes);
	changes
}

#[cfg(test)]
mod tests {
	use super::*;

	fn u16s(text: &str) -> Vec<u16> {
		text.encode_utf16().collect()
	}

	fn lines(old: &str, new: &str) -> Vec<(String, bool, bool)> {
		diff_lines_u16(&u16s(old), &u16s(new))
			.into_iter()
			.map(|change| (String::from_utf16(&change.value).unwrap(), change.added, change.removed))
			.collect()
	}

	#[test]
	fn line_diff_replaces_middle_line() {
		assert_eq!(lines("a\nb\nc\n", "a\nx\nc\n"), vec![
			("a\n".into(), false, false),
			("b\n".into(), false, true),
			("x\n".into(), true, false),
			("c\n".into(), false, false),
		]);
	}

	#[test]
	fn line_diff_treats_missing_trailing_newline_as_distinct() {
		assert_eq!(lines("a\nb", "a\nb\n"), vec![
			("a\n".into(), false, false),
			("b".into(), false, true),
			("b\n".into(), true, false),
		]);
	}

	#[test]
	fn utf8_and_utf16_line_changes_agree_for_ascii() {
		let old = "a\nb\nc\n";
		let new = "a\nx\nc\n";
		let utf8 = line_changes_str(old, new);
		let utf16 = diff_lines_u16(&u16s(old), &u16s(new));
		let utf16_shaped: Vec<Change<String>> = utf16
			.into_iter()
			.map(|change| Change {
				value:   String::from_utf16(&change.value).unwrap(),
				count:   change.count,
				added:   change.added,
				removed: change.removed,
			})
			.collect();
		assert_eq!(utf8, utf16_shaped);
	}

	#[test]
	fn common_runs_take_values_from_new_tokens() {
		let old = String::from("same");
		let new = String::from("same");
		let old_tokens = [old.as_str()];
		let new_tokens = [new.as_str()];
		let changes = build_changes(
			&[Run { count: 1, added: false, removed: false }],
			&old_tokens,
			&new_tokens,
			|tokens| tokens[0].as_ptr(),
		);
		assert_eq!(changes[0].value, new.as_ptr());
		assert_ne!(changes[0].value, old.as_ptr());
		assert_eq!(line_changes_str(&old, &new)[0].value, new);
	}

	#[test]
	fn structured_patch_marks_missing_eof_newline() {
		let hunks = structured_patch_hunks_u16(&u16s("a\nb"), &u16s("a\nc"), Some(3));
		assert_eq!(hunks.len(), 1);
		let body: Vec<String> = hunks[0]
			.lines
			.iter()
			.map(|line| String::from_utf16(line).unwrap())
			.collect();
		assert_eq!(body, vec![
			" a",
			"-b",
			"\\ No newline at end of file",
			"+c",
			"\\ No newline at end of file"
		]);
	}

	#[test]
	fn word_diff_dedupes_boundary_whitespace() {
		let changes = diff_words_u16(&u16s("foo bar baz"), &u16s("foo qux baz"));
		let shaped: Vec<(String, bool, bool)> = changes
			.into_iter()
			.map(|change| (String::from_utf16(&change.value).unwrap(), change.added, change.removed))
			.collect();
		assert_eq!(shaped, vec![
			("foo ".into(), false, false),
			("bar".into(), false, true),
			("qux".into(), true, false),
			(" baz".into(), false, false),
		]);
	}

	#[test]
	fn line_runs_preserve_empty_lines() {
		let old = u16s("a\n\nb");
		let new = u16s("a\n\nc");
		let runs = line_runs_u16(&old, &new);
		let shaped: Vec<(u32, bool, bool)> = runs
			.into_iter()
			.map(|run| (run.count, run.added, run.removed))
			.collect();
		assert_eq!(shaped, vec![(2, false, false), (1, false, true), (1, true, false)]);
	}

	#[test]
	fn unpaired_surrogates_diff_as_distinct_content() {
		let old = [0x61, 0xd800, LF];
		let new = [0x61, 0xd801, LF];
		let shaped: Vec<(Vec<u16>, bool, bool)> = diff_lines_u16(&old, &new)
			.into_iter()
			.map(|change| (change.value, change.added, change.removed))
			.collect();
		assert_eq!(shaped, vec![(old.to_vec(), false, true), (new.to_vec(), true, false)]);
	}

	#[test]
	fn word_scan_keeps_lone_surrogate_before_astral_pair_separate() {
		let old: Vec<u16> = [0xd800, 0xd83d, 0xde80].to_vec();
		let new: Vec<u16> = [0xd800, 0x78].to_vec();
		let shaped: Vec<(Vec<u16>, bool, bool)> = diff_words_u16(&old, &new)
			.into_iter()
			.map(|change| (change.value, change.added, change.removed))
			.collect();
		assert_eq!(shaped, vec![
			(vec![0xd800], false, false),
			(vec![0xd83d, 0xde80], false, true),
			(vec![0x78], true, false),
		]);
	}

	#[test]
	fn fx_hasher_and_intern_produce_dense_deterministic_ids() {
		let mut a = FxHasher::default();
		let mut b = FxHasher::default();
		a.write(b"alpha beta gamma delta");
		b.write(b"alpha beta gamma delta");
		assert_eq!(a.finish(), b.finish());

		let mut c = FxHasher::default();
		c.write_usize(3);
		c.write_u32(42);
		c.write_u16(7);
		c.write_u8(1);
		let mut d = FxHasher::default();
		d.write_usize(3);
		d.write_u32(42);
		d.write_u16(7);
		d.write_u8(1);
		assert_eq!(c.finish(), d.finish());

		let old = ["foo", "bar", "foo", "baz"];
		let new = ["baz", "qux", "bar", "quux", "foo"];
		let (old_ids, new_ids) = intern(&old, &new);
		assert_eq!(old_ids, vec![0, 1, 0, 2]);
		assert_eq!(new_ids, vec![2, 3, 1, 4, 0]);

		let (empty_old, empty_new) = intern::<&str>(&[], &[]);
		assert!(empty_old.is_empty());
		assert!(empty_new.is_empty());

		let u16_old = [u16s("a"), u16s("b"), u16s("a")];
		let u16_new = [u16s("c"), u16s("b"), u16s("d")];
		let u16_old_refs: Vec<&[u16]> = u16_old.iter().map(Vec::as_slice).collect();
		let u16_new_refs: Vec<&[u16]> = u16_new.iter().map(Vec::as_slice).collect();
		let (u_old_ids, u_new_ids) = intern(&u16_old_refs, &u16_new_refs);
		assert_eq!(u_old_ids, vec![0, 1, 0]);
		assert_eq!(u_new_ids, vec![2, 1, 3]);
	}

	#[test]
	fn myers_arena_grows_best_and_preserves_shared_prefixes() {
		let old: Vec<u32> = (0..600).collect();
		let new: Vec<u32> = (600..1200).collect();
		let runs = myers_diff(&old, &new);
		assert_eq!(runs, vec![Run { count: 600, added: false, removed: true }, Run {
			count:   600,
			added:   true,
			removed: false,
		},]);

		let identical = myers_diff(&old, &old);
		assert_eq!(identical, vec![Run { count: 600, added: false, removed: false }]);

		let empty: Vec<u32> = Vec::new();
		assert!(myers_diff(&empty, &empty).is_empty());
	}

	#[test]
	fn word_tokens_zero_copy_preserves_leading_and_trailing_whitespace() {
		assert!(word_tokens(&[]).is_empty());
		assert_eq!(word_tokens(&u16s("   ")), vec![u16s("   ").as_slice()]);
		assert_eq!(word_tokens(&u16s("  alpha  beta ")), vec![
			u16s("  alpha  ").as_slice(),
			u16s("  beta ").as_slice(),
		]);
		assert_eq!(word_tokens(&u16s("a,b")), vec![
			u16s("a").as_slice(),
			u16s(",").as_slice(),
			u16s("b").as_slice(),
		]);
	}

	#[test]
	fn word_diff_handles_whitespace_only_changes_and_long_overlaps() {
		let ws_only = diff_words_u16(&u16s("foo  bar"), &u16s("foo\t bar"));
		assert_eq!(ws_only.len(), 1);
		assert_eq!(String::from_utf16(&ws_only[0].value).unwrap(), "foo\t bar");
		assert_eq!((ws_only[0].count, ws_only[0].added, ws_only[0].removed), (2, false, false));

		// Deletion between two kept runs exercises (Some(del), None) => (Some, Some).
		let mid_del: Vec<(String, bool, bool)> = diff_words_u16(&u16s("a  b  c"), &u16s("a  c"))
			.into_iter()
			.map(|c| (String::from_utf16(&c.value).unwrap(), c.added, c.removed))
			.collect();
		assert_eq!(mid_del, vec![
			("a  ".into(), false, false),
			("b  ".into(), false, true),
			("c".into(), false, false),
		]);

		// Long whitespace (>64 code units) exercises the heap fallback in
		// maximum_overlap.
		let long_ws = " ".repeat(80);
		let old = format!("alpha{long_ws}beta");
		let new = format!("{long_ws}beta");
		let leading_del: Vec<(String, bool, bool)> = diff_words_u16(&u16s(&old), &u16s(&new))
			.into_iter()
			.map(|c| (String::from_utf16(&c.value).unwrap(), c.added, c.removed))
			.collect();
		assert_eq!(leading_del, vec![
			("alpha".into(), false, true),
			(format!("{long_ws}beta"), false, false),
		]);
	}
}
