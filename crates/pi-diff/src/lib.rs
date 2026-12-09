// Vendored from oh-my-pi (MIT) crates/pi-diff/src/lib.rs @
// a85bd5228d9f0f619deade1db78fa49420a721e1. Local modifications: compacting
// flat `ComponentNode` arena in Myers diff, identical/common-prefix fast paths,
// and zero-copy slice word tokenization.

//! jsdiff-compatible diff primitives without an FFI dependency.
//!
//! The Myers O(ND) core and line, word, and structured-patch helpers preserve
//! jsdiff v9's default tie-breaking and change coalescing. UTF-16 entry points
//! operate on JavaScript code units, while UTF-8 line helpers serve native Rust
//! callers with the same token and run semantics.

use std::{collections::HashMap, hash::Hash};

/// UTF-16 code unit for `\n`.
const LF: u16 = 0x000a;

/// Sentinel index for the empty component chain head in [`ComponentNode`].
const NONE_NODE: u32 = u32::MAX;

/// Minimum arena node count before running a mark-and-compact reclamation pass.
const ARENA_GC_MIN_THRESHOLD: usize = 16_384;

/// Observer hook for Myers arena telemetry (zero-sized no-op in production).
trait ArenaObserver {
	fn on_round_end(&mut self, arena_len: usize, arena_cap: usize);
	fn on_compact(&mut self, live_nodes: usize);
}

struct NoopObserver;

impl ArenaObserver for NoopObserver {
	#[inline]
	fn on_round_end(&mut self, _arena_len: usize, _arena_cap: usize) {}

	#[inline]
	fn on_compact(&mut self, _live_nodes: usize) {}
}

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

/// Reclaim unreachable arena nodes by marking chains reachable from the live
/// frontier (`active_lo..=active_hi`, step 2) and compacting live nodes in
/// ascending index order. Because every node's `prev` index is strictly less
/// than its own index, the forward compaction pass remaps `prev` in place and
/// preserves topological order across repeated compactions.
#[cold]
#[inline(never)]
fn compact_arena(
	arena: &mut Vec<ComponentNode>,
	best: &mut [PathState],
	offset: isize,
	active_lo: isize,
	active_hi: isize,
	remap: &mut Vec<u32>,
) -> usize {
	// Clear every slot outside the just-written frontier so retired diagonals
	// from earlier rounds neither keep dead chains live nor retain stale
	// pre-compaction arena indices.
	for (idx, slot) in best.iter_mut().enumerate() {
		let diag = idx as isize - offset;
		if diag < active_lo || diag > active_hi || ((diag ^ active_lo) & 1) != 0 {
			*slot = PathState::EMPTY;
		}
	}

	let len = arena.len();
	remap.clear();
	remap.resize(len, NONE_NODE);

	// Mark all nodes reachable from the live frontier.
	let mut diag = active_lo;
	while diag <= active_hi {
		let mut cursor = best[(diag + offset) as usize].last;
		while cursor != NONE_NODE && remap[cursor as usize] == NONE_NODE {
			remap[cursor as usize] = 0;
			cursor = arena[cursor as usize].prev;
		}
		diag += 2;
	}

	// Compact live nodes in ascending order (`node.prev < read` guarantees
	// `remap[node.prev]` already holds its compacted index).
	let mut write = 0u32;
	for read in 0..len {
		if remap[read] != NONE_NODE {
			let mut node = arena[read];
			if node.prev != NONE_NODE {
				let new_prev = remap[node.prev as usize];
				debug_assert!(new_prev < write, "arena must stay topologically ordered");
				node.prev = new_prev;
			}
			arena[write as usize] = node;
			remap[read] = write;
			write += 1;
		}
	}
	arena.truncate(write as usize);

	// Rewrite live frontier heads to compacted indices.
	let mut diag = active_lo;
	while diag <= active_hi {
		let slot = &mut best[(diag + offset) as usize];
		if slot.last != NONE_NODE {
			let new_last = remap[slot.last as usize];
			debug_assert!(new_last < write, "remapped frontier head out of bounds");
			slot.last = new_last;
		}
		diag += 2;
	}

	write as usize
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
	myers_diff_observed(old, new, ARENA_GC_MIN_THRESHOLD, &mut NoopObserver)
}

fn myers_diff_observed(
	old: &[u32],
	new: &[u32],
	min_gc_threshold: usize,
	observer: &mut impl ArenaObserver,
) -> Vec<Run> {
	let old_len = old.len() as isize;
	let new_len = new.len() as isize;

	// Seed edit length 0: the content may start (or finish) with common tokens.
	let seed_limit = old.len().min(new.len());
	let mut seed_common = 0usize;
	while seed_common < seed_limit && old[seed_common] == new[seed_common] {
		seed_common += 1;
	}
	if seed_common == old.len() || seed_common == new.len() {
		if old.is_empty() && new.is_empty() {
			return Vec::new();
		}
		let mut runs = Vec::with_capacity(2);
		if seed_common > 0 {
			let count = u32::try_from(seed_common).expect("common run length exceeded u32::MAX");
			runs.push(Run { count, added: false, removed: false });
		}
		if old.len() > seed_common {
			let count =
				u32::try_from(old.len() - seed_common).expect("removed run length exceeded u32::MAX");
			runs.push(Run { count, added: false, removed: true });
		} else if new.len() > seed_common {
			let count =
				u32::try_from(new.len() - seed_common).expect("added run length exceeded u32::MAX");
			runs.push(Run { count, added: true, removed: false });
		}
		return runs;
	}

	let min_gc_threshold = min_gc_threshold.clamp(1, (NONE_NODE as usize) - 1);
	let max_edit = old_len + new_len;
	let mut arena = Vec::with_capacity((old.len() + new.len()).min(4096));
	let mut remap: Vec<u32> = Vec::new();
	let mut gc_threshold = min_gc_threshold;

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
				new_half = new_half.min(old.len().max(new.len()).saturating_add(1).max(needed_half));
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
				observer.on_round_end(arena.len(), arena.capacity());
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
		observer.on_round_end(arena.len(), arena.capacity());
		let trigger = gc_threshold.max(best.len()).min((NONE_NODE as usize) - 1);
		if arena.len() >= trigger && diagonal > lo_diag {
			let live = compact_arena(&mut arena, &mut best, offset, lo_diag, diagonal - 2, &mut remap);
			observer.on_compact(live);
			gc_threshold = live
				.saturating_mul(2)
				.clamp(min_gc_threshold, (NONE_NODE as usize) - 1);
		}
		edit_length += 1;
	}
	unreachable!("Myers diff terminates within oldLen + newLen edits")
}

fn intern_iter<T: Eq + Hash + Copy>(
	old: impl ExactSizeIterator<Item = T>,
	new: impl ExactSizeIterator<Item = T>,
) -> (Vec<u32>, Vec<u32>) {
	#[inline]
	fn assign<T: Eq + Hash + Copy>(ids: &mut HashMap<T, u32>, token: T) -> u32 {
		let next = ids.len() as u32;
		*ids.entry(token).or_insert(next)
	}
	let cap = old
		.len()
		.max(new.len())
		.saturating_add(old.len().min(new.len()) / 4);
	// Keep the standard library's keyed RandomState hasher so untrusted text
	// cannot trigger deterministic hash-flooding collisions.
	let mut ids: HashMap<T, u32> = HashMap::with_capacity(cap);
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
	fn intern_produces_dense_deterministic_ids() {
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
	fn intern_and_diff_lines_resist_fxhash_collision_flood() {
		// Regression test for deterministic FxHash low-16-bit bucket collisions:
		// 45,000 distinct 4-unit UTF-16 lines `[0x0061, CJK_1, CJK_2, LF]` (~360 KB)
		// all share the same low 16 bits in a 64-bit little-endian word, so a
		// non-keyed multiplicative FxHasher collides every entry in a 65,536-bucket
		// table. Mutating line 0 ensures `diff_line_tokens` has zero common prefix
		// and hashes all 45,000 lines through `intern_iter`.
		const ROWS: u16 = 225;
		const COLS: u16 = 200;
		const TOTAL_LINES: usize = (ROWS as usize) * (COLS as usize);

		let mut old_text = Vec::with_capacity(TOTAL_LINES * 4);
		for i in 0..ROWS {
			for j in 0..COLS {
				old_text.extend_from_slice(&[0x0061, 0x4e00 + i, 0x4e00 + j, LF]);
			}
		}
		let mut new_text = old_text.clone();
		new_text[0] = 0x0062;

		let old_lines = line_tokens_u16(&old_text);
		let new_lines = line_tokens_u16(&new_text);
		assert_eq!(old_lines.len(), TOTAL_LINES);
		assert_eq!(new_lines.len(), TOTAL_LINES);

		let (old_ids, new_ids) = intern(&old_lines, &new_lines);
		assert_eq!(old_ids.len(), TOTAL_LINES);
		assert_eq!(new_ids.len(), TOTAL_LINES);
		assert_eq!(old_ids[0], 0);
		assert_eq!(old_ids[TOTAL_LINES - 1], (TOTAL_LINES - 1) as u32);
		assert_eq!(new_ids[0], TOTAL_LINES as u32);
		assert_eq!(new_ids[1], 1);
		assert_eq!(new_ids[TOTAL_LINES - 1], (TOTAL_LINES - 1) as u32);

		let changes = diff_lines_u16(&old_text, &new_text);
		assert_eq!(changes.len(), 3);
		assert_eq!(changes[0], Change {
			value:   old_text[..4].to_vec(),
			count:   1,
			added:   false,
			removed: true,
		});
		assert_eq!(changes[1], Change {
			value:   new_text[..4].to_vec(),
			count:   1,
			added:   true,
			removed: false,
		});
		assert_eq!(changes[2].count, (TOTAL_LINES - 1) as u32);
		assert!(!changes[2].added);
		assert!(!changes[2].removed);
		assert_eq!(changes[2].value, old_text[4..]);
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

	// --- Reference (pre-arena / Vec-per-token) oracle implementations ---

	struct RefComponent {
		count:   usize,
		added:   bool,
		removed: bool,
		prev:    Option<std::rc::Rc<Self>>,
	}

	struct RefPathState {
		old_pos: isize,
		last:    Option<std::rc::Rc<RefComponent>>,
	}

	fn ref_extract_common(
		path: &mut RefPathState,
		new: &[u32],
		old: &[u32],
		diagonal: isize,
	) -> isize {
		let new_len = new.len() as isize;
		let old_len = old.len() as isize;
		let mut old_pos = path.old_pos;
		let mut new_pos = old_pos - diagonal;
		let mut common = 0usize;
		while new_pos + 1 < new_len
			&& old_pos + 1 < old_len
			&& old[(old_pos + 1) as usize] == new[(new_pos + 1) as usize]
		{
			new_pos += 1;
			old_pos += 1;
			common += 1;
		}
		if common > 0 {
			path.last = Some(std::rc::Rc::new(RefComponent {
				count:   common,
				added:   false,
				removed: false,
				prev:    path.last.take(),
			}));
		}
		path.old_pos = old_pos;
		new_pos
	}

	fn ref_add_to_path(
		path: &RefPathState,
		added: bool,
		removed: bool,
		old_pos_inc: isize,
	) -> RefPathState {
		match &path.last {
			Some(last) if last.added == added && last.removed == removed => RefPathState {
				old_pos: path.old_pos + old_pos_inc,
				last:    Some(std::rc::Rc::new(RefComponent {
					count: last.count + 1,
					added,
					removed,
					prev: last.prev.clone(),
				})),
			},
			_ => RefPathState {
				old_pos: path.old_pos + old_pos_inc,
				last:    Some(std::rc::Rc::new(RefComponent {
					count: 1,
					added,
					removed,
					prev: path.last.clone(),
				})),
			},
		}
	}

	fn ref_build_runs(last: Option<std::rc::Rc<RefComponent>>) -> Vec<Run> {
		let mut runs = Vec::new();
		let mut cursor = last.as_deref();
		while let Some(component) = cursor {
			runs.push(Run {
				count:   component.count as u32,
				added:   component.added,
				removed: component.removed,
			});
			cursor = component.prev.as_deref();
		}
		runs.reverse();
		runs
	}

	/// Verbatim reference `Rc<Component>` Myers O(ND) diff used before the flat
	/// arena rewrite.
	fn ref_myers_diff(old: &[u32], new: &[u32]) -> Vec<Run> {
		let old_len = old.len() as isize;
		let new_len = new.len() as isize;
		let max_edit = old_len + new_len;
		let offset = max_edit + 1;
		let mut best: Vec<Option<RefPathState>> = Vec::new();
		best.resize_with((2 * max_edit + 3) as usize, || None);

		let mut seed = RefPathState { old_pos: -1, last: None };
		let seed_new_pos = ref_extract_common(&mut seed, new, old, 0);
		if seed.old_pos + 1 >= old_len && seed_new_pos + 1 >= new_len {
			return ref_build_runs(seed.last);
		}
		best[offset as usize] = Some(seed);

		let mut min_diagonal = isize::MIN;
		let mut max_diagonal = isize::MAX;
		let mut edit_length: isize = 1;
		while edit_length <= max_edit {
			let mut diagonal = min_diagonal.max(-edit_length);
			while diagonal <= max_diagonal.min(edit_length) {
				let idx = (diagonal + offset) as usize;
				let remove_path = best[idx - 1].take();
				let add_path_old_pos = best[idx + 1].as_ref().map(|path| path.old_pos);
				let can_add = add_path_old_pos.is_some_and(|old_pos| {
					let add_new_pos = old_pos - diagonal;
					add_new_pos >= 0 && add_new_pos < new_len
				});
				let can_remove = remove_path
					.as_ref()
					.is_some_and(|path| path.old_pos + 1 < old_len);
				if !can_add && !can_remove {
					best[idx] = None;
					diagonal += 2;
					continue;
				}
				let mut base_path = if !can_remove
					|| (can_add
						&& remove_path.as_ref().is_some_and(|path| {
							add_path_old_pos.is_some_and(|add_old| path.old_pos < add_old)
						})) {
					ref_add_to_path(best[idx + 1].as_ref().expect("live add path"), true, false, 0)
				} else {
					ref_add_to_path(remove_path.as_ref().expect("live remove path"), false, true, 1)
				};
				let new_pos = ref_extract_common(&mut base_path, new, old, diagonal);
				if base_path.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
					return ref_build_runs(base_path.last);
				}
				if base_path.old_pos + 1 >= old_len {
					max_diagonal = max_diagonal.min(diagonal - 1);
				}
				if new_pos + 1 >= new_len {
					min_diagonal = min_diagonal.max(diagonal + 1);
				}
				best[idx] = Some(base_path);
				diagonal += 2;
			}
			edit_length += 1;
		}
		unreachable!("Myers diff terminates within oldLen + newLen edits")
	}

	/// Verbatim reference token interner from before the arena rewrite.
	fn ref_intern<T: Eq + Hash + Copy>(old: &[T], new: &[T]) -> (Vec<u32>, Vec<u32>) {
		fn assign<T: Eq + Hash + Copy>(ids: &mut HashMap<T, u32>, token: T) -> u32 {
			let next = ids.len() as u32;
			*ids.entry(token).or_insert(next)
		}
		let mut ids = HashMap::with_capacity(old.len() + new.len());
		let old_ids = old
			.iter()
			.copied()
			.map(|token| assign(&mut ids, token))
			.collect();
		let new_ids = new
			.iter()
			.copied()
			.map(|token| assign(&mut ids, token))
			.collect();
		(old_ids, new_ids)
	}

	/// Verbatim reference `Vec<u16>` word tokenizer used before zero-copy
	/// slices.
	fn ref_word_tokens(text: &[u16]) -> Vec<Vec<u16>> {
		let mut parts: Vec<&[u16]> = Vec::new();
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
			parts.push(&text[start..end]);
		}
		let mut tokens: Vec<Vec<u16>> = Vec::with_capacity(parts.len());
		let mut prev_part: Option<&[u16]> = None;
		for part in parts {
			let part_is_ws = part.first().is_some_and(|&unit| is_ws_unit(unit));
			if part_is_ws {
				if prev_part.is_none() {
					tokens.push(part.to_vec());
				} else {
					tokens
						.last_mut()
						.expect("tokens non-empty after first part")
						.extend_from_slice(part);
				}
			} else if let Some(prev) =
				prev_part.filter(|p| p.first().is_some_and(|&unit| is_ws_unit(unit)))
			{
				if tokens.last().is_some_and(|last| last.as_slice() == prev) {
					tokens
						.last_mut()
						.expect("checked non-empty")
						.extend_from_slice(part);
				} else {
					let mut token = Vec::with_capacity(prev.len() + part.len());
					token.extend_from_slice(prev);
					token.extend_from_slice(part);
					tokens.push(token);
				}
			} else {
				tokens.push(part.to_vec());
			}
			prev_part = Some(part);
		}
		tokens
	}

	fn ref_remove_prefix(s: &[u16], prefix: &[u16]) -> Vec<u16> {
		s.strip_prefix(prefix)
			.expect("value must start with recorded prefix")
			.to_vec()
	}

	fn ref_remove_suffix(s: &[u16], suffix: &[u16]) -> Vec<u16> {
		s.strip_suffix(suffix)
			.expect("value must end with recorded suffix")
			.to_vec()
	}

	fn ref_replace_prefix(s: &[u16], old_prefix: &[u16], new_prefix: &[u16]) -> Vec<u16> {
		let rest = s
			.strip_prefix(old_prefix)
			.expect("value must start with recorded prefix");
		let mut out = Vec::with_capacity(new_prefix.len() + rest.len());
		out.extend_from_slice(new_prefix);
		out.extend_from_slice(rest);
		out
	}

	fn ref_replace_suffix(s: &[u16], old_suffix: &[u16], new_suffix: &[u16]) -> Vec<u16> {
		let rest = s
			.strip_suffix(old_suffix)
			.expect("value must end with recorded suffix");
		let mut out = Vec::with_capacity(rest.len() + new_suffix.len());
		out.extend_from_slice(rest);
		out.extend_from_slice(new_suffix);
		out
	}

	fn ref_dedupe_whitespace(
		changes: &mut [Change<Vec<u16>>],
		start_keep: Option<usize>,
		deletion: Option<usize>,
		insertion: Option<usize>,
		end_keep: Option<usize>,
	) {
		match (deletion, insertion) {
			(Some(del), Some(ins)) => {
				let old_ws_prefix = leading_ws(&changes[del].value).to_vec();
				let old_ws_suffix = trailing_ws(&changes[del].value).to_vec();
				let new_ws_prefix = leading_ws(&changes[ins].value).to_vec();
				let new_ws_suffix = trailing_ws(&changes[ins].value).to_vec();
				if let Some(start) = start_keep {
					let common_ws_prefix =
						longest_common_prefix(&old_ws_prefix, &new_ws_prefix).to_vec();
					changes[start].value =
						ref_replace_suffix(&changes[start].value, &new_ws_prefix, &common_ws_prefix);
					changes[del].value = ref_remove_prefix(&changes[del].value, &common_ws_prefix);
					changes[ins].value = ref_remove_prefix(&changes[ins].value, &common_ws_prefix);
				}
				if let Some(end) = end_keep {
					let common_ws_suffix =
						longest_common_suffix(&old_ws_suffix, &new_ws_suffix).to_vec();
					changes[end].value =
						ref_replace_prefix(&changes[end].value, &new_ws_suffix, &common_ws_suffix);
					changes[del].value = ref_remove_suffix(&changes[del].value, &common_ws_suffix);
					changes[ins].value = ref_remove_suffix(&changes[ins].value, &common_ws_suffix);
				}
			},
			(None, Some(ins)) => {
				if start_keep.is_some() {
					let ws_len = leading_ws(&changes[ins].value).len();
					changes[ins].value = changes[ins].value[ws_len..].to_vec();
				}
				if let Some(end) = end_keep {
					let ws_len = leading_ws(&changes[end].value).len();
					changes[end].value = changes[end].value[ws_len..].to_vec();
				}
			},
			(Some(del), None) => match (start_keep, end_keep) {
				(Some(start), Some(end)) => {
					let new_ws_full = leading_ws(&changes[end].value).to_vec();
					let del_ws_start = leading_ws(&changes[del].value).to_vec();
					let del_ws_end = trailing_ws(&changes[del].value).to_vec();
					let new_ws_start = longest_common_prefix(&new_ws_full, &del_ws_start).to_vec();
					changes[del].value = ref_remove_prefix(&changes[del].value, &new_ws_start);
					let new_ws_end =
						longest_common_suffix(&new_ws_full[new_ws_start.len()..], &del_ws_end).to_vec();
					changes[del].value = ref_remove_suffix(&changes[del].value, &new_ws_end);
					changes[end].value =
						ref_replace_prefix(&changes[end].value, &new_ws_full, &new_ws_end);
					let start_ws = &new_ws_full[..new_ws_full.len() - new_ws_end.len()];
					changes[start].value =
						ref_replace_suffix(&changes[start].value, &new_ws_full, start_ws);
				},
				(None, Some(end)) => {
					let end_keep_ws_prefix = leading_ws(&changes[end].value).to_vec();
					let deletion_ws_suffix = trailing_ws(&changes[del].value).to_vec();
					let overlap = maximum_overlap(&deletion_ws_suffix, &end_keep_ws_prefix).to_vec();
					changes[del].value = ref_remove_suffix(&changes[del].value, &overlap);
				},
				(Some(start), None) => {
					let start_keep_ws_suffix = trailing_ws(&changes[start].value).to_vec();
					let deletion_ws_prefix = leading_ws(&changes[del].value).to_vec();
					let overlap = maximum_overlap(&start_keep_ws_suffix, &deletion_ws_prefix).to_vec();
					changes[del].value = ref_remove_prefix(&changes[del].value, &overlap);
				},
				(None, None) => {},
			},
			(None, None) => {},
		}
	}

	/// Verbatim reference word diff using `ref_word_tokens`, `ref_intern`,
	/// `ref_myers_diff`, and copying whitespace deduplication.
	fn ref_diff_words_u16(old_text: &[u16], new_text: &[u16]) -> Vec<Change<Vec<u16>>> {
		let old_tokens = ref_word_tokens(old_text);
		let new_tokens = ref_word_tokens(new_text);
		let old_refs: Vec<&[u16]> = old_tokens.iter().map(Vec::as_slice).collect();
		let new_refs: Vec<&[u16]> = new_tokens.iter().map(Vec::as_slice).collect();
		let old_keys: Vec<&[u16]> = old_refs.iter().map(|token| js_trim(token)).collect();
		let new_keys: Vec<&[u16]> = new_refs.iter().map(|token| js_trim(token)).collect();
		let (old_ids, new_ids) = ref_intern(&old_keys, &new_keys);
		let runs = ref_myers_diff(&old_ids, &new_ids);
		let mut changes = build_changes(&runs, &old_refs, &new_refs, word_join);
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
					ref_dedupe_whitespace(&mut changes, last_keep, deletion, insertion, Some(i));
				}
				last_keep = Some(i);
				insertion = None;
				deletion = None;
			}
		}
		if insertion.is_some() || deletion.is_some() {
			ref_dedupe_whitespace(&mut changes, last_keep, deletion, insertion, None);
		}
		changes
	}

	/// Deterministic xorshift64 PRNG for repeatable property tests.
	struct Rng(u64);

	impl Rng {
		const fn new(seed: u64) -> Self {
			Self(seed)
		}

		fn next_u64(&mut self) -> u64 {
			let mut x = self.0;
			x ^= x << 13;
			x ^= x >> 7;
			x ^= x << 17;
			self.0 = x;
			x
		}

		fn usize(&mut self, bound: usize) -> usize {
			(self.next_u64() as usize) % bound
		}
	}

	fn assert_runs_reconstruct<T: Eq + std::fmt::Debug>(old: &[T], new: &[T], runs: &[Run]) {
		let mut oi = 0usize;
		let mut ni = 0usize;
		for run in runs {
			let n = run.count as usize;
			assert!(n > 0, "runs must be non-empty");
			assert!(!(run.added && run.removed), "run cannot be both added and removed");
			if run.removed {
				oi += n;
			} else if run.added {
				ni += n;
			} else {
				assert_eq!(&old[oi..oi + n], &new[ni..ni + n]);
				oi += n;
				ni += n;
			}
		}
		assert_eq!(oi, old.len());
		assert_eq!(ni, new.len());
	}

	fn assert_word_changes_reconstruct(old: &[u16], new: &[u16], changes: &[Change<Vec<u16>>]) {
		let mut recon_new = Vec::new();
		for change in changes {
			if !change.removed {
				recon_new.extend_from_slice(&change.value);
			}
		}
		// `diffWords` ignores whitespace differences on common runs (keeping
		// `new`'s whitespace), so `new` reconstructs byte-for-byte, and `old`
		// reconstructs identically up to whitespace normalization per token.
		assert_eq!(recon_new, new);
		let old_trimmed: Vec<Vec<u16>> = word_tokens(old)
			.into_iter()
			.map(js_trim)
			.filter(|tok| !tok.is_empty())
			.map(<[u16]>::to_vec)
			.collect();
		let recon_old_trimmed: Vec<Vec<u16>> = changes
			.iter()
			.filter(|change| !change.added)
			.flat_map(|change| {
				word_tokens(&change.value)
					.into_iter()
					.map(js_trim)
					.filter(|tok| !tok.is_empty())
					.map(<[u16]>::to_vec)
					.collect::<Vec<_>>()
			})
			.collect();
		assert_eq!(recon_old_trimmed, old_trimmed);
	}

	#[test]
	fn parity_myers_and_intern_edge_cases() {
		let cases: Vec<(Vec<u32>, Vec<u32>)> = vec![
			(vec![], vec![]),
			(vec![], vec![1, 2, 3]),
			(vec![1, 2, 3], vec![]),
			(vec![7], vec![7]),
			(vec![7], vec![8]),
			(vec![1, 2, 3, 4], vec![1, 2, 3, 4]),
			(vec![1, 2, 3, 4], vec![0, 1, 2, 3, 4]),
			(vec![1, 2, 3, 4], vec![1, 2, 3, 4, 5]),
			(vec![1, 2, 3, 4], vec![1, 9, 3, 4]),
			(vec![0, 1, 0, 1, 0, 1], vec![1, 0, 1, 0, 1, 0]),
			(vec![1, 1, 1, 2, 2, 3], vec![2, 1, 1, 3, 2, 2]),
			// Heavy duplication stressing shared diagonal prefixes & tie-breaking.
			(vec![0, 1, 2, 0, 1, 2, 0, 1], vec![0, 2, 1, 0, 2, 1, 0]),
			// Disjoint runs forcing `best` frontier growth past initial half_cap=256.
			((0..320).collect(), (320..640).collect()),
			// Common prefix + disjoint tail past half_cap=256.
			((0..400).collect(), (0..80).chain(1000..1320).collect()),
		];
		for (old, new) in &cases {
			assert_eq!(intern(old, new), ref_intern(old, new));
			let actual = myers_diff(old, new);
			let expected = ref_myers_diff(old, new);
			assert_eq!(actual, expected, "myers mismatch on len ({}, {})", old.len(), new.len());
			assert_runs_reconstruct(old, new, &actual);
		}
	}

	#[test]
	fn parity_line_diff_and_structured_patch_seeded_property() {
		let vocab = [
			"fn alpha() {}\n",
			"fn beta(x: usize) -> usize { x + 1 }\n",
			"let 한글 = \"テスト\";\n",
			"let emoji = \"🚀✨\";\n",
			"\n",
			"   // indented comment\r\n",
			"return Ok(value);\n",
			"duplicate line\n",
		];
		let mut rng = Rng::new(0x517c_c1b7_2722_0a95);
		for case_idx in 0..300 {
			let old_n = rng.usize(48);
			let new_n = rng.usize(48);
			let prefix_n = rng.usize(12);
			let mut old_s = String::new();
			let mut new_s = String::new();
			for _ in 0..prefix_n {
				let line = vocab[rng.usize(vocab.len())];
				old_s.push_str(line);
				new_s.push_str(line);
			}
			for _ in 0..old_n {
				old_s.push_str(vocab[rng.usize(vocab.len())]);
			}
			for _ in 0..new_n {
				new_s.push_str(vocab[rng.usize(vocab.len())]);
			}
			// Randomly strip trailing newline on either side.
			if rng.usize(3) == 0 && old_s.ends_with('\n') {
				old_s.pop();
			}
			if rng.usize(3) == 0 && new_s.ends_with('\n') {
				new_s.pop();
			}

			let old_tokens_s = line_tokens_str(&old_s);
			let new_tokens_s = line_tokens_str(&new_s);
			assert_eq!(
				intern(&old_tokens_s, &new_tokens_s),
				ref_intern(&old_tokens_s, &new_tokens_s),
				"intern str mismatch at case {case_idx}"
			);
			let (ref_old_ids, ref_new_ids) = ref_intern(&old_tokens_s, &new_tokens_s);
			let ref_runs = ref_myers_diff(&ref_old_ids, &ref_new_ids);
			let actual_runs_s = line_runs_str(&old_s, &new_s);
			assert_eq!(actual_runs_s, ref_runs, "line_runs_str mismatch at case {case_idx}");
			assert_runs_reconstruct(&old_tokens_s, &new_tokens_s, &actual_runs_s);

			let old_u16 = u16s(&old_s);
			let new_u16 = u16s(&new_s);
			let actual_runs_u16 = line_runs_u16(&old_u16, &new_u16);
			assert_eq!(actual_runs_u16, ref_runs, "line_runs_u16 mismatch at case {case_idx}");

			let changes_s = line_changes_str(&old_s, &new_s);
			let changes_u16 = diff_lines_u16(&old_u16, &new_u16);
			let ref_changes_s =
				build_changes(&ref_runs, &old_tokens_s, &new_tokens_s, concat_tokens_str);
			assert_eq!(changes_s, ref_changes_s, "line_changes_str mismatch at case {case_idx}");
			let u16_as_str: Vec<Change<String>> = changes_u16
				.into_iter()
				.map(|c| Change {
					value:   String::from_utf16(&c.value).unwrap(),
					count:   c.count,
					added:   c.added,
					removed: c.removed,
				})
				.collect();
			assert_eq!(u16_as_str, ref_changes_s, "diff_lines_u16 mismatch at case {case_idx}");

			let old_tokens_u16 = line_tokens_u16(&old_u16);
			let new_tokens_u16 = line_tokens_u16(&new_u16);
			for ctx in [None, Some(0), Some(3)] {
				let expected_hunks = structured_patch_hunks_from_runs_u16(
					ctx,
					&old_tokens_u16,
					&new_tokens_u16,
					&ref_runs,
				);
				let actual_hunks = structured_patch_hunks_u16(&old_u16, &new_u16, ctx);
				assert_eq!(
					actual_hunks, expected_hunks,
					"structured_patch_hunks_u16 mismatch at case {case_idx}, ctx={ctx:?}"
				);
			}
		}
	}

	#[test]
	fn parity_word_tokens_and_diff_words_edge_cases() {
		let long_ws = " \t".repeat(45);
		let edge_pairs: Vec<(Vec<u16>, Vec<u16>)> = vec![
			(u16s(""), u16s("")),
			(u16s(""), u16s("   ")),
			(u16s("   "), u16s("")),
			(u16s("   \t\u{00a0}\u{3000}\u{feff}"), u16s("  ")),
			(u16s("foo  bar  baz"), u16s("foo\t bar\n baz")),
			(u16s("foo bar baz"), u16s("foo  baz")),
			(u16s("foo  baz"), u16s("foo bar baz")),
			(u16s("  alpha  beta  gamma "), u16s("  alpha  delta  gamma ")),
			(u16s("a,b.c;d(e)"), u16s("a,x.c;d(y)")),
			(u16s("café résumé naïve Ḁḁ"), u16s("café naïve Ḃḃ")),
			(u16s("한글 단어 테스트"), u16s("한글 변경 테스트")),
			(u16s("🚀 alpha ✨ beta"), u16s("🚀 gamma ✨")),
			(u16s(&format!("alpha{long_ws}beta")), u16s(&format!("{long_ws}beta"))),
			(u16s(&format!("alpha{long_ws}beta")), u16s(&format!("alpha{long_ws}"))),
			// Lone surrogates adjacent to ASCII, whitespace, and valid astral pairs.
			(vec![0xd800, 0x0020, 0xd83d, 0xde80, 0x0020, 0xdc00], vec![
				0xd800, 0x0020, 0x0078, 0x0020, 0xdc00,
			]),
			(vec![0x0061, 0xd800, 0x0062], vec![0x0061, 0xd801, 0x0062]),
		];
		for (idx, (old, new)) in edge_pairs.iter().enumerate() {
			let actual_old_toks: Vec<Vec<u16>> =
				word_tokens(old).into_iter().map(<[u16]>::to_vec).collect();
			let actual_new_toks: Vec<Vec<u16>> =
				word_tokens(new).into_iter().map(<[u16]>::to_vec).collect();
			assert_eq!(actual_old_toks, ref_word_tokens(old), "old word_tokens edge {idx}");
			assert_eq!(actual_new_toks, ref_word_tokens(new), "new word_tokens edge {idx}");

			let actual = diff_words_u16(old, new);
			let expected = ref_diff_words_u16(old, new);
			assert_eq!(actual, expected, "diff_words_u16 edge {idx}");
			assert_word_changes_reconstruct(old, new, &actual);
		}
	}

	#[test]
	fn parity_diff_words_seeded_property() {
		let pieces: Vec<Vec<u16>> = vec![
			u16s("alpha"),
			u16s("beta"),
			u16s("gamma"),
			u16s("café"),
			u16s("한글"),
			u16s("🚀"),
			u16s(","),
			u16s("::"),
			u16s("("),
			u16s(")"),
			u16s(" "),
			u16s("  "),
			u16s("\t "),
			u16s(" \n "),
			u16s("\u{00a0}"),
			u16s("\u{3000}"),
			vec![0xd800],
			vec![0xdc00],
		];
		let mut rng = Rng::new(0x9e37_79b9_7f4a_7c15);
		for case_idx in 0..400 {
			let build_seq = |rng: &mut Rng| -> Vec<u16> {
				let count = rng.usize(24);
				let mut out = Vec::new();
				for _ in 0..count {
					out.extend_from_slice(&pieces[rng.usize(pieces.len())]);
				}
				out
			};
			let old = build_seq(&mut rng);
			let new = if rng.usize(5) == 0 {
				// Mutate a copy of `old` to heavily exercise common prefixes + mixed edits.
				let mut mutated = old.clone();
				if !mutated.is_empty() {
					let pos = rng.usize(mutated.len());
					let end = (pos + rng.usize(6)).min(mutated.len());
					let repl = &pieces[rng.usize(pieces.len())];
					mutated.splice(pos..end, repl.iter().copied());
				}
				mutated
			} else {
				build_seq(&mut rng)
			};

			let actual_old_toks: Vec<Vec<u16>> =
				word_tokens(&old).into_iter().map(<[u16]>::to_vec).collect();
			let actual_new_toks: Vec<Vec<u16>> =
				word_tokens(&new).into_iter().map(<[u16]>::to_vec).collect();
			assert_eq!(actual_old_toks, ref_word_tokens(&old), "old word_tokens seed {case_idx}");
			assert_eq!(actual_new_toks, ref_word_tokens(&new), "new word_tokens seed {case_idx}");

			let actual = diff_words_u16(&old, &new);
			let expected = ref_diff_words_u16(&old, &new);
			assert_eq!(actual, expected, "diff_words_u16 mismatch at seed {case_idx}");
			assert_word_changes_reconstruct(&old, &new, &actual);
		}
	}

	#[test]
	fn parity_large_diff_frontier_growth_and_reconstruction() {
		let mut rng = Rng::new(0x243f_6a88_85a3_08d3);
		// 650 tokens with ~350 edits pushes Myers edit_length past initial
		// half_cap=256.
		let old: Vec<u32> = (0..650)
			.map(|i| if i % 7 == 0 { i % 19 } else { i })
			.collect();
		let mut new = Vec::with_capacity(680);
		for (i, &tok) in old.iter().enumerate() {
			match rng.usize(5) {
				0 => {},                          // delete
				1 => new.push(10_000 + i as u32), // replace
				2 => {
					new.push(tok);
					new.push(20_000 + i as u32); // insert
				},
				_ => new.push(tok), // keep
			}
		}
		assert_eq!(intern(&old, &new), ref_intern(&old, &new));
		let actual = myers_diff(&old, &new);
		let expected = ref_myers_diff(&old, &new);
		assert_eq!(actual, expected);
		assert_runs_reconstruct(&old, &new, &actual);
	}

	#[derive(Default)]
	struct PeakArenaObserver {
		peak_len:    usize,
		peak_cap:    usize,
		peak_live:   usize,
		compactions: usize,
	}

	impl ArenaObserver for PeakArenaObserver {
		fn on_round_end(&mut self, arena_len: usize, arena_cap: usize) {
			self.peak_len = self.peak_len.max(arena_len);
			self.peak_cap = self.peak_cap.max(arena_cap);
		}

		fn on_compact(&mut self, live_nodes: usize) {
			self.compactions += 1;
			self.peak_live = self.peak_live.max(live_nodes);
		}
	}

	#[test]
	fn myers_arena_reclaims_nodes_for_disjoint_inputs() {
		// Equal-length fully disjoint inputs explore ~n^2 states without common
		// prefixes, but live frontier paths contain at most two components each.
		// With compaction, peak retained arena nodes stay O(n) rather than O(n^2).
		const N: u32 = 2_000;
		let old: Vec<u32> = (0..N).collect();
		let new: Vec<u32> = (N..2 * N).collect();
		let mut obs = PeakArenaObserver::default();
		let runs = myers_diff_observed(&old, &new, ARENA_GC_MIN_THRESHOLD, &mut obs);
		assert_eq!(runs, vec![Run { count: N, added: false, removed: true }, Run {
			count:   N,
			added:   true,
			removed: false,
		},]);
		assert!(obs.compactions > 0, "expected arena compaction to trigger on disjoint inputs");
		assert!(
			obs.peak_live <= (2 * N as usize) + 2,
			"live nodes {} exceeded 2*N+2 frontier bound",
			obs.peak_live
		);
		// Without reclamation, N=2,000 retains ~4,000,000 nodes (~46 MiB).
		assert!(
			obs.peak_len < ARENA_GC_MIN_THRESHOLD + 2 * (N as usize) + 256,
			"peak arena len {} grew beyond linear bound",
			obs.peak_len
		);
		assert!(obs.peak_cap <= 65_536, "peak arena capacity {} grew unexpectedly", obs.peak_cap);

		// Asymmetric disjoint inputs (both orientations) also reclaim dead nodes.
		let long_old: Vec<u32> = (0..2_000).collect();
		let short_new: Vec<u32> = (10_000..10_300).collect();
		let mut asym_obs = PeakArenaObserver::default();
		let asym_runs =
			myers_diff_observed(&long_old, &short_new, ARENA_GC_MIN_THRESHOLD, &mut asym_obs);
		assert_eq!(asym_runs, vec![Run { count: 2_000, added: false, removed: true }, Run {
			count:   300,
			added:   true,
			removed: false,
		},]);
		assert!(asym_obs.compactions > 0);
		assert!(
			asym_obs.peak_live <= 602,
			"asymmetric peak live {} exceeded bound",
			asym_obs.peak_live
		);
		assert!(
			asym_obs.peak_len < 30_000,
			"asymmetric peak len {} exceeded bound",
			asym_obs.peak_len
		);

		let mut rev_asym_obs = PeakArenaObserver::default();
		let rev_asym_runs =
			myers_diff_observed(&short_new, &long_old, ARENA_GC_MIN_THRESHOLD, &mut rev_asym_obs);
		assert_eq!(rev_asym_runs, vec![Run { count: 300, added: false, removed: true }, Run {
			count:   2_000,
			added:   true,
			removed: false,
		},]);
		assert!(rev_asym_obs.compactions > 0);
		assert!(
			rev_asym_obs.peak_live <= 602,
			"reverse asymmetric peak live {} exceeded bound",
			rev_asym_obs.peak_live
		);

		// Pure prefix / pure append / pure truncate paths allocate zero arena nodes.
		for (p_old, p_new) in [
			(vec![], vec![1, 2, 3, 4]),
			(vec![1, 2, 3, 4], vec![]),
			(vec![1, 2], vec![1, 2, 3, 4, 5]),
			(vec![1, 2, 3, 4, 5], vec![1, 2]),
		] {
			let mut prefix_obs = PeakArenaObserver::default();
			let actual = myers_diff_observed(&p_old, &p_new, ARENA_GC_MIN_THRESHOLD, &mut prefix_obs);
			assert_eq!(actual, ref_myers_diff(&p_old, &p_new));
			assert_eq!(prefix_obs.peak_len, 0);
		}
	}

	#[test]
	fn myers_compaction_preserves_parity_across_forced_gc_cycles() {
		// Force aggressive compaction (min_gc_threshold = 16) across complex
		// shared-prefix DAGs, boundary clamping (`min_diagonal`/`max_diagonal`),
		// and frontier growth, asserting exact parity with the reference Rc oracle.
		let mut total_compactions = 0usize;

		let structured_cases: Vec<(Vec<u32>, Vec<u32>)> = vec![
			// Reversed sequence (single shared diagonal match per pair, many ties).
			((0..250).collect(), (0..250).rev().collect()),
			// Interleaved matches and mismatches stressing long live component chains.
			(
				(0..300)
					.map(|i| if i % 2 == 0 { 0 } else { 10_000 + i })
					.collect(),
				(0..300)
					.map(|i| if i % 2 == 0 { 0 } else { 20_000 + i })
					.collect(),
			),
			// Frontier growth past half_cap=256 combined with repeated compaction.
			((0..320).collect(), (320..640).collect()),
			((0..400).collect(), (0..80).chain(1_000..1_320).collect()),
		];
		for (old, new) in &structured_cases {
			let mut obs = PeakArenaObserver::default();
			let actual = myers_diff_observed(old, new, 16, &mut obs);
			let expected = ref_myers_diff(old, new);
			assert_eq!(actual, expected);
			assert_runs_reconstruct(old, new, &actual);
			assert!(obs.compactions > 0);
			total_compactions += obs.compactions;
		}

		// 120 seeded random sequences over small alphabets (heavy shared prefixes).
		let mut rng = Rng::new(0x736f_6d65_7073_6575);
		for case_idx in 0..120 {
			let alpha = match case_idx % 4 {
				0 => 2,
				1 => 4,
				2 => 8,
				_ => 16,
			};
			let old_n = 30 + rng.usize(70);
			let new_n = 30 + rng.usize(70);
			let old: Vec<u32> = (0..old_n).map(|_| rng.usize(alpha) as u32).collect();
			let new: Vec<u32> = (0..new_n).map(|_| rng.usize(alpha) as u32).collect();
			let mut obs = PeakArenaObserver::default();
			let actual = myers_diff_observed(&old, &new, 16, &mut obs);
			let expected = ref_myers_diff(&old, &new);
			assert_eq!(actual, expected, "forced-GC parity mismatch at seed {case_idx}");
			assert_runs_reconstruct(&old, &new, &actual);
			total_compactions += obs.compactions;
		}
		assert!(total_compactions > 100, "expected >100 forced compactions, got {total_compactions}");
	}

	#[test]
	fn compaction_parity_through_line_and_word_entry_points() {
		use std::fmt::Write as _;

		// 450 disjoint lines (~200k explored Myers states) triggers multiple
		// production-threshold compactions through all public line/patch/word APIs.
		let mut old_lines_str = String::new();
		let mut new_lines_str = String::new();
		for i in 0..450 {
			let _ = writeln!(old_lines_str, "old_line_{i:04}");
			let _ = writeln!(new_lines_str, "new_line_{i:04}");
		}
		let old_u16 = u16s(&old_lines_str);
		let new_u16 = u16s(&new_lines_str);

		let runs_str = line_runs_str(&old_lines_str, &new_lines_str);
		let runs_u16 = line_runs_u16(&old_u16, &new_u16);
		let expected_runs = vec![Run { count: 450, added: false, removed: true }, Run {
			count:   450,
			added:   true,
			removed: false,
		}];
		assert_eq!(runs_str, expected_runs);
		assert_eq!(runs_u16, expected_runs);

		let changes_u16 = diff_lines_u16(&old_u16, &new_u16);
		assert_eq!(changes_u16.len(), 2);
		assert_eq!(changes_u16[0], Change {
			value:   old_u16.clone(),
			count:   450,
			added:   false,
			removed: true,
		});
		assert_eq!(changes_u16[1], Change {
			value:   new_u16.clone(),
			count:   450,
			added:   true,
			removed: false,
		});

		let hunks = structured_patch_hunks_u16(&old_u16, &new_u16, Some(3));
		assert_eq!(hunks.len(), 1);
		assert_eq!(
			(hunks[0].old_start, hunks[0].old_lines, hunks[0].new_start, hunks[0].new_lines),
			(1, 450, 1, 450)
		);

		let mut old_words = String::new();
		let mut new_words = String::new();
		for i in 0..350 {
			let _ = write!(old_words, "alpha{i} ");
			let _ = write!(new_words, "omega{i} ");
		}
		let old_words_u16 = u16s(&old_words);
		let new_words_u16 = u16s(&new_words);
		let actual_words = diff_words_u16(&old_words_u16, &new_words_u16);
		let expected_words = ref_diff_words_u16(&old_words_u16, &new_words_u16);
		assert_eq!(actual_words, expected_words);
		assert_word_changes_reconstruct(&old_words_u16, &new_words_u16, &actual_words);
	}
}
